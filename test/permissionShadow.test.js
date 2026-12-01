// Phase 3 shadow mode and /auth/me permissions (access-notification-audit.md sections 4.2 step 3 and 6,
// 8.2), through the real createApp, admin router, services and Prisma client on a throwaway PGlite
// database with the Phase 2 migration and seed. No real database is reached.
//
// - PERMISSIONS_ENFORCE parsing: off by default, "enforce" not available (treated as off).
// - Parity: every route of ADMIN_ROUTE_PERMISSIONS x the six roles, plus the handler-rule variants,
//   with shadow on: zero mismatches.
// - A deliberately wrong pair (PGlite) is logged as a mismatch (role, route, key only); reverted: clean.
// - Responses are identical with shadow off, on, and with a resolver that throws, rejects or hangs.
// - /auth/me: `permissions` added when they can be determined, left out otherwise; nothing else changes.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createPermissionRuntime } from "../src/access/permissionEnforcement.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { ALL_ROLES } from "../src/middleware/requireRole.js";
import { CANDIDATE_STAGES, REGISTRATION_DOCUMENT_TYPES } from "../src/services/candidateService.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { baselinePermissions } from "../src/access/permissionBaseline.js";
import { ADMIN_ROUTE_PERMISSIONS } from "../src/access/routePermissions.js";
import { createPermissionResolver } from "../src/access/permissionResolver.js";
import { ENFORCE_MODE, compareDecision, createPermissionShadow, matchAdminRoute, permissionsEnforceMode, summarizeBody } from "../src/access/permissionShadow.js";

const recorder = () => {
    const lines = [];
    return { lines, warn: (message, fields) => lines.push({ message, fields }) };
};
const sorted = (set) => [...set].sort();

// ---------------------------------------------------------------- pure parts

describe("PERMISSIONS_ENFORCE", () => {
    test("off unless shadow or enforce (case-insensitive, trimmed); enforce with no warning; unknown values off (one warning)", () => {
        for (const value of [undefined, null, "", "off", "OFF", " off "]) {
            const logger = recorder();
            assert.equal(permissionsEnforceMode(value, logger), ENFORCE_MODE.OFF, String(value));
            assert.equal(logger.lines.length, 0);
        }
        for (const value of ["shadow", "SHADOW", " Shadow "]) assert.equal(permissionsEnforceMode(value, recorder()), ENFORCE_MODE.SHADOW);
        for (const value of ["enforce", "ENFORCE", " Enforce "]) {
            const logger = recorder();
            assert.equal(permissionsEnforceMode(value, logger), ENFORCE_MODE.ENFORCE, value);
            assert.equal(logger.lines.length, 0, value);
        }
        for (const value of ["on", "true", "1"]) {
            const logger = recorder();
            assert.equal(permissionsEnforceMode(value, logger), ENFORCE_MODE.OFF, value);
            assert.equal(logger.lines.length, 1, value);
        }
    });

    test("off mounts nothing (nothing runs per request); shadow mounts the shadow and no gate; enforce with groups mounts the shadow and the gate; enforce with no valid group behaves as shadow", () => {
        const runtime = (env) => createPermissionRuntime({ env, logger: { warn() {}, info() {} }, startPreflight: false });
        for (const env of [{}, { PERMISSIONS_ENFORCE: "off" }, { PERMISSIONS_ENFORCE: "nonsense" }]) {
            const off = runtime(env);
            assert.equal(off.shadow, null, JSON.stringify(env));
            assert.equal(off.gate, null, JSON.stringify(env));
        }
        const shadow = runtime({ PERMISSIONS_ENFORCE: "shadow", PERMISSIONS_ENFORCE_GROUPS: "reports" });
        assert.equal(typeof shadow.shadow, "function");
        assert.equal(shadow.gate, null);
        const enforce = runtime({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "reports,users" });
        assert.equal(typeof enforce.shadow, "function");
        assert.equal(typeof enforce.gate, "function");
        const noGroups = runtime({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "nope" });
        assert.equal(typeof noGroups.shadow, "function");
        assert.equal(noGroups.gate, null);
        assert.equal(createPermissionShadow({ mode: "off", resolver: { resolve: () => assert.fail("never called") } }), null);
    });
});

describe("route matching", () => {
    test("every ADMIN_ROUTE_PERMISSIONS pattern matches itself (params filled in); literal segments win; Express-style case, slash and HEAD", () => {
        for (const key of Object.keys(ADMIN_ROUTE_PERMISSIONS)) {
            const [method, pattern] = key.split(" ");
            const path = pattern.replace(/:(\w+)/g, (_, name) => `x-${name}`);
            const found = matchAdminRoute(method, `${path}?q=1`);
            assert.equal(found?.key, key, key);
        }
        assert.equal(matchAdminRoute("GET", "/api/admin/settings/sheet-sync/import/active").key, "GET /api/admin/settings/sheet-sync/import/active");
        assert.equal(matchAdminRoute("GET", "/api/admin/settings/sheet-sync/import/abc").key, "GET /api/admin/settings/sheet-sync/import/:importId");
        assert.equal(matchAdminRoute("GET", "/API/Admin/Candidates/").key, "GET /api/admin/candidates");
        assert.equal(matchAdminRoute("HEAD", "/api/admin/jobs").key, "GET /api/admin/jobs");
        assert.deepEqual(matchAdminRoute("PUT", "/api/admin/candidates/P%20X/stages/TEST_DETAILS").params, { passportId: "P X", stage: "TEST_DETAILS" });
        assert.equal(matchAdminRoute("GET", "/api/admin/nope"), null);
        assert.equal(matchAdminRoute("DELETE", "/api/admin/candidates"), null);
    });
});

describe("compareDecision (pure)", () => {
    const route = (key, params = {}) => ({ ...matchAdminRoute(key.split(" ")[0], key.split(" ")[1].replace(/:(\w+)/g, (_, n) => params[n] ?? `x-${n}`)) });
    const tier = { status: 403, summary: { message: "Insufficient permissions" } };
    const rd = baselinePermissions("REGISTRATION_DESK");
    const an = baselinePermissions("ANALYST");

    test("route tier: both deny / both allow match; a disagreement either way is a mismatch", () => {
        const r = route("GET /api/admin/audit-logs");
        assert.equal(compareDecision({ route: r, permissions: an, user: { role: "ANALYST" }, observed: tier }).outcome, "match");
        assert.equal(compareDecision({ route: r, permissions: baselinePermissions("ADMIN"), user: { role: "ADMIN" }, observed: { status: 200, summary: {} } }).outcome, "match");
        assert.deepEqual(compareDecision({ route: r, permissions: an, user: { role: "ANALYST" }, observed: { status: 200, summary: {} } }), { outcome: "mismatch", check: "route", permission: "audit_logs.view", legacy: "allow", resolver: "deny" });
        assert.equal(compareDecision({ route: r, permissions: baselinePermissions("ADMIN"), user: { role: "ADMIN" }, observed: tier }).legacy, "deny");
    });

    test("handler rules that answer the same 403 body as the tier: stage, RD document types (resolver predicts them)", () => {
        assert.equal(compareDecision({ route: route("PUT /api/admin/candidates/:passportId/stages/:stage", { stage: "TEST_DETAILS" }), permissions: rd, user: { role: "REGISTRATION_DESK" }, observed: tier }).outcome, "match");
        assert.equal(compareDecision({ route: route("PUT /api/admin/candidates/:passportId/stages/:stage", { stage: "CANDIDATE_DETAILS" }), permissions: rd, user: { role: "REGISTRATION_DESK" }, observed: tier }).outcome, "mismatch");
        const body = { type: "MEDICAL", mimeType: "application/pdf", fileName: "f", fileSize: 10 };
        assert.equal(compareDecision({ route: route("POST /api/admin/candidates/:passportId/documents/upload-target"), permissions: rd, user: { role: "REGISTRATION_DESK" }, body, observed: tier }).outcome, "match");
    });

    test("coded refusals: visa, verification, police date, Overview; fixed-in-code refusals are not compared; 5xx and 401 are not compared", () => {
        const visa = { status: 403, summary: { message: "Insufficient permissions", code: "VISA_SUBMISSION_FORBIDDEN" } };
        const body = { type: "VISA_SUBMISSION", mimeType: "application/pdf", fileName: "f", fileSize: 10 };
        assert.equal(compareDecision({ route: route("POST /api/admin/candidates/:passportId/documents/upload-target"), permissions: an, user: { role: "ANALYST" }, body, observed: visa }).outcome, "match");
        assert.equal(compareDecision({ route: route("POST /api/admin/candidates/:passportId/documents/upload-target"), permissions: baselinePermissions("TEAM_LEAD"), user: { role: "TEAM_LEAD" }, body, observed: visa }).outcome, "mismatch");
        assert.equal(compareDecision({ route: route("GET /api/admin/overview"), permissions: an, user: { role: "ANALYST" }, query: { view: "full" }, observed: { status: 403, summary: { message: "Forbidden" } } }).outcome, "match");
        assert.equal(compareDecision({ route: route("POST /api/admin/settings/sheet-sync/import/:importId/rollback"), permissions: baselinePermissions("ADMIN"), user: { role: "ADMIN" }, observed: { status: 403, summary: { code: "NOT_YOUR_IMPORT" } } }).outcome, "skipped");
        assert.equal(compareDecision({ route: route("GET /api/admin/jobs"), permissions: an, user: { role: "ANALYST" }, observed: { status: 401, summary: {} } }).outcome, "skipped");
        // A 5xx came after the tier let the request through: only the tier is compared.
        assert.equal(compareDecision({ route: route("GET /api/admin/jobs"), permissions: an, user: { role: "ANALYST" }, observed: { status: 500, summary: {} } }).outcome, "mismatch");
        assert.equal(compareDecision({ route: route("GET /api/admin/jobs"), permissions: baselinePermissions("JOB_HANDLER"), user: { role: "JOB_HANDLER" }, observed: { status: 502, summary: {} } }).check, "route_before_error");
        assert.equal(compareDecision({ route: null, permissions: an, user: { role: "ANALYST" }, observed: { status: 200 } }).outcome, "skipped");
    });

    test("visible rules on success: candidate page view kind and flags, Allocated To, Overview view", () => {
        const page = route("GET /api/admin/candidates/:passportId");
        const fullBody = summarizeBody({ candidate: { passportId: "X" }, stages: [], permissions: { verifyDocuments: true, verifyDetails: false, visaSubmission: false }, allocatedTo: [{ role: "ANALYST" }] });
        assert.equal(compareDecision({ route: page, permissions: an, user: { role: "ANALYST" }, observed: { status: 200, summary: fullBody } }).outcome, "match");
        assert.equal(compareDecision({ route: page, permissions: rd, user: { role: "REGISTRATION_DESK" }, observed: { status: 200, summary: fullBody } }).check, "candidate_view");
        const wider = summarizeBody({ candidate: {}, stages: [], permissions: { verifyDocuments: true, verifyDetails: false, visaSubmission: false }, allocatedTo: [{ role: "ADMIN" }] });
        assert.equal(compareDecision({ route: page, permissions: an, user: { role: "ANALYST" }, observed: { status: 200, summary: wider } }).check, "allocated_to");
        assert.equal(compareDecision({ route: route("GET /api/admin/overview"), permissions: an, user: { role: "ANALYST" }, observed: { status: 200, summary: { view: "system", canChooseView: false } } }).check, "overview_view");
    });

    test("summarizeBody keeps only a few non-personal fields", () => {
        const summary = summarizeBody({ message: "m", code: "C", candidate: { passportId: "N1234567", firstName: "A" }, stages: [], allocatedTo: [{ adminId: "u-1", name: "Name", role: "ANALYST" }], email: "a@b.c" });
        assert.doesNotMatch(JSON.stringify(summary), /N1234567|u-1|Name|a@b\.c|firstName/);
        assert.deepEqual(summarizeBody(null), {});
        assert.deepEqual(summarizeBody([1]), {});
    });
});

// ---------------------------------------------------------------- end to end on PGlite

const userOf = (role, n) => ({ adminId: `u-${role.toLowerCase()}`, role, name: `${role} user`, email: `${role.toLowerCase()}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = Object.fromEntries(ALL_ROLES.map((role, n) => [role, userOf(role, n + 1)]));
const pid = (tag) => `PP${tag}`.slice(0, 20);
const ALLOCATED = Object.fromEntries(ALL_ROLES.map((role, n) => [role, pid(`00000${n + 1}`)]));
const FREE = pid("000099");
const UUID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

// Every storage call fails (a request past the access rules ends in a storage error, never 403).
const failingBucket = new Proxy({}, {
    get: (target, name) => {
        if (name === "then") return undefined;
        if (name === "remove") return async () => ({ data: [], error: null });
        return async () => ({ data: null, error: { statusCode: "500", message: "storage unavailable in this test" } });
    },
});

let database;
let prisma;
let servers = [];
before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    await seedAccessBaseline(prisma, { apply: true });
    for (const user of Object.values(USERS)) await prisma.user.create({ data: user });
    let n = 0;
    for (const [role, passportId] of [...Object.entries(ALLOCATED), ["", FREE]]) {
        n += 1;
        await prisma.candidate.create({ data: { passportId, uniqueId: `92${String(n).padStart(2, "0")}`, firstName: `Name${n}`, otherName: "Perera", nic: `19911234${String(n).padStart(4, "0")}` } });
        await prisma.candidateStage.create({ data: { passportId, stage: "TEST_DETAILS", testResult: "PASS" } });
        if (role) await prisma.candidateAllocation.create({ data: { passportId, analystId: USERS[role].adminId } });
    }
});
after(async () => {
    for (const server of servers) server.close();
    await database?.close();
});

// The real app: createApp + the real admin router, with req.user set from a test header (the Supabase
// part is covered elsewhere), and the given shadow middleware (or none).
async function startApp({ permissionShadow = null, permissionResolver } = {}) {
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({ where: { adminId: req.get("x-test-user") ?? "" }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
        if (!req.user) return res.status(401).json({ message: "Invalid or Expired Token" });
        return next();
    };
    const verifyAccessToken = async (token) => ({ authUserId: token, email: "x@example.invalid", amr: [] });
    const app = createApp({
        adminApiRouter: createAdminRouter({ db: prisma, bucket: failingBucket, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit }),
        authRouter: createAuthRouter({ db: prisma, verifyAccessToken, apiLimiter: noRateLimit, ...(permissionResolver ? { permissionResolver, permissionsTimeoutMs: 100 } : {}) }),
        permissionShadow,
    });
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}`;
}

async function call(base, role, method, path, body) {
    const response = await fetch(`${base}${path}`, {
        method,
        headers: { ...(role ? { "x-test-user": USERS[role].adminId } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, contentType: response.headers.get("content-type"), cacheControl: response.headers.get("cache-control") };
}

async function settled(shadow, expectedDone) {
    for (let i = 0; i < 2000 && shadow.stats().done < expectedDone; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(shadow.stats().done, expectedDone, "every request was evaluated after its response");
}

const fill = (pattern, role) => pattern
    .replace(":passportId", ALLOCATED[role])
    .replace(":stage", "CANDIDATE_DETAILS")
    .replace(":userId", "u-nobody")
    .replace(":index", "0")
    .replace(":temporaryId", "tmp-nobody")
    .replace(/:\w+/g, UUID);
const describedUpload = (type) => ({ type, ...(type === "POLICE_REPORT" ? { variant: "ROMANIA" } : {}), mimeType: type === "SKILL_VIDEO" ? "video/mp4" : "application/pdf", fileName: "file" });

describe("shadow parity: every route x the six roles, with shadow on", () => {
    test("zero mismatches; every (route, role) pair is evaluated after its response", async () => {
        const logger = recorder();
        const results = [];
        const shadow = createPermissionShadow({ mode: "shadow", resolver: createPermissionResolver({ db: prisma, logger }), logger, maxInFlight: 1000, logIntervalMs: 0, onResult: (r) => results.push(r) });
        const base = await startApp({ permissionShadow: shadow });
        const requests = [];
        for (const key of Object.keys(ADMIN_ROUTE_PERMISSIONS)) {
            const [method, pattern] = key.split(" ");
            for (const role of ALL_ROLES) requests.push([role, method, fill(pattern, role), method === "GET" || method === "DELETE" ? undefined : {}]);
        }
        // The handler-level rules, with bodies that reach them.
        for (const role of ALL_ROLES) {
            for (const stage of CANDIDATE_STAGES) requests.push([role, "PUT", `/api/admin/candidates/${ALLOCATED[role]}/stages/${stage}`, {}]);
            for (const kind of ["DOCUMENTS", "DETAILS"]) requests.push([role, "POST", `/api/admin/candidates/${ALLOCATED[role]}/verification`, { kind, verified: false }]);
            for (const type of [...REGISTRATION_DOCUMENT_TYPES, "MEDICAL", "POLICE_REPORT", "VISA_SUBMISSION"]) {
                requests.push([role, "POST", `/api/admin/candidates/${ALLOCATED[role]}/documents/upload-target`, { ...describedUpload(type), fileSize: 100 }]);
                requests.push([role, "POST", `/api/admin/candidates/${ALLOCATED[role]}/documents/finalize`, { ...describedUpload(type), uploadId: crypto.randomUUID() }]);
            }
            for (const view of ["", "?view=mine", "?view=full"]) requests.push([role, "GET", `/api/admin/overview${view}`, undefined]);
            for (const passportId of [...Object.values(ALLOCATED), FREE]) requests.push([role, "GET", `/api/admin/candidates/${passportId}`, undefined]);
            requests.push([role, "POST", "/api/admin/users/invite", { email: "new@example.invalid", name: "New", role: "ADMIN" }]);
        }

        let n = 0;
        for (const [role, method, path, body] of requests) {
            await call(base, role, method, path, body);
            n += 1;
            await settled(shadow, n);
        }

        const stats = shadow.stats();
        assert.equal(stats.errors, 0);
        assert.equal(stats.skippedBusy, 0);
        assert.equal(stats.unavailable, 0);
        const mismatches = results.filter((r) => r.outcome === "mismatch");
        assert.deepEqual(mismatches, [], "zero mismatches");
        assert.equal(logger.lines.filter((l) => l.message === "Permission shadow mismatch").length, 0);
        const covered = new Set(results.map((r) => `${r.role} ${r.route}`));
        for (const key of Object.keys(ADMIN_ROUTE_PERMISSIONS)) for (const role of ALL_ROLES) assert.ok(covered.has(`${role} ${key}`), `${role} ${key} evaluated`);

        const byOutcome = {};
        for (const r of results) {
            const label = r.outcome === "skipped" ? `skipped:${r.reason}` : `${r.outcome}:${r.check}`;
            byOutcome[label] = (byOutcome[label] ?? 0) + 1;
        }
        const denied = results.filter((r) => r.outcome === "match" && r.status === 403).length;
        console.log(`shadow parity: requests=${requests.length} results=${results.length} deniedMatches=${denied} ${JSON.stringify(byOutcome)}`);
        assert.equal(results.length, requests.length);
    });
});

describe("a deliberately wrong permission is logged; reverted, it is clean again (PGlite only)", () => {
    test("ANALYST call_logs.view, TEAM_LEAD visa.submit and TEAM_LEAD overview.view_full flipped in access_role_permission", async () => {
        const logger = recorder();
        const results = [];
        // Pairs are edited directly in the database without a version bump, so the role cache (4f, up to 60 s)
        // is turned off here to see each flip and the revert at once.
        const shadow = createPermissionShadow({ mode: "shadow", resolver: createPermissionResolver({ db: prisma, logger: recorder(), roleCacheTtlMs: 0 }), logger, logIntervalMs: 0, onResult: (r) => results.push(r) });
        const base = await startApp({ permissionShadow: shadow });
        const probes = [
            ["ANALYST", "GET", `/api/admin/candidates/${ALLOCATED.ANALYST}/call-logs`, "call_logs.view", "route"],
            ["TEAM_LEAD", "GET", `/api/admin/candidates/${ALLOCATED.TEAM_LEAD}`, "visa.submit", "candidate_page_flags"],
            // TEAM_LEAD keeps overview.view_own, so the route still passes; the view served differs.
            ["TEAM_LEAD", "GET", "/api/admin/overview", "overview.view_full", "overview_view"],
        ];
        const flip = (granted) => Promise.all(probes.map(([role, , , key]) => prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = $3::boolean WHERE "role_key" = $1 AND "permission_key" = $2`, role, key, granted)));
        let done = 0;
        const run = async () => {
            for (const [role, method, path] of probes) {
                await call(base, role, method, path);
                done += 1;
                await settled(shadow, done);
            }
        };

        await flip(false);
        try {
            await run();
        } finally {
            await flip(true);
        }
        const mismatchLines = logger.lines.filter((l) => l.message === "Permission shadow mismatch");
        assert.equal(mismatchLines.length, 3);
        for (const [role, , , key, check] of probes) {
            const line = mismatchLines.find((l) => l.fields.role === role && l.fields.check === check);
            assert.ok(line, `${role} ${check} logged`);
            assert.match(line.fields.permission, new RegExp(key.replace(".", "\\.")), role);
        }
        for (const line of mismatchLines) {
            assert.deepEqual(Object.keys(line.fields).sort(), ["check", "legacy", "permission", "resolver", "role", "route", "source"]);
            assert.doesNotMatch(JSON.stringify(line.fields), /u-|@|PP0|00000000-|Name\d/, "no user id, email, passport or name");
            assert.match(line.fields.route, /^(GET|POST|PUT|PATCH|DELETE) \/api\/admin\//);
        }
        console.log(`deliberate mismatches logged: ${JSON.stringify(mismatchLines.map((l) => l.fields))}`);

        logger.lines.length = 0;
        results.length = 0;
        await run();
        assert.equal(results.filter((r) => r.outcome === "mismatch").length, 0, "reverted: clean");
        assert.equal(logger.lines.filter((l) => l.message === "Permission shadow mismatch").length, 0);
    });
});

describe("responses are identical with shadow off, on, and with a failing resolver", () => {
    test("status, body and headers for allowed and denied requests, every role; the request never waits for the resolver", async () => {
        const unhandled = [];
        const onUnhandled = (reason) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
            const quiet = recorder();
            const shadowOf = (resolver) => createPermissionShadow({ mode: "shadow", resolver, logger: quiet, evaluationTimeoutMs: 50 });
            const variants = {
                off: null,
                on: shadowOf(createPermissionResolver({ db: prisma, logger: quiet })),
                throws: shadowOf({ resolve() { throw new Error("boom"); } }),
                rejects: shadowOf({ resolve: async () => { throw new Error("boom"); } }),
                hangs: shadowOf({ resolve: () => new Promise(() => {}) }),
                garbage: shadowOf({ resolve: async () => ({ status: "ok", permissions: null }) }),
            };
            const bases = {};
            for (const [name, shadow] of Object.entries(variants)) bases[name] = await startApp({ permissionShadow: shadow });

            const sample = (role) => [
                ["GET", `/api/admin/candidates/${ALLOCATED[role]}`],
                ["GET", `/api/admin/candidates/${FREE}`],
                ["GET", "/api/admin/overview"],
                ["GET", "/api/admin/overview?view=full"],
                ["GET", "/api/admin/users"],
                ["GET", "/api/admin/jobs"],
                ["GET", "/api/admin/reports/daily/roles"],
                ["GET", "/api/admin/notifications/unread-count"],
                ["POST", `/api/admin/candidates/${ALLOCATED[role]}/verification`, { kind: "DETAILS" }],
                ["PUT", `/api/admin/candidates/${ALLOCATED[role]}/stages/TEST_DETAILS`, { unknownField: 1 }],
                ["GET", "/api/admin/nope"],
            ];
            let compared = 0;
            for (const role of ALL_ROLES) {
                for (const [method, path, body] of sample(role)) {
                    const responses = {};
                    for (const [name, base] of Object.entries(bases)) {
                        const started = Date.now();
                        responses[name] = await call(base, role, method, path, body);
                        assert.ok(Date.now() - started < 2000, `${name} ${role} ${method} ${path} answered promptly`);
                    }
                    for (const name of Object.keys(bases)) assert.deepEqual(responses[name], responses.off, `${name}: ${role} ${method} ${path}`);
                    compared += 1;
                }
            }
            // Unauthenticated: identical too.
            for (const base of Object.values(bases)) assert.equal((await call(base, null, "GET", "/api/admin/jobs")).status, 401);
            await new Promise((resolve) => setTimeout(resolve, 200));
            assert.ok(variants.throws.stats().errors > 0 && variants.rejects.stats().errors > 0 && variants.hangs.stats().errors > 0 && variants.garbage.stats().errors > 0, "failures are counted, not thrown");
            assert.deepEqual(unhandled, []);
            console.log(`identical responses: ${compared} requests x ${Object.keys(bases).length} variants`);
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
    });
});

describe("GET /auth/me: permissions", () => {
    const me = async (base, role) => {
        const response = await fetch(`${base}/auth/me`, { headers: { Authorization: `Bearer ${USERS[role].authUserId}` } });
        return { status: response.status, body: await response.json() };
    };
    const profile = (role) => ({ userId: USERS[role].adminId, email: USERS[role].email, name: USERS[role].name, role, status: "ACTIVE" });

    test("each role: the existing profile unchanged plus `permissions` (sorted, effective, non-grantable keys included)", async () => {
        const base = await startApp({ permissionResolver: createPermissionResolver({ db: prisma, logger: recorder() }) });
        for (const role of ALL_ROLES) {
            const result = await me(base, role);
            assert.equal(result.status, 200);
            assert.deepEqual(result.body, { user: profile(role), permissions: sorted(baselinePermissions(role)) }, role);
        }
        assert.ok((await me(base, "ADMIN")).body.permissions.includes("access.manage"));
    });

    test("when the permissions cannot be determined (resolver throws, rejects, hangs past the bound, or reports unavailable) the field is left out and the request succeeds", async () => {
        const failing = {
            throws: { resolve() { throw new Error("boom"); } },
            rejects: { resolve: async () => { throw new Error("boom"); } },
            hangs: { resolve: () => new Promise(() => {}) },
            unavailable: createPermissionResolver({ db: { $queryRawUnsafe: async () => { throw new Error("down"); } }, logger: recorder() }),
        };
        for (const [name, permissionResolver] of Object.entries(failing)) {
            const base = await startApp({ permissionResolver });
            for (const role of ["ADMIN", "ANALYST"]) {
                const started = Date.now();
                const result = await me(base, role);
                assert.equal(result.status, 200, name);
                assert.deepEqual(result.body, { user: profile(role) }, `${name} ${role}`);
                assert.ok(Date.now() - started < 1500, `${name} bounded`);
            }
        }
    });

    test("the same answer whatever PERMISSIONS_ENFORCE says; no other endpoint gains the field", async () => {
        const saved = process.env.PERMISSIONS_ENFORCE;
        const answers = [];
        try {
            for (const value of [undefined, "shadow", "enforce"]) {
                if (value === undefined) delete process.env.PERMISSIONS_ENFORCE;
                else process.env.PERMISSIONS_ENFORCE = value;
                const base = await startApp({ permissionResolver: createPermissionResolver({ db: prisma, logger: recorder() }) });
                answers.push(await me(base, "TEAM_LEAD"));
            }
        } finally {
            if (saved === undefined) delete process.env.PERMISSIONS_ENFORCE;
            else process.env.PERMISSIONS_ENFORCE = saved;
        }
        assert.deepEqual(answers[1], answers[0]);
        assert.deepEqual(answers[2], answers[0]);

        const base = await startApp({ permissionResolver: createPermissionResolver({ db: prisma, logger: recorder() }) });
        const rename = await fetch(`${base}/auth/me/name`, { method: "PUT", headers: { Authorization: `Bearer ${USERS.JOB_HANDLER.authUserId}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "JOB_HANDLER user" }) });
        const renamed = await rename.json();
        assert.equal(rename.status, 200);
        assert.equal(renamed.permissions, undefined);
        const jobs = await call(base, "ADMIN", "GET", "/api/admin/jobs");
        assert.doesNotMatch(jobs.text, /"permissions":\[/);
    });
});
