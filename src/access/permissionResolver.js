// Permission resolver (access-notification-audit.md sections 4.1 and 7.4). READ ONLY: it never writes.
//
//   effective(user) = role is OWNER ? every catalog key
//                   : (role pairs granted) ∪ user GRANT overrides − user REVOKE overrides
//
// Sources: access_settings_version (state), access_role + access_role_permission (role attributes and
// pairs), user_permission_override (per user). None for OWNER or a retired role.
// Phase 4f (D10), per resolve:
//   1 round trip   ONE statement reads the version (fresh, every time) and this user's overrides
//   + 1 on a miss  the role's attributes and pairs, from a cache keyed by (role, version) with a TTL of at
//                  most 60 s otherwise. An entry is used only when its version equals the version just read;
//                  an unreadable version never uses or fills the cache. The cache holds role rows only (never
//                  overrides, never a state). Failed loads are never cached.
//   fallback       if the combined statement fails or answers an unexpected shape, the Phase 3 path runs
//                  (version, role, overrides separately), so every failure is classified exactly as before.
//
// State (7.4), decided on EVERY resolve, never cached:
//   baseline      access_settings_version was read and equals ACCESS_SETTINGS_BASELINE_VERSION (0)
//   changed       it was read and differs
//   undetermined  it could not be read (error, timeout, missing row, unparseable value, missing table):
//                 handled exactly like changed
// Fallback per (role, permission) pair:
//   pair present                 use the row
//   pair missing, baseline       the code baseline for that pair (permissionBaseline.js)
//   pair missing, changed/undet. deny that one permission and log it (role + key only). The 7.4
//                                insert-only re-seed is NOT run by the application in Phase 3 (no
//                                database writes): `reseedMissingPairs` is an injectable hook for tests
//                                (accessBaselineSeed.js insertMissingRolePairs); when given, it runs and
//                                the pairs are read once more. Since Phase 6a that helper goes through the
//                                writer (accessConfigWriter.js) at version > 0, so the version is bumped; the
//                                re-read rows are never stored in the role cache.
// Load failure (role or override rows unreadable):
//   baseline     the code baseline for the role (identical to the seeded rows by definition)
//   changed/und. never the code baseline: the last successfully LOADED set for this user and role if it
//                is younger than lastGoodTtlMs (Phase 6a: and, when a version was just read, only if the
//                copy was loaded at that same version), else { status: "unavailable" }. Failed loads are
//                never stored. (Phase 4 turns "unavailable" into 503 ACCESS_UNAVAILABLE.)
// Phase 6a latch (accessState.js): `observeVersion(version)` is told every positively read version and
// `isChangedLatched()` says whether a version > 0 was ever read in this process; once it was, a read of 0 is
// CHANGED (reason version_regressed), never BASELINE. Without these options nothing changes.
// OWNER: every key, independent of database rows. A retired role (MANAGER): nothing, no query. An
// unknown role with no rows: nothing.
// Overrides on a non-grantable key (access.manage, users.manage) and keys outside the catalog are
// ignored and logged (they can only come from a manual database edit).

import { PERMISSIONS, PERMISSION_KEYS, isPermissionKey } from "./permissionCatalog.js";
import { BASELINE_ROLE_ATTRIBUTES, BASELINE_UNALLOCATING_ROLES, baselineAttributes, baselinePermissions } from "./permissionBaseline.js";
import { ACCESS_SETTINGS_BASELINE_VERSION, ACCESS_SETTINGS_ROW_ID } from "./accessBaselineSeed.js";
import { RETIRED_ROLES } from "../middleware/requireRole.js";
import { resolveDb } from "../utils/resolveClients.js";
import { safeErrorInfo } from "../utils/safeLog.js";
import { settleWithin } from "../utils/storageTimeout.js";

export const ACCESS_STATE = Object.freeze({ BASELINE: "baseline", CHANGED: "changed", UNDETERMINED: "undetermined" });
export const RESOLVE_STATUS = Object.freeze({ OK: "ok", UNAVAILABLE: "unavailable" });
// Where the effective set came from.
export const SOURCE = Object.freeze({
    OWNER: "owner",                 // implicit, no database
    RETIRED: "retired",             // nothing, no database
    DATABASE: "database",           // rows (missing pairs: baseline state -> code, changed -> denied)
    CODE_BASELINE: "code_baseline", // baseline state, rows unreadable
    LAST_GOOD: "last_good",         // changed/undetermined state, rows unreadable, recent copy
});

const OWNER = "OWNER";
const RETIRED = new Set(Object.values(RETIRED_ROLES));
const isBuiltIn = (role) => Object.hasOwn(BASELINE_ROLE_ATTRIBUTES, role);

export class ResolverTimeoutError extends Error {
    constructor() {
        super("permission query timed out");
        this.name = "ResolverTimeoutError";
    }
}

// A bounded wait (the existing helper, utils/storageTimeout.js settleWithin; it touches no data).
// Rejects with ResolverTimeoutError when the query does not answer in time.
async function withTimeout(promise, ms) {
    const settled = await settleWithin(Promise.resolve(promise).then((value) => ({ answered: true, value })), ms, "permission query");
    if (settled?.answered) return settled.value;
    throw new ResolverTimeoutError();
}

// A non-negative integer from a BIGINT column (BigInt, number or digit string); null when unparseable.
export function parseSettingsVersion(value) {
    if (typeof value === "bigint") return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
    if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
    if (typeof value === "string" && /^\d{1,15}$/.test(value.trim())) return Number(value.trim());
    return null;
}

// Logs one line per distinct (kind, role, key) at most once per interval: role and permission key only.
function createThrottledLog(logger, intervalMs, now) {
    const last = new Map();
    return (message, fields) => {
        const id = `${message}|${fields.role ?? ""}|${fields.permission ?? ""}|${fields.reason ?? ""}`;
        const at = now();
        if (last.has(id) && at - last.get(id) < intervalMs) return;
        if (last.size > 5000) last.clear();
        last.set(id, at);
        logger.warn(message, fields);
    };
}

// Role rows (access_role LEFT JOIN access_role_permission: candidate_scope, allocation_target,
// unallocates_on_role_change, permission_key, granted) -> { attributes, pairs: Map(key -> granted) };
// attributes null when the role has no row. Pure.
export function parseRoleRows(rows) {
    const pairs = new Map();
    let attributes = null;
    for (const row of rows ?? []) {
        attributes ??= {
            candidateScope: row.candidate_scope,
            allocationTarget: Boolean(row.allocation_target),
            unallocatesOnRoleChange: Boolean(row.unallocates_on_role_change),
        };
        if (row.permission_key === null || row.permission_key === undefined) continue;
        if (!isPermissionKey(row.permission_key)) continue;
        pairs.set(row.permission_key, row.granted === true);
    }
    return { attributes, pairs };
}

// The effective set of a NON-OWNER role from its parsed rows (parseRoleRows) and the user's override rows
// ({ permission_key, effect }), in `state` (ACCESS_STATE). Pure: no query, no cache. Returns
// { permissions: Set, missing: keys denied because their pair is missing (changed/undetermined state), attributes }.
// onIgnoredOverride(fields): told about an override on a non-grantable or unknown key (it is ignored).
// Used by the resolver and, inside its write transaction, by the access-management grant ceiling (Phase 6b).
export function effectiveFromRows(role, state, { attributes, pairs }, overrideRows, { onIgnoredOverride = () => {} } = {}) {
    const baseline = state === ACCESS_STATE.BASELINE;
    const builtIn = isBuiltIn(role);
    const code = builtIn ? baselinePermissions(role) : new Set();
    const permissions = new Set();
    const missing = [];
    for (const key of PERMISSION_KEYS) {
        if (pairs.has(key)) {
            if (pairs.get(key)) permissions.add(key);
        } else if (baseline && builtIn) {
            if (code.has(key)) permissions.add(key);
        } else if (builtIn || pairs.size > 0) {
            missing.push(key);
        }
    }
    for (const row of overrideRows ?? []) {
        const key = row.permission_key;
        if (!isPermissionKey(key) || !PERMISSIONS[key].grantable || (row.effect !== "GRANT" && row.effect !== "REVOKE")) {
            onIgnoredOverride({ role, permission: isPermissionKey(key) ? key : "(not in catalog)", reason: "not_grantable_or_unknown" });
            continue;
        }
        if (row.effect === "GRANT") permissions.add(key);
        else permissions.delete(key);
    }
    const resolvedAttributes = attributes ?? (baseline && builtIn ? { ...baselineAttributes(role), unallocatesOnRoleChange: BASELINE_UNALLOCATING_ROLES.includes(role) } : null);
    return { permissions, missing, attributes: resolvedAttributes };
}

// db: a Prisma client (raw queries only) or null for the application's (lazily imported).
export function createPermissionResolver({
    db = null,
    queryTimeoutMs = 1500,
    lastGoodTtlMs = 60_000,
    lastGoodMaxEntries = 1000,
    logIntervalMs = 60_000,
    reseedMissingPairs = null,
    // Role-pair cache TTL (D10: at most 60 s; 0 disables the cache).
    roleCacheTtlMs = 60_000,
    // Phase 6a, the process latch (accessState.js createAccessLatch): both optional.
    isChangedLatched = null,
    observeVersion = null,
    now = Date.now,
    logger = console,
} = {}) {
    const lastGood = new Map(); // userId -> { role, permissions, attributes, at }
    const roleCache = new Map(); // role -> { version, rows, at }: role rows only
    const cacheTtl = Math.max(0, Math.min(Number(roleCacheTtlMs) || 0, 60_000));
    const log = createThrottledLog(logger, logIntervalMs, now);

    const query = async (sql, ...params) => {
        const client = await resolveDb(db);
        return withTimeout(Promise.resolve().then(() => client.$queryRawUnsafe(sql, ...params)), queryTimeoutMs);
    };

    const stateOf = (value) => {
        const version = parseSettingsVersion(value);
        if (version === null) return { state: ACCESS_STATE.UNDETERMINED, reason: "version_unparseable" };
        try {
            observeVersion?.(version);
        } catch {
            // the latch never breaks a resolve
        }
        if (version === ACCESS_SETTINGS_BASELINE_VERSION && isChangedLatched?.() === true) return { state: ACCESS_STATE.CHANGED, version, reason: "version_regressed" };
        return { state: version === ACCESS_SETTINGS_BASELINE_VERSION ? ACCESS_STATE.BASELINE : ACCESS_STATE.CHANGED, version };
    };

    async function readState() {
        try {
            const rows = await query(`SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint`, ACCESS_SETTINGS_ROW_ID);
            if (!Array.isArray(rows) || rows.length !== 1) return { state: ACCESS_STATE.UNDETERMINED, reason: "version_row_missing" };
            return stateOf(rows[0]?.version);
        } catch (error) {
            return { state: ACCESS_STATE.UNDETERMINED, reason: error instanceof ResolverTimeoutError ? "version_timeout" : "version_unreadable", error };
        }
    }

    // The single round trip: the version (fresh) and this user's overrides. Always one row at least.
    // { stateRead, overrideRows } or null (failed or an unexpected shape: the caller falls back).
    async function readStateAndOverrides(userId) {
        let rows;
        try {
            rows = await query(
                `SELECT v."present", v."version", o."permission_key", o."effect"
                 FROM (SELECT EXISTS (SELECT 1 FROM "access_settings_version" WHERE "id" = $1::smallint) AS "present",
                              (SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint) AS "version") v
                 LEFT JOIN "user_permission_override" o ON o."user_id" = $2`,
                ACCESS_SETTINGS_ROW_ID,
                userId
            );
        } catch {
            return null;
        }
        if (!Array.isArray(rows) || !rows.length || typeof rows[0]?.present !== "boolean") return null;
        const stateRead = rows[0].present ? stateOf(rows[0].version) : { state: ACCESS_STATE.UNDETERMINED, reason: "version_row_missing" };
        const overrideRows = rows.filter((row) => row.permission_key !== null && row.permission_key !== undefined).map((row) => ({ permission_key: row.permission_key, effect: row.effect }));
        return { stateRead, overrideRows };
    }

    // Role rows from the (role, version) cache when it holds this exact version and is fresh; otherwise one
    // query, stored only when it succeeded and the version is known. A fresh read (after a re-seed, which
    // bumps the version) is never stored: it was read after the version this request saw.
    async function roleRowsFor(role, stateRead, { fresh = false } = {}) {
        const known = stateRead.state !== ACCESS_STATE.UNDETERMINED;
        const cached = roleCache.get(role);
        if (!fresh && known && cacheTtl > 0 && cached && cached.version === stateRead.version && now() - cached.at <= cacheTtl) return cached.rows;
        const rows = await readRole(role);
        if (!fresh && known && cacheTtl > 0) {
            roleCache.set(role, { version: stateRead.version, rows, at: now() });
            if (roleCache.size > 100) roleCache.delete(roleCache.keys().next().value);
        }
        return rows;
    }

    const readRole = (role) => query(
        `SELECT r."candidate_scope", r."allocation_target", r."unallocates_on_role_change", p."permission_key", p."granted"
         FROM "access_role" r LEFT JOIN "access_role_permission" p ON p."role_key" = r."key"
         WHERE r."key" = $1`,
        role
    );
    const readOverrides = (userId) => query(`SELECT "permission_key", "effect" FROM "user_permission_override" WHERE "user_id" = $1`, userId);

    function rememberGood(userId, entry) {
        if (!userId) return;
        lastGood.delete(userId);
        lastGood.set(userId, { ...entry, at: now() });
        while (lastGood.size > lastGoodMaxEntries) lastGood.delete(lastGood.keys().next().value);
    }

    // version: the version just read (a number) or undefined when it could not be read. A copy loaded at
    // another version is never used once a version is known (Phase 6a: a bump invalidates it at once).
    function recentGood(userId, role, version) {
        const entry = userId ? lastGood.get(userId) : null;
        if (!entry || entry.role !== role || now() - entry.at > lastGoodTtlMs) return null;
        if (typeof version === "number" && entry.version !== version) return null;
        return entry;
    }

    const effectiveFrom = (role, state, roleData, overrideRows) => effectiveFromRows(role, state, roleData, overrideRows, {
        onIgnoredOverride: (fields) => log("Permission override ignored", fields),
    });

    // user: { adminId, role }. Never throws.
    async function resolve(user) {
        const role = user?.role;
        const userId = user?.adminId ?? null;
        if (role === OWNER) {
            return { status: RESOLVE_STATUS.OK, source: SOURCE.OWNER, state: null, permissions: new Set(PERMISSION_KEYS), attributes: { ...baselineAttributes(OWNER), unallocatesOnRoleChange: false }, missing: [] };
        }
        if (typeof role !== "string" || !role || RETIRED.has(role)) {
            return { status: RESOLVE_STATUS.OK, source: SOURCE.RETIRED, state: null, permissions: new Set(), attributes: null, missing: [] };
        }

        // One round trip; the Phase 3 path only when it fails (failures then classified exactly as before).
        const combined = await readStateAndOverrides(userId);
        const stateRead = combined?.stateRead ?? await readState();
        const { state } = stateRead;
        if (state === ACCESS_STATE.UNDETERMINED) log("Access settings version unreadable; treated as changed", { role, reason: stateRead.reason, ...(stateRead.error ? { errorType: safeErrorInfo(stateRead.error).errorType } : {}) });

        let roleRows;
        let overrideRows = combined?.overrideRows ?? null;
        try {
            roleRows = await roleRowsFor(role, stateRead);
            overrideRows ??= await readOverrides(userId);
        } catch (error) {
            if (state === ACCESS_STATE.BASELINE) {
                const builtIn = isBuiltIn(role);
                log("Permission rows unreadable; code baseline used (baseline state)", { role, errorType: safeErrorInfo(error).errorType });
                return {
                    status: RESOLVE_STATUS.OK, source: SOURCE.CODE_BASELINE, state,
                    permissions: builtIn ? baselinePermissions(role) : new Set(),
                    attributes: builtIn ? { ...baselineAttributes(role), unallocatesOnRoleChange: BASELINE_UNALLOCATING_ROLES.includes(role) } : null,
                    missing: [],
                };
            }
            const good = recentGood(userId, role, stateRead.version);
            log("Permission rows unreadable", { role, reason: good ? "last_good_used" : "unavailable", errorType: safeErrorInfo(error).errorType });
            if (good) return { status: RESOLVE_STATUS.OK, source: SOURCE.LAST_GOOD, state, permissions: new Set(good.permissions), attributes: good.attributes, missing: [] };
            return { status: RESOLVE_STATUS.UNAVAILABLE, state };
        }

        let result = effectiveFrom(role, state, parseRoleRows(roleRows), overrideRows);
        if (result.missing.length && state !== ACCESS_STATE.BASELINE && reseedMissingPairs && isBuiltIn(role)) {
            try {
                await reseedMissingPairs(role, [...result.missing]);
                result = effectiveFrom(role, state, parseRoleRows(await roleRowsFor(role, stateRead, { fresh: true })), overrideRows);
            } catch (error) {
                log("Missing permission pairs not re-seeded", { role, errorType: safeErrorInfo(error).errorType });
            }
        }
        for (const key of result.missing) log("Permission pair missing; denied", { role, permission: key });

        rememberGood(userId, { role, version: stateRead.version, permissions: new Set(result.permissions), attributes: result.attributes });
        return { status: RESOLVE_STATUS.OK, source: SOURCE.DATABASE, state, permissions: result.permissions, attributes: result.attributes, missing: result.missing };
    }

    return {
        resolve,
        // Tests only: what is held in memory (never a state).
        lastGoodSize: () => lastGood.size,
        roleCacheSize: () => roleCache.size,
    };
}
