// User management, mounted at /api/admin/users (OWNER and ADMIN only). Runs after
// the admin router's requireActiveUser, so req.user is the ACTIVE caller loaded from
// public."user". Which accounts and roles each may touch (an ADMIN: the roles below
// ADMIN only) is decided in userAccountService.js on the rows it reads, never on the
// request. A role that is not a supported one (a retired MANAGER included) is refused
// with 400, never replaced by another.
//
//   GET  /                     list application users
//   POST /invite               invite (or re-invite / reactivate) a user
//   PUT  /:userId/role         change a user's role
//   PUT  /:userId/name         change a user's name (any account but the Owner's)
//   POST /:userId/deactivate   deactivate a user (also revokes a pending invite)

import express from "express";

import { USER_MANAGER_ROLES, canAssignRole, isValidRole, requireFixedRole, requireRole } from "../middleware/requireRole.js";
import { getSupabaseAuthAdmin } from "../auth/supabaseAuthAdmin.js";
import {
    deactivateUser,
    inviteUser,
    listRoles,
    listUsers,
    parseNameBody,
    updateUserName,
    updateUserRole,
    UserAccountError,
    validateInviteBody,
} from "../services/userAccountService.js";
import { InviteConfigError, inviteRedirectUrl } from "../config/appBaseUrl.js";
import { resolveDb } from "../utils/resolveClients.js";

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const RETRY_AFTER_SECONDS = "5";

// The invitation redirect (${APP_BASE_URL}/admin/setup-password) comes only
// from the server's APP_BASE_URL (config/appBaseUrl.js), never from the
// request. Re-exported for the tests.
export { inviteRedirectUrl };

export function createUsersRouter({ db, authAdmin, env = process.env } = {}) {
    const router = express.Router();

    const handle = (work) => async (req, res) => {
        try {
            return await work(req, res, await resolveDb(db));
        } catch (error) {
            if (error instanceof UserAccountError) {
                if (error.code === "ACCESS_UNAVAILABLE") {
                    res.set("Retry-After", RETRY_AFTER_SECONDS);
                    res.set("Cache-Control", "no-store");
                }
                return res.status(error.status).json({ message: error.message, code: error.code });
            }
            throw error;
        }
    };
    const validUserId = (req, res) => {
        if (USER_ID_PATTERN.test(req.params.userId)) return true;
        res.status(400).json({ message: "Invalid user ID" });
        return false;
    };

    // Every route here, and any added later: OWNER and ADMIN only. requireRole yields to the permission
    // gate when the group is enforced (a custom role holding users.manage would pass it), so
    // requireFixedRole, which never yields, keeps this area to the OWNER and ADMIN roles in every mode.
    router.use(requireRole(USER_MANAGER_ROLES), requireFixedRole(USER_MANAGER_ROLES));

    // Which role, and which existing account, is checked in inviteUser.
    router.post("/invite", handle(async (req, res, client) => {
        // A role this actor may not give is refused before anything else (an ADMIN asking
        // for ADMIN or OWNER gets 403, not a validation message about other fields, and
        // never a lesser role instead). An unsupported role (MANAGER) fails validation: 400.
        const requested = typeof req.body?.role === "string" ? req.body.role.trim().toUpperCase() : "";
        if (isValidRole(requested) && !canAssignRole(req.user.role, requested)) return res.status(403).json({ message: "Insufficient permissions" });
        const parsed = await validateInviteBody(client, req.body);
        if (parsed.errors) return res.status(400).json({ message: "Invalid invitation", errors: parsed.errors });
        // Before anything is sent: a missing or invalid APP_BASE_URL must not
        // produce an email with a link to the wrong place.
        let redirectTo;
        try {
            redirectTo = inviteRedirectUrl(env);
        } catch (error) {
            if (!(error instanceof InviteConfigError)) throw error;
            console.error("Invitation refused: APP_BASE_URL is not usable.");
            return res.status(503).json({ message: error.message, code: "INVITE_NOT_CONFIGURED" });
        }
        const result = await inviteUser({
            db: client,
            authAdmin: authAdmin ?? (await getSupabaseAuthAdmin()),
            actor: req.user,
            values: parsed.values,
            redirectTo,
        });
        return res.status(result.outcome === "INVITED" ? 201 : 200).json(result);
    }));

    router.get("/", handle(async (req, res, client) => res.json({ users: await listUsers({ db: client }), roles: await listRoles({ db: client }) })));

    router.put("/:userId/role", handle(async (req, res, client) => {
        if (!validUserId(req, res)) return undefined;
        return res.json({ user: await updateUserRole({ db: client, actor: req.user, userId: req.params.userId, role: req.body?.role }) });
    }));

    router.put("/:userId/name", handle(async (req, res, client) => {
        if (!validUserId(req, res)) return undefined;
        const parsed = parseNameBody(req.body);
        if (parsed.errors) return res.status(400).json({ message: "Invalid name", errors: parsed.errors });
        return res.json({ user: await updateUserName({ db: client, actor: req.user, userId: req.params.userId, name: parsed.values.name }) });
    }));

    router.post("/:userId/deactivate", handle(async (req, res, client) => {
        if (!validUserId(req, res)) return undefined;
        return res.json({ user: await deactivateUser({ db: client, actor: req.user, userId: req.params.userId }) });
    }));

    return router;
}
