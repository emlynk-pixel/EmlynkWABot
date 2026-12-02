// Phase 6b (access-notification-audit.md 4.1, 7.1-7.4, 11g, 11o): the access-management logic behind the admin
// API (routes/accessManagement.js): read the configuration, edit a role's permissions, set or clear a user's
// overrides, reset a user's overrides; Phase 9: read and change the recipient roles of a notification type (the
// section at the end of this file). No UI. Every write goes through withAccessConfigWrite (one transaction:
// version row locked, a revision of the before-state, the change, version + 1, one audit_logs row by the actor).
//
// Rules (7.1, the table in 4.1), in this order (the route checks 1-4, this module 5):
//   1 the route tier (requireRole ADMINS_ONLY: OWNER or ADMIN)            403 { message: "Insufficient permissions" }
//   2 the write flag (runtime.writesState)                                409 ACCESS_WRITES_DISABLED / _NOT_ENFORCED
//   3 the body                                                            400 INVALID_BODY, DUPLICATE_KEY,
//                                                                             UNKNOWN_PERMISSION, KEY_NOT_GRANTABLE
//   4 nobody edits their own access (own user, or the role they hold)     400 SELF_CHANGE
//   5 inside the transaction, after the version row is locked:
//     write flag again; expectedVersion stale                             409 VERSION_CONFLICT
//     the actor, the target and every OWNER row locked FOR UPDATE in admin_id order (version row first, then
//     user rows: the same order as the restore, so two writers never deadlock)
//     actor no longer ACTIVE OWNER/ADMIN                                  403 { message: "Insufficient permissions" }
//     target missing                                                      404 USER_NOT_FOUND / ROLE_NOT_FOUND
//     target is the OWNER (role or user)                                  403 OWNER_LOCKED
//     an ADMIN editing an ADMIN user or the ADMIN role                    403 OWNER_REQUIRED (requireRole.js canManageAccount)
//     target user on a retired or unknown role                            409 TARGET_ROLE_NOT_SUPPORTED
//     no ACTIVE OWNER                                                     409 NO_ACTIVE_OWNER
//     grant ceiling (canGrant on every key named; reset: every override)  403 GRANT_CEILING { keys: refused only }
//     a GRANT of a key outside the code baseline of the role concerned    409 GRANT_NOT_EFFECTIVE { keys }
//       (constraint A: the gate is stacked with requireRole until Phase 8, so such a grant has no effect;
//       decided in ONE place, grantTakesEffect below; a custom role has an empty baseline, so every GRANT
//       to it is refused until that function is lifted)
// Phase 8: a role target may be a custom role (access_role row, is_system false), editable by an OWNER or
// an ADMIN; the role lifecycle (create, rename, attributes, delete) is in accessRoles.js.
//   The hierarchy is checked before the ceiling, so an error never reveals a target's permissions.
//   The ceiling uses the ACTOR's effective permissions read inside the transaction (no cache, no last-good
//   copy); a failed read is 503 ACCESS_UNAVAILABLE. access.manage and users.manage are never grantable.
// Override writes and resets also delete override rows of user ids with no `user` row (counted in the audit).
// Nothing changed: the writer rolls everything back and the answer is { changed: false }.

import { withAccessConfigWrite, AccessConfigWriteError } from "./accessConfigWriter.js";
import { COVERAGE, PERMISSIONS, PERMISSION_KEYS, canGrant, isPermissionKey } from "./permissionCatalog.js";
import { baselinePermissions } from "./permissionBaseline.js";
import { ACCESS_STATE, effectiveFromRows, parseRoleRows, parseSettingsVersion } from "./permissionResolver.js";
import { ACCESS_SETTINGS_BASELINE_VERSION, ACCESS_SETTINGS_ROW_ID } from "./accessBaselineSeed.js";
import { NOTIFICATION_TYPES, notificationTypeOf, sortRoles } from "./notificationCatalog.js";
import { NOTIFICATION_RULES_SQL, parseRuleRows, rolesOfConfigured } from "./notificationRecipientRules.js";
import { ALL_ROLES, ROLES, RETIRED_ROLES, canManageAccount } from "../middleware/requireRole.js";

export const MAX_REASON_LENGTH = 500;
export const MAX_CHANGES = 200;
const MAX_KEY_LENGTH = 100;
const ACTIVE = "ACTIVE";
const RETIRED = new Set(Object.values(RETIRED_ROLES));

export const WRITE_KIND = Object.freeze({ ROLE_PERMISSIONS: "ROLE_PERMISSIONS", USER_OVERRIDES: "USER_OVERRIDES", USER_RESET: "USER_RESET", NOTIFICATION_RECIPIENTS: "NOTIFICATION_RECIPIENTS" });

export class AccessManagementError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.name = "AccessManagementError";
        this.status = status;
        this.code = code;
        this.extra = extra;
    }

    // The response body. The tier refusal keeps requireRole's exact body (no code).
    get body() {
        if (this.code === "FORBIDDEN") return { message: this.message };
        if (this.code === "ACCESS_UNAVAILABLE") return { message: this.message, code: this.code };
        return { message: this.message, code: this.code, ...this.extra };
    }
}

export const fail = (status, code, message, extra) => new AccessManagementError(status, code, message, extra);
export const forbidden = () => fail(403, "FORBIDDEN", "Insufficient permissions");
export const unavailable = () => fail(503, "ACCESS_UNAVAILABLE", "Access temporarily unavailable. Please retry.");
export const selfChange = () => fail(400, "SELF_CHANGE", "You cannot change your own access.");
export const ownerLocked = () => fail(403, "OWNER_LOCKED", "The Owner's access can't be changed.");
export const ownerRequired = () => fail(403, "OWNER_REQUIRED", "Only an Owner can change an Admin's access or the Admin role.");
export const versionConflict = (settingsVersion) => fail(409, "VERSION_CONFLICT", "The access settings were changed meanwhile. Reload and try again.", { settingsVersion });
export const noActiveOwner = () => fail(409, "NO_ACTIVE_OWNER", "There is no active Owner; access can't be changed.");

// Constraint A (11g), the ONE place that decides whether a GRANT of `key` to `roleKey` (a role pair, or a
// user override on a user of that role) can take effect while the permission gate is stacked beside
// requireRole: only keys inside the role's code baseline. A custom role has an empty baseline, so every
// GRANT to it (at create or later) is refused with GRANT_NOT_EFFECTIVE. Lifting constraint A (Phase 8
// steps 4/5) is a change to this function only.
export const grantTakesEffect = (roleKey, key) => baselinePermissions(roleKey).has(key);
export const notEffective = (keys) => fail(409, "GRANT_NOT_EFFECTIVE", "This grant would have no effect yet: the role's existing access does not include it.", { keys });

// ---------------------------------------------------------------- bodies (pure)

export const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function shapeErrors(body, allowed) {
    const errors = [];
    if (!isPlainObject(body)) return [{ field: "body", message: "must be a JSON object" }];
    for (const key of Object.keys(body)) if (!allowed.includes(key)) errors.push({ field: key, message: "is not allowed" });
    if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0) errors.push({ field: "expectedVersion", message: "must be the settings version you read (a whole number)" });
    if (body.reason !== undefined && body.reason !== null && (typeof body.reason !== "string" || body.reason.length > MAX_REASON_LENGTH)) {
        errors.push({ field: "reason", message: `must be text of at most ${MAX_REASON_LENGTH} characters` });
    }
    return errors;
}

export const invalidBody = (errors) => fail(400, "INVALID_BODY", "Please check the request.", { errors });

// changes: [{ key, <valueField> }]; valueOk(value) says whether the value is valid.
function parseChanges(body, { valueField, valueOk, valueMessage }) {
    const errors = shapeErrors(body, ["expectedVersion", "changes", "reason"]);
    if (isPlainObject(body)) {
        if (!Array.isArray(body.changes) || body.changes.length === 0 || body.changes.length > MAX_CHANGES) {
            errors.push({ field: "changes", message: `must be a list of 1 to ${MAX_CHANGES} changes` });
        } else {
            body.changes.forEach((change, i) => {
                if (!isPlainObject(change)) return errors.push({ field: `changes[${i}]`, message: "must be an object" });
                for (const key of Object.keys(change)) if (key !== "key" && key !== valueField) errors.push({ field: `changes[${i}].${key}`, message: "is not allowed" });
                if (typeof change.key !== "string" || !change.key || change.key.length > MAX_KEY_LENGTH) errors.push({ field: `changes[${i}].key`, message: "must be a permission key" });
                if (!Object.hasOwn(change, valueField) || !valueOk(change[valueField])) errors.push({ field: `changes[${i}].${valueField}`, message: valueMessage });
                return undefined;
            });
        }
    }
    if (errors.length) throw invalidBody(errors);

    const changes = body.changes.map((change) => ({ key: change.key, value: change[valueField] }));
    const seen = new Set();
    const duplicates = [];
    for (const { key } of changes) {
        if (seen.has(key) && !duplicates.includes(key)) duplicates.push(key);
        seen.add(key);
    }
    if (duplicates.length) throw fail(400, "DUPLICATE_KEY", "A permission appears more than once.", { keys: duplicates });
    const unknown = changes.filter(({ key }) => !isPermissionKey(key)).map(({ key }) => key);
    if (unknown.length) throw fail(400, "UNKNOWN_PERMISSION", "Unknown permission.", { keys: unknown });
    const fixed = changes.filter(({ key }) => !PERMISSIONS[key].grantable).map(({ key }) => key);
    if (fixed.length) throw fail(400, "KEY_NOT_GRANTABLE", "This permission can't be granted or removed.", { keys: fixed });
    return { expectedVersion: body.expectedVersion, changes, reason: typeof body.reason === "string" ? body.reason : null };
}

// PATCH /settings/access/roles/:roleKey/permissions { expectedVersion, changes: [{ key, granted }], reason? }
export function parseRoleChangesBody(body) {
    const parsed = parseChanges(body, { valueField: "granted", valueOk: (value) => typeof value === "boolean", valueMessage: "must be true or false" });
    return { ...parsed, changes: parsed.changes.map(({ key, value }) => ({ key, granted: value })) };
}

// PATCH /settings/access/users/:userId/overrides { expectedVersion, changes: [{ key, effect: GRANT | REVOKE | null }], reason? }
export function parseOverrideChangesBody(body) {
    const parsed = parseChanges(body, { valueField: "effect", valueOk: (value) => value === "GRANT" || value === "REVOKE" || value === null, valueMessage: 'must be "GRANT", "REVOKE" or null' });
    return { ...parsed, changes: parsed.changes.map(({ key, value }) => ({ key, effect: value })) };
}

// POST /settings/access/users/:userId/overrides/reset { expectedVersion, reason? }
export function parseResetBody(body) {
    const errors = shapeErrors(body, ["expectedVersion", "reason"]);
    if (errors.length) throw invalidBody(errors);
    return { expectedVersion: body.expectedVersion, reason: typeof body.reason === "string" ? body.reason : null };
}

// ---------------------------------------------------------------- reads

const placeholders = (values, offset = 0) => values.map((_, i) => `$${i + offset + 1}`).join(", ");

export async function readVersion(tx) {
    const rows = await tx.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint`, ACCESS_SETTINGS_ROW_ID);
    const version = rows.length === 1 ? parseSettingsVersion(rows[0].version) : null;
    if (version === null) throw unavailable();
    return version;
}

const stateOf = (version) => (version === ACCESS_SETTINGS_BASELINE_VERSION ? ACCESS_STATE.BASELINE : ACCESS_STATE.CHANGED);

const readRoleRows = (tx, role) => tx.$queryRawUnsafe(
    `SELECT r."candidate_scope", r."allocation_target", r."unallocates_on_role_change", p."permission_key", p."granted"
     FROM "access_role" r LEFT JOIN "access_role_permission" p ON p."role_key" = r."key"
     WHERE r."key" = $1`,
    role
);
const readOverrideRows = (tx, userId) => tx.$queryRawUnsafe(`SELECT "permission_key", "effect", "set_by", "set_at" FROM "user_permission_override" WHERE "user_id" = $1 ORDER BY "permission_key"`, userId);

// A user's effective permissions, from the rows as they are in `tx` (no cache, no last-good copy).
export async function effectiveIn(tx, { adminId, role }, version) {
    if (role === ROLES.OWNER) return new Set(PERMISSION_KEYS);
    if (typeof role !== "string" || !role || RETIRED.has(role)) return new Set();
    const roleRows = await readRoleRows(tx, role);
    const overrides = await readOverrideRows(tx, adminId);
    return effectiveFromRows(role, stateOf(version), parseRoleRows(roleRows), overrides).permissions;
}

// Reads in one READ ONLY snapshot; any failure is 503 ACCESS_UNAVAILABLE (never a partial answer).
async function readSnapshot(db, read) {
    try {
        return await db.$transaction(async (tx) => {
            await tx.$executeRawUnsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
            return read(tx);
        });
    } catch (error) {
        if (error instanceof AccessManagementError) throw error;
        throw unavailable();
    }
}

// GET /settings/access: the catalog, the coverage, every role with its flags and stored pairs, the version.
export async function getAccessOverview(db) {
    return readSnapshot(db, async (tx) => {
        const settingsVersion = await readVersion(tx);
        const roles = await tx.$queryRawUnsafe(`SELECT "key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change" FROM "access_role" ORDER BY "key"`);
        const pairs = await tx.$queryRawUnsafe(`SELECT "role_key", "permission_key", "granted" FROM "access_role_permission" ORDER BY "role_key", "permission_key"`);
        // Phase 8: how many users hold each role (any status), for the Roles view and the delete dialog.
        const counts = new Map((await tx.$queryRawUnsafe(`SELECT "role", count(*)::int AS "n" FROM "user" GROUP BY "role"`)).map((row) => [row.role, Number(row.n)]));
        return {
            catalog: PERMISSION_KEYS.map((key) => ({ key, module: PERMISSIONS[key].module, label: PERMISSIONS[key].label, grantable: PERMISSIONS[key].grantable })),
            coverage: COVERAGE,
            roles: roles.map((row) => ({
                key: row.key,
                label: row.label,
                isSystem: row.is_system,
                isProtected: row.is_protected,
                candidateScope: row.candidate_scope,
                allocationTarget: row.allocation_target,
                unallocatesOnRoleChange: row.unallocates_on_role_change,
                pairs: pairs.filter((pair) => pair.role_key === row.key && isPermissionKey(pair.permission_key)).map((pair) => ({ key: pair.permission_key, granted: pair.granted })),
                // The role's code baseline (catalog order): a GRANT outside it is refused as GRANT_NOT_EFFECTIVE
                // (constraint A), so the admin UI can disable such grants instead of offering them.
                baseline: PERMISSION_KEYS.filter((key) => grantTakesEffect(row.key, key)),
                userCount: counts.get(row.key) ?? 0,
            })),
            settingsVersion,
        };
    });
}

// GET /settings/access/users/:userId: the user's role and status, overrides, effective keys and the version.
export async function getUserAccess(db, userId) {
    return readSnapshot(db, async (tx) => {
        const settingsVersion = await readVersion(tx);
        const [user] = await tx.$queryRawUnsafe(`SELECT "admin_id", "role", "status" FROM "user" WHERE "admin_id" = $1`, userId);
        if (!user) throw fail(404, "USER_NOT_FOUND", "User not found");
        const overrides = await readOverrideRows(tx, userId);
        const effective = await effectiveIn(tx, { adminId: user.admin_id, role: user.role }, settingsVersion);
        return {
            userId: user.admin_id,
            role: user.role,
            status: user.status,
            overrides: overrides.map((row) => ({ key: row.permission_key, effect: row.effect, setBy: row.set_by, setAt: row.set_at })),
            effective: PERMISSION_KEYS.filter((key) => effective.has(key)),
            settingsVersion,
        };
    });
}

// ---------------------------------------------------------------- writes

// The actor, the target user (if any) and every OWNER row, locked in admin_id order.
export async function lockUsers(tx, ids) {
    const unique = [...new Set(ids.filter(Boolean))];
    return tx.$queryRawUnsafe(
        `SELECT "admin_id", "role", "status" FROM "user" WHERE "admin_id" IN (${placeholders(unique)}) OR "role" = 'OWNER' ORDER BY "admin_id" FOR UPDATE`,
        ...unique
    );
}

// The shared transaction: steps 5a-5h of the header, then apply(tx, context) -> { changes, orphansRemoved }.
// target: { kind: "ROLE", roleKey } | { kind: "USER", userId }.
async function runWrite(db, { actor, kind, target, values, assertWritable, ceilingKeys, grantKeys, apply }) {
    let outcome;
    try {
        outcome = await withAccessConfigWrite(db, { actorId: actor.adminId, reason: values.reason, kind }, async (tx, { versionBefore }) => {
            assertWritable();
            if (versionBefore !== values.expectedVersion) throw versionConflict(versionBefore);

            const rows = await lockUsers(tx, [actor.adminId, target.kind === "USER" ? target.userId : null]);
            const current = rows.find((row) => row.admin_id === actor.adminId);
            if (current?.status !== ACTIVE || (current.role !== ROLES.OWNER && current.role !== ROLES.ADMIN)) throw forbidden();

            let baseRole;
            let targetUser = null;
            if (target.kind === "ROLE") {
                // A built-in or (Phase 8) a custom role; a retired role never has a row.
                const [roleRow] = RETIRED.has(target.roleKey) ? [] : await tx.$queryRawUnsafe(`SELECT "key" FROM "access_role" WHERE "key" = $1`, target.roleKey);
                if (!roleRow) throw fail(404, "ROLE_NOT_FOUND", "Role not found");
                if (target.roleKey === ROLES.OWNER) throw ownerLocked();
                if (target.roleKey === current.role) throw selfChange();
                if (target.roleKey === ROLES.ADMIN && current.role !== ROLES.OWNER) throw ownerRequired();
                baseRole = target.roleKey;
            } else {
                targetUser = rows.find((row) => row.admin_id === target.userId) ?? null;
                if (!targetUser) throw fail(404, "USER_NOT_FOUND", "User not found");
                if (targetUser.admin_id === current.admin_id) throw selfChange();
                if (targetUser.role === ROLES.OWNER) throw ownerLocked();
                const [roleRow] = targetUser.role === ROLES.OWNER || RETIRED.has(targetUser.role)
                    ? []
                    : await tx.$queryRawUnsafe(`SELECT "key", "is_system", "is_protected" FROM "access_role" WHERE "key" = $1`, targetUser.role);
                const isCustomRole = Boolean(roleRow) && !ALL_ROLES.includes(roleRow.key) && !roleRow.is_protected;
                if (!isCustomRole && !canManageAccount(current.role, targetUser.role)) throw ownerRequired();
                if (!roleRow) throw fail(409, "TARGET_ROLE_NOT_SUPPORTED", "This user's role can't be given overrides.");
                baseRole = targetUser.role;
            }

            if (!rows.some((row) => row.role === ROLES.OWNER && row.status === ACTIVE)) throw noActiveOwner();

            let held;
            try {
                held = await effectiveIn(tx, { adminId: current.admin_id, role: current.role }, versionBefore);
            } catch {
                throw unavailable();
            }
            const keys = await ceilingKeys(tx);
            const refused = keys.filter((key) => !canGrant(held, key));
            if (refused.length) throw fail(403, "GRANT_CEILING", "You can only change permissions you hold.", { keys: refused });

            const ineffective = grantKeys.filter((key) => !grantTakesEffect(baseRole, key));
            if (ineffective.length) throw notEffective(ineffective);

            const applied = await apply(tx, { actor: current });
            const orphansRemoved = target.kind === "USER" ? await removeOrphanOverrides(tx) : 0;
            const auditTarget = target.kind === "ROLE" ? { kind: "ROLE", roleKey: target.roleKey } : { kind: "USER", userId: target.userId };
            return { changes: applied, orphansRemoved, audit: { target: auditTarget, changes: applied, orphansRemoved } };
        });
    } catch (error) {
        if (error instanceof AccessConfigWriteError && error.code === "VERSION_ROW_MISSING") throw unavailable();
        throw error;
    }
    return {
        changed: outcome.changed,
        settingsVersion: outcome.versionAfter,
        ...(outcome.changed ? { changes: outcome.result.changes, orphansRemoved: outcome.result.orphansRemoved } : {}),
    };
}

// Override rows whose user_id has no `user` row (left behind by a deleted user). Returns how many.
export async function removeOrphanOverrides(tx) {
    const removed = await tx.$executeRawUnsafe(`DELETE FROM "user_permission_override" o WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u."admin_id" = o."user_id")`);
    return Number(removed) || 0;
}

// actor: req.user ({ adminId, role }). assertWritable(): throws the write-flag refusal (checked again inside).
export async function updateRolePermissions(db, { actor, roleKey, values, assertWritable }) {
    return runWrite(db, {
        actor,
        kind: WRITE_KIND.ROLE_PERMISSIONS,
        target: { kind: "ROLE", roleKey },
        values,
        assertWritable,
        ceilingKeys: async () => values.changes.map(({ key }) => key),
        grantKeys: values.changes.filter(({ granted }) => granted).map(({ key }) => key),
        apply: async (tx) => {
            const keys = values.changes.map(({ key }) => key);
            const existing = await tx.$queryRawUnsafe(`SELECT "permission_key", "granted" FROM "access_role_permission" WHERE "role_key" = $1 AND "permission_key" IN (${placeholders(keys, 1)})`, roleKey, ...keys);
            const before = new Map(existing.map((row) => [row.permission_key, row.granted]));
            const changes = [];
            for (const { key, granted } of values.changes) {
                const was = before.has(key) ? before.get(key) : null;
                if (was === granted) continue;
                await tx.$executeRawUnsafe(
                    `INSERT INTO "access_role_permission" ("role_key", "permission_key", "granted") VALUES ($1, $2, $3::boolean)
                     ON CONFLICT ("role_key", "permission_key") DO UPDATE SET "granted" = EXCLUDED."granted", "updated_at" = CURRENT_TIMESTAMP`,
                    roleKey, key, granted
                );
                changes.push({ key, before: was, after: granted });
            }
            return changes;
        },
    });
}

export async function updateUserOverrides(db, { actor, userId, values, assertWritable }) {
    return runWrite(db, {
        actor,
        kind: WRITE_KIND.USER_OVERRIDES,
        target: { kind: "USER", userId },
        values,
        assertWritable,
        ceilingKeys: async () => values.changes.map(({ key }) => key),
        grantKeys: values.changes.filter(({ effect }) => effect === "GRANT").map(({ key }) => key),
        apply: async (tx, { actor: current }) => {
            const before = new Map((await readOverrideRows(tx, userId)).map((row) => [row.permission_key, row.effect]));
            const changes = [];
            for (const { key, effect } of values.changes) {
                const was = before.get(key) ?? null;
                if (was === effect) continue;
                if (effect === null) {
                    await tx.$executeRawUnsafe(`DELETE FROM "user_permission_override" WHERE "user_id" = $1 AND "permission_key" = $2`, userId, key);
                } else {
                    await tx.$executeRawUnsafe(
                        `INSERT INTO "user_permission_override" ("user_id", "permission_key", "effect", "set_by") VALUES ($1, $2, $3, $4)
                         ON CONFLICT ("user_id", "permission_key") DO UPDATE SET "effect" = EXCLUDED."effect", "set_by" = EXCLUDED."set_by", "set_at" = CURRENT_TIMESTAMP`,
                        userId, key, effect, current.admin_id
                    );
                }
                changes.push({ key, before: was, after: effect });
            }
            return changes;
        },
    });
}

export async function resetUserOverrides(db, { actor, userId, values, assertWritable }) {
    return runWrite(db, {
        actor,
        kind: WRITE_KIND.USER_RESET,
        target: { kind: "USER", userId },
        values,
        assertWritable,
        // Every override the reset removes; rows on a non-grantable or unknown key have no effect (the resolver
        // ignores them) and are removed without a ceiling check.
        ceilingKeys: async (tx) => (await readOverrideRows(tx, userId)).map((row) => row.permission_key).filter((key) => isPermissionKey(key) && PERMISSIONS[key].grantable),
        grantKeys: [],
        apply: async (tx) => {
            const rows = await readOverrideRows(tx, userId);
            await tx.$executeRawUnsafe(`DELETE FROM "user_permission_override" WHERE "user_id" = $1`, userId);
            return rows.map((row) => ({ key: row.permission_key, before: row.effect, after: null }));
        },
    });
}

// ---------------------------------------------------------------- notification recipients (Phase 9)
//
//   GET   /settings/access/notifications                       every type: label, kind, controllable, mandatory,
//                                                               baseline and current recipient roles; roles; version
//   PATCH /settings/access/notifications/:typeKey/recipients   { expectedVersion, roles: [roleKey, ...], reason? }
//
// The PATCH replaces the recipient roles of one controllable type (notificationCatalog.js). Rules, in this order:
//   1 the route tier (OWNER or ADMIN)                                        403 { message: "Insufficient permissions" }
//   2 the write flag                                                         409 ACCESS_WRITES_DISABLED / _NOT_ENFORCED
//   3 the body                                                               400 INVALID_BODY, DUPLICATE_ROLE
//     the type: unknown                                                      404 NOTIFICATION_TYPE_NOT_FOUND
//               fixed (PERSONAL types; F1 / F2, Owner-only alerts)           409 NOTIFICATION_TYPE_FIXED
//   4 inside the transaction, after the version row is locked:
//     write flag again; expectedVersion stale                                409 VERSION_CONFLICT
//     the actor and every OWNER row locked FOR UPDATE (admin_id order)
//     actor no longer ACTIVE OWNER/ADMIN                                     403 { message: "Insufficient permissions" }
//     a role that is not an existing role (access_role)                      400 UNKNOWN_ROLE { roles }
//     only roles whose membership changes are checked (4.1):
//       OWNER (the Owner role is read-only: Owners' notifications never move) 403 OWNER_LOCKED
//       the actor's own role (nobody edits their own access; no opt-out)     400 SELF_CHANGE
//       ADMIN, by anyone but an OWNER                                         403 OWNER_REQUIRED
//     a mandatory type losing a baseline role (3a)                           409 MANDATORY_RECIPIENT { roles }
//     no ACTIVE OWNER                                                        409 NO_ACTIVE_OWNER
// The write is the type's setting row (enabled, mandatory, updated_by) and its complete ROLE / INCLUDE rules; the
// same roles as now change nothing ({ changed: false }, nothing written). Version + 1, revision and audit row
// (ACCESS_CONFIG_NOTIFICATION_RECIPIENTS) come from withAccessConfigWrite, in the same transaction.

const MAX_ROLES = 50;
const MAX_ROLE_LENGTH = 100;

// The roles a type is sent to now: its stored rules when configured, else its code baseline.
const currentRolesOf = (entry, rules) => {
    const rule = entry.controllable ? rules.get(entry.typeCode) : null;
    return sortRoles(rule ? rolesOfConfigured(entry, rule) : entry.baselineRoles);
};

export async function getNotificationSettings(db) {
    return readSnapshot(db, async (tx) => {
        const settingsVersion = await readVersion(tx);
        const roles = await tx.$queryRawUnsafe(`SELECT "key", "label" FROM "access_role" ORDER BY "key"`);
        const rules = parseRuleRows(await tx.$queryRawUnsafe(NOTIFICATION_RULES_SQL));
        const labels = new Map(roles.map((row) => [row.key, row.label]));
        return {
            types: NOTIFICATION_TYPES.map((entry) => ({
                typeCode: entry.typeCode,
                code: entry.code,
                module: entry.module,
                label: entry.label,
                audience: entry.audience,
                recipientKind: entry.kind,
                controllable: entry.controllable,
                mandatory: entry.mandatory,
                configured: entry.controllable && rules.has(entry.typeCode),
                baselineRoles: sortRoles(entry.baselineRoles),
                currentRoles: currentRolesOf(entry, rules),
            })),
            roles: sortRoles([...labels.keys()]).map((key) => ({ key, label: labels.get(key) })),
            settingsVersion,
        };
    });
}

// PATCH body -> { expectedVersion, roles, reason }.
export function parseNotificationRecipientsBody(body) {
    const errors = shapeErrors(body, ["expectedVersion", "roles", "reason"]);
    if (isPlainObject(body)) {
        if (!Array.isArray(body.roles) || body.roles.length > MAX_ROLES) {
            errors.push({ field: "roles", message: `must be a list of at most ${MAX_ROLES} roles` });
        } else {
            body.roles.forEach((role, i) => {
                if (typeof role !== "string" || !role || role.length > MAX_ROLE_LENGTH) errors.push({ field: `roles[${i}]`, message: "must be a role key" });
            });
        }
    }
    if (errors.length) throw invalidBody(errors);
    const seen = new Set();
    const duplicates = [];
    for (const role of body.roles) {
        if (seen.has(role) && !duplicates.includes(role)) duplicates.push(role);
        seen.add(role);
    }
    if (duplicates.length) throw fail(400, "DUPLICATE_ROLE", "A role appears more than once.", { roles: duplicates });
    return { expectedVersion: body.expectedVersion, roles: [...body.roles], reason: typeof body.reason === "string" ? body.reason : null };
}

// The catalog entry of a type whose recipients may be changed, else the refusal.
export function notificationTypeTarget(typeKey) {
    const entry = notificationTypeOf(typeKey);
    if (!entry) throw fail(404, "NOTIFICATION_TYPE_NOT_FOUND", "Notification type not found");
    if (!entry.controllable) throw fail(409, "NOTIFICATION_TYPE_FIXED", "The recipients of this notification are fixed and can't be changed.");
    return entry;
}

export async function updateNotificationRecipients(db, { actor, typeKey, values, assertWritable }) {
    const entry = notificationTypeTarget(typeKey);
    let outcome;
    try {
        outcome = await withAccessConfigWrite(db, { actorId: actor.adminId, reason: values.reason, kind: WRITE_KIND.NOTIFICATION_RECIPIENTS }, async (tx, { versionBefore }) => {
            assertWritable();
            if (versionBefore !== values.expectedVersion) throw fail(409, "VERSION_CONFLICT", "The access settings were changed meanwhile. Reload and try again.", { settingsVersion: versionBefore });

            const rows = await lockUsers(tx, [actor.adminId]);
            const current = rows.find((row) => row.admin_id === actor.adminId);
            if (current?.status !== ACTIVE || (current.role !== ROLES.OWNER && current.role !== ROLES.ADMIN)) throw forbidden();

            const known = new Set((await tx.$queryRawUnsafe(`SELECT "key" FROM "access_role"`)).map((row) => row.key));
            const unknown = values.roles.filter((role) => !known.has(role) || RETIRED.has(role));
            if (unknown.length) throw fail(400, "UNKNOWN_ROLE", "Unknown role.", { roles: unknown });

            const rules = parseRuleRows(await tx.$queryRawUnsafe(NOTIFICATION_RULES_SQL));
            const before = currentRolesOf(entry, rules);
            const after = sortRoles(values.roles);
            const added = after.filter((role) => !before.includes(role));
            const removed = before.filter((role) => !after.includes(role));
            const touched = [...added, ...removed];
            if (touched.includes(ROLES.OWNER)) throw fail(403, "OWNER_LOCKED", "The Owner's notifications can't be changed.");
            if (touched.includes(current.role)) throw selfChange();
            if (touched.includes(ROLES.ADMIN) && current.role !== ROLES.OWNER) throw fail(403, "OWNER_REQUIRED", "Only an Owner can change the Admin role's notifications.");
            if (entry.mandatory) {
                const lost = entry.baselineRoles.filter((role) => !after.includes(role));
                if (lost.length) throw fail(409, "MANDATORY_RECIPIENT", "This notification is mandatory: its standard recipients can't be removed.", { roles: lost });
            }
            if (!rows.some((row) => row.role === ROLES.OWNER && row.status === ACTIVE)) throw fail(409, "NO_ACTIVE_OWNER", "There is no active Owner; access can't be changed.");
            if (!touched.length) return { changes: null };

            await tx.$executeRawUnsafe(
                `INSERT INTO "notification_type_setting" ("type_code", "enabled", "mandatory", "updated_by") VALUES ($1, true, $2::boolean, $3)
                 ON CONFLICT ("type_code") DO UPDATE SET "enabled" = true, "mandatory" = EXCLUDED."mandatory", "updated_by" = EXCLUDED."updated_by", "updated_at" = CURRENT_TIMESTAMP`,
                entry.typeCode, entry.mandatory, current.admin_id
            );
            await tx.$executeRawUnsafe(`DELETE FROM "notification_recipient_rule" WHERE "type_code" = $1 AND "kind" = 'ROLE'`, entry.typeCode);
            for (const role of after) {
                await tx.$executeRawUnsafe(
                    `INSERT INTO "notification_recipient_rule" ("type_code", "kind", "subject", "effect", "created_by") VALUES ($1, 'ROLE', $2, 'INCLUDE', $3)`,
                    entry.typeCode, role, current.admin_id
                );
            }
            const changes = { typeCode: entry.typeCode, before, after, added, removed };
            return { changes, audit: { target: { kind: "NOTIFICATION_TYPE", typeCode: entry.typeCode }, ...changes } };
        });
    } catch (error) {
        if (error instanceof AccessConfigWriteError && error.code === "VERSION_ROW_MISSING") throw unavailable();
        throw error;
    }
    return {
        changed: outcome.changed,
        settingsVersion: outcome.versionAfter,
        ...(outcome.changed ? { changes: outcome.result.changes } : {}),
    };
}
