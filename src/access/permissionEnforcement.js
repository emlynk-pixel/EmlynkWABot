// Phase 4a: per-group permission enforcement (access-notification-audit.md sections 7.4, 8.2, 11g).
// Phase 6a: once access changes exist (access_settings_version > 0), removed access is never restored
// (11g blockers 1-5; the state classes and the latch are in accessState.js).
//
// Configuration, read ONCE per process (getProcessPermissionRuntime / establishProcessPermissionRuntime):
//   PERMISSIONS_ENFORCE         off | shadow | enforce (unset, empty or unknown: off)
//   PERMISSIONS_ENFORCE_GROUPS  with enforce only: comma list of group ids (routeGroups.js), trimmed,
//                               case-insensitive. Unknown ids are ignored with a warning (a typo never
//                               enforces). No "all" token. No valid id: exactly like shadow, one warning.
//
// The gate (routes/admin.js, right after requireAdmin) is STACKED with the existing requireRole tiers: a
// request must pass both, so enforcement can only take access away. For a route in an enforced group,
// once the preflight has passed (or enforcement is held, below):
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
// Preflight (read only):
//   1 the access state (accessState.js classifyAccessState): all seven tables exist and
//     access_settings_version is positively read
//   2 at least one ACTIVE OWNER (always checked)
//   3 version 0 (baseline): the six roles' pairs equal permissionBaseline.js (the seed dry run's comparison)
//   4 version > 0 (changed, Phase 6a, replaces D7): the latest access_config_revision row is readable, its
//     snapshot passes parseAccessSnapshot, and its settings_version is below the current version; a read
//     of 0 after a read of > 0 in this process fails as VERSION_REGRESSED
// It starts when the runtime is built (enforce mode only) and is re-run lazily, on the first request after
// 5 minutes while failing or 30 minutes after passing: no timer is left running, so it behaves the same in
// a long-lived process (src/app.js) and in a serverless function (src/httpHandler.js, once per cold start).
// A failure logs the check name only and alerts the OWNER (F2, once a day). What a failure does:
//   baseline / tables absent      every group behaves as shadow (unchanged since Phase 4a)
//   changed / undetermined        enforcement is HELD (never shadow: shadow would restore removed access)
// Cold start (Phase 6a): while the first preflight has not finished, a request of an enforced group WAITS
// for it (bounded by the gate's timeout). On a timeout it passes through as shadow unless the state is known
// to be changed or undetermined, where a non-OWNER gets 503.
// Gate fault (Phase 6a): a fault inside the gate passes through as before when the request resolved in the
// baseline state or nothing indicates a changed or undetermined state; otherwise a non-OWNER on an enforced
// (or not yet known) group gets 503.
//
// Startup guard (Phase 6a, establishProcessPermissionRuntime, used by src/app.js and src/httpHandler.js):
// the state is read ONCE before the app is built:
//   CHANGED       a configured mode other than enforce on all 14 groups is REFUSED: enforce on all 14,
//                 a loud mode line and an F2 ACCESS_FLAG_REFUSED alert
//   UNDETERMINED  enforce on all 14, CLOSED (503 for non-OWNERs on enforced groups) until a re-check (at
//                 most every 5 s, started by a request, never awaited by it) reads a state; BASELINE or
//                 NOT_INSTALLED then gives the configured mode (off/shadow: the gate goes dormant)
//   BASELINE / NOT_INSTALLED  the configured mode, unchanged; while not enforcing on all groups the state is
//                 re-read at most every 60 s (outside the request; 7.4: baseline is never cached forever)
// Code that never calls establish (tests, scripts) keeps the Phase 4 behaviour and never reads the state
// before the first request.
// NOT protected by this guard: a database shared with processes that never call establish or that run older
// code (stage, preview deployments, an older release); they still treat a version > 0 as Phase 4 did.
// Phase 6b (the admin write APIs): its write flag must require PERMISSIONS_ENFORCE=enforce on ALL 14 groups
// in every process that serves the database, so no process can serve legacy answers once a change is saved.
//
// Phase 6b write flag, read once per process with the two settings above:
//   ACCESS_MGMT_WRITES_ENABLED  only "true" (trimmed, any case) turns it on; unset or empty: off; any other
//                               value: off with one warning (the value is never printed)
// runtime.writesPermitted() is true only when the flag is on AND the runtime was established (startup guard)
// AND both the configured and the effective mode enforce all 14 groups (a refusal-forced enforce-all does not
// count) AND the startup guard is not closed AND the latest preflight PASSED (held does not count).
// runtime.writesState() says why not: ACCESS_WRITES_DISABLED (flag off) or ACCESS_WRITES_NOT_ENFORCED.
//
// Writes: none to the seven access tables. The only write is the F2 `notification` row through the existing
// notifySystemAlert (approved in 11g, D5). Logs carry role, permission key, route pattern and group id only.

import { meetsRequirements } from "./routePermissions.js";
import {
    allocatedToRolesFor, candidatePagePermissionsFor, candidateViewFor, documentRemoveFor, documentUploadFor, filterAccessFor, mayEnterPoliceDate, mayUpdateStage, mayVerify, overviewViewFor,
} from "./permissionRules.js";
import { ROUTE_GROUP_IDS, groupOfRoute } from "./routeGroups.js";
import { ENFORCE_MODE, TIER_MESSAGE, createPermissionShadow, matchAdminRoute, permissionsEnforceMode } from "./permissionShadow.js";
import { ACCESS_STATE, RESOLVE_STATUS, createPermissionResolver, parseSettingsVersion } from "./permissionResolver.js";
import { ACCESS_SETTINGS_BASELINE_VERSION, seedAccessBaseline } from "./accessBaselineSeed.js";
import { ACCESS_CLASS, ACCESS_CLASS_REASON, classifyAccessState, classifyAccessStateWithin, createAccessLatch, isDangerousClass } from "./accessState.js";
import { parseAccessSnapshot } from "./accessSnapshot.js";
import { notifySystemAlert } from "../services/notificationEvents.js";
import { resolveDb } from "../utils/resolveClients.js";
import { safeErrorInfo } from "../utils/safeLog.js";
import { settleWithin } from "../utils/storageTimeout.js";

export const ACCESS_UNAVAILABLE_BODY = Object.freeze({ message: "Access temporarily unavailable. Please retry.", code: "ACCESS_UNAVAILABLE" });
export const RETRY_AFTER_SECONDS = "5";
// PREFLIGHT_HELD (Phase 6b): a failed preflight that holds enforcement (changed or undetermined state); a failure
// that leaves shadow (baseline, tables absent) keeps PREFLIGHT_FAILED and its text.
export const ALERT_ISSUE = Object.freeze({ UNAVAILABLE: "ACCESS_UNAVAILABLE", PREFLIGHT_FAILED: "ACCESS_PREFLIGHT_FAILED", PREFLIGHT_HELD: "ACCESS_PREFLIGHT_HELD", FLAG_REFUSED: "ACCESS_FLAG_REFUSED" });
export const PREFLIGHT_STATUS = Object.freeze({ PENDING: "pending", PASSED: "passed", FAILED: "failed" });
export const PREFLIGHT_CHECK = Object.freeze({
    TABLES: "access_tables_missing",
    VERSION: "settings_version_unreadable",
    OWNER: "no_active_owner",
    CHECKSUM: "baseline_checksum",
    REVISION_UNREADABLE: "revision_unreadable",
    VERSION_REGRESSED: "version_regressed",
    ERROR: "preflight_error",
});

// Re-check intervals of the startup guard (E): while closed (undetermined), and while not enforcing every group.
export const RECHECK_CLOSED_MS = 5000;
export const RECHECK_BASELINE_MS = 60_000;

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

const enforcesAllGroups = (config) => config.mode === ENFORCE_MODE.ENFORCE && config.enforcedGroups.length === ROUTE_GROUP_IDS.length;

// ---------------------------------------------------------------- the access-management write flag (Phase 6b)

export const WRITES_REASON = Object.freeze({ DISABLED: "ACCESS_WRITES_DISABLED", NOT_ENFORCED: "ACCESS_WRITES_NOT_ENFORCED" });

// { enabled, configured: null (unset or empty) | "true" | "invalid" }. Never prints the value.
export function parseWritesFlag(raw, logger = console) {
    const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (raw === undefined || raw === null || normalized === "") return Object.freeze({ enabled: false, configured: null });
    if (normalized === "true") return Object.freeze({ enabled: true, configured: "true" });
    logger.warn('ACCESS_MGMT_WRITES_ENABLED is set to a value other than "true"; access management writes stay off');
    return Object.freeze({ enabled: false, configured: "invalid" });
}

// ---------------------------------------------------------------- preflight

// latch: the process latch (accessState.js), optional. onClassified(accessClass): told the state class of each run.
export function createPreflight({ db = null, logger = console, alert = () => {}, now = Date.now, retryFailedMs = 5 * 60_000, recheckPassedMs = 30 * 60_000, queryTimeoutMs = 5000, latch = null, onClassified = null } = {}) {
    const state = { status: PREFLIGHT_STATUS.PENDING, check: null, at: null, runs: 0, accessClass: null, held: false };
    let running = null;

    // { failed: check name | null, accessClass }
    async function checks() {
        const client = await resolveDb(db);
        const query = (sql, ...params) => within(Promise.resolve().then(() => client.$queryRawUnsafe(sql, ...params)), queryTimeoutMs, "preflight query");
        // 1. Tables, then the version, positively read (through the latch).
        const classified = await classifyAccessState(client, { latch, queryTimeoutMs });
        const accessClass = classified.state;
        const fail = (check) => ({ failed: check, accessClass });
        if (classified.reason === ACCESS_CLASS_REASON.TABLES_UNREADABLE) throw classified.error ?? new Error("access tables unreadable");
        if (accessClass === ACCESS_CLASS.NOT_INSTALLED || classified.reason === ACCESS_CLASS_REASON.TABLES_PARTIAL) return fail(PREFLIGHT_CHECK.TABLES);
        if (accessClass === ACCESS_CLASS.UNDETERMINED) return fail(PREFLIGHT_CHECK.VERSION);
        const version = classified.version;
        // 2. At least one ACTIVE OWNER.
        const [owners] = await query(`SELECT count(*)::int AS n FROM "user" WHERE "role" = 'OWNER' AND "status" = 'ACTIVE'`);
        if (!(Number(owners?.n) > 0)) return fail(PREFLIGHT_CHECK.OWNER);
        // 3. Baseline: the seeded pairs equal the code baseline (the seed's dry run, a READ ONLY transaction).
        if (accessClass === ACCESS_CLASS.BASELINE) {
            const dryRun = await within(seedAccessBaseline(client, { apply: false }), queryTimeoutMs, "preflight checksum");
            const clean = Object.values(dryRun.before.byRole).every((role) => role.roleRowPresent && role.pairsMissing === 0 && role.pairsDifferent === 0);
            return clean ? fail(null) : fail(PREFLIGHT_CHECK.CHECKSUM);
        }
        // 4. Changed state: the history is intact and the version never went backwards.
        if (classified.reason === ACCESS_CLASS_REASON.VERSION_REGRESSED || version === ACCESS_SETTINGS_BASELINE_VERSION) return fail(PREFLIGHT_CHECK.VERSION_REGRESSED);
        let revision;
        try {
            const rows = await query(`SELECT "settings_version", "snapshot" FROM "access_config_revision" ORDER BY "id" DESC LIMIT 1`);
            revision = rows?.length === 1 ? rows[0] : null;
            if (revision) parseAccessSnapshot(revision.snapshot);
        } catch {
            revision = null;
        }
        if (!revision) return fail(PREFLIGHT_CHECK.REVISION_UNREADABLE);
        const revisionVersion = parseSettingsVersion(revision.settings_version);
        if (revisionVersion === null) return fail(PREFLIGHT_CHECK.REVISION_UNREADABLE);
        if (revisionVersion >= version) return fail(PREFLIGHT_CHECK.VERSION_REGRESSED);
        return fail(null);
    }

    async function run() {
        if (running) return running;
        running = (async () => {
            let failed;
            let accessClass = ACCESS_CLASS.UNDETERMINED;
            try {
                ({ failed, accessClass } = await checks());
            } catch (error) {
                failed = PREFLIGHT_CHECK.ERROR;
                accessClass = ACCESS_CLASS.UNDETERMINED;
                logger.warn("Permission enforcement preflight error", { errorType: safeErrorInfo(error).errorType });
            }
            const previous = state.status;
            state.runs += 1;
            state.at = now();
            state.status = failed ? PREFLIGHT_STATUS.FAILED : PREFLIGHT_STATUS.PASSED;
            state.check = failed ?? null;
            state.accessClass = accessClass;
            // Held: a failure in a changed or undetermined state keeps enforcing (shadow would restore removed access).
            state.held = Boolean(failed) && (isDangerousClass(accessClass) || latch?.latched() === true);
            if (failed) {
                logger.warn("Permission enforcement preflight failed", { check: failed });
                if (state.held) logger.warn("Permission enforcement held (changed or undetermined access state)", { check: failed });
                try {
                    alert(state.held ? ALERT_ISSUE.PREFLIGHT_HELD : ALERT_ISSUE.PREFLIGHT_FAILED);
                } catch {
                    // never thrown into the caller
                }
            } else if (previous !== PREFLIGHT_STATUS.PASSED) {
                logger.info("Permission enforcement preflight passed");
            }
            try {
                onClassified?.(accessClass);
            } catch {
                // never thrown into the caller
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

    const idle = () => (running ?? Promise.resolve()).then(() => undefined, () => undefined);

    return {
        run,
        maybeRun,
        passed: () => state.status === PREFLIGHT_STATUS.PASSED,
        // Passed, or failed in a changed / undetermined state (held): the gate enforces.
        enforcing: () => state.status === PREFLIGHT_STATUS.PASSED || state.held,
        // No run has finished yet (cold start).
        pending: () => state.status === PREFLIGHT_STATUS.PENDING,
        // Resolves when the first run has finished (starting it if nobody has).
        ready: () => {
            if (state.status === PREFLIGHT_STATUS.PENDING && !running) run().catch(() => {});
            return idle();
        },
        // The state class of the latest finished run (null before the first).
        lastClass: () => state.accessClass,
        state: () => ({ ...state }),
        // Resolves when no run is in progress (tests await a run a request started in the background).
        whenIdle: idle,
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

// control: the startup guard of an established runtime (createAccessControl) or null (Phase 4 behaviour:
// a gate only in enforce mode with groups). latch: the process latch, optional.
export function createPermissionGate({ config, control = null, latch = null, resolveFor, preflight, stats, logger = console, alert = () => {}, resolveTimeoutMs = 5000, afterRequest = null }) {
    if (!control && (!config || config.mode !== ENFORCE_MODE.ENFORCE || !config.enforcedGroups.length)) return null;
    const staticEnforced = control ? null : new Set(config.enforcedGroups);
    const enforces = (group) => (control ? control.enforces(group) : staticEnforced.has(group));

    // Anything indicating that removed access may exist: then nothing falls back to the legacy answer.
    const dangerous = (ctx) => latch?.latched() === true
        || control?.dangerous() === true
        || isDangerousClass(preflight.lastClass())
        || ctx.state === ACCESS_STATE.CHANGED
        || ctx.state === ACCESS_STATE.UNDETERMINED;

    const unavailable = (role, ctx, reason) => {
        stats.unavailable503[ctx.group ?? "unknown"] = (stats.unavailable503[ctx.group ?? "unknown"] ?? 0) + 1;
        logger.warn("Permission gate: access unavailable", { role, route: ctx.route, group: ctx.group, ...(reason ? { reason } : {}) });
        try {
            alert(ALERT_ISSUE.UNAVAILABLE);
        } catch {
            // never thrown into the request
        }
        return { status: 503, body: ACCESS_UNAVAILABLE_BODY, group: ctx.group, unavailable: true };
    };

    // What the gate does for this request: { pass: true } or { status, body, group }. ctx records how far it got.
    async function decide(req, ctx) {
        control?.maybeRecheck();
        const user = req.user;
        if (!user) return { pass: true };
        ctx.owner = user.role === "OWNER";
        const route = matchAdminRoute(req.method, pathOf(req));
        if (!route) return { pass: true };
        ctx.route = route.key;
        const group = groupOfRoute(route.key);
        ctx.group = group;
        if (!group || !enforces(group)) return { pass: true };
        ctx.enforced = true;
        // Startup guard, undetermined: closed until the state is read.
        if (control?.closed()) return ctx.owner ? { pass: true } : unavailable(user.role, ctx, "closed");
        preflight.maybeRun();
        // Cold start: wait for the first preflight (a revoked pair is never served as shadow meanwhile).
        if (preflight.pending() && !ctx.owner) {
            try {
                await within(preflight.ready(), resolveTimeoutMs, "permission preflight");
            } catch {
                // timed out: decided below
            }
        }
        if (preflight.pending()) {
            if (!ctx.owner && dangerous(ctx)) return unavailable(user.role, ctx, "preflight_pending");
            stats.preflightNotPassed += 1;
            return { pass: true };
        }
        if (!preflight.enforcing()) {
            stats.preflightNotPassed += 1;
            return { pass: true };
        }
        stats.checked[group] = (stats.checked[group] ?? 0) + 1;
        if (ctx.owner) return { pass: true };
        let resolved;
        try {
            resolved = await within(resolveFor(req, user), resolveTimeoutMs, "permission gate");
        } catch {
            resolved = { status: RESOLVE_STATUS.UNAVAILABLE };
        }
        ctx.state = resolved?.state ?? null;
        ctx.resolvedBaseline = resolved?.status === RESOLVE_STATUS.OK && resolved.state === ACCESS_STATE.BASELINE;
        if (resolved?.status !== RESOLVE_STATUS.OK || !(resolved.permissions instanceof Set)) {
            ctx.resolvedBaseline = false;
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
        return { pass: true, permissions: resolved.permissions, attributes: resolved.attributes };
    }

    // A fault inside the gate: as before (the existing checks still decide) when this request resolved in the
    // baseline state or nothing indicates a changed or undetermined state; else 503 for a non-OWNER whose
    // route is in an enforced group or whose group is not known yet.
    function onFault(req, ctx) {
        if (ctx.owner === true || ctx.resolvedBaseline) return { pass: true };
        const groupUnknown = ctx.group === undefined;
        let risky;
        try {
            risky = (ctx.enforced || groupUnknown) && dangerous(ctx);
        } catch {
            risky = Boolean(ctx.enforced || groupUnknown);
        }
        if (!risky) return { pass: true };
        try {
            return unavailable(req.user?.role, ctx, "gate_error");
        } catch {
            return { status: 503, body: ACCESS_UNAVAILABLE_BODY, group: ctx.group ?? null, unavailable: true };
        }
    }

    return async function permissionGate(req, res, next) {
        // Startup guard, configured off or shadow with the state baseline / not installed: one check, then on.
        if (control && control.dormant()) {
            control.maybeRecheck();
            return next();
        }
        const ctx = { owner: undefined, route: null, group: undefined, enforced: false, state: null, resolvedBaseline: false };
        let decision;
        try {
            decision = await decide(req, ctx);
        } catch (error) {
            stats.errors += 1;
            logger.warn("Permission gate error", { errorType: safeErrorInfo(error).errorType });
            decision = onFault(req, ctx);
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
            if (req.user && req.user.candidateScope === undefined && decision.attributes?.candidateScope) {
                req.user.candidateScope = decision.attributes.candidateScope;
            }
            return next();
        }
        res.locals.denySource = decision.unavailable ? "gate_unavailable" : "gate";
        if (decision.unavailable) res.set("Retry-After", RETRY_AFTER_SECONDS);
        res.set("Cache-Control", "no-store");
        return res.status(decision.status).json(decision.body);
    };
}

// ---------------------------------------------------------------- the startup guard (Phase 6a, E)

const ALL_GROUPS = Object.freeze([...ROUTE_GROUP_IDS]);

// The effective mode of an established runtime, from the configured mode and the access state.
// startup: the classification read before the app was built. classify(): a fresh classification (never throws).
// onChange({ refused: boolean newly, opened: boolean }): after every change of the effective mode.
export function createAccessControl({ configured, startup, latch, classify, now = Date.now, onChange = () => {}, recheckClosedMs = RECHECK_CLOSED_MS, recheckBaselineMs = RECHECK_BASELINE_MS }) {
    const configuredAll = enforcesAllGroups(configured);
    const s = { lastClass: startup.state, refused: null, closed: false, lastCheckAt: now(), checking: null };
    if (startup.state === ACCESS_CLASS.CHANGED && !configuredAll) s.refused = "changed";
    if (startup.state === ACCESS_CLASS.UNDETERMINED) {
        s.closed = true;
        if (!configuredAll) s.refused = "undetermined";
    }
    let effective;
    let enforcedSet;
    const recompute = () => {
        effective = s.refused
            ? Object.freeze({ mode: ENFORCE_MODE.ENFORCE, configured: configured.configured, enforcedGroups: ALL_GROUPS, refused: s.refused })
            : configured;
        enforcedSet = new Set(effective.mode === ENFORCE_MODE.ENFORCE ? effective.enforcedGroups : []);
    };
    recompute();

    // A classification (startup re-check, preflight, or the latch): only a positive read changes anything.
    function apply(classified) {
        const state = classified?.state;
        if (!state) return;
        const before = { refused: s.refused, closed: s.closed };
        if (state === ACCESS_CLASS.CHANGED) {
            s.lastClass = state;
            s.closed = false;
            if (!configuredAll) s.refused = "changed";
        } else if (state === ACCESS_CLASS.BASELINE || state === ACCESS_CLASS.NOT_INSTALLED) {
            // One way: once a change was seen in this process, a later read never restores the configured mode.
            if (latch?.latched() || s.refused === "changed") return;
            s.lastClass = state;
            if (s.closed) {
                s.closed = false;
                s.refused = null;
            }
        } else {
            return;
        }
        if (before.refused === s.refused && before.closed === s.closed) return;
        recompute();
        try {
            onChange({ refusedNow: s.refused === "changed" && before.refused !== "changed", opened: before.closed && !s.closed });
        } catch {
            // never thrown into the caller
        }
    }
    latch?.onLatched(() => apply({ state: ACCESS_CLASS.CHANGED }));

    const interval = () => {
        if (s.closed) return recheckClosedMs;
        if (s.refused === "changed" || configuredAll || latch?.latched()) return null;
        return recheckBaselineMs;
    };

    return {
        effective: () => effective,
        enforces: (group) => enforcedSet.has(group),
        closed: () => s.closed,
        dormant: () => !s.closed && effective.mode !== ENFORCE_MODE.ENFORCE,
        dangerous: () => s.closed || s.refused !== null || isDangerousClass(s.lastClass),
        lastClass: () => s.lastClass,
        apply,
        // On a request: re-read the state in the background when due; never awaited by the request.
        maybeRecheck() {
            const every = interval();
            if (every === null || s.checking || now() - s.lastCheckAt < every) return;
            s.lastCheckAt = now();
            s.checking = Promise.resolve()
                .then(() => classify())
                .then((classified) => apply(classified))
                .catch(() => {})
                .finally(() => {
                    s.checking = null;
                });
        },
        whenIdle: () => (s.checking ?? Promise.resolve()).then(() => undefined),
    };
}

// ---------------------------------------------------------------- the runtime (one per process)

// The startup line: the mode, PERMISSIONS_ENFORCE as configured (never another value), a refusal by the
// startup guard, the enforced groups and the preflight status when known.
export function formatModeLine(runtime) {
    const { mode, configured, enforcedGroups, refused } = runtime.config;
    const setting = configured === null ? "PERMISSIONS_ENFORCE=null" : configured === "invalid" ? "PERMISSIONS_ENFORCE=invalid" : `PERMISSIONS_ENFORCE="${configured}"`;
    if (mode === ENFORCE_MODE.OFF) return `Permission mode: off (${setting})`;
    const refusal = refused ? ` refused: settings version ${refused === "changed" ? "> 0" : "undetermined"}` : "";
    const groups = enforcedGroups.length ? enforcedGroups.join(",") : "none";
    const preflight = mode === ENFORCE_MODE.ENFORCE ? `, preflight=${runtime.preflight.state().status}${runtime.preflight.state().check ? `:${runtime.preflight.state().check}` : ""}` : "";
    const closed = runtime.control?.closed() ? ", closed" : "";
    return `Permission mode: ${mode} (${setting}${refusal}, groups=${groups}${preflight}${closed})`;
}

// env: { PERMISSIONS_ENFORCE, PERMISSIONS_ENFORCE_GROUPS, ACCESS_MGMT_WRITES_ENABLED } (only these are read). db: a Prisma client
// for the resolver and the preflight (null: the application's). alertDb: where F2 alerts are written
// (default: db). startup: the access state read before the app was built (establishPermissionRuntime);
// null (the default): the Phase 4 runtime, which never reads the state before the first request.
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
    startup = null,
    controlOptions = {},
} = {}) {
    const configured = parsePermissionConfig({ mode: env.PERMISSIONS_ENFORCE, groups: env.PERMISSIONS_ENFORCE_GROUPS }, logger);
    const writesFlag = parseWritesFlag(env.ACCESS_MGMT_WRITES_ENABLED, logger);
    const established = Boolean(startup && startup.state);
    const latch = createAccessLatch({ logger });
    if (established && typeof startup.version === "number") latch.observe(startup.version);

    // F2 alert: fire-and-forget, deduplicated per business day by notifySystemAlert, never throws.
    const alert = (issue) => {
        Promise.resolve()
            .then(() => resolveDb(alertDb === undefined ? db : alertDb))
            .then((client) => notify(client, { issue }))
            .catch(() => {});
    };

    let runtime = null;
    let preflight = null;
    const control = established
        ? createAccessControl({
            configured,
            startup,
            latch,
            now,
            classify: () => classifyAccessState(db, { latch, queryTimeoutMs: controlOptions.queryTimeoutMs ?? 5000 }),
            onChange: ({ refusedNow }) => {
                if (runtime) logger.warn(formatModeLine(runtime));
                if (refusedNow) alert(ALERT_ISSUE.FLAG_REFUSED);
                if (startPreflight && preflight && runtime?.config.mode === ENFORCE_MODE.ENFORCE && !control.closed() && preflight.pending()) preflight.run().catch(() => {});
            },
            ...controlOptions,
        })
        : null;
    const currentConfig = () => (control ? control.effective() : configured);
    const startupMode = currentConfig().mode;
    const off = !established && configured.mode === ENFORCE_MODE.OFF;
    const resolver = off ? null : createPermissionResolver({ db, logger, isChangedLatched: latch.latched, observeVersion: latch.observe, ...resolverOptions });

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

    const gateStats = { checked: {}, denied: {}, unavailable503: {}, preflightNotPassed: 0, errors: 0 };
    preflight = createPreflight({ db, logger, alert, now, latch, onClassified: control ? (accessClass) => control.apply({ state: accessClass }) : null, ...preflightOptions });

    let lastStatsAt = now();
    let shadow = null;
    const statsSnapshot = () => ({
        mode: currentConfig().mode,
        enforcedGroups: currentConfig().enforcedGroups,
        preflight: currentConfig().mode === ENFORCE_MODE.ENFORCE ? preflight.state().status : "not_used",
        shadow: shadow?.stats() ?? null,
        gate: { checked: { ...gateStats.checked }, denied: { ...gateStats.denied }, unavailable503: { ...gateStats.unavailable503 }, preflightNotPassed: gateStats.preflightNotPassed, errors: gateStats.errors },
    });
    // The periodic summary: emitted lazily (no timer) on the first request or evaluation after the interval.
    const maybeLogStats = () => {
        if (currentConfig().mode === ENFORCE_MODE.OFF || now() - lastStatsAt < statsIntervalMs) return;
        lastStatsAt = now();
        logger.info("Permission stats", statsSnapshot());
    };

    const shadowMode = established ? startupMode : configured.mode;
    const innerShadow = shadowMode === ENFORCE_MODE.OFF ? null : createPermissionShadow({ mode: shadowMode, resolver, logger, resolveFor, afterEvaluation: maybeLogStats, ...shadowOptions });
    if (innerShadow && established && configured.mode === ENFORCE_MODE.OFF) {
        // Configured off, refused at startup: the shadow stops observing once the configured mode applies again.
        shadow = (req, res, next) => (currentConfig().mode === ENFORCE_MODE.OFF ? next() : innerShadow(req, res, next));
        shadow.stats = innerShadow.stats;
    } else {
        shadow = innerShadow;
    }
    const gate = createPermissionGate({ config: configured, control, latch, resolveFor, preflight, stats: gateStats, logger, alert, afterRequest: maybeLogStats, ...gateOptions });

    // Phase 6b: whether the access-management APIs may write now (see the header). Read on every call.
    const writesState = () => {
        if (!writesFlag.enabled) return { enabled: false, reason: WRITES_REASON.DISABLED };
        const effective = currentConfig();
        const enforcedEverywhere = established
            && enforcesAllGroups(configured)
            && enforcesAllGroups(effective)
            && !effective.refused
            && !control.closed()
            && preflight.state().status === PREFLIGHT_STATUS.PASSED;
        return enforcedEverywhere ? { enabled: true, reason: null } : { enabled: false, reason: WRITES_REASON.NOT_ENFORCED };
    };

    runtime = {
        get config() {
            return currentConfig();
        },
        configured,
        writesFlag,
        writesState,
        writesPermitted: () => writesState().enabled,
        established,
        control,
        latch,
        resolver,
        shadow,
        gate,
        preflight,
        alert,
        statsSnapshot,
        maybeLogStats,
        resolveFor,
    };
    const shouldStart = established ? currentConfig().mode === ENFORCE_MODE.ENFORCE && !control.closed() : Boolean(gate);
    if (shouldStart && startPreflight) preflight.run().catch(() => {});
    return runtime;
}

// Reads the access state once (bounded by timeoutMs) and builds the runtime from it (the startup guard).
// Never throws: a state that cannot be read is UNDETERMINED.
export async function establishPermissionRuntime({ env = process.env, db = null, logger = console, timeoutMs = 5000, ...options } = {}) {
    const startup = await classifyAccessStateWithin(db, { timeoutMs, logger });
    if (startup.state === ACCESS_CLASS.UNDETERMINED) logger.warn("Access state undetermined at startup", { reason: startup.reason ?? "unknown" });
    const runtime = createPermissionRuntime({ env, db, logger, startup, ...options });
    if (runtime.config.refused || runtime.control?.closed()) logger.warn(formatModeLine(runtime));
    if (runtime.config.refused) runtime.alert(ALERT_ISSUE.FLAG_REFUSED);
    return runtime;
}

let processRuntime = null;
let processEstablishing = null;
// The only environment values the runtime reads.
const processEnv = () => ({
    PERMISSIONS_ENFORCE: process.env.PERMISSIONS_ENFORCE,
    PERMISSIONS_ENFORCE_GROUPS: process.env.PERMISSIONS_ENFORCE_GROUPS,
    ACCESS_MGMT_WRITES_ENABLED: process.env.ACCESS_MGMT_WRITES_ENABLED,
});
// The process's runtime, built once from the environment (the configuration is read once per process).
// When establishProcessPermissionRuntime ran first (src/app.js, src/httpHandler.js), it is that runtime.
export function getProcessPermissionRuntime() {
    processRuntime ??= createPermissionRuntime({ env: processEnv() });
    return processRuntime;
}

// The process entries await this before createApp(): the environment is read once and the access state once,
// with a time limit. A runtime built earlier (getProcessPermissionRuntime) is kept as it is.
export function establishProcessPermissionRuntime({ timeoutMs = 5000 } = {}) {
    if (processRuntime) return Promise.resolve(processRuntime);
    processEstablishing ??= establishPermissionRuntime({ env: processEnv(), timeoutMs })
        .then((runtime) => {
            processRuntime ??= runtime;
            return processRuntime;
        });
    return processEstablishing;
}

// The access-management writes line (Phase 6b), logged on its own line after the mode line (which is unchanged).
// Never prints an environment value.
export function formatWritesLine(runtime) {
    const flag = runtime.writesFlag ?? { enabled: false, configured: null };
    const setting = flag.configured === null ? "ACCESS_MGMT_WRITES_ENABLED=null" : flag.configured === "invalid" ? "ACCESS_MGMT_WRITES_ENABLED=invalid" : 'ACCESS_MGMT_WRITES_ENABLED="true"';
    if (!flag.enabled) return `Access management writes: off (${setting})`;
    const state = typeof runtime.writesState === "function" ? runtime.writesState() : { enabled: false, reason: WRITES_REASON.NOT_ENFORCED };
    return `Access management writes: ${state.enabled ? "permitted" : `refused, ${state.reason}`} (${setting})`;
}

// The startup line (src/app.js, src/httpHandler.js).
export function logPermissionMode(runtime = getProcessPermissionRuntime(), logger = console) {
    logger.info(formatModeLine(runtime));
}
