// Phase 6b: the access-management API (no UI), mounted by routes/admin.js at /api/admin/settings/access AFTER
// requireRole(ADMINS_ONLY) (OWNER or ADMIN; anyone else gets the tier's 403 and cannot probe the write flag).
// The rules and their order are in src/access/accessManagement.js.
//
//   GET   /settings/access                               catalog, coverage, roles (flags + pairs), settingsVersion,
//                                                         writes { enabled, reason }
//   GET   /settings/access/users/:userId                 role, status, overrides, effective keys, settingsVersion
//   PATCH /settings/access/roles/:roleKey/permissions    { expectedVersion, changes: [{ key, granted }], reason? }
//   PATCH /settings/access/users/:userId/overrides       { expectedVersion, changes: [{ key, effect }], reason? }
//   POST  /settings/access/users/:userId/overrides/reset { expectedVersion, reason? }
//   GET   /settings/access/notifications                 Phase 9: notification types, baseline and current recipient
//                                                         roles, roles, settingsVersion, writes { enabled, reason }
//   PATCH /settings/access/notifications/:typeKey/recipients  { expectedVersion, roles: [...], reason? }
//   Phase 8 (custom roles; rules in src/access/accessRoles.js):
//   POST   /settings/access/roles                       { expectedVersion, key, label, candidateScope?, allocationTarget?,
//                                                         unallocatesOnRoleChange?, permissions?, reason? }
//   PATCH  /settings/access/roles/:roleKey              { expectedVersion, label?, candidateScope?, allocationTarget?,
//                                                         unallocatesOnRoleChange?, reason? }
//   DELETE /settings/access/roles/:roleKey              { expectedVersion, reassignTo?, reason? }
//   POST   /settings/access/roles/:roleKey/delete       the same as DELETE (for clients that cannot send a DELETE body)
//
// Writes need the write flag (permissionEnforcement.js runtime.writesState: ACCESS_MGMT_WRITES_ENABLED=true and
// enforcement on all 14 groups, preflight passed); the GETs do not. The runtime comes from the registry that
// createApp.js fills (middleware/permissionGateRegistry.js); no runtime: writes are off.

import express from "express";

import {
    AccessManagementError, getAccessOverview, getNotificationSettings, getUserAccess, notificationTypeTarget, parseNotificationRecipientsBody, parseOverrideChangesBody,
    parseResetBody, parseRoleChangesBody, resetUserOverrides, selfChange, updateNotificationRecipients, updateRolePermissions, updateUserOverrides,
} from "../access/accessManagement.js";
import { createRole, deleteRole, parseCreateRoleBody, parseDeleteRoleBody, parseUpdateRoleBody, updateRole } from "../access/accessRoles.js";
import { RETRY_AFTER_SECONDS, WRITES_REASON } from "../access/permissionEnforcement.js";
import { defaultPermissionRuntime } from "../middleware/permissionGateRegistry.js";
import { resolveDb } from "../utils/resolveClients.js";

const WRITES_MESSAGE = Object.freeze({
    [WRITES_REASON.DISABLED]: "Changing access is turned off.",
    [WRITES_REASON.NOT_ENFORCED]: "Changing access needs permission enforcement on every route group.",
});

// getRuntime(): the process's permission runtime or null (tests may pass their own).
export function createAccessManagementRouter({ db, getRuntime = defaultPermissionRuntime } = {}) {
    const router = express.Router();

    const writesState = () => {
        try {
            const state = getRuntime()?.writesState?.();
            if (state && typeof state.enabled === "boolean") return state;
        } catch {
            // no runtime: writes stay off
        }
        return { enabled: false, reason: WRITES_REASON.DISABLED };
    };
    const writesRefusal = (state) => new AccessManagementError(409, state.reason, WRITES_MESSAGE[state.reason] ?? WRITES_MESSAGE[WRITES_REASON.DISABLED]);
    // Thrown inside the transaction too (the flag is checked again there).
    const assertWritable = () => {
        const state = writesState();
        if (!state.enabled) throw writesRefusal(state);
    };

    const send = (res, error) => {
        if (error.status === 503) res.set("Retry-After", RETRY_AFTER_SECONDS);
        return res.status(error.status).json(error.body);
    };
    const handle = (run) => async (req, res) => {
        try {
            return res.json(await run(req));
        } catch (error) {
            if (error instanceof AccessManagementError) return send(res, error);
            throw error;
        }
    };
    // On every write route, after requireRole (mounted before this router) and before the body is read.
    const requireWrites = (req, res, next) => {
        const state = writesState();
        return state.enabled ? next() : send(res, writesRefusal(state));
    };

    router.get("/", handle(async () => {
        const overview = await getAccessOverview(await resolveDb(db));
        const state = writesState();
        return { ...overview, writes: { enabled: state.enabled, reason: state.enabled ? null : state.reason } };
    }));

    router.get("/notifications", handle(async () => {
        const settings = await getNotificationSettings(await resolveDb(db));
        const state = writesState();
        return { ...settings, writes: { enabled: state.enabled, reason: state.enabled ? null : state.reason } };
    }));

    router.patch("/notifications/:typeKey/recipients", requireWrites, handle(async (req) => {
        const values = parseNotificationRecipientsBody(req.body);
        notificationTypeTarget(req.params.typeKey);
        return updateNotificationRecipients(await resolveDb(db), { actor: req.user, typeKey: req.params.typeKey, values, assertWritable });
    }));

    router.get("/users/:userId", handle(async (req) => getUserAccess(await resolveDb(db), req.params.userId)));

    router.patch("/roles/:roleKey/permissions", requireWrites, handle(async (req) => {
        const values = parseRoleChangesBody(req.body);
        if (req.params.roleKey === req.user.role) throw selfChange();
        return updateRolePermissions(await resolveDb(db), { actor: req.user, roleKey: req.params.roleKey, values, assertWritable });
    }));

    router.post("/roles", requireWrites, handle(async (req) => {
        const values = parseCreateRoleBody(req.body);
        return createRole(await resolveDb(db), { actor: req.user, values, assertWritable });
    }));

    router.patch("/roles/:roleKey", requireWrites, handle(async (req) => {
        const values = parseUpdateRoleBody(req.body);
        if (req.params.roleKey === req.user.role) throw selfChange();
        return updateRole(await resolveDb(db), { actor: req.user, roleKey: req.params.roleKey, values, assertWritable });
    }));

    const removeRole = handle(async (req) => {
        const values = parseDeleteRoleBody(req.body, req.params.roleKey);
        if (req.params.roleKey === req.user.role) throw selfChange();
        return deleteRole(await resolveDb(db), { actor: req.user, roleKey: req.params.roleKey, values, assertWritable });
    });
    router.delete("/roles/:roleKey", requireWrites, removeRole);
    router.post("/roles/:roleKey/delete", requireWrites, removeRole);

    router.patch("/users/:userId/overrides", requireWrites, handle(async (req) => {
        const values = parseOverrideChangesBody(req.body);
        if (req.params.userId === req.user.adminId) throw selfChange();
        return updateUserOverrides(await resolveDb(db), { actor: req.user, userId: req.params.userId, values, assertWritable });
    }));

    router.post("/users/:userId/overrides/reset", requireWrites, handle(async (req) => {
        const values = parseResetBody(req.body);
        if (req.params.userId === req.user.adminId) throw selfChange();
        return resetUserOverrides(await resolveDb(db), { actor: req.user, userId: req.params.userId, values, assertWritable });
    }));

    return router;
}
