// Phase 4a (access-notification-audit.md sections 7.4, 8.2, 11g): flags, the route-group registry, the
// stacked gate, 503 ACCESS_UNAVAILABLE, the preflight, the F2 alert, denySource, the startup and stats
// lines. PGlite and fakes only: no real database is reached and .env is never read.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { createTestDatabase, migrationNames } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { createRequireActiveUser } from "../src/middleware/requireActiveUser.js";
import { ALL_ROLES } from "../src/middleware/requireRole.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { ADMIN_ROUTE_PERMISSIONS } from "../src/access/routePermissions.js";
import { ROUTE_GROUPS, ROUTE_GROUP_IDS, ROUTE_GROUP_OF, groupOfRoute, groupsMatching } from "../src/access/routeGroups.js";
import {
    ACCESS_UNAVAILABLE_BODY, ALERT_ISSUE, PREFLIGHT_CHECK, PREFLIGHT_STATUS, createPermissionRuntime, formatModeLine, parsePermissionConfig,
} from "../src/access/permissionEnforcement.js";
import { notifySystemAlert, systemAlertDedupeKey } from "../src/services/notificationEvents.js";
import { ResolverTimeoutError } from "../src/access/permissionResolver.js";

const recorder = () => {
    const lines = [];
    return { lines, warn: (message, fields) => lines.push({ level: "warn", message, fields }), info: (message, fields) => lines.push({ level: "info", message, fields }) };
};
const ALL_GROUPS = ROUTE_GROUP_IDS.join(",");

// ---------------------------------------------------------------- flags

describe("flags: PERMISSIONS_ENFORCE and PERMISSIONS_ENFORCE_GROUPS", () => {
    test("off by default; unknown mode off with one warning; shadow ignores groups", () => {
        for (const mode of [undefined, null, "", " ", "off", "OFF"]) {
            const logger = recorder();
            assert.deepEqual({ ...parsePermissionConfig({ mode, groups: "reports" }, logger) }, { mode: "off", configured: mode === "off" || mode === "OFF" ? "off" : null, enforcedGroups: [] }, String(mode));
            assert.equal(logger.lines.length, 0);
        }
        const logger = recorder();
        assert.equal(parsePermissionConfig({ mode: "yes" }, logger).mode, "off");
        assert.equal(parsePermissionConfig({ mode: "yes" }, recorder()).configured, "invalid");
        assert.equal(logger.lines.length, 1);
        assert.deepEqual([...parsePermissionConfig({ mode: " Shadow ", groups: "reports" }, recorder()).enforcedGroups], []);
        assert.equal(parsePermissionConfig({ mode: "shadow" }, recorder()).mode, "shadow");
    });

    test("enforce: listed groups only, trimmed and case-insensitive, in registry order, no duplicates", () => {
        const config = parsePermissionConfig({ mode: " ENFORCE ", groups: " Users ,reports,, REPORTS ,overview " }, recorder());
        assert.equal(config.mode, "enforce");
        assert.deepEqual([...config.enforcedGroups], ["reports", "users", "overview"]);
    });

    test("enforce with an empty, missing or all-unknown list behaves exactly like shadow, with one warning; unknown ids are ignored with a warning (no value printed); there is no `all` token", () => {
        for (const groups of [undefined, "", " , ", "all", "ALL", "*", "report"]) {
            const logger = recorder();
            const config = parsePermissionConfig({ mode: "enforce", groups }, logger);
            assert.equal(config.mode, "shadow", String(groups));
            assert.deepEqual([...config.enforcedGroups], []);
            assert.ok(logger.lines.some((l) => /behaving as shadow/.test(l.message)), String(groups));
            for (const line of logger.lines) assert.doesNotMatch(line.message, /\ball\b|report\b|\*/i, "no environment value printed");
        }
        const logger = recorder();
        const config = parsePermissionConfig({ mode: "enforce", groups: "reprots,jobs" }, logger);
        assert.deepEqual([...config.enforcedGroups], ["jobs"]);
        assert.deepEqual(logger.lines.map((l) => l.message), ["PERMISSIONS_ENFORCE_GROUPS: 1 unknown group id(s) ignored"]);
    });

    test("off and shadow mount no gate; enforce without a valid group mounts no gate; off mounts nothing at all", () => {
        const off = createPermissionRuntime({ env: {}, logger: recorder() });
        assert.equal(off.gate, null);
        assert.equal(off.shadow, null);
        assert.equal(off.resolver, null);
        assert.equal(createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "shadow" }, logger: recorder() }).gate, null);
        const noGroups = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "nope" }, logger: recorder() });
        assert.equal(noGroups.gate, null);
        assert.equal(typeof noGroups.shadow, "function", "behaves as shadow");
    });

    test("the startup line names the mode, PERMISSIONS_ENFORCE's setting, the groups and the preflight status, nothing else", () => {
        const line = (env) => formatModeLine(createPermissionRuntime({ env, logger: recorder(), startPreflight: false }));
        assert.equal(line({}), "Permission mode: off (PERMISSIONS_ENFORCE=null)");
        assert.equal(line({ PERMISSIONS_ENFORCE: "off" }), 'Permission mode: off (PERMISSIONS_ENFORCE="off")');
        assert.equal(line({ PERMISSIONS_ENFORCE: "s3cr3t-looking-value" }), "Permission mode: off (PERMISSIONS_ENFORCE=invalid)");
        assert.equal(line({ PERMISSIONS_ENFORCE: "shadow", PERMISSIONS_ENFORCE_GROUPS: "users" }), 'Permission mode: shadow (PERMISSIONS_ENFORCE="shadow", groups=none)');
        assert.equal(line({ PERMISSIONS_ENFORCE: "enforce" }), 'Permission mode: shadow (PERMISSIONS_ENFORCE="enforce", groups=none)');
        assert.equal(line({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "users,reports" }), 'Permission mode: enforce (PERMISSIONS_ENFORCE="enforce", groups=reports,users, preflight=pending)');
    });
});

// ---------------------------------------------------------------- registry

describe("route-group registry", () => {
    test("14 groups in the D8 order; every one of the 140 routes in exactly one group; no group empty; /auth/me in none", () => {
        assert.deepEqual(ROUTE_GROUP_IDS, ["reports", "audit_logs", "master_data", "notifications", "jobs", "settings", "users", "review", "candidate_work", "work_allocation", "overview", "visa", "candidate_documents", "candidates_core"]);
        assert.deepEqual(ROUTE_GROUPS.map((g) => g.order), ROUTE_GROUP_IDS.map((_, i) => i + 1));
        const keys = Object.keys(ADMIN_ROUTE_PERMISSIONS);
        assert.equal(keys.length, 140);
        const counts = Object.fromEntries(ROUTE_GROUP_IDS.map((id) => [id, 0]));
        for (const key of keys) {
            assert.equal(groupsMatching(key).length, 1, `${key}: ${groupsMatching(key).join(",") || "no group"}`);
            assert.equal(ROUTE_GROUP_OF[key], groupsMatching(key)[0]);
            counts[groupOfRoute(key)] += 1;
        }
        for (const [id, n] of Object.entries(counts)) assert.ok(n > 0, `${id} is not empty`);
        console.log(`route groups: ${JSON.stringify(counts)}`);
        for (const key of ["GET /auth/me", "PUT /auth/me/name", "GET /api/admin/nope"]) assert.equal(groupOfRoute(key), null);
    });
});

// ---------------------------------------------------------------- PGlite end to end

const userOf = (role, n, status = "ACTIVE") => ({ adminId: `u-${role.toLowerCase()}${status === "ACTIVE" ? "" : "-off"}`, role, name: `${role} user`, email: `${role.toLowerCase()}${status === "ACTIVE" ? "" : "-off"}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status });
const USERS = Object.fromEntries(ALL_ROLES.map((role, n) => [role, userOf(role, n + 1)]));
const INACTIVE = userOf("ANALYST", 50, "INACTIVE");
const PID = "PP000001";

let database;
let prisma;
const servers = [];
before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    await seedAccessBaseline(prisma, { apply: true });
    for (const user of [...Object.values(USERS), INACTIVE]) await prisma.user.create({ data: user });
    await prisma.candidate.create({ data: { passportId: PID, uniqueId: "9301", firstName: "Name", otherName: "Perera", nic: "199112340001" } });
    await prisma.candidateAllocation.create({ data: { passportId: PID, analystId: USERS.ANALYST.adminId } });
});
after(async () => {
    for (const server of servers) server.close();
    await database?.close();
});
beforeEach(async () => {
    await prisma.$executeRawUnsafe(`DELETE FROM "user_permission_override"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
    await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'ACTIVE' WHERE "role" = 'OWNER'`);
    await seedAccessBaseline(prisma, { apply: true });
});

const setPair = (role, key, granted) => prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = $3::boolean WHERE "role_key" = $1 AND "permission_key" = $2`, role, key, granted);
const setVersion = (version) => prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = $1::bigint`, version);

// A db forwarding to PGlite with switchable failures per table (for the resolver; the preflight shares it).
function switchableDb(target = () => prisma) {
    const failures = { version: null, role: null, override: null };
    return {
        failures,
        $queryRawUnsafe(sql, ...params) {
            const table = sql.includes("access_settings_version") && !sql.includes("to_regclass") ? "version" : sql.includes("user_permission_override") && !sql.includes("to_regclass") ? "override" : sql.includes('"access_role"') && sql.includes("LEFT JOIN") ? "role" : "other";
            const failure = failures[table];
            if (failure === "throw") return Promise.reject(new Error("connection terminated"));
            // A query that timed out, deterministically: the very error the resolver's timeout raises, so no short
            // real-time timer races the real PGlite queries of the same request.
            if (failure === "timeout") return Promise.reject(new ResolverTimeoutError());
            if (typeof failure === "function") return Promise.resolve(failure());
            return target().$queryRawUnsafe(sql, ...params);
        },
        $transaction: (...args) => target().$transaction(...args),
        get user() { return target().user; },
        get notification() { return target().notification; },
    };
}

// Real createApp + the real admin router with the real requireActiveUser (fake Supabase verifier), the
// runtime's gate and shadow. denySources records res.locals.denySource for every response.
async function start(runtime) {
    const denySources = [];
    const verifyAccessToken = async (token) => (token ? { authUserId: token, email: "x@example.invalid", amr: [] } : null);
    const adminApiRouter = createAdminRouter({ db: prisma, bucket: {}, requireAdmin: createRequireActiveUser({ db: prisma, verifyAccessToken }), authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate: runtime.gate });
    const app = createApp({ adminApiRouter, authRouter: createAuthRouter({ db: prisma, verifyAccessToken, apiLimiter: noRateLimit }), permissionShadow: runtime.shadow });
    const outer = (await import("express")).default();
    outer.use((req, res, next) => {
        // Read after every other 'finish' listener (the shadow sets "tier"/"handler" in its own).
        res.on("finish", () => setImmediate(() => denySources.push(res.locals.denySource ?? null)));
        next();
    });
    outer.use(app);
    const server = await new Promise((resolve) => { const s = outer.listen(0, "127.0.0.1", () => resolve(s)); });
    servers.push(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (role, method, path, { body, user } = {}) => {
        const who = user ?? (role ? USERS[role] : null);
        const response = await fetch(`${base}${path}`, {
            method,
            headers: { ...(who ? { Authorization: `Bearer ${who.authUserId}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = method === "HEAD" ? "" : await response.text();
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { status: response.status, text, body: text ? JSON.parse(text) : null, headers: Object.fromEntries(response.headers) };
    };
    return { call, denySources };
}

async function enforcing(groups, { db = prisma, notify = async () => ({ created: 0 }), resolverOptions = {}, logger = recorder(), preflight = true } = {}) {
    const runtime = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: groups }, db, logger, notify, startPreflight: false, resolverOptions });
    if (preflight) assert.equal((await runtime.preflight.run()).status, PREFLIGHT_STATUS.PASSED, "preflight passes on the clean seed");
    return runtime;
}

const CALL_LOGS = `/api/admin/candidates/${PID}/call-logs`;
const INSUFFICIENT = JSON.stringify({ message: "Insufficient permissions" });

describe("the stacked gate", () => {
    test("seed = baseline: every role passes exactly where the legacy tier passes (no change), the gate denies nothing", async () => {
        const runtime = await enforcing(ALL_GROUPS);
        const { call } = await start(runtime);
        for (const role of ALL_ROLES) {
            const a = await call(role, "GET", CALL_LOGS);
            assert.equal(a.status, ["REGISTRATION_DESK"].includes(role) ? 403 : 200, role);
        }
        assert.deepEqual(runtime.statsSnapshot().gate.denied, { candidate_work: 1 }, "RD is refused by the gate exactly as by the tier");
    });

    test("a revoked pair is denied by the gate with requireRole's exact body; denySource is internal only", async () => {
        const runtime = await enforcing("candidate_work");
        const runtimeShadow = await enforcing("reports");
        const { call, denySources } = await start(runtime);
        await setPair("ANALYST", "call_logs.view", false);
        const denied = await call("ANALYST", "GET", CALL_LOGS);
        assert.equal(denied.status, 403);
        assert.equal(denied.text, INSUFFICIENT);
        assert.equal(denied.headers["cache-control"], "no-store");
        assert.equal(denySources.at(-1), "gate");
        for (const [name, value] of Object.entries(denied.headers)) assert.doesNotMatch(`${name}: ${value}`, /denysource|deny-source|\bgate\b/i);
        assert.doesNotMatch(denied.text, /denySource|gate/i);
        const tier = await call("REGISTRATION_DESK", "GET", CALL_LOGS);
        assert.equal(tier.text, INSUFFICIENT);
        assert.equal(denySources.at(-1), "gate", "RD: the gate refuses before the tier (same body)");
        const shadowApp = await start(runtimeShadow);
        await shadowApp.call("REGISTRATION_DESK", "GET", CALL_LOGS);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(shadowApp.denySources.at(-1), "tier", "not enforced: the tier refuses");
    });

    test("only listed groups are gated; the others stay shadow; removing the group restores legacy", async () => {
        const bothRuntime = await enforcing("candidate_work,reports");
        await setPair("ANALYST", "call_logs.view", false);
        await setPair("ADMIN", "reports.daily", false);
        const both = await start(bothRuntime);
        assert.equal((await both.call("ANALYST", "GET", CALL_LOGS)).status, 403);
        assert.equal((await both.call("ADMIN", "GET", "/api/admin/reports/daily")).status, 403);
        await setPair("ANALYST", "call_logs.view", true);
        await setPair("ADMIN", "reports.daily", true);
        const runtime = await enforcing("reports");
        await setPair("ANALYST", "call_logs.view", false);
        await setPair("ADMIN", "reports.daily", false);
        const reportsOnly = await start(runtime);
        assert.equal((await reportsOnly.call("ANALYST", "GET", CALL_LOGS)).status, 200, "candidate_work not enforced: legacy");
        assert.equal((await reportsOnly.call("ADMIN", "GET", "/api/admin/reports/daily")).status, 403);
        const shadowOnly = await start(createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "shadow" }, db: prisma, logger: recorder() }));
        assert.equal((await shadowOnly.call("ADMIN", "GET", "/api/admin/reports/daily")).status, 200, "group removed: legacy again");
        assert.equal((await shadowOnly.call("ANALYST", "GET", CALL_LOGS)).status, 200);
    });

    test("placement: after requireActiveUser (401 and ACCOUNT_NOT_ACTIVE unchanged), an unmatched path passes to the 404, HEAD / trailing slash / case are gated, the /users and /settings/sheet-sync sub-routers are covered, OWNER is never refused", async () => {
        const runtime = await enforcing(ALL_GROUPS);
        await setPair("ANALYST", "call_logs.view", false);
        await setPair("ADMIN", "users.manage", false);
        await setPair("ADMIN", "sheet_sync.manage", false);
        const { call } = await start(runtime);
        assert.deepEqual((await call(null, "GET", CALL_LOGS)).body, { message: "Authentication Token is required!" });
        const inactive = await call(null, "GET", CALL_LOGS, { user: INACTIVE });
        assert.equal(inactive.status, 403);
        assert.equal(inactive.body.code, "ACCOUNT_NOT_ACTIVE");
        assert.deepEqual((await call("ANALYST", "GET", "/api/admin/nope")).body, { message: "Not found" });
        assert.equal((await call("ANALYST", "HEAD", CALL_LOGS)).status, 403);
        assert.equal((await call("ANALYST", "GET", `${CALL_LOGS}/`)).status, 403);
        assert.equal((await call("ANALYST", "GET", CALL_LOGS.toUpperCase().replace(PID.toUpperCase(), PID))).status, 403);
        assert.equal((await call("ADMIN", "GET", "/api/admin/users")).text, INSUFFICIENT);
        assert.equal((await call("ADMIN", "GET", "/api/admin/settings/sheet-sync/status")).text, INSUFFICIENT);
        assert.equal((await call("ADMIN", "GET", "/api/admin/settings/sheet-sync/import/active")).text, INSUFFICIENT);
        await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = 'OWNER'`);
        assert.equal((await call("OWNER", "GET", "/api/admin/users")).status, 200, "OWNER: implicit, no database read");
    });

    test("a GRANT override opens a route when its group is enforced (Step 4) and stays refused when not enforced", async () => {
        await prisma.$executeRawUnsafe(`INSERT INTO "user_permission_override" ("user_id","permission_key","effect","set_by") VALUES ('u-analyst','audit_logs.view','GRANT','x')`);
        const { call: callEnforced } = await start(await enforcing(ALL_GROUPS));
        assert.equal((await callEnforced("ANALYST", "GET", "/api/admin/audit-logs")).status, 200, "enforced permission decides");
        const { call: callOtherGroup } = await start(await enforcing("reports"));
        assert.equal((await callOtherGroup("ANALYST", "GET", "/api/admin/audit-logs")).status, 403, "unforced group still uses requireRole");
    });
});

describe("4f: queries per enforced request", () => {
    test("2 on a role-cache miss, 1 on a hit (version + overrides in one statement); the shadow adds none; OWNER none", async () => {
        const calls = [];
        const counting = {
            $queryRawUnsafe(sql, ...params) {
                calls.push(sql.includes("to_regclass") || sql.includes('FROM "user"') ? "preflight" : sql.includes("user_permission_override") && sql.includes("access_settings_version") ? "combined" : sql.includes('"access_role" r') ? "role" : "other");
                return prisma.$queryRawUnsafe(sql, ...params);
            },
            $transaction: (...args) => prisma.$transaction(...args),
        };
        const runtime = await enforcing(ALL_GROUPS, { db: counting });
        const { call } = await start(runtime);
        const resolverCalls = () => calls.filter((c) => c === "combined" || c === "role" || c === "other");
        calls.length = 0;
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 200);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(resolverCalls(), ["combined", "role"], "miss: the single round trip, then the role rows");
        calls.length = 0;
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 200);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(resolverCalls(), ["combined"], "hit: one round trip, the shadow reuses the gate's resolution");
        calls.length = 0;
        assert.equal((await call("OWNER", "GET", CALL_LOGS)).status, 200);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.deepEqual(resolverCalls(), [], "OWNER: no query");
    });
});

describe("preflight (read only): until it passes every group behaves as shadow", () => {
    const runPreflight = async (db, logger = recorder()) => {
        const alerts = [];
        const runtime = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, db, logger, startPreflight: false, notify: async (client, { issue }) => alerts.push(issue) });
        const state = await runtime.preflight.run();
        await new Promise((resolve) => setImmediate(resolve));
        return { state, alerts, runtime, logger };
    };

    test("passes on the clean seed with an ACTIVE OWNER", async () => {
        const { state, alerts, logger } = await runPreflight(prisma);
        assert.equal(state.status, "passed");
        assert.deepEqual(alerts, []);
        assert.ok(logger.lines.some((l) => l.message === "Permission enforcement preflight passed"));
    });

    test("each failing check: tables missing, version unreadable, no ACTIVE OWNER, baseline checksum, version > 0; failure logs the check name only and alerts the OWNER", async () => {
        const fresh = await createTestDatabase({ upTo: migrationNames().at(-2) });
        try {
            const missing = await runPreflight(fresh.prisma);
            assert.deepEqual([missing.state.status, missing.state.check], ["failed", PREFLIGHT_CHECK.TABLES]);
            assert.deepEqual(missing.alerts, [ALERT_ISSUE.PREFLIGHT_FAILED]);
            assert.deepEqual(missing.logger.lines.find((l) => l.message === "Permission enforcement preflight failed").fields, { check: PREFLIGHT_CHECK.TABLES });
        } finally {
            // Wait until this database's connection has processed everything sent to it, then close it.
            await fresh.prisma.$queryRawUnsafe("SELECT 1");
            await fresh.close();
        }
        await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
        assert.equal((await runPreflight(prisma)).state.check, PREFLIGHT_CHECK.VERSION);
        await seedAccessBaseline(prisma, { apply: true });

        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "role" = 'OWNER'`);
        assert.equal((await runPreflight(prisma)).state.check, PREFLIGHT_CHECK.OWNER);
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'ACTIVE' WHERE "role" = 'OWNER'`);

        await setPair("TEAM_LEAD", "jobs.view", false);
        assert.equal((await runPreflight(prisma)).state.check, PREFLIGHT_CHECK.CHECKSUM, "baseline state: the pairs must equal the code");
        await setPair("TEAM_LEAD", "jobs.view", true);
        await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission" WHERE "role_key" = 'ANALYST' AND "permission_key" = 'jobs.view'`);
        assert.equal((await runPreflight(prisma)).state.check, PREFLIGHT_CHECK.CHECKSUM, "an incomplete seed fails too");
        await seedAccessBaseline(prisma, { apply: true });

        await setVersion(1);
        assert.equal((await runPreflight(prisma)).state.check, PREFLIGHT_CHECK.REVISION_UNREADABLE, "Phase 6a (replaces D7): version > 0 without a readable revision fails");
        await setPair("TEAM_LEAD", "jobs.view", false);
        assert.equal((await runPreflight(prisma)).state.check, PREFLIGHT_CHECK.REVISION_UNREADABLE, "the checksum runs only in baseline state");
    });

    test("tables missing (production today): every request keeps the legacy answer, never a 503", async () => {
        const fresh = await createTestDatabase({ upTo: migrationNames().at(-2) });
        let runtime;
        try {
            runtime = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, db: fresh.prisma, logger: recorder(), startPreflight: false, notify: async () => ({}) });
            assert.equal((await runtime.preflight.run()).status, "failed");
            const { call } = await start(runtime);
            for (const role of ALL_ROLES) {
                const response = await call(role, "GET", CALL_LOGS);
                assert.equal(response.status, role === "REGISTRATION_DESK" ? 403 : 200, role);
            }
            assert.ok(runtime.statsSnapshot().gate.preflightNotPassed > 0);
            assert.deepEqual(runtime.statsSnapshot().gate.unavailable503, {});
        } finally {
            // The shadow evaluates each response afterwards and queries this database (the statements fail on
            // purpose: no tables). Wait for those evaluations, then for the connection to process everything
            // sent to it, before closing it.
            for (let i = 0; i < 2000 && runtime?.shadow && runtime.shadow.stats().done < ALL_ROLES.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
            await fresh.prisma.$queryRawUnsafe("SELECT 1");
            await fresh.close();
        }
    });

    test("a failed preflight keeps shadow even for a revoked pair; it re-runs lazily (5 minutes while failing, 30 after passing), with no timer", async () => {
        let clock = 1_000_000;
        const runtime = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "candidate_work" }, db: prisma, logger: recorder(), now: () => clock, startPreflight: false, notify: async () => ({}) });
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "role" = 'OWNER'`);
        assert.equal((await runtime.preflight.run()).check, PREFLIGHT_CHECK.OWNER);
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'ACTIVE' WHERE "role" = 'OWNER'`);
        const { call } = await start(runtime);
        await setPair("ANALYST", "call_logs.view", false);
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 200, "preflight failed: shadow");
        assert.equal(runtime.preflight.state().runs, 1, "not due yet");
        clock += 5 * 60_000;
        await call("ANALYST", "GET", CALL_LOGS);
        await runtime.preflight.whenIdle();
        assert.equal(runtime.preflight.state().runs, 2, "re-run on the first request after 5 minutes");
        assert.equal(runtime.preflight.state().check, PREFLIGHT_CHECK.CHECKSUM, "now the revoked pair fails the baseline checksum");
        await setPair("ANALYST", "call_logs.view", true);
        clock += 5 * 60_000;
        await call("ANALYST", "GET", CALL_LOGS);
        await runtime.preflight.whenIdle();
        assert.equal(runtime.preflight.state().status, "passed");
        clock += 29 * 60_000;
        await call("ANALYST", "GET", CALL_LOGS);
        assert.equal(runtime.preflight.state().runs, 3, "passed: not re-run before 30 minutes");
    });
});

describe("503 ACCESS_UNAVAILABLE under enforcement (7.4, the 8.2 undetermined-state list)", () => {
    // Each case: the version read fails in a way that leaves the state undetermined, AND the rows cannot be
    // read: 503, never an allow from the code baseline.
    const VERSION_FAILURES = {
        "version read throws": "throw",
        "version read times out": "timeout",
        "version row missing": () => [],
        "version empty": () => [{ version: null }],
        "version unparseable": () => [{ version: "x" }],
    };
    for (const [name, failure] of Object.entries(VERSION_FAILURES)) {
        test(`${name} + rows unreadable: 503 with Retry-After, no-store, the exact body; OWNER still served; a later successful read recovers`, async () => {
            const db = switchableDb();
            const alerts = [];
            const runtime = await enforcing(ALL_GROUPS, { db, notify: async (client, { issue }) => alerts.push(issue) });
            const { call, denySources } = await start(runtime);
            db.failures.version = failure;
            db.failures.role = "throw";
            const refused = await call("ANALYST", "GET", CALL_LOGS);
            assert.equal(refused.status, 503);
            assert.deepEqual(refused.body, ACCESS_UNAVAILABLE_BODY);
            assert.equal(refused.headers["retry-after"], "5");
            assert.equal(refused.headers["cache-control"], "no-store");
            assert.equal(denySources.at(-1), "gate_unavailable");
            assert.equal((await call("OWNER", "GET", CALL_LOGS)).status, 200, "OWNER does not depend on rows");
            await new Promise((resolve) => setImmediate(resolve));
            assert.ok(alerts.includes(ALERT_ISSUE.UNAVAILABLE));
            db.failures.version = null;
            db.failures.role = null;
            assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 200, "recovered");
        });
    }

    test("version unreadable (as with a missing table) after the preflight passed: with the rows readable, rows are used (a revoked pair stays refused, never granted from code); rows unreadable too: 503", async () => {
        const db = switchableDb();
        const runtime = await enforcing(ALL_GROUPS, { db });
        await setPair("ANALYST", "call_logs.view", false);
        db.failures.version = () => { throw Object.assign(new Error('relation "access_settings_version" does not exist'), { code: "P2010" }); };
        const { call } = await start(runtime);
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 403, "undetermined: rows used, the revoked pair is not restored from code");
        db.failures.role = "throw";
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 403, "rows unreadable: the last-good copy (still refused), never the code baseline");
        assert.equal((await call("TEAM_LEAD", "GET", CALL_LOGS)).status, 503, "no last-good copy: 503");
    });

    test("baseline state (version positively 0) with rows unreadable: the code baseline (no 503)", async () => {
        const db = switchableDb();
        const { call } = await start(await enforcing(ALL_GROUPS, { db }));
        db.failures.role = "throw";
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 200);
        assert.equal((await call("REGISTRATION_DESK", "GET", CALL_LOGS)).status, 403);
    });

    test("last-good copy: served within 60 seconds, not after; a failed load is never stored; a fresh process whose first read fails gets 503", async () => {
        let clock = 5_000_000;
        const db = switchableDb();
        const runtime = await enforcing(ALL_GROUPS, { db, resolverOptions: { now: () => clock } });
        const { call } = await start(runtime);
        db.failures.version = "throw";
        db.failures.role = "throw";
        assert.equal((await call("TEAM_LEAD", "GET", CALL_LOGS)).status, 503, "nothing loaded yet");
        assert.equal(runtime.resolver.lastGoodSize(), 0, "the failed load was not stored");
        db.failures.role = null;
        assert.equal((await call("TEAM_LEAD", "GET", CALL_LOGS)).status, 200, "loaded (undetermined state, rows readable)");
        db.failures.role = "throw";
        clock += 59_000;
        assert.equal((await call("TEAM_LEAD", "GET", CALL_LOGS)).status, 200, "within 60 s: the last-good copy");
        clock += 2_000;
        assert.equal((await call("TEAM_LEAD", "GET", CALL_LOGS)).status, 503, "after 60 s: unavailable");
        const freshDb = switchableDb();
        const fresh = await enforcing(ALL_GROUPS, { db: freshDb });
        freshDb.failures.version = "throw";
        freshDb.failures.role = "throw";
        assert.equal((await (await start(fresh)).call("TEAM_LEAD", "GET", CALL_LOGS)).status, 503, "a fresh process never assumes baseline");
    });

    test("/auth/me is never enforced and never answers 503", async () => {
        const db = switchableDb();
        const runtime = await enforcing(ALL_GROUPS, { db });
        const { call } = await start(runtime);
        db.failures.version = "throw";
        db.failures.role = "throw";
        const response = await call("ANALYST", "GET", "/auth/me");
        assert.equal(response.status, 200);
    });
});

describe("F2 alert", () => {
    test("deduplicated per business day through notifySystemAlert (one notification row for the OWNER), fire-and-forget and failure-safe", async () => {
        const db = switchableDb();
        // Every alert write is awaited below (fire-and-forget for the request, never for the assertion).
        const writes = [];
        const runtime = await enforcing(ALL_GROUPS, { db, notify: (client, args) => { const write = notifySystemAlert(client, args); writes.push(write); return write; } });
        const { call } = await start(runtime);
        db.failures.version = "throw";
        db.failures.role = "throw";
        for (let i = 0; i < 3; i += 1) assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 503);
        await Promise.allSettled(writes);
        const rows = await prisma.notification.findMany({ where: { dedupeKey: systemAlertDedupeKey(ALERT_ISSUE.UNAVAILABLE) } });
        assert.equal(rows.length, 1, "one alert for the one OWNER");
        assert.equal(rows[0].recipientId, USERS.OWNER.adminId);
        assert.doesNotMatch(`${rows[0].title} ${rows[0].message}`, /u-|@|PP0|ANALYST/);

        for (const notify of [() => { throw new Error("sync"); }, async () => { throw new Error("async"); }]) {
            const failing = switchableDb();
            const broken = await enforcing(ALL_GROUPS, { db: failing, notify });
            const app = await start(broken);
            failing.failures.version = "throw";
            failing.failures.role = "throw";
            assert.equal((await app.call("ANALYST", "GET", CALL_LOGS)).status, 503, "the alert failing never changes the answer");
        }
    });
});

describe("stats line", () => {
    test("emitted lazily after the interval (no timer), counters only, no user data", async () => {
        let clock = 0;
        const logger = recorder();
        const runtime = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "candidate_work" }, db: prisma, logger, now: () => clock, statsIntervalMs: 10 * 60_000, startPreflight: false, notify: async () => ({}) });
        await runtime.preflight.run();
        await setPair("ANALYST", "call_logs.view", false);
        const { call } = await start(runtime);
        await call("ANALYST", "GET", CALL_LOGS);
        assert.equal(logger.lines.filter((l) => l.message === "Permission stats").length, 0, "not before the interval");
        clock += 10 * 60_000;
        await call("TEAM_LEAD", "GET", CALL_LOGS);
        await new Promise((resolve) => setTimeout(resolve, 50));
        const lines = logger.lines.filter((l) => l.message === "Permission stats");
        assert.equal(lines.length, 1);
        const fields = lines[0].fields;
        assert.equal(fields.mode, "enforce");
        assert.deepEqual([...fields.enforcedGroups], ["candidate_work"]);
        assert.equal(fields.preflight, "passed");
        assert.equal(fields.gate.denied.candidate_work, 1);
        assert.equal(typeof fields.shadow.mismatched, "number");
        assert.doesNotMatch(JSON.stringify(fields), /u-|@|PP0|00000000-/);
        const off = createPermissionRuntime({ env: {}, logger, now: () => clock + 1e9 });
        off.maybeLogStats();
        assert.equal(logger.lines.filter((l) => l.message === "Permission stats").length, 1, "mode off: never");
    });
});
