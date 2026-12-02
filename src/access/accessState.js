// Phase 6a: what state the access data is in (access-notification-audit.md sections 7.2-7.4, 11g blockers 1-4).
// READ ONLY: it never writes.
//
//   NOT_INSTALLED  all seven access tables are absent (production before the migration, D4)
//   BASELINE       the tables exist and access_settings_version was positively read as 0
//   CHANGED        it was positively read as > 0 (an access change has been saved)
//   UNDETERMINED   anything else: a query failed or timed out, the version row is missing or unparseable,
//                  or only some of the seven tables exist
//
// The one-way latch (per process): once a version > 0 has been read, the state is never BASELINE again
// in that process. A later read of 0 is treated as CHANGED (reason `version_regressed`, logged once),
// because removed access must never be restored by a version that went backwards (a restored database
// backup, a manual edit). The latch is held in memory only; a new process starts clean, which is why
// the startup classification (permissionEnforcement.js establishProcessPermissionRuntime) reads the
// version before the first request.

import { ACCESS_SETTINGS_BASELINE_VERSION, ACCESS_SETTINGS_ROW_ID } from "./accessBaselineSeed.js";
import { parseSettingsVersion } from "./permissionResolver.js";
import { resolveDb } from "../utils/resolveClients.js";
import { safeErrorInfo } from "../utils/safeLog.js";
import { settleWithin } from "../utils/storageTimeout.js";

export const ACCESS_CLASS = Object.freeze({
    NOT_INSTALLED: "not_installed",
    BASELINE: "baseline",
    CHANGED: "changed",
    UNDETERMINED: "undetermined",
});

export const ACCESS_CLASS_REASON = Object.freeze({
    TABLES_ABSENT: "tables_absent",
    TABLES_PARTIAL: "tables_partial",
    TABLES_UNREADABLE: "tables_unreadable",
    VERSION_ROW_MISSING: "version_row_missing",
    VERSION_UNPARSEABLE: "version_unparseable",
    VERSION_UNREADABLE: "version_unreadable",
    VERSION_REGRESSED: "version_regressed",
    TIMEOUT: "timeout",
});

// The seven tables of migration 20261201120000_access_management_tables.
export const ACCESS_TABLE_NAMES = Object.freeze(["access_role", "access_role_permission", "user_permission_override", "notification_type_setting", "notification_recipient_rule", "access_config_revision", "access_settings_version"]);

// A dangerous state: removed access may exist, so nothing may fall back to legacy or to the code baseline.
export const isDangerousClass = (state) => state === ACCESS_CLASS.CHANGED || state === ACCESS_CLASS.UNDETERMINED;

// A bounded wait (utils/storageTimeout.js settleWithin, no timer left behind). Rejects on timeout.
async function within(promise, ms, label) {
    const settled = await settleWithin(Promise.resolve(promise).then((value) => ({ answered: true, value })), ms, label);
    if (settled?.answered) return settled.value;
    const error = new Error(`${label} timed out`);
    error.timedOut = true;
    throw error;
}

// The per-process one-way latch. observe(version) is called with every positively read version.
export function createAccessLatch({ logger = console } = {}) {
    let latched = false;
    let regressionLogged = false;
    const listeners = [];
    return {
        latched: () => latched,
        observe(version) {
            if (latched || !(typeof version === "number" && version > ACCESS_SETTINGS_BASELINE_VERSION)) return;
            latched = true;
            for (const listener of listeners) {
                try {
                    listener();
                } catch {
                    // a listener never breaks the reader
                }
            }
        },
        // A read of 0 after the latch: logged once per process (no value beyond the reason).
        regressed() {
            if (regressionLogged) return;
            regressionLogged = true;
            logger.warn("Access settings version regressed; treated as changed", { reason: ACCESS_CLASS_REASON.VERSION_REGRESSED });
        },
        onLatched(listener) {
            if (typeof listener === "function") listeners.push(listener);
        },
    };
}

// The class of a positively read version, through the latch.
export function classOfVersion(version, latch = null) {
    latch?.observe(version);
    if (version !== ACCESS_SETTINGS_BASELINE_VERSION) return { state: ACCESS_CLASS.CHANGED, version, reason: null };
    if (latch?.latched()) {
        latch.regressed();
        return { state: ACCESS_CLASS.CHANGED, version, reason: ACCESS_CLASS_REASON.VERSION_REGRESSED };
    }
    return { state: ACCESS_CLASS.BASELINE, version, reason: null };
}

// db: a Prisma client (raw queries only) or null for the application's. Never throws.
// Returns { state, version (number | null), reason (null | ACCESS_CLASS_REASON), error? }.
export async function classifyAccessState(db = null, { latch = null, queryTimeoutMs = 5000 } = {}) {
    let client;
    try {
        client = await resolveDb(db);
    } catch (error) {
        return { state: ACCESS_CLASS.UNDETERMINED, version: null, reason: ACCESS_CLASS_REASON.TABLES_UNREADABLE, error };
    }
    const query = (sql, ...params) => within(Promise.resolve().then(() => client.$queryRawUnsafe(sql, ...params)), queryTimeoutMs, "access state query");

    let present;
    try {
        const columns = ACCESS_TABLE_NAMES.map((table, i) => `to_regclass('public.${table}') IS NOT NULL AS t${i}`).join(", ");
        [present] = await query(`SELECT ${columns}`);
    } catch (error) {
        // A failure or a timeout of the table check (error.timedOut says which).
        return { state: ACCESS_CLASS.UNDETERMINED, version: null, reason: ACCESS_CLASS_REASON.TABLES_UNREADABLE, error };
    }
    const flags = ACCESS_TABLE_NAMES.map((_, i) => present?.[`t${i}`]);
    if (flags.every((flag) => flag === false)) return { state: ACCESS_CLASS.NOT_INSTALLED, version: null, reason: ACCESS_CLASS_REASON.TABLES_ABSENT };
    if (!flags.every((flag) => flag === true)) return { state: ACCESS_CLASS.UNDETERMINED, version: null, reason: ACCESS_CLASS_REASON.TABLES_PARTIAL };

    let rows;
    try {
        rows = await query(`SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint`, ACCESS_SETTINGS_ROW_ID);
    } catch (error) {
        // A failure or a timeout of the version read (error.timedOut says which).
        return { state: ACCESS_CLASS.UNDETERMINED, version: null, reason: ACCESS_CLASS_REASON.VERSION_UNREADABLE, error };
    }
    if (!Array.isArray(rows) || rows.length !== 1) return { state: ACCESS_CLASS.UNDETERMINED, version: null, reason: ACCESS_CLASS_REASON.VERSION_ROW_MISSING };
    const version = parseSettingsVersion(rows[0]?.version);
    if (version === null) return { state: ACCESS_CLASS.UNDETERMINED, version: null, reason: ACCESS_CLASS_REASON.VERSION_UNPARSEABLE };
    return classOfVersion(version, latch);
}

// classifyAccessState with an overall time limit (startup): a timeout is UNDETERMINED.
export async function classifyAccessStateWithin(db, { latch = null, timeoutMs = 5000, logger = console } = {}) {
    try {
        return await within(classifyAccessState(db, { latch, queryTimeoutMs: timeoutMs }), timeoutMs, "access state");
    } catch (error) {
        logger.warn("Access state could not be read in time", { errorType: safeErrorInfo(error).errorType });
        return { state: ACCESS_CLASS.UNDETERMINED, version: null, reason: ACCESS_CLASS_REASON.TIMEOUT };
    }
}
