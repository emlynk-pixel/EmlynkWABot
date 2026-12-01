// Shadow mode (access-notification-audit.md section 4.2 step 3). PERMISSIONS_ENFORCE = off | shadow |
// enforce. Unset, empty or unknown: off. With enforce, the groups in PERMISSIONS_ENFORCE_GROUPS are
// gated (permissionEnforcement.js, after the preflight passes); every group is still observed here.
//
// off     nothing is mounted (createApp.js): no code runs per request.
// shadow  the existing role checks keep deciding every request. After the response has been SENT
//         ('finish'), the resolver computes the user's permissions and the decision they would give;
//         a disagreement is logged ("Permission shadow mismatch"). Per request, in the hot path, only:
//         a res.json wrapper that keeps a few fields of the body in memory (status code, `code`,
//         `message`, the candidate page flags, `allocatedTo` roles, the Overview view) and a 'finish'
//         listener. Everything else runs later (setImmediate), off the request, with a hard timeout
//         and a cap on concurrent evaluations; any error is swallowed and counted. It never changes a
//         status, a body or a header, never throws into a request and never writes to the database.
//
// Log lines carry the role, the permission key(s), the route (METHOD + pattern) and the check name
// only: never a user id, email, token, path parameter, query string or body.

import { ADMIN_ROUTE_PERMISSIONS, meetsRequirements } from "./routePermissions.js";
import {
    allocatedToRolesFor, candidatePagePermissionsFor, candidateViewFor, documentRemoveFor, documentUploadFor, mayEnterPoliceDate, mayUpdateStage, mayVerify, overviewViewFor,
} from "./permissionRules.js";
import { RESOLVE_STATUS } from "./permissionResolver.js";
import { canAssignRole, isValidRole } from "../middleware/requireRole.js";
import { parseFinalizeUploadBody, parseUploadTargetBody } from "../services/candidateService.js";
import { safeErrorInfo } from "../utils/safeLog.js";
import { settleWithin } from "../utils/storageTimeout.js";

export const ENFORCE_MODE = Object.freeze({ OFF: "off", SHADOW: "shadow", ENFORCE: "enforce" });

// The global mode from PERMISSIONS_ENFORCE: off | shadow | enforce (unset, empty or unknown: off, an
// unknown value with one warning). Whether enforce gates anything depends on PERMISSIONS_ENFORCE_GROUPS
// (permissionEnforcement.js parsePermissionConfig): with no valid group it behaves exactly like shadow.
export function permissionsEnforceMode(value = process.env.PERMISSIONS_ENFORCE, logger = console) {
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (normalized === ENFORCE_MODE.SHADOW) return ENFORCE_MODE.SHADOW;
    if (normalized === ENFORCE_MODE.ENFORCE) return ENFORCE_MODE.ENFORCE;
    if (normalized && normalized !== ENFORCE_MODE.OFF) logger.warn("PERMISSIONS_ENFORCE has an unknown value; treated as off");
    return ENFORCE_MODE.OFF;
}

// ---------------------------------------------------------------- route matching

const ROUTES = Object.entries(ADMIN_ROUTE_PERMISSIONS).map(([key, requirements]) => {
    const [method, pattern] = key.split(" ");
    return { key, method, requirements, segments: pattern.split("/").filter(Boolean) };
});

const decode = (segment) => {
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
};

// The ADMIN_ROUTE_PERMISSIONS entry for a request: { key, requirements, params } or null. Matching is
// Express's default (case-insensitive, trailing slash ignored, HEAD served by GET). When two patterns
// match, the one with a literal segment earlier wins (as the routers register them).
export function matchAdminRoute(method, path) {
    const verb = method === "HEAD" ? "GET" : method;
    const parts = String(path ?? "").split("?")[0].split("/").filter(Boolean);
    let best = null;
    let bestScore = null;
    for (const route of ROUTES) {
        if (route.method !== verb || route.segments.length !== parts.length) continue;
        const params = {};
        const score = [];
        let ok = true;
        for (let i = 0; i < parts.length; i += 1) {
            const segment = route.segments[i];
            if (segment.startsWith(":")) {
                params[segment.slice(1)] = decode(parts[i]);
                score.push(0);
            } else if (segment.toLowerCase() === parts[i].toLowerCase()) {
                score.push(1);
            } else {
                ok = false;
                break;
            }
        }
        if (!ok) continue;
        if (!bestScore || score.join("") > bestScore.join("")) {
            best = { key: route.key, requirements: route.requirements, params };
            bestScore = score;
        }
    }
    return best;
}

// ---------------------------------------------------------------- the comparison (pure)

const A = "/api/admin";
const CANDIDATE_PAGE = `GET ${A}/candidates/:passportId`;
const OVERVIEW = `GET ${A}/overview`;
const STAGE = `PUT ${A}/candidates/:passportId/stages/:stage`;
const VERIFICATION = `POST ${A}/candidates/:passportId/verification`;
const UPLOAD_TARGET = `POST ${A}/candidates/:passportId/documents/upload-target`;
const FINALIZE = `POST ${A}/candidates/:passportId/documents/finalize`;
const REMOVE_DOCUMENT = `POST ${A}/candidates/:passportId/documents/:documentId/remove`;
const INVITE = `POST ${A}/users/invite`;
const POLICE_DATE_ROUTES = new Set([`POST ${A}/review/:reviewId/approve`, `POST ${A}/review/:reviewId/replace-verified`, `POST ${A}/review/:reviewId/keep-as-version`]);

// The body requireRole answers (middleware/requireRole.js INSUFFICIENT_ROLE); the gate reuses it.
export const TIER_MESSAGE = "Insufficient permissions";
// Refusals decided by rules that stay fixed in code (user hierarchy, import ownership): not compared.
const FIXED_IN_CODE_CODES = new Set(["NOT_YOUR_IMPORT", "OWNER_REQUIRED", "OWNER_LOCKED", "FORBIDDEN", "ACCOUNT_NOT_ACTIVE"]);

const flatKeys = (requirements) => requirements.flat().join("|");
const sendsPoliceDate = (body) => Boolean(body) && body.policeSubmittedDate !== undefined && body.policeSubmittedDate !== null && body.policeSubmittedDate !== "";
const uploadTypeOf = (routeKey, body) => {
    const parsed = routeKey === UPLOAD_TARGET ? parseUploadTargetBody(body) : parseFinalizeUploadBody(body);
    return parsed.errors ? null : parsed.values.documentType;
};

const match = (check) => ({ outcome: "match", check });
const skipped = (reason) => ({ outcome: "skipped", reason });
const mismatch = (check, permission, legacy, resolver) => ({ outcome: "mismatch", check, permission, legacy, resolver });

// A handler-level refusal the resolver predicts for this request, or null when the route has none.
// Returns true (the resolver also refuses), false (the resolver would allow) or null (not applicable).
function handlerRefuses({ route, permissions, user, body }) {
    switch (route.key) {
        case STAGE: return !mayUpdateStage(permissions, route.params.stage);
        case VERIFICATION: return !mayVerify(permissions, body?.kind);
        case UPLOAD_TARGET:
        case FINALIZE: {
            const type = uploadTypeOf(route.key, body);
            return type === null ? null : documentUploadFor(permissions, type) === "forbidden";
        }
        case INVITE: {
            const requested = typeof body?.role === "string" ? body.role.trim().toUpperCase() : "";
            return isValidRole(requested) && !canAssignRole(user.role, requested) ? "fixed" : null;
        }
        default: return null;
    }
}

// Compares the decision the existing code made (observed) with the one the resolver's permissions give.
// observed: { status, summary: { code, message, hasPermissions, permissions, hasAllocatedTo, allocatedToRoles, view, canChooseView } }.
export function compareDecision({ route, permissions, user, query = {}, body, observed }) {
    const status = observed?.status;
    if (!route) return skipped("no_route");
    if (typeof status !== "number" || status < 200 || status === 401) return skipped("not_comparable");
    const summary = observed.summary ?? {};
    const routeAllowed = meetsRequirements(permissions, route.requirements);
    // A server error with req.user set happened after the role tier let the request through (no
    // middleware before a tier can fail with 5xx once the user is loaded): only the tier is compared.
    if (status >= 500) return routeAllowed ? match("route_before_error") : mismatch("route", flatKeys(route.requirements), "allow", "deny");
    const tierRefusal = status === 403 && summary.message === TIER_MESSAGE && !summary.code;

    if (!routeAllowed) {
        return tierRefusal ? match("route") : mismatch("route", flatKeys(route.requirements), "allow", "deny");
    }

    if (status === 403) {
        const code = summary.code;
        if (code && FIXED_IN_CODE_CODES.has(code)) return skipped("fixed_in_code");
        if (code === "VISA_SUBMISSION_FORBIDDEN") {
            if (route.key === REMOVE_DOCUMENT) return permissions.has("visa.submit") ? mismatch("visa", "visa.submit", "deny", "allow") : match("visa");
            if (route.key === UPLOAD_TARGET || route.key === FINALIZE) {
                const type = uploadTypeOf(route.key, body);
                if (type === null) return skipped("not_comparable");
                return documentUploadFor(permissions, type) === "visa_forbidden" ? match("visa") : mismatch("visa", "visa.submit", "deny", "allow");
            }
            return skipped("unclassified_403");
        }
        if (code === "VERIFICATION_FORBIDDEN") return mayVerify(permissions, body?.kind) ? mismatch("verify", "candidates.verify_documents|candidates.verify_details", "deny", "allow") : match("verify");
        if (code === "POLICE_DATE_ADMIN_ONLY") return mayEnterPoliceDate(permissions) ? mismatch("police_date", "review.police_date", "deny", "allow") : match("police_date");
        if (route.key === OVERVIEW && summary.message === "Forbidden") {
            return overviewViewFor(permissions, query.view ?? null).forbidden ? match("overview_view") : mismatch("overview_view", "overview.view_system|overview.view_full|overview.view_own", "deny", "allow");
        }
        if (tierRefusal) {
            const refuses = handlerRefuses({ route, permissions, user, body });
            if (refuses === "fixed") return skipped("fixed_in_code");
            if (refuses === true) return match("handler_rule");
            return mismatch(refuses === false ? "handler_rule" : "route", flatKeys(route.requirements), "deny", "allow");
        }
        return skipped("unclassified_403");
    }

    // The route tier let the request through, as the resolver would. On success, also the rules whose
    // result is visible in the response or implied by the success.
    if (status >= 200 && status < 300) {
        const ruleMismatch = successRuleMismatch({ route, permissions, query, body, summary });
        if (ruleMismatch) return ruleMismatch;
    }
    return match("route");
}

function successRuleMismatch({ route, permissions, query, body, summary }) {
    if (route.key === CANDIDATE_PAGE) {
        const expected = candidateViewFor(permissions);
        const actual = summary.hasPermissions ? "full" : "registration";
        if (expected !== actual) return mismatch("candidate_view", "candidates.view|candidates.view_registration", actual, expected ?? "none");
    }
    if (summary.hasPermissions) {
        const expected = candidatePagePermissionsFor(permissions);
        for (const [flag, key] of [["verifyDocuments", "candidates.verify_documents"], ["verifyDetails", "candidates.verify_details"], ["visaSubmission", "visa.submit"]]) {
            if (summary.permissions?.[flag] !== expected[flag]) return mismatch("candidate_page_flags", key, String(summary.permissions?.[flag]), String(expected[flag]));
        }
    }
    if (summary.isCandidateView) {
        const roles = allocatedToRolesFor(permissions);
        const key = "candidates.see_allocated_to_all|candidates.see_allocated_to_staff|candidates.see_allocated_to_analysts";
        if ((roles !== undefined) !== Boolean(summary.hasAllocatedTo)) return mismatch("allocated_to", key, summary.hasAllocatedTo ? "shown" : "hidden", roles !== undefined ? "shown" : "hidden");
        if (Array.isArray(roles) && (summary.allocatedToRoles ?? []).some((role) => !roles.includes(role))) return mismatch("allocated_to", key, "wider", "narrower");
    }
    if (route.key === OVERVIEW) {
        const expected = overviewViewFor(permissions, query.view ?? null);
        if (expected.forbidden) return mismatch("overview_view", "overview.view_system|overview.view_full|overview.view_own", "allow", "deny");
        const label = (view, canChoose) => `${view}${canChoose ? "+picker" : ""}`;
        if (expected.view !== summary.view || expected.canChooseView !== summary.canChooseView) return mismatch("overview_view", "overview.view_system|overview.view_full|overview.view_own", label(summary.view, summary.canChooseView), label(expected.view, expected.canChooseView));
    }
    if (route.key === STAGE && !mayUpdateStage(permissions, route.params.stage)) return mismatch("handler_rule", "candidates.stage_all|candidates.stage_details", "allow", "deny");
    if (route.key === VERIFICATION && !mayVerify(permissions, body?.kind)) return mismatch("verify", "candidates.verify_documents|candidates.verify_details", "allow", "deny");
    if (route.key === UPLOAD_TARGET || route.key === FINALIZE) {
        const type = uploadTypeOf(route.key, body);
        if (type !== null && documentUploadFor(permissions, type) !== "allowed") return mismatch("document_upload", "candidate_documents.upload|candidate_documents.upload_registration|visa.submit", "allow", "deny");
    }
    if (route.key === REMOVE_DOCUMENT && documentRemoveFor(permissions, null) === "forbidden") return mismatch("document_remove", "candidate_documents.remove", "allow", "deny");
    if (POLICE_DATE_ROUTES.has(route.key) && sendsPoliceDate(body) && !mayEnterPoliceDate(permissions)) return mismatch("police_date", "review.police_date", "allow", "deny");
    return null;
}

// What the shadow keeps of a JSON body: a few fields, never personal data, never logged.
export function summarizeBody(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return {};
    const flags = body.permissions && typeof body.permissions === "object" && !Array.isArray(body.permissions) && "verifyDocuments" in body.permissions ? body.permissions : null;
    return {
        code: typeof body.code === "string" ? body.code : undefined,
        message: typeof body.message === "string" ? body.message : undefined,
        hasPermissions: Boolean(flags),
        permissions: flags ? { verifyDocuments: flags.verifyDocuments, verifyDetails: flags.verifyDetails, visaSubmission: flags.visaSubmission } : undefined,
        isCandidateView: Boolean(body.candidate && typeof body.candidate === "object" && Array.isArray(body.stages)),
        hasAllocatedTo: Object.hasOwn(body, "allocatedTo"),
        allocatedToRoles: Array.isArray(body.allocatedTo) ? body.allocatedTo.map((entry) => entry?.role).filter((role) => typeof role === "string") : [],
        view: typeof body.view === "string" ? body.view : undefined,
        canChooseView: typeof body.canChooseView === "boolean" ? body.canChooseView : undefined,
    };
}

// ---------------------------------------------------------------- the middleware

// A bounded wait (the existing helper, utils/storageTimeout.js settleWithin; it touches no data).
async function withTimeout(promise, ms) {
    const settled = await settleWithin(Promise.resolve(promise).then((value) => ({ answered: true, value })), ms, "permission shadow");
    if (settled?.answered) return settled.value;
    throw new Error("shadow evaluation timed out");
}

const pathOf = (req) => {
    const url = String(req.originalUrl ?? req.url ?? "");
    const end = url.indexOf("?");
    return end === -1 ? url : url.slice(0, end);
};

// null when mode is not shadow (createApp.js then mounts nothing).
export function createPermissionShadow({
    mode,
    resolver,
    logger = console,
    evaluationTimeoutMs = 3000,
    maxInFlight = 2,
    logIntervalMs = 60_000,
    schedule = setImmediate,
    now = Date.now,
    onResult = null,
    // (req, user) -> resolution. permissionEnforcement.js passes one shared per request, so a request the
    // gate already resolved is not queried twice.
    resolveFor = null,
    // Called after each evaluation (the periodic stats line, permissionEnforcement.js).
    afterEvaluation = null,
} = {}) {
    if ((mode !== ENFORCE_MODE.SHADOW && mode !== ENFORCE_MODE.ENFORCE) || !resolver) return null;
    const resolveUser = resolveFor ?? ((req, user) => resolver.resolve({ adminId: user.adminId, role: user.role }));
    // done: evaluations finished (whatever the outcome); the other counters say how they ended.
    // denySource: who answered each 403 ("gate" is set by the gate; "tier" = the requireRole body,
    // which an in-handler rule with the same body cannot be told apart from; "handler" = a coded refusal).
    const stats = { done: 0, evaluated: 0, matched: 0, mismatched: 0, skipped: 0, skippedBusy: 0, unavailable: 0, errors: 0, denySource: { gate: 0, tier: 0, handler: 0 } };
    let inFlight = 0;
    const lastLogged = new Map();
    const throttled = (message, fields) => {
        const id = `${message}|${fields.role}|${fields.route}|${fields.check ?? ""}|${fields.permission ?? ""}`;
        const at = now();
        if (lastLogged.has(id) && at - lastLogged.get(id) < logIntervalMs) return;
        if (lastLogged.size > 5000) lastLogged.clear();
        lastLogged.set(id, at);
        logger.warn(message, fields);
    };

    async function evaluate(req, observed) {
        const user = req.user;
        const route = matchAdminRoute(req.method, pathOf(req));
        if (!user || !route) {
            stats.skipped += 1;
            return;
        }
        if (inFlight >= maxInFlight) {
            stats.skippedBusy += 1;
            return;
        }
        inFlight += 1;
        try {
            const resolved = await withTimeout(resolveUser(req, user), evaluationTimeoutMs);
            stats.evaluated += 1;
            if (resolved.status !== RESOLVE_STATUS.OK) {
                stats.unavailable += 1;
                throttled("Permission shadow: permissions unavailable", { role: user.role, route: route.key, state: resolved.state });
                onResult?.({ role: user.role, route: route.key, outcome: "unavailable" });
                return;
            }
            const result = compareDecision({ route, permissions: resolved.permissions, user, query: req.query ?? {}, body: req.body, observed });
            if (result.outcome === "match") stats.matched += 1;
            else if (result.outcome === "skipped") stats.skipped += 1;
            else {
                stats.mismatched += 1;
                throttled("Permission shadow mismatch", { role: user.role, route: route.key, check: result.check, permission: result.permission, legacy: result.legacy, resolver: result.resolver, source: resolved.source });
            }
            onResult?.({ role: user.role, route: route.key, status: observed.status, ...result, source: resolved.source });
        } catch (error) {
            stats.errors += 1;
            throttled("Permission shadow: evaluation failed", { role: user.role, route: route.key, errorType: safeErrorInfo(error).errorType });
        } finally {
            inFlight -= 1;
        }
    }

    const middleware = (req, res, next) => {
        try {
            const observed = { status: null, summary: undefined };
            const originalJson = res.json;
            res.json = function shadowJson(...args) {
                try {
                    observed.summary = summarizeBody(args[0]);
                } catch {
                    observed.summary = undefined;
                }
                return originalJson.apply(this, args);
            };
            res.once("finish", () => {
                try {
                    observed.status = res.statusCode;
                    // Internal only (res.locals is never serialized): who answered a 403.
                    if (observed.status === 403 && res.locals) {
                        res.locals.denySource ??= observed.summary?.message === TIER_MESSAGE && !observed.summary?.code ? "tier" : "handler";
                        if (Object.hasOwn(stats.denySource, res.locals.denySource)) stats.denySource[res.locals.denySource] += 1;
                    }
                    schedule(() => {
                        evaluate(req, observed).catch(() => { stats.errors += 1; }).finally(() => {
                            stats.done += 1;
                            try {
                                afterEvaluation?.();
                            } catch {
                                stats.errors += 1;
                            }
                        });
                    });
                } catch {
                    stats.errors += 1;
                }
            });
        } catch {
            stats.errors += 1;
        }
        next();
    };
    middleware.stats = () => ({ ...stats, denySource: { ...stats.denySource }, inFlight });
    return middleware;
}
