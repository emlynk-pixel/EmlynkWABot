// Phase 8 step 1 (access-notification-audit.md 4.1, 4.4, 5, 7.1 "Deleting a role with users", 11g constraint A):
// custom roles: create, rename and attribute edits, delete with reassignment. No UI (step 5). Routes in
// routes/accessManagement.js (same router, settings group, access.manage, OWNER or ADMIN tier, the write flag).
//
//   POST   /settings/access/roles              { expectedVersion, key, label, candidateScope?, allocationTarget?,
//                                                unallocatesOnRoleChange?, permissions?: [keys], reason? }
//   PATCH  /settings/access/roles/:roleKey     { expectedVersion, label?, candidateScope?, allocationTarget?,
//                                                unallocatesOnRoleChange?, reason? }   (at least one field)
//   DELETE /settings/access/roles/:roleKey     { expectedVersion, reassignTo?, reason? }
//   POST   /settings/access/roles/:roleKey/delete   the same, for clients that cannot send a DELETE body
//
// Rules, in the 6b order (the route checks 1-4, this module 5):
//   1 the route tier (OWNER or ADMIN)                                   403 { message: "Insufficient permissions" }
//   2 the write flag                                                    409 ACCESS_WRITES_DISABLED / _NOT_ENFORCED
//   3 the body                                                          400 INVALID_BODY, DUPLICATE_KEY,
//                                                                           UNKNOWN_PERMISSION, KEY_NOT_GRANTABLE
//     create: a built-in key or the retired MANAGER                     409 ROLE_KEY_RESERVED
//   4 the actor's own role (PATCH, DELETE)                              400 SELF_CHANGE
//   5 inside withAccessConfigWrite (version row locked first, then the actor, every OWNER row and, for a delete,
//     every holder of the role, FOR UPDATE in admin_id order):
//     write flag again; expectedVersion stale                           409 VERSION_CONFLICT
//     actor no longer ACTIVE OWNER/ADMIN                                403 { message: "Insufficient permissions" }
//     PATCH / DELETE: unknown (or retired) role                         404 ROLE_NOT_FOUND
//       the OWNER role (read-only)                                      403 OWNER_LOCKED
//       the ADMIN role by an ADMIN (own role: SELF_CHANGE at step 4)    403 OWNER_REQUIRED
//       DELETE of a protected role (OWNER, ADMIN)                       409 ROLE_PROTECTED
//       a built-in role (no rename, attribute edit or delete)           409 ROLE_IS_SYSTEM
//     no ACTIVE OWNER                                                   409 NO_ACTIVE_OWNER
//     create: the key exists                                            409 ROLE_EXISTS
//             users already hold the key (stale role text)              409 ROLE_KEY_IN_USE { userCount }
//     create / rename: the label is taken (case-insensitive)            409 ROLE_LABEL_EXISTS
//     create: grant ceiling on the initial permissions                  403 GRANT_CEILING { keys }
//             a grant that cannot take effect (constraint A)            409 GRANT_NOT_EFFECTIVE { keys }
//     delete: holders and no reassignTo                                 409 REASSIGNMENT_REQUIRED { userCount }
//             reassignTo not an existing role                           400 UNKNOWN_ROLE { roles }
//             reassignTo not a role the actor may assign                403 ROLE_NOT_ASSIGNABLE
// A delete moves every holder to reassignTo, unallocates their candidates when reassignTo has
// unallocates_on_role_change (workAllocationService.js unallocateForRoleChange, the role-change path), removes
// the role's ROLE recipient rules, then the role (its pairs by CASCADE), all in the writer's one transaction.
// The holders' overrides are kept (they belong to the user and now apply on the new role); their count is
// audited. Every write: one revision, version + 1, one audit_logs row (ACCESS_CONFIG_ROLE_CREATE / _UPDATE /
// _DELETE) by the actor, or nothing at all.

import { randomUUID } from "node:crypto";

import { withAccessConfigWrite, AccessConfigWriteError } from "./accessConfigWriter.js";
import { checkRoleGrantCeiling } from "./roleValidation.js";
import { PERMISSIONS, PERMISSION_KEYS, canGrant, isPermissionKey } from "./permissionCatalog.js";
import {
    AccessManagementError, MAX_CHANGES, effectiveIn, fail, forbidden, grantTakesEffect, invalidBody, isPlainObject, lockUsers, noActiveOwner, notEffective,
    ownerLocked, ownerRequired, selfChange, shapeErrors, unavailable, versionConflict,
} from "./accessManagement.js";
import { ALL_ROLES, ROLES, RETIRED_ROLES, USER_MANAGER_ROLES, canAssignRole } from "../middleware/requireRole.js";
import { unallocateForRoleChange } from "../services/workAllocationService.js";
import { notifyRoleUpdated } from "../services/notificationEvents.js";

export const ROLE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,39}$/;
export const MAX_LABEL_LENGTH = 60;
const ACTIVE = "ACTIVE";
const SCOPES = Object.freeze(["all", "allocated"]);
const RETIRED = Object.freeze(Object.values(RETIRED_ROLES));
const PROTECTED = Object.freeze([ROLES.OWNER, ROLES.ADMIN]);
const ATTRIBUTE_FIELDS = Object.freeze(["label", "candidateScope", "allocationTarget", "unallocatesOnRoleChange"]);
const COLUMN = Object.freeze({ label: "label", candidateScope: "candidate_scope", allocationTarget: "allocation_target", unallocatesOnRoleChange: "unallocates_on_role_change" });

export const ROLE_WRITE_KIND = Object.freeze({ CREATE: "ROLE_CREATE", UPDATE: "ROLE_UPDATE", DELETE: "ROLE_DELETE" });

// Built-in and protected are decided by the key as well as the row's flags, so a row whose flags were
// changed outside the API still cannot be renamed, edited or deleted.
const isSystemRole = (row) => row.is_system === true || ALL_ROLES.includes(row.key);
const isProtectedRole = (row) => row.is_protected === true || PROTECTED.includes(row.key);
const isReservedKey = (key) => ALL_ROLES.includes(key) || RETIRED.includes(key);

// Whether `actorRole` may put users on `roleRow` (requireRole.js ASSIGNABLE_ROLES): a built-in role by the
// hierarchy (an OWNER every role but OWNER, an ADMIN only the roles below ADMIN); a custom role is below
// ADMIN, so any user manager may assign it. The OWNER role is never assignable.
export const canAssignRoleRow = (actorRole, roleRow) => {
    if (!roleRow || roleRow.key === ROLES.OWNER || RETIRED.includes(roleRow.key)) return false;
    if (isSystemRole(roleRow)) return canAssignRole(actorRole, roleRow.key);
    return USER_MANAGER_ROLES.includes(actorRole);
};

// ---------------------------------------------------------------- bodies (pure)

const normaliseLabel = (value) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : value);
const labelOk = (value) => typeof value === "string" && value.length >= 1 && value.length <= MAX_LABEL_LENGTH;

function attributeErrors(body, errors) {
    if (body.candidateScope !== undefined && !SCOPES.includes(body.candidateScope)) errors.push({ field: "candidateScope", message: 'must be "all" or "allocated"' });
    for (const field of ["allocationTarget", "unallocatesOnRoleChange"]) {
        if (body[field] !== undefined && typeof body[field] !== "boolean") errors.push({ field, message: "must be true or false" });
    }
}

const reasonOf = (body) => (typeof body.reason === "string" ? body.reason : null);

// POST body -> { expectedVersion, key, label, candidateScope, allocationTarget, unallocatesOnRoleChange, permissions, reason }.
// Defaults (4.4): candidateScope "allocated"; allocationTarget false; unallocatesOnRoleChange = !allocationTarget,
// stored at create and never re-derived.
export function parseCreateRoleBody(body) {
    const errors = shapeErrors(body, ["expectedVersion", "key", "label", "candidateScope", "allocationTarget", "unallocatesOnRoleChange", "permissions", "reason"]);
    if (isPlainObject(body)) {
        if (typeof body.key !== "string" || !ROLE_KEY_PATTERN.test(body.key)) errors.push({ field: "key", message: "must be 2 to 40 upper-case letters, digits or underscores, starting with a letter" });
        if (!labelOk(normaliseLabel(body.label))) errors.push({ field: "label", message: `is required (at most ${MAX_LABEL_LENGTH} characters)` });
        attributeErrors(body, errors);
        if (body.permissions !== undefined) {
            if (!Array.isArray(body.permissions) || body.permissions.length > MAX_CHANGES) errors.push({ field: "permissions", message: `must be a list of at most ${MAX_CHANGES} permission keys` });
            else body.permissions.forEach((key, i) => {
                if (typeof key !== "string" || !key || key.length > 100) errors.push({ field: `permissions[${i}]`, message: "must be a permission key" });
            });
        }
    }
    if (errors.length) throw invalidBody(errors);

    const permissions = [...(body.permissions ?? [])];
    const seen = new Set();
    const duplicates = [];
    for (const key of permissions) {
        if (seen.has(key) && !duplicates.includes(key)) duplicates.push(key);
        seen.add(key);
    }
    if (duplicates.length) throw fail(400, "DUPLICATE_KEY", "A permission appears more than once.", { keys: duplicates });
    const unknown = permissions.filter((key) => !isPermissionKey(key));
    if (unknown.length) throw fail(400, "UNKNOWN_PERMISSION", "Unknown permission.", { keys: unknown });
    const fixed = permissions.filter((key) => !PERMISSIONS[key].grantable);
    if (fixed.length) throw fail(400, "KEY_NOT_GRANTABLE", "This permission can't be granted or removed.", { keys: fixed });
    if (isReservedKey(body.key)) throw fail(409, "ROLE_KEY_RESERVED", "This role key is reserved.");

    const allocationTarget = body.allocationTarget ?? false;
    return {
        expectedVersion: body.expectedVersion,
        key: body.key,
        label: normaliseLabel(body.label),
        candidateScope: body.candidateScope ?? "allocated",
        allocationTarget,
        unallocatesOnRoleChange: body.unallocatesOnRoleChange ?? !allocationTarget,
        permissions: PERMISSION_KEYS.filter((key) => seen.has(key)),
        reason: reasonOf(body),
    };
}

// PATCH body -> { expectedVersion, attributes: { label?, candidateScope?, allocationTarget?, unallocatesOnRoleChange? }, reason }.
export function parseUpdateRoleBody(body) {
    const errors = shapeErrors(body, ["expectedVersion", ...ATTRIBUTE_FIELDS, "reason"]);
    if (isPlainObject(body)) {
        if (!ATTRIBUTE_FIELDS.some((field) => body[field] !== undefined)) errors.push({ field: "body", message: `must change at least one of: ${ATTRIBUTE_FIELDS.join(", ")}` });
        if (body.label !== undefined && !labelOk(normaliseLabel(body.label))) errors.push({ field: "label", message: `must be 1 to ${MAX_LABEL_LENGTH} characters` });
        attributeErrors(body, errors);
    }
    if (errors.length) throw invalidBody(errors);
    const attributes = {};
    for (const field of ATTRIBUTE_FIELDS) if (body[field] !== undefined) attributes[field] = field === "label" ? normaliseLabel(body.label) : body[field];
    return { expectedVersion: body.expectedVersion, attributes, reason: reasonOf(body) };
}

// DELETE body -> { expectedVersion, reassignTo (null: none), reason }.
export function parseDeleteRoleBody(body, roleKey) {
    const errors = shapeErrors(body, ["expectedVersion", "reassignTo", "reason"]);
    if (isPlainObject(body) && body.reassignTo !== undefined && body.reassignTo !== null) {
        if (typeof body.reassignTo !== "string" || !body.reassignTo || body.reassignTo.length > 100) errors.push({ field: "reassignTo", message: "must be a role key" });
        else if (body.reassignTo === roleKey) errors.push({ field: "reassignTo", message: "must be another role" });
    }
    if (errors.length) throw invalidBody(errors);
    return { expectedVersion: body.expectedVersion, reassignTo: body.reassignTo ?? null, reason: reasonOf(body) };
}

// ---------------------------------------------------------------- writes

const roleView = (row) => ({
    key: row.key, label: row.label, isSystem: row.is_system, isProtected: row.is_protected,
    candidateScope: row.candidate_scope, allocationTarget: row.allocation_target, unallocatesOnRoleChange: row.unallocates_on_role_change,
});
const readRole = async (tx, key) => (RETIRED.includes(key) ? undefined : (await tx.$queryRawUnsafe(
    `SELECT "key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change" FROM "access_role" WHERE "key" = $1`, key
))[0]);
const countHolders = async (tx, key) => {
    const [row] = await tx.$queryRawUnsafe(`SELECT count(*)::int AS "n", count(*) FILTER (WHERE "status" = 'ACTIVE')::int AS "active" FROM "user" WHERE "role" = $1`, key);
    return { userCount: Number(row?.n) || 0, activeUserCount: Number(row?.active) || 0 };
};
const labelTaken = async (tx, label, exceptKey = null) => (await tx.$queryRawUnsafe(
    `SELECT 1 FROM "access_role" WHERE lower("label") = lower($1) AND "key" IS DISTINCT FROM $2 LIMIT 1`, label, exceptKey
)).length > 0;
const labelExists = () => fail(409, "ROLE_LABEL_EXISTS", "Another role already has this name.");

// The actor, re-read and locked inside the transaction (with every OWNER row and `extraRoleKey`'s holders).
async function lockActor(tx, actor, extraRoleKey = null) {
    const rows = extraRoleKey === null
        ? await lockUsers(tx, [actor.adminId])
        : await tx.$queryRawUnsafe(
            `SELECT "admin_id", "name", "role", "status" FROM "user" WHERE "admin_id" = $1 OR "role" = 'OWNER' OR "role" = $2 ORDER BY "admin_id" FOR UPDATE`,
            actor.adminId, extraRoleKey
        );
    const current = rows.find((row) => row.admin_id === actor.adminId);
    if (current?.status !== ACTIVE || (current.role !== ROLES.OWNER && current.role !== ROLES.ADMIN)) throw forbidden();
    return { rows, current };
}

const assertActiveOwner = (rows) => {
    if (!rows.some((row) => row.role === ROLES.OWNER && row.status === ACTIVE)) throw noActiveOwner();
};

// PATCH / DELETE: the target role and the hierarchy (4.1), before anything about the role is revealed.
async function editableRole(tx, roleKey, current, { deleting }) {
    const row = await readRole(tx, roleKey);
    if (!row) throw fail(404, "ROLE_NOT_FOUND", "Role not found");
    if (roleKey === ROLES.OWNER) throw ownerLocked();
    if (roleKey === current.role) throw selfChange();
    if (roleKey === ROLES.ADMIN && current.role !== ROLES.OWNER) throw ownerRequired();
    if (deleting && isProtectedRole(row)) throw fail(409, "ROLE_PROTECTED", "This role is protected and can't be deleted.");
    if (isSystemRole(row)) throw fail(409, "ROLE_IS_SYSTEM", deleting ? "Built-in roles can't be deleted." : "Built-in roles can't be renamed or have their attributes changed.");
    return row;
}

async function write(db, { actor, kind, reason, assertWritable, expectedVersion }, mutate) {
    try {
        return await withAccessConfigWrite(db, { actorId: actor.adminId, reason, kind }, async (tx, context) => {
            assertWritable();
            if (context.versionBefore !== expectedVersion) throw versionConflict(context.versionBefore);
            return mutate(tx, context);
        });
    } catch (error) {
        if (error instanceof AccessConfigWriteError && error.code === "VERSION_ROW_MISSING") throw unavailable();
        throw error;
    }
}

export async function createRole(db, { actor, values, assertWritable }) {
    const outcome = await write(db, { actor, kind: ROLE_WRITE_KIND.CREATE, reason: values.reason, assertWritable, expectedVersion: values.expectedVersion }, async (tx, { versionBefore }) => {
        const { rows, current } = await lockActor(tx, actor);
        assertActiveOwner(rows);
        const [existing] = await tx.$queryRawUnsafe(`SELECT 1 FROM "access_role" WHERE "key" = $1`, values.key);
        if (existing) throw fail(409, "ROLE_EXISTS", "A role with this key already exists.");
        const { userCount } = await countHolders(tx, values.key);
        if (userCount > 0) throw fail(409, "ROLE_KEY_IN_USE", "Users already hold this role key; choose another key.", { userCount });
        if (await labelTaken(tx, values.label)) throw labelExists();

        let held;
        try {
            held = await effectiveIn(tx, { adminId: current.admin_id, role: current.role }, versionBefore);
        } catch {
            throw unavailable();
        }
        const refused = values.permissions.filter((key) => !canGrant(held, key));
        if (refused.length) throw fail(403, "GRANT_CEILING", "You can only change permissions you hold.", { keys: refused });
        const ineffective = values.permissions.filter((key) => !grantTakesEffect(values.key, key));
        if (ineffective.length) throw notEffective(ineffective);

        await tx.$executeRawUnsafe(
            `INSERT INTO "access_role" ("key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change")
             VALUES ($1, $2, false, false, $3, $4::boolean, $5::boolean)`,
            values.key, values.label, values.candidateScope, values.allocationTarget, values.unallocatesOnRoleChange
        );
        // Every catalog key stored, granted or denied (section 5), so the resolver never meets a missing pair.
        const granted = new Set(values.permissions);
        const params = [values.key];
        const tuples = PERMISSION_KEYS.map((key) => {
            params.push(key, granted.has(key));
            return `($1, $${params.length - 1}, $${params.length}::boolean)`;
        });
        await tx.$executeRawUnsafe(`INSERT INTO "access_role_permission" ("role_key", "permission_key", "granted") VALUES ${tuples.join(", ")}`, ...params);

        const role = { key: values.key, label: values.label, isSystem: false, isProtected: false, candidateScope: values.candidateScope, allocationTarget: values.allocationTarget, unallocatesOnRoleChange: values.unallocatesOnRoleChange };
        return { role: { ...role, granted: values.permissions, userCount: 0 }, audit: { target: { kind: "ROLE", roleKey: values.key }, role, granted: values.permissions } };
    });
    return { changed: outcome.changed, settingsVersion: outcome.versionAfter, ...(outcome.changed ? { role: outcome.result.role } : {}) };
}

export async function updateRole(db, { actor, roleKey, values, assertWritable }) {
    const outcome = await write(db, { actor, kind: ROLE_WRITE_KIND.UPDATE, reason: values.reason, assertWritable, expectedVersion: values.expectedVersion }, async (tx) => {
        const { rows, current } = await lockActor(tx, actor);
        const row = await editableRole(tx, roleKey, current, { deleting: false });
        assertActiveOwner(rows);
        const before = roleView(row);
        const changes = ATTRIBUTE_FIELDS.filter((field) => Object.hasOwn(values.attributes, field) && values.attributes[field] !== before[field])
            .map((field) => ({ field, before: before[field], after: values.attributes[field] }));
        if (changes.some((change) => change.field === "label") && await labelTaken(tx, values.attributes.label, roleKey)) throw labelExists();
        if (!changes.length) return { changes: [] };

        const params = [roleKey];
        const sets = changes.map(({ field, after }) => {
            params.push(after);
            return `"${COLUMN[field]}" = $${params.length}${typeof after === "boolean" ? "::boolean" : ""}`;
        });
        await tx.$executeRawUnsafe(`UPDATE "access_role" SET ${sets.join(", ")}, "updated_at" = CURRENT_TIMESTAMP WHERE "key" = $1`, ...params);
        // The role may have users: allowed, and the audit records how many (an attribute is read on their next request).
        const counts = await countHolders(tx, roleKey);
        return { changes, counts, audit: { target: { kind: "ROLE", roleKey }, changes, ...counts } };
    });
    return {
        changed: outcome.changed,
        settingsVersion: outcome.versionAfter,
        ...(outcome.changed ? { changes: outcome.result.changes, ...outcome.result.counts } : {}),
    };
}

export async function deleteRole(db, { actor, roleKey, values, assertWritable }) {
    const moved = [];
    let target = null;
    const outcome = await write(db, { actor, kind: ROLE_WRITE_KIND.DELETE, reason: values.reason, assertWritable, expectedVersion: values.expectedVersion }, async (tx) => {
        // The actor, every OWNER row and every holder of the role, locked in one statement (admin_id order).
        const { rows, current } = await lockActor(tx, actor, roleKey);
        const row = await editableRole(tx, roleKey, current, { deleting: true });
        assertActiveOwner(rows);

        const holders = rows.filter((user) => user.role === roleKey);
        // The last ACTIVE OWNER is never moved: an OWNER cannot hold a custom role (asserted, never expected).
        if (holders.some((user) => user.role === ROLES.OWNER)) throw forbidden();
        if (holders.length && !values.reassignTo) throw fail(409, "REASSIGNMENT_REQUIRED", "This role has users: choose a role to move them to.", { userCount: holders.length });
        let targetRow = null;
        if (values.reassignTo) {
            targetRow = await readRole(tx, values.reassignTo);
            if (!targetRow) throw fail(400, "UNKNOWN_ROLE", "Unknown role.", { roles: [values.reassignTo] });
            if (!canAssignRoleRow(current.role, targetRow)) throw fail(403, "ROLE_NOT_ASSIGNABLE", "You can't move users to this role.");
            const ceiling = await checkRoleGrantCeiling(tx, { adminId: current.admin_id, role: current.role }, targetRow.key, { builtIn: isSystemRole(targetRow) });
            if (ceiling.unavailable) throw unavailable();
            if (!ceiling.allowed) throw fail(403, "GRANT_CEILING", "You can only move users to roles whose permissions you hold.", { keys: ceiling.refusedKeys });
        }

        let unallocated = 0;
        if (holders.length) {
            target = targetRow.key;
            const unallocates = targetRow.unallocates_on_role_change === true;
            await tx.user.updateMany({ where: { role: roleKey }, data: { role: target } });
            for (const holder of holders) {
                await tx.auditLog.create({
                    data: {
                        auditId: randomUUID(), adminId: current.admin_id, action: "UPDATE_USER_ROLE", previousStatus: roleKey, newStatus: target,
                        reason: `Role changed for user ${holder.admin_id}: role ${roleKey} deleted`, previousValue: roleKey, newValue: target,
                    },
                });
                // The existing role-change path (one UNASSIGN_CANDIDATE audit row per candidate), driven by the
                // new role's stored attribute.
                unallocated += await unallocateForRoleChange(tx, { actor: { adminId: current.admin_id }, holder: { adminId: holder.admin_id, name: holder.name }, newRole: target, unallocates });
                moved.push({ userId: holder.admin_id, status: holder.status });
            }
        }
        const { userCount: left } = await countHolders(tx, roleKey);
        if (left > 0) throw fail(409, "CONFLICT", "The role's users changed at the same time. Please try again.");

        const [kept] = holders.length
            ? await tx.$queryRawUnsafe(`SELECT count(*)::int AS "n" FROM "user_permission_override" WHERE "user_id" IN (${holders.map((_, i) => `$${i + 1}`).join(", ")})`, ...holders.map((user) => user.admin_id))
            : [{ n: 0 }];
        const [pairs] = await tx.$queryRawUnsafe(`SELECT count(*)::int AS "n" FROM "access_role_permission" WHERE "role_key" = $1`, roleKey);
        const rulesRemoved = Number(await tx.$executeRawUnsafe(`DELETE FROM "notification_recipient_rule" WHERE "kind" = 'ROLE' AND "subject" = $1`, roleKey)) || 0;
        await tx.$executeRawUnsafe(`DELETE FROM "access_role" WHERE "key" = $1`, roleKey);

        const result = {
            deleted: roleKey,
            reassignTo: holders.length ? target : null,
            usersReassigned: holders.length,
            unallocated,
            overridesKept: Number(kept?.n) || 0,
            pairsRemoved: Number(pairs?.n) || 0,
            recipientRulesRemoved: rulesRemoved,
        };
        return { ...result, audit: { target: { kind: "ROLE", roleKey }, role: roleView(row), ...result } };
    });
    // After the commit, best-effort, as the role-change path does (B2: a change to Registration Desk).
    if (outcome.changed) {
        for (const user of moved) {
            if (user.status !== ACTIVE) continue;
            try {
                await notifyRoleUpdated(db, { userId: user.userId, previousRole: roleKey, newRole: target });
            } catch {
                // a notification never undoes the committed change
            }
        }
    }
    if (!outcome.changed) return { changed: false, settingsVersion: outcome.versionAfter };
    const { audit, ...result } = outcome.result;
    return { changed: true, settingsVersion: outcome.versionAfter, ...result };
}

export { AccessManagementError };
