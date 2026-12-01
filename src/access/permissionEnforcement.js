// Phase 4a: per-group permission enforcement (access-notification-audit.md sections 7.4, 8.2, 11g).
//
// Configuration, read ONCE per process (getProcessPermissionRuntime):
//   PERMISSIONS_ENFORCE         off | shadow | enforce (unset, empty or unknown: off)
//   PERMISSIONS_ENFORCE_GROUPS  with enforce only: comma list of group ids (routeGroups.js), trimmed,
//                               case-insensitive. Unknown ids are ignored with a warning (a typo never
//                               enforces). No "all" token. No valid id: exactly like shadow, one warning.
//
// The gate (routes/admin.js, right after requireAdmin) is STACKED with the existing requireRole tiers: a
// request must pass both, so enforcement can only take access away. For a route in an enforced group,
// once the preflight has passed:
//   OWNER                        passes, no database read
//   resolver ok, requirement met passes on to the existing checks
//   resolver ok, not met         403 with requireRole's own body ({ message: "Insufficient permissions" });
//                                res.locals.denySource = "gate" (internal, never in a body or header)
//   resolver unavailable         503 ACCESS_UNAVAILABLE, Retry-After: 5, no-store (changed or undetermined
//                                state with no usable last-good copy, 7.4), plus a deduplicated F2 alert
// Any other route, an unmatched path or a group not enforced: passes through untouched (the shadow still
// observes it after the response). Baseline-state load failures use the code baseline inside the
// resolver (identical by definition). The resolution is shared with the shadow (one per request).
//
// Preflight (read only), until it passes every group behaves as shadow:
//   1 access tables exist and access_settings_version is positively read
//   2 at least one ACTIVE OWNER (always checked)
//   3 version 0 (baseline): the six roles' pairs equal permissionBaseline.js (the seed dry run's comparison)
//   4 version > 0 (changed): a failure in Phase 4 (D7; to be replaced before Phase 6 writes, constraint B)
// It starts when the runtime is built (enforce mode only) and is re-run lazily, on the first request after
// 5 minutes while failing or 30 minutes after passing: no timer is left running, so it behaves the same in
// a long-lived process (src/app.js) and in a serverless function (src/httpHandler.js, once per cold start).
// A failure keeps shadow (never off), logs the check name only and alerts the OWNER (F2, once a day).
//
// Writes: none to the seven access tables. The only write is the F2 `notification` row through the existing
// notifySystemAlert (approved in 11g, D5). Logs carry role, permission key, route pattern and group id only.

import { meetsRequirements } from "./routePermissions.js";
import {
    allocatedToRolesFor, candidatePagePermissionsFor, candidateViewFor, documentRemoveFor, documentUploadFor, filterAccessFor, mayEnterPoliceDate, mayUpdateStage, mayVerify, overviewViewFor,
} from "./permissionRules.js";
import { ROUTE_GROUP_IDS, groupOfRoute } from "./routeGroups.js";
import { ENFORCE_MODE, TIER_MESSAGE, createPermissionShadow, matchAdminRoute, permissionsEnforceMode } from "./permissionShadow.js";
import { RESOLVE_STATUS, createPermissionResolver, parseSettingsVersion } from "./permissionResolver.js";
import { ACCESS_SETTINGS_BASELINE_VERSION, ACCESS_SETTINGS_ROW_ID, seedAccessBaseline } from "./accessBaselineSeed.js";
import { notifySystemAlert } from "../services/notificationEvents.js";
import { resolveDb } from "../utils/resolveClients.js";
import { safeErrorInfo } from "../utils/safeLog.js";
import { settleWithin } from "../utils/storageTimeout.js";

export const ACCESS_UNAVAILABLE_BODY = Object.freeze({ message: "Access temporarily unavailable. Please retry.", code: "ACCESS_UNAVAILABLE" });
export const RETRY_AFTER_SECONDS = "5";
export const ALERT_ISSUE = Object.freeze({ UNAVAILABLE: "ACCESS_UNAVAILABLE", PREFLIGHT_FAILED: "ACCESS_PREFLIGHT_FAILED" });
export const PREFLIGHT_STATUS = Object.freeze({ PENDING: "pending", PASSED: "passed", FAILED: "failed" });
export const PREFLIGHT_CHECK = Object.freeze({
    TABLES: "access_tables_missing",
    VERSION: "settings_version_unreadable",
    OWNER: "no_active_owner",
    CHECKSUM: "baseline_checksum",
    CHANGED: "changed_state",
    ERROR: "preflight_error",
});
const ACCESS_TABLES = ["access_role", "access_role_permission", "user_permission_override", "notification_type_setting", "notification_recipient_rule", "access_config_revision", "access_settings_version"];

const INSUFFICIENT = Object.freeze({ message: TIER_MESSAGE });

// A bounded wait (utils/storageTimeout.js settleWithin, no timer of our own). Rejects on timeout.
async function within(promise, ms, label) {
    const settled = await settleWithin(Promise.resolve(promise).then((value) => ({ answered: true, value })), ms, label);
    if (settled?.answered) return settled.value;
    throw new Error(`${label} timed out`);
}

// ---------------------------------------------------------------- configuration

// { mode, configured, enforcedGroups: string[] }. mode is the EFFECTIVE mode: enforce only with at least
// one valid group (else shadow). configured: what PERMISSIONS_ENFORCE said ("off" | "shadow" | "enforce" |
// null unset | "invalid"), for the startup line. Warnings never print an environment value.
export function parsePermissionConfig({ mode: rawMode, groups: rawGroups } = {}, logger = console) {
    const normalized = typeof rawMode === "string" ? rawMode.trim().toLowerCase() : "";
    const configured = rawMode === undefined || rawMode === null || normalized === "" ? null : Object.values(ENFORCE_MODE).includes(normalized) ? normalized : "invalid";
    const mode = permissionsEnforceMode(rawMode, logger);
    if (mode !== ENFORCE_MODE.ENFORCE) return Object.freeze({ mode, configured, enforcedGroups: Object.freeze([]) });

    const requested = typeof rawGroups === "string" ? rawGroups.split(",").map((id) => id.trim().toLowerCase()).filter(Boolean) : [];
    const known = [...new Set(requested.filter((id) => ROUTE_GROUP_IDS.includes(id)))];
    const unknown = requested.filter((id) => !ROUTE_GROUP_IDS.includes(id)).length;
    if (unknown) logger.warn(`PERMISSIONS_ENFORCE_GROUPS: ${unknown} unknown group id(s) ignored`);
    if (!known.length) {
        logger.warn("PERMISSIONS_ENFORCE=enforce without a valid PERMISSIONS_ENFORCE_GROUPS entry; behaving as shadow");
        return Object.freeze({ mode: ENFORCE_MODE.SHADOW, configured, enforcedGroups: Object.freeze([]) });
    }
    const ordered = ROUTE_GROUP_IDS.filter((id) => known.includes(id));
    return Object.freeze({ mode: ENFORCE_MODE.ENFORCE, configured, enforcedGroups: Object.freeze(ordered) });
}

// ---------------------------------------------------------------- preflight

export function createPreflight({ db = null, logger = console, alert = () => {}, now = Date.now, retryFailedMs = 5 * 60_000, recheckPassedMs = 30 * 60_000, queryTimeoutMs = 5000 } = {}) {
    const state = { status: PREFLIGHT_STATUS.PENDING, check: null, at: null, runs: 0 };
    let running = null;

    async function checks() {
        const client = await resolveDb(db);
        const query = (sql, ...params) => within(Promise.resolve().then(() => client.$queryRawUnsafe(sql, ...params)), queryTimeoutMs, "preflight query");
        // 1. Tables, then the version, positively read.
        const columns = ACCESS_TABLES.map((table, i) => `to_regclass('public.${table}') IS NOT NULL AS t${i}`).join(", ");
        const [present] = await query(`SELECT ${columns}`);
        if (!ACCESS_TABLES.every((_, i) => present?.[`t${i}`] === true)) return PREFLIGHT_CHECK.TABLES;
        let version = null;
        try {
            const rows = await query(`SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint`, ACCESS_SETTINGS_ROW_ID);
            version = rows?.length === 1 ? parseSettingsVersion(rows[0]?.version) : null;
        } catch {
            version = null;
        }
        if (version === null) return PREFLIGHT_CHECK.VERSION;
        // 2. At least one ACTIVE OWNER.
        const [owners] = await query(`SELECT count(*)::int AS n FROM "user" WHERE "role" = 'OWNER' AND "status" = 'ACTIVE'`);
        if (!(Number(owners?.n) > 0)) return PREFLIGHT_CHECK.OWNER;
        // 3. Baseline: the seeded pairs equal the code baseline (the seed's dry run, a READ ONLY transaction).
        if (version === ACCESS_SETTINGS_BASELINE_VERSION) {
            const dryRun = await within(seedAccessBaseline(client, { apply: false }), queryTimeoutMs, "preflight checksum");
            const clean = Object.values(dryRun.before.byRole).every((role) => role.roleRowPresent && role.pairsMissing === 0 && role.pairsDifferent === 0);
            return clean ? null : PREFLIGHT_CHECK.CHECKSUM;
        }
        // 4. Changed state (no legitimate writer exists in Phase 4: D7).
        return PREFLIGHT_CHECK.CHANGED;
    }

    async function run() {
        if (running) return running;
        running = (async () => {
            let failed;
            try {
                failed = await checks();
            } catch (error) {
                failed = PREFLIGHT_CHECK.ERROR;
                logger.warn("Permission enforcement preflight error", { errorType: safeErrorInfo(error).errorType });
            }
            const previous = state.status;
            state.runs += 1;
            state.at = now();
            state.status = failed ? PREFLIGHT_STATUS.FAILED : PREFLIGHT_STATUS.PASSED;
            state.check = failed ?? null;
            if (failed) {
                logger.warn("Permission enforcement preflight failed", { check: failed });
                try {
                    alert(ALERT_ISSUE.PREFLIGHT_FAILED);
                } catch {
                    // never thrown into the caller
                }
            } else if (previous !== PREFLIGHT_STATUS.PASSED) {
                logger.info("Permission enforcement preflight passed");
            }
            return { ...state };
        })().finally(() => {
            running = null;
        });
        return running;
    }

    // On a request: re-run in the background when it is due; never awaited by the request.
    function maybeRun() {
        if (running) return;
        const due = state.at === null
            || (state.status === PREFLIGHT_STATUS.FAILED && now() - state.at >= retryFailedMs)
            || (state.status === PREFLIGHT_STATUS.PASSED && now() - state.at >= recheckPassedMs);
        if (due) run().catch(() => {});
    }

    return {
        run,
        maybeRun,
        passed: () => state.status === PREFLIGHT_STATUS.PASSED,
        state: () => ({ ...state }),
        // Resolves when no run is in progress (tests await a run a request started in the background).
        whenIdle: () => (running ?? Promise.resolve()).then(() => undefined, () => undefined),
    };
}

// ---------------------------------------------------------------- the stacked in-handler rules (Phase 4d)

// Deny-only checks a handler runs AFTER its own legacy check passed (D2: stacked, never replacing). Each answers
// what permissionRules.js says for these permissions; the handler refuses only on a refusal and answers its own
// legacy error. Placed on res.locals.permissionRules by the gate, only for a route of an ENFORCED group, after
// the preflight passed and the resolution succeeded (an unavailable resolution has already been answered 503).
export function bindPermissionRules(permissions) {
    return Object.freeze({
        mayVerify: (kind) => mayVerify(permissions, kind),
        mayUpdateStage: (stage) => mayUpdateStage(permissions, stage),
        documentUploadFor: (documentType) => documentUploadFor(permissions, documentType),
        documentRemoveFor: (documentType) => documentRemoveFor(permissions, documentType),
        mayEnterPoliceDate: () => mayEnterPoliceDate(permissions),
        // Phase 4e, narrowest of both (D2): each takes the legacy value and returns it or something narrower.
        ...narrowingRules(permissions),
    });
}

const OVERVIEW_RANK = Object.freeze({ mine: 1, full: 2, system: 3 });

// The value rules of section 4.4, applied on top of the legacy value; never wider than it.
function narrowingRules(permissions) {
    return {
        // The candidate page: the registration view unless the permission side gives the full view.
        servesRegistrationView: () => candidateViewFor(permissions) !== "full",
        // The candidate-page flags: true only where both sides say true.
        narrowPageFlags: (legacyFlags) => {
            const allowed = candidatePagePermissionsFor(permissions);
            return Object.fromEntries(Object.entries(legacyFlags).map(([flag, value]) => [flag, value === true && allowed[flag] === true]));
        },
        // "Allocated To": hidden if the permission side hides it, else only the holders both sides may see.
        narrowAllocatedTo: (view) => {
            if (!view || typeof view !== "object" || !Object.hasOwn(view, "allocatedTo")) return view;
            const roles = allocatedToRolesFor(permissions);
            if (roles === undefined) {
                const { allocatedTo: _hidden, ...rest } = view;
                return rest;
            }
            if (roles === null || !Array.isArray(view.allocatedTo)) return view;
            return { ...view, allocatedTo: view.allocatedTo.filter((holder) => roles.includes(holder?.role)) };
        },
        // Overview: forbidden if the permission side forbids; else the lower of both views, the picker only if both offer it.
        narrowOverview: (legacy, requested) => {
            const side = overviewViewFor(permissions, requested ?? null);
            if (side.forbidden) return { forbidden: true };
            const view = OVERVIEW_RANK[side.view] < OVERVIEW_RANK[legacy.view] ? side.view : legacy.view;
            return { view, canChooseView: legacy.canChooseView === true && side.canChooseView === true };
        },
        // List filters: each one only if both sides allow it.
        narrowFilterAccess: (legacy) => {
            const side = filterAccessFor(permissions);
            return { allocation: legacy.allocation === true && side.allocation, jobRelations: legacy.jobRelations === true && side.jobRelations };
        },
        // The filter choices: the choices of a filter the permission side refuses are left out (as legacy does).
        narrowFilterOptions: (options) => {
            const side = filterAccessFor(permissions);
            const { officers, clients, agents, ...rest } = options;
            return {
                ...rest,
                ...(side.allocation && officers ? { officers } : {}),
                ...(side.jobRelations && clients ? { clients } : {}),
                ...(side.jobRelations && agents ? { agents } : {}),
            };
        },
    };
}

// ---------------------------------------------------------------- the gate

const pathOf = (req) => {
    const url = String(req.originalUrl ?? req.url ?? "");
    const end = url.indexOf("?");
    return end === -1 ? url : url.slice(0, end);
};

export function createPermissionGate({ config, resolveFor, preflight, stats, logger = console, alert = () => {}, resolveTimeoutMs = 5000, afterRequest = null }) {
    if (!config || config.mode !== ENFORCE_MODE.ENFORCE || !config.enforcedGroups.length) return null;
    const enforced = new Set(config.enforcedGroups);

    // What the gate does for this request: { pass: true } or { status, body, group }.
    async function decide(req) {
        const user = req.user;
        if (!user) return { pass: true };
        const route = matchAdminRoute(req.method, pathOf(req));
        if (!route) return { pass: true };
        const group = groupOfRoute(route.key);
        if (!group || !enforced.has(group)) return { pass: true };
        preflight.maybeRun();
        if (!preflight.passed()) {
            stats.preflightNotPassed += 1;
            return { pass: true };
        }
        stats.checked[group] = (stats.checked[group] ?? 0) + 1;
        if (user.role === "OWNER") return { pass: true };
        let resolved;
        try {
            resolved = await within(resolveFor(req, user), resolveTimeoutMs, "permission gate");
        } catch {
            resolved = { status: RESOLVE_STATUS.UNAVAILABLE };
        }
        if (resolved?.status !== RESOLVE_STATUS.OK || !(resolved.permissions instanceof Set)) {
            stats.unavailable503[group] = (stats.unavailable503[group] ?? 0) + 1;
            logger.warn("Permission gate: access unavailable", { role: user.role, route: route.key, group });
            try {
                alert(ALERT_ISSUE.UNAVAILABLE);
            } catch {
                // never thrown into the request
            }
            return { status: 503, body: ACCESS_UNAVAILABLE_BODY, group, unavailable: true };
        }
        if (!meetsRequirements(resolved.permissions, route.requirements)) {
            stats.denied[group] = (stats.denied[group] ?? 0) + 1;
            return { status: 403, body: INSUFFICIENT, group };
        }
        return { pass: true, permissions: resolved.permissions };
    }

    return async function permissionGate(req, res, next) {
        let decision;
        try {
            decision = await decide(req);
        } catch (error) {
            // A fault in the gate itself never adds access: the existing checks still decide.
            stats.errors += 1;
            logger.warn("Permission gate error", { errorType: safeErrorInfo(error).errorType });
            decision = { pass: true };
        }
        try {
            afterRequest?.();
        } catch {
            // the stats line is best effort
        }
        if (decision.pass) {
            // Phase 4d: the stacked in-handler rules of this enforced group, bound to the permissions already
            // resolved for this request (no query). Absent for any other request: no extra restriction.
            if (decision.permissions) res.locals.permissionRules = bindPermissionRules(decision.permissions);
            return next();
        }
        res.locals.denySource = decision.unavailable ? "gate_unavailable" : "gate";
        if (decision.unavailable) res.set("Retry-After", RETRY_AFTER_SECONDS);
        res.set("Cache-Control", "no-store");
        return res.status(decision.status).json(decision.body);
    };
}

// ---------------------------------------------------------------- the runtime (one per process)

// The startup line: the mode, PERMISSIONS_ENFORCE as configured (never another value), the enforced
// groups and the preflight status when known.
export function formatModeLine(runtime) {
    const { mode, configured, enforcedGroups } = runtime.config;
    const setting = configured === null ? "PERMISSIONS_ENFORCE=null" : configured === "invalid" ? "PERMISSIONS_ENFORCE=invalid" : `PERMISSIONS_ENFORCE="${configured}"`;
    if (mode === ENFORCE_MODE.OFF) return `Permission mode: off (${setting})`;
    const groups = enforcedGroups.length ? enforcedGroups.join(",") : "none";
    const preflight = mode === ENFORCE_MODE.ENFORCE ? `, preflight=${runtime.preflight.state().status}${runtime.preflight.state().check ? `:${runtime.preflight.state().check}` : ""}` : "";
    return `Permission mode: ${mode} (${setting}, groups=${groups}${preflight})`;
}

// env: { PERMISSIONS_ENFORCE, PERMISSIONS_ENFORCE_GROUPS } (only these two are read). db: a Prisma client
// for the resolver and the preflight (null: the application's). alertDb: where F2 alerts are written
// (default: db).
export function createPermissionRuntime({
    env = process.env,
    db = null,
    alertDb = undefined,
    logger = console,
    now = Date.now,
    statsIntervalMs = 10 * 60_000,
    resolverOptions = {},
    shadowOptions = {},
    preflightOptions = {},
    gateOptions = {},
    notify = notifySystemAlert,
    startPreflight = true,
} = {}) {
    const config = parsePermissionConfig({ mode: env.PERMISSIONS_ENFORCE, groups: env.PERMISSIONS_ENFORCE_GROUPS }, logger);
    const off = config.mode === ENFORCE_MODE.OFF;
    const resolver = off ? null : createPermissionResolver({ db, logger, ...resolverOptions });

    // One resolution per request, shared by the gate and the shadow (never across requests).
    const perRequest = new WeakMap();
    const resolveFor = (req, user) => {
        let pending = perRequest.get(req);
        if (!pending) {
            pending = Promise.resolve().then(() => resolver.resolve({ adminId: user.adminId, role: user.role }));
            perRequest.set(req, pending);
        }
        return pending;
    };

    // F2 alert: fire-and-forget, deduplicated per business day by notifySystemAlert, never throws.
    const alert = (issue) => {
        Promise.resolve()
            .then(() => resolveDb(alertDb === undefined ? db : alertDb))
            .then((client) => notify(client, { issue }))
            .catch(() => {});
    };

    const gateStats = { checked: {}, denied: {}, unavailable503: {}, preflightNotPassed: 0, errors: 0 };
    const preflight = createPreflight({ db, logger, alert, now, ...preflightOptions });

    let lastStatsAt = now();
    let shadow = null;
    const statsSnapshot = () => ({
        mode: config.mode,
        enforcedGroups: config.enforcedGroups,
        preflight: config.mode === ENFORCE_MODE.ENFORCE ? preflight.state().status : "not_used",
        shadow: shadow?.stats() ?? null,
        gate: { checked: { ...gateStats.checked }, denied: { ...gateStats.denied }, unavailable503: { ...gateStats.unavailable503 }, preflightNotPassed: gateStats.preflightNotPassed, errors: gateStats.errors },
    });
    // The periodic summary: emitted lazily (no timer) on the first request or evaluation after the interval.
    const maybeLogStats = () => {
        if (off || now() - lastStatsAt < statsIntervalMs) return;
        lastStatsAt = now();
        logger.info("Permission stats", statsSnapshot());
    };

    shadow = off ? null : createPermissionShadow({ mode: config.mode, resolver, logger, resolveFor, afterEvaluation: maybeLogStats, ...shadowOptions });
    const gate = createPermissionGate({ config, resolveFor, preflight, stats: gateStats, logger, alert, afterRequest: maybeLogStats, ...gateOptions });

    const runtime = { config, resolver, shadow, gate, preflight, alert, statsSnapshot, maybeLogStats, resolveFor };
    if (gate && startPreflight) preflight.run().catch(() => {});
    return runtime;
}

let processRuntime = null;
// The process's runtime, built once from the environment (the configuration is read once per process).
export function getProcessPermissionRuntime() {
    processRuntime ??= createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: process.env.PERMISSIONS_ENFORCE, PERMISSIONS_ENFORCE_GROUPS: process.env.PERMISSIONS_ENFORCE_GROUPS } });
    return processRuntime;
}

// The startup line (src/app.js, src/httpHandler.js).
export function logPermissionMode(runtime = getProcessPermissionRuntime(), logger = console) {
    logger.info(formatModeLine(runtime));
}
