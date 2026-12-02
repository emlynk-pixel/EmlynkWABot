// Phase 9 (access-notification-audit.md 4.3, 7.4): the recipient roles of an in-app notification, from the stored
// rules or the code baseline. READ ONLY: it never writes (the rules are written only by accessManagement.js through
// withAccessConfigWrite: version + 1, a revision snapshot and an audit row in the same transaction).
//
// notificationService.js notifyAll calls applyRecipientRules(db, specs) before it resolves users. Only a spec of a
// controllable ROLES type (notificationCatalog.js) can change, and only its `roles`; everything else (the dedupe
// key, the text, userIds / requireRoles / excludeUserIds, the PERSONAL and the fixed Owner types F1 / F2) is
// passed through untouched. A batch without a controllable type reads nothing.
//
// A type is CONFIGURED when it has a notification_type_setting row (the only writer always writes that row
// together with the type's complete ROLE rules; deleting it cascades its rules). Per type:
//
//   access state (accessState.js)      configured type             unconfigured type      rules unreadable
//   NOT_INSTALLED (tables absent)      -                           spec as given (baseline)  -
//   BASELINE (version read, 0)         the stored ROLE rules       spec as given            spec as given (baseline)
//   CHANGED (version read, > 0)        the stored ROLE rules       spec as given (1)        last good copy of the same
//   UNDETERMINED (anything else)       the stored ROLE rules       spec as given (1)        version (60 s), else (2)
//
//   (1) an unconfigured type has never been changed: no rule of it was ever saved (the 7.4 rule for a missing pair:
//       insert-only re-seed from the baseline, which never touches a stored change). The tables are not seeded with
//       notification rows; the restore to baseline (accessConfigRestore.js) also leaves them empty.
//   (2) fail closed, never an addition from the code baseline: a mandatory type keeps only its baseline roles (they
//       can never be removed, 3a, so they are recipients under any stored configuration); any other type is sent to
//       nobody (logged, type codes only).
// Within a configured type a missing ROLE row is never filled from the code: that role is not a recipient. An
// `enabled = false` row switches a non-mandatory type off (a mandatory type cannot be switched off). USER and
// DYNAMIC rows are not used yet (no writer exists) and are ignored with a log line.
//
// The state is read on every call and never cached; the rules are cached per settings version for at most 30 s (60 s as a last good copy after a failed read)
// (a write bumps the version, so the next call in every process reads the new rows).

import { ACCESS_CLASS, classifyAccessState, createAccessLatch } from "./accessState.js";
import { isRuleDrivenType, notificationTypeOf, sortRoles } from "./notificationCatalog.js";
import { safeErrorInfo } from "../utils/safeLog.js";
import { settleWithin } from "../utils/storageTimeout.js";

// A cached read is reused for 30 s; after a failed read it may stand in for 60 s (same version, CHANGED only).
export const RULES_CACHE_MS = 30_000;
export const RULES_LAST_GOOD_MS = 60_000;
const QUERY_TIMEOUT_MS = 3_000;
const LOG_INTERVAL_MS = 60_000;

export const NOTIFICATION_RULES_SQL = `SELECT t."type_code", t."enabled", r."kind", r."subject", r."effect"
    FROM "notification_type_setting" t LEFT JOIN "notification_recipient_rule" r ON r."type_code" = t."type_code"
    ORDER BY t."type_code", r."kind", r."subject"`;

// rows -> Map typeCode -> { enabled, roles: Set, ignored: number }
export function parseRuleRows(rows) {
    const types = new Map();
    for (const row of rows ?? []) {
        if (typeof row?.type_code !== "string") continue;
        let entry = types.get(row.type_code);
        if (!entry) {
            entry = { enabled: row.enabled !== false, include: new Set(), exclude: new Set(), ignored: 0 };
            types.set(row.type_code, entry);
        }
        if (row.kind === null || row.kind === undefined) continue;
        if (row.kind !== "ROLE" || typeof row.subject !== "string") {
            entry.ignored += 1;
            continue;
        }
        if (row.effect === "INCLUDE") entry.include.add(row.subject);
        else if (row.effect === "EXCLUDE") entry.exclude.add(row.subject);
        else entry.ignored += 1;
    }
    const out = new Map();
    for (const [typeCode, entry] of types) {
        out.set(typeCode, { enabled: entry.enabled, roles: sortRoles([...entry.include].filter((role) => !entry.exclude.has(role))), ignored: entry.ignored });
    }
    return out;
}

// The roles a configured type is sent to (sortRoles order), from its parsed rule entry.
export const rolesOfConfigured = (catalogEntry, rule) => (rule.enabled || catalogEntry.mandatory ? rule.roles : []);

async function within(promise, ms) {
    const settled = await settleWithin(Promise.resolve(promise).then((value) => ({ answered: true, value })), ms, "notification rules query");
    if (settled?.answered) return settled.value;
    const error = new Error("notification rules query timed out");
    error.timedOut = true;
    throw error;
}

export function createNotificationRecipientRules({ logger = console, now = () => Date.now(), latch = createAccessLatch({ logger }), queryTimeoutMs = QUERY_TIMEOUT_MS } = {}) {
    let cache = null; // { version, at, rules }
    const lastLog = new Map();

    const log = (event, fields) => {
        const at = now();
        if (lastLog.has(event) && at - lastLog.get(event) < LOG_INTERVAL_MS) return;
        lastLog.set(event, at);
        try {
            logger.warn(`Notification recipients: ${event}`, fields);
        } catch {
            // logging never breaks a notification
        }
    };

    async function readRules(db) {
        const rows = await within(Promise.resolve().then(() => db.$queryRawUnsafe(NOTIFICATION_RULES_SQL)), queryTimeoutMs);
        return parseRuleRows(rows);
    }

    // { state, rules (Map | null) }. Never throws.
    async function load(db) {
        if (typeof db?.$queryRawUnsafe !== "function") return { state: ACCESS_CLASS.NOT_INSTALLED, rules: null }; // a test fake, never a real client
        let classified;
        try {
            classified = await classifyAccessState(db, { latch, queryTimeoutMs });
        } catch {
            classified = { state: ACCESS_CLASS.UNDETERMINED, version: null };
        }
        const { state, version } = classified;
        if (state === ACCESS_CLASS.NOT_INSTALLED) return { state, rules: null };
        const versioned = state === ACCESS_CLASS.BASELINE || state === ACCESS_CLASS.CHANGED;
        if (versioned && cache && cache.version === version && now() - cache.at < RULES_CACHE_MS) return { state, rules: cache.rules };
        try {
            const rules = await readRules(db);
            if (versioned) cache = { version, at: now(), rules };
            return { state, rules };
        } catch (error) {
            const lastGood = versioned && state === ACCESS_CLASS.CHANGED && cache && cache.version === version && now() - cache.at < RULES_LAST_GOOD_MS ? cache.rules : null;
            log("rules unreadable", { state, errorType: safeErrorInfo(error).errorType, lastGood: Boolean(lastGood) });
            return { state, rules: lastGood, failed: !lastGood };
        }
    }

    // specs -> specs (the same array, untouched, when nothing changes). Never throws.
    // unreadable: the caller could not read at all (a broken transaction): rule (2) of the header.
    async function apply(db, specs, { unreadable = false } = {}) {
        const list = Array.isArray(specs) ? specs : [];
        if (!list.some((spec) => isRuleDrivenType(spec?.type))) return list;
        let loaded;
        try {
            loaded = unreadable ? { state: ACCESS_CLASS.UNDETERMINED, rules: null, failed: true } : await load(db);
        } catch {
            loaded = { state: ACCESS_CLASS.UNDETERMINED, rules: null, failed: true };
        }
        if (loaded.state === ACCESS_CLASS.NOT_INSTALLED) return list;
        if (loaded.failed && loaded.state === ACCESS_CLASS.BASELINE) return list; // 7.4: a positively read baseline may use the code

        let changed = false;
        const closed = new Set();
        const ignored = new Set();
        const out = list.map((spec) => {
            if (!isRuleDrivenType(spec?.type)) return spec;
            const entry = notificationTypeOf(spec.type);
            if (loaded.failed) {
                if (entry.mandatory) return spec; // its baseline roles are recipients under any stored configuration
                closed.add(spec.type);
                changed = true;
                return { ...spec, roles: [] };
            }
            const rule = loaded.rules?.get(spec.type);
            if (!rule) return spec; // unconfigured: never changed, the baseline the producer passed
            if (rule.ignored) ignored.add(spec.type);
            changed = true;
            return { ...spec, roles: rolesOfConfigured(entry, rule) };
        });
        if (closed.size) log("sent to nobody (rules unreadable)", { state: loaded.state, types: [...closed].sort() });
        if (ignored.size) log("unsupported rule rows ignored", { types: [...ignored].sort() });
        return changed ? out : list;
    }

    return {
        apply,
        // For tests: forget the cached rules (the latch is kept, as in a running process).
        clearCache() {
            cache = null;
            lastLog.clear();
        },
        latch,
    };
}

// The process's instance (notificationService.js).
let defaultRules = createNotificationRecipientRules();

export const applyRecipientRules = (db, specs, options) => defaultRules.apply(db, specs, options);

// For tests: a fresh instance (no cache, a new latch), as in a new process.
export function resetNotificationRecipientRules(options = {}) {
    defaultRules = createNotificationRecipientRules(options);
    return defaultRules;
}
