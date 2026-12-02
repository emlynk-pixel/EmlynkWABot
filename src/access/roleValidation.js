// Phase 8 step 2: data-driven role validation (built-in roles without the database, custom roles
// from access_role, retired roles refused before any lookup) and grant-ceiling checks for user
// management. Built-in roles never depend on database rows; custom-role lookup failures fail closed.

import { ALL_ROLES, RETIRED_ROLES, ROLES, USER_MANAGER_ROLES, canManageAccount } from "../middleware/requireRole.js";
import { PERMISSION_KEYS, canGrant } from "./permissionCatalog.js";
import { BASELINE_ROLES, BASELINE_ROLE_ATTRIBUTES, BASELINE_UNALLOCATING_ROLES } from "./permissionBaseline.js";
import { ACCESS_SETTINGS_BASELINE_VERSION, ACCESS_SETTINGS_ROW_ID } from "./accessBaselineSeed.js";
import { ACCESS_STATE, effectiveFromRows, parseRoleRows, parseSettingsVersion } from "./permissionResolver.js";
import { resolveDb } from "../utils/resolveClients.js";
import { settleWithin } from "../utils/storageTimeout.js";

const RETIRED = new Set(Object.values(RETIRED_ROLES));
const QUERY_TIMEOUT_MS = 1500;

async function withTimeout(promise, ms = QUERY_TIMEOUT_MS) {
    const settled = await settleWithin(Promise.resolve(promise).then((value) => ({ answered: true, value })), ms, "role lookup");
    if (settled?.answered) return settled.value;
    const error = new Error("role lookup timed out");
    error.timedOut = true;
    throw error;
}

const isMissingTableError = (error) => error?.code === "42P01"
    || error?.meta?.code === "42P01"
    || /relation\s+["']?(?:public\.)?access_/i.test(error?.message ?? "") && /does not exist/i.test(error?.message ?? "");

// Validates a role string:
//   built-in (ALL_ROLES)   { valid: true,  builtIn: true,  retired: false, roleRow: null, unavailable: false } (no DB)
//   retired (MANAGER)      { valid: false, builtIn: false, retired: true,  roleRow: null, unavailable: false } (no DB)
//   custom (access_role)   { valid: true,  builtIn: false, retired: false, roleRow,       unavailable: false }
//   unknown                { valid: false, builtIn: false, retired: false, roleRow: null, unavailable: false }
//   lookup failure         { valid: false, builtIn: false, retired: false, roleRow: null, unavailable: true  }
export async function validateRole(db, role, { queryTimeoutMs = QUERY_TIMEOUT_MS } = {}) {
    if (typeof role !== "string" || !role) {
        return { valid: false, builtIn: false, retired: false, roleRow: null, unavailable: false };
    }
    if (RETIRED.has(role)) {
        return { valid: false, builtIn: false, retired: true, roleRow: null, unavailable: false };
    }
    if (ALL_ROLES.includes(role)) {
        return { valid: true, builtIn: true, retired: false, roleRow: null, unavailable: false };
    }
    let client;
    try {
        client = await resolveDb(db);
    } catch {
        return { valid: false, builtIn: false, retired: false, roleRow: null, unavailable: true };
    }
    if (typeof client?.$queryRawUnsafe !== "function") {
        return { valid: false, builtIn: false, retired: false, roleRow: null, unavailable: false };
    }
    try {
        const rows = await withTimeout(
            Promise.resolve().then(() => client.$queryRawUnsafe(
                `SELECT "key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change"
                 FROM "access_role" WHERE "key" = $1`,
                role
            )),
            queryTimeoutMs
        );
        const roleRow = Array.isArray(rows) ? rows[0] ?? null : null;
        return { valid: Boolean(roleRow), builtIn: false, retired: false, roleRow, unavailable: false };
    } catch {
        return { valid: false, builtIn: false, retired: false, roleRow: null, unavailable: true };
    }
}

// Built-in labels used when custom roles are listed alongside built-in roles for user management pickers.
const BUILTIN_ROLE_LABELS = Object.freeze({
    [ROLES.OWNER]: "Owner",
    [ROLES.ADMIN]: "Admin",
    [ROLES.TEAM_LEAD]: "Team Lead",
    [ROLES.ANALYST]: "Analyst",
    [ROLES.REGISTRATION_DESK]: "Registration Desk",
    [ROLES.JOB_HANDLER]: "Job Handler",
});

// Lists role summaries { key, label, isSystem } for user pickers (built-ins first, then custom roles by key).
export async function listRoleSummaries(db, { queryTimeoutMs = QUERY_TIMEOUT_MS } = {}) {
    const builtIns = ALL_ROLES.map((key) => ({ key, label: BUILTIN_ROLE_LABELS[key] ?? key, isSystem: true }));
    let client;
    try {
        client = await resolveDb(db);
    } catch {
        return builtIns;
    }
    if (typeof client?.$queryRawUnsafe !== "function") return builtIns;
    try {
        const rows = await withTimeout(
            Promise.resolve().then(() => client.$queryRawUnsafe(`SELECT "key", "label" FROM "access_role" WHERE "is_system" = false ORDER BY "key"`)),
            queryTimeoutMs
        );
        const custom = (Array.isArray(rows) ? rows : [])
            .filter((row) => typeof row?.key === "string" && row.key && !ALL_ROLES.includes(row.key) && !RETIRED.has(row.key))
            .map((row) => ({ key: row.key, label: typeof row.label === "string" && row.label ? row.label : row.key, isSystem: false }));
        return [...builtIns, ...custom];
    } catch {
        return builtIns;
    }
}

// Lists valid role keys for validation messages (built-ins first, then custom roles by key).
export async function listValidRoles(db, { queryTimeoutMs = QUERY_TIMEOUT_MS } = {}) {
    let client;
    try {
        client = await resolveDb(db);
    } catch {
        return [...ALL_ROLES];
    }
    if (typeof client?.$queryRawUnsafe !== "function") return [...ALL_ROLES];
    try {
        const rows = await withTimeout(
            Promise.resolve().then(() => client.$queryRawUnsafe(`SELECT "key" FROM "access_role" WHERE "is_system" = false ORDER BY "key"`)),
            queryTimeoutMs
        );
        const custom = (Array.isArray(rows) ? rows : [])
            .map((row) => row?.key)
            .filter((key) => typeof key === "string" && key && !ALL_ROLES.includes(key) && !RETIRED.has(key));
        return [...ALL_ROLES, ...custom];
    } catch {
        return [...ALL_ROLES];
    }
}

// Whether `actorRole` may manage an account currently holding `targetRole`:
//   OWNER account               nobody (owner_locked)
//   OWNER actor                 every other account (retired or unknown too)
//   built-in / retired target   canManageAccount hierarchy
//   custom role in access_role  any user manager (custom roles sit below ADMIN)
//   unknown stale target        OWNER only (owner_required)
export async function canManageTargetRole(db, actorRole, targetRole, { queryTimeoutMs = QUERY_TIMEOUT_MS } = {}) {
    if (targetRole === ROLES.OWNER) return { allowed: false, reason: "owner_locked", unavailable: false };
    if (actorRole === ROLES.OWNER) return { allowed: true, reason: null, unavailable: false };
    if (ALL_ROLES.includes(targetRole) || RETIRED.has(targetRole)) {
        return canManageAccount(actorRole, targetRole)
            ? { allowed: true, reason: null, unavailable: false }
            : { allowed: false, reason: "owner_required", unavailable: false };
    }
    const check = await validateRole(db, targetRole, { queryTimeoutMs });
    if (check.unavailable) return { allowed: false, reason: "unavailable", unavailable: true };
    if (check.valid && !check.roleRow?.is_protected && check.roleRow?.key !== ROLES.ADMIN && USER_MANAGER_ROLES.includes(actorRole)) {
        return { allowed: true, reason: null, unavailable: false };
    }
    return { allowed: false, reason: "owner_required", unavailable: false };
}

// Checks that every permission granted to `targetRole` is within `actor`'s grant ceiling.
// Built-in roles in baseline or unseeded environments pass without DB permission rows.
export async function checkRoleGrantCeiling(db, actor, targetRole, { builtIn = ALL_ROLES.includes(targetRole), queryTimeoutMs = QUERY_TIMEOUT_MS } = {}) {
    let client;
    try {
        client = await resolveDb(db);
    } catch {
        return builtIn ? { allowed: true } : { allowed: false, unavailable: true };
    }
    if (typeof client?.$queryRawUnsafe !== "function") return { allowed: true };

    const query = (sql, ...params) => withTimeout(Promise.resolve().then(() => client.$queryRawUnsafe(sql, ...params)), queryTimeoutMs);

    let version = null;
    try {
        const versionRows = await query(`SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint`, ACCESS_SETTINGS_ROW_ID);
        version = Array.isArray(versionRows) && versionRows.length === 1 ? parseSettingsVersion(versionRows[0]?.version) : null;
    } catch (error) {
        if (builtIn && isMissingTableError(error)) return { allowed: true };
        return { allowed: false, unavailable: true };
    }

    if (builtIn && (version === null || version === ACCESS_SETTINGS_BASELINE_VERSION)) {
        return { allowed: true };
    }

    let targetGranted;
    try {
        const rows = await query(`SELECT "permission_key" FROM "access_role_permission" WHERE "role_key" = $1 AND "granted" = true`, targetRole);
        targetGranted = (Array.isArray(rows) ? rows : []).map((row) => row.permission_key).filter((key) => typeof key === "string");
    } catch {
        return { allowed: false, unavailable: true };
    }
    if (!targetGranted.length) return { allowed: true };

    const targetKeys = targetRole === ROLES.ADMIN && actor.role === ROLES.OWNER
        ? targetGranted.filter((key) => key !== "access.manage" && key !== "users.manage")
        : targetGranted;
    if (!targetKeys.length) return { allowed: true };

    let actorHeld;
    if (actor.role === ROLES.OWNER) {
        actorHeld = new Set(PERMISSION_KEYS);
    } else {
        const actorId = actor.adminId ?? actor.admin_id;
        if (version === null || !actorId) return { allowed: false, unavailable: true };
        try {
            const [actorRoleRows, actorOverrides] = await Promise.all([
                query(
                    `SELECT r."candidate_scope", r."allocation_target", r."unallocates_on_role_change", p."permission_key", p."granted"
                     FROM "access_role" r LEFT JOIN "access_role_permission" p ON p."role_key" = r."key"
                     WHERE r."key" = $1`,
                    actor.role
                ),
                query(`SELECT "permission_key", "effect" FROM "user_permission_override" WHERE "user_id" = $1`, actorId),
            ]);
            const state = version === ACCESS_SETTINGS_BASELINE_VERSION ? ACCESS_STATE.BASELINE : ACCESS_STATE.CHANGED;
            actorHeld = effectiveFromRows(actor.role, state, parseRoleRows(actorRoleRows), actorOverrides).permissions;
        } catch {
            return { allowed: false, unavailable: true };
        }
    }

    const refusedKeys = targetKeys.filter((key) => !canGrant(actorHeld, key));
    return refusedKeys.length ? { allowed: false, refusedKeys, unavailable: false } : { allowed: true };
}

const BASELINE_ALLOCATION_TARGETS = Object.freeze(
    BASELINE_ROLES.filter((role) => BASELINE_ROLE_ATTRIBUTES[role]?.allocationTarget)
);

// Phase 8 step 3: roles that can be allocated candidates (allocation_target = true).
// Built-in values come from the baseline (ANALYST and TEAM_LEAD); custom roles come from access_role.
export async function resolveAllocationTargetRoles(db, { queryTimeoutMs = QUERY_TIMEOUT_MS } = {}) {
    let client;
    try {
        client = await resolveDb(db);
    } catch {
        return [...BASELINE_ALLOCATION_TARGETS];
    }
    if (typeof client?.$queryRawUnsafe !== "function") return [...BASELINE_ALLOCATION_TARGETS];
    try {
        const rows = await withTimeout(
            Promise.resolve().then(() => client.$queryRawUnsafe(
                `SELECT "key" FROM "access_role" WHERE "is_system" = false AND "allocation_target" = true ORDER BY "key"`
            )),
            queryTimeoutMs
        );
        const custom = (Array.isArray(rows) ? rows : [])
            .map((row) => row?.key)
            .filter((key) => typeof key === "string" && key && !ALL_ROLES.includes(key) && !RETIRED.has(key));
        return [...BASELINE_ALLOCATION_TARGETS, ...custom];
    } catch (error) {
        if (isMissingTableError(error)) return [...BASELINE_ALLOCATION_TARGETS];
        throw error;
    }
}

// Phase 8 step 3: whether changing to `newRole` unallocates candidates (unallocates_on_role_change).
// Built-in roles reproduce today exactly (REGISTRATION_DESK and JOB_HANDLER only); custom roles read access_role.
export async function resolveUnallocatesOnRoleChange(tx, newRole, { queryTimeoutMs = QUERY_TIMEOUT_MS } = {}) {
    if (typeof newRole !== "string" || !newRole || RETIRED.has(newRole)) return false;
    if (ALL_ROLES.includes(newRole)) return BASELINE_UNALLOCATING_ROLES.includes(newRole);
    const check = await validateRole(tx, newRole, { queryTimeoutMs });
    if (check.unavailable) throw new Error("Access temporarily unavailable");
    return check.roleRow?.unallocates_on_role_change === true;
}

