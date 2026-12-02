// Phase 6a (access-notification-audit.md 7.2-7.4, 11g blockers 1-4): the access state classes, the one-way
// latch, the changed-state preflight and held enforcement, the cold-start wait, the gate fault rule and the
// startup guard (establishPermissionRuntime). PGlite and fakes only: no real database, .env never read.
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
import { ROUTE_GROUP_IDS } from "../src/access/routeGroups.js";
import { snapshotAccessConfig } from "../src/access/accessSnapshot.js";
import { ACCESS_CLASS, classifyAccessState, createAccessLatch } from "../src/access/accessState.js";
import { ACCESS_STATE, createPermissionResolver } from "../src/access/permissionResolver.js";
import {
    ACCESS_UNAVAILABLE_BODY, ALERT_ISSUE, PREFLIGHT_CHECK, PREFLIGHT_STATUS, createPermissionRuntime, establishPermissionRuntime, formatModeLine,
} from "../src/access/permissionEnforcement.js";

const quiet = () => {
    const lines = [];
    return { lines, warn: (message, fields) => lines.push({ level: "warn", message, fields }), info: (message, fields) => lines.push({ level: "info", message, fields }) };
};
const ALL_GROUPS = ROUTE_GROUP_IDS.join(",");

const userOf = (role, n) => ({ adminId: `u-${role.toLowerCase()}`, role, name: `${role} user`, email: `${role.toLowerCase()}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = Object.fromEntries(ALL_ROLES.map((role, n) => [role, userOf(role, n + 1)]));
const PID = "PP000001";
const CALL_LOGS = `/api/admin/candidates/${PID}/call-logs`;

let database;
let prisma;
const servers = [];
before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    await seedAccessBaseline(prisma, { apply: true });
    for (const user of Object.values(USERS)) await prisma.user.create({ data: user });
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
    await prisma.$executeRawUnsafe(`DELETE FROM "access_config_revision"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
    await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'ACTIVE' WHERE "role" = 'OWNER'`);
    await seedAccessBaseline(prisma, { apply: true });
});

const setPair = (role, key, granted) => prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = $3::boolean WHERE "role_key" = $1 AND "permission_key" = $2`, role, key, granted);
const setVersion = (version) => prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = $1::bigint`, version);
const currentVersion = async () => Number((await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`))[0].version);

// A recorded change, as the writer helper makes one (accessConfigWriter.js): the before-state as a revision,
// then the change, then the version + 1. Raw SQL here so these tests do not depend on the writer.
async function recordedRevoke(role, key) {
    const version = await currentVersion();
    const snapshot = await snapshotAccessConfig(prisma);
    await prisma.$executeRawUnsafe(`INSERT INTO "access_config_revision" ("settings_version", "snapshot", "created_by") VALUES ($1::bigint, $2::jsonb, 'test')`, version, JSON.stringify(snapshot));
    await setPair(role, key, false);
    await setVersion(version + 1);
}

// A db forwarding to PGlite, with switchable failures and delays.
function switchableDb() {
    const failures = { version: null, tables: null };
    const delays = { tables: 0 };
    return {
        failures,
        delays,
        async $queryRawUnsafe(sql, ...params) {
            const kind = sql.includes("to_regclass") ? "tables" : sql.includes("access_settings_version") ? "version" : "other";
            if (kind === "tables" && delays.tables) await new Promise((resolve) => setTimeout(resolve, delays.tables));
            if (failures[kind] === "throw") throw new Error("connection terminated");
            return prisma.$queryRawUnsafe(sql, ...params);
        },
        $transaction: (...args) => prisma.$transaction(...args),
        get user() { return prisma.user; },
        get notification() { return prisma.notification; },
    };
}

async function start(runtime) {
    const verifyAccessToken = async (token) => (token ? { authUserId: token, email: "x@example.invalid", amr: [] } : null);
    const adminApiRouter = createAdminRouter({ db: prisma, bucket: {}, requireAdmin: createRequireActiveUser({ db: prisma, verifyAccessToken }), authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate: runtime.gate });
    const app = createApp({ adminApiRouter, authRouter: createAuthRouter({ db: prisma, verifyAccessToken, apiLimiter: noRateLimit }), permissionShadow: runtime.shadow });
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    servers.push(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    return async (role, method, path) => {
        const response = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${USERS[role].authUserId}` } });
        const text = await response.text();
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { status: response.status, text, body: text ? JSON.parse(text) : null, headers: Object.fromEntries(response.headers) };
    };
}

const establish = (env, { db = prisma, alerts = [], logger = quiet(), ...options } = {}) => establishPermissionRuntime({
    env, db, logger, notify: async (client, { issue }) => alerts.push(issue), ...options,
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------- classes and the latch

describe("access state classes", () => {
    test("NOT_INSTALLED (no access table), BASELINE (0), CHANGED (> 0), UNDETERMINED (row missing, table partial, query fails)", async () => {
        const fresh = await createTestDatabase({ upTo: migrationNames().at(-2) });
        try {
            assert.equal((await classifyAccessState(fresh.prisma)).state, ACCESS_CLASS.NOT_INSTALLED);
        } finally {
            await fresh.close();
        }
        assert.deepEqual(await classifyAccessState(prisma), { state: ACCESS_CLASS.BASELINE, version: 0, reason: null });
        await setVersion(3);
        assert.deepEqual(await classifyAccessState(prisma), { state: ACCESS_CLASS.CHANGED, version: 3, reason: null });
        await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
        assert.equal((await classifyAccessState(prisma)).state, ACCESS_CLASS.UNDETERMINED);
        const failing = switchableDb();
        failing.failures.version = "throw";
        assert.equal((await classifyAccessState(failing)).reason, "version_unreadable");
        failing.failures.tables = "throw";
        assert.equal((await classifyAccessState(failing)).state, ACCESS_CLASS.UNDETERMINED);

        const partial = await createTestDatabase();
        try {
            await partial.prisma.$executeRawUnsafe(`DROP TABLE "access_config_revision"`);
            assert.deepEqual(await classifyAccessState(partial.prisma), { state: ACCESS_CLASS.UNDETERMINED, version: null, reason: "tables_partial" });
        } finally {
            await partial.close();
        }
    });

    test("(7) the latch: a read of 0 after a read of > 0 stays CHANGED (version_regressed), in the classifier and the resolver", async () => {
        const logger = quiet();
        const latch = createAccessLatch({ logger });
        assert.equal((await classifyAccessState(prisma, { latch })).state, ACCESS_CLASS.BASELINE, "clean latch: baseline");
        await setVersion(2);
        assert.equal((await classifyAccessState(prisma, { latch })).state, ACCESS_CLASS.CHANGED);
        assert.equal(latch.latched(), true);
        await setVersion(0);
        assert.deepEqual(await classifyAccessState(prisma, { latch }), { state: ACCESS_CLASS.CHANGED, version: 0, reason: "version_regressed" });
        assert.equal(logger.lines.filter((l) => l.message === "Access settings version regressed; treated as changed").length, 1, "logged once");

        await setPair("ANALYST", "candidates.view", false);
        await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission" WHERE "role_key" = 'ANALYST' AND "permission_key" = 'call_logs.view'`);
        const resolver = createPermissionResolver({ db: prisma, logger: quiet(), isChangedLatched: latch.latched, observeVersion: latch.observe });
        const result = await resolver.resolve({ adminId: "u-analyst", role: "ANALYST" });
        assert.equal(result.state, ACCESS_STATE.CHANGED, "never baseline after the latch");
        assert.ok(!result.permissions.has("call_logs.view"), "a missing pair is denied, never taken from the code baseline");
        const unlatched = await createPermissionResolver({ db: prisma, logger: quiet() }).resolve({ adminId: "u-analyst", role: "ANALYST" });
        assert.equal(unlatched.state, ACCESS_STATE.BASELINE, "without the latch option: unchanged behaviour");
    });
});

// ---------------------------------------------------------------- preflight in the changed state

describe("preflight in the changed state (blocker 1)", () => {
    const runtimeFor = (options = {}) => createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}), ...options });

    test("(3) passes with a readable revision below the version; a later failed re-run holds enforcement (never shadow)", async () => {
        let clock = 1_000_000;
        const alerts = [];
        const runtime = runtimeFor({ now: () => clock, notify: async (client, { issue }) => alerts.push(issue) });
        await recordedRevoke("ANALYST", "call_logs.view");
        assert.equal((await runtime.preflight.run()).status, PREFLIGHT_STATUS.PASSED);
        const call = await start(runtime);
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 403, "the recorded revocation is enforced");

        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "role" = 'OWNER'`);
        clock += 30 * 60_000;
        await call("TEAM_LEAD", "GET", CALL_LOGS);
        await runtime.preflight.whenIdle();
        const state = runtime.preflight.state();
        assert.deepEqual([state.status, state.check, state.held], [PREFLIGHT_STATUS.FAILED, PREFLIGHT_CHECK.OWNER, true]);
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'ACTIVE' WHERE "role" = 'OWNER'`);
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 403, "held: still enforced, the revoked pair is never restored");
        await flush();
        assert.ok(alerts.includes(ALERT_ISSUE.PREFLIGHT_FAILED));
    });

    test("REVISION_UNREADABLE (none, or a snapshot that does not parse) and VERSION_REGRESSED (revision not below the version); a first failed run in the changed state also holds", async () => {
        await setVersion(1);
        let state = await runtimeFor().preflight.run();
        assert.deepEqual([state.check, state.held], [PREFLIGHT_CHECK.REVISION_UNREADABLE, true]);
        await prisma.$executeRawUnsafe(`INSERT INTO "access_config_revision" ("settings_version", "snapshot", "created_by") VALUES (0, '{"format":1,"roles":[],"extra":1}'::jsonb, 'test')`);
        assert.equal((await runtimeFor().preflight.run()).check, PREFLIGHT_CHECK.REVISION_UNREADABLE, "unknown key: refused");
        await prisma.$executeRawUnsafe(`INSERT INTO "access_config_revision" ("settings_version", "snapshot", "created_by") VALUES (1, $1::jsonb, 'test')`, JSON.stringify(await snapshotAccessConfig(prisma)));
        assert.equal((await runtimeFor().preflight.run()).check, PREFLIGHT_CHECK.VERSION_REGRESSED, "a revision at the current version: the version went backwards");
        await setVersion(2);
        assert.equal((await runtimeFor().preflight.run()).status, PREFLIGHT_STATUS.PASSED);

        await setPair("ANALYST", "call_logs.view", false);
        await prisma.$executeRawUnsafe(`DELETE FROM "access_config_revision"`);
        const held = runtimeFor();
        assert.equal((await held.preflight.run()).held, true);
        assert.equal((await (await start(held))("ANALYST", "GET", CALL_LOGS)).status, 403, "held from the first run: enforced, not shadow");
    });

    test("a failure in the baseline state still keeps shadow, exactly as before", async () => {
        const runtime = runtimeFor();
        await setPair("ANALYST", "call_logs.view", false);
        const state = await runtime.preflight.run();
        assert.deepEqual([state.check, state.held], [PREFLIGHT_CHECK.CHECKSUM, false]);
        assert.equal((await (await start(runtime))("ANALYST", "GET", CALL_LOGS)).status, 200, "baseline failure: shadow");
    });
});

// ---------------------------------------------------------------- cold start and gate faults

describe("cold start (blocker 3) and gate faults (blocker 2)", () => {
    test("(5) the first request waits for the preflight: a recorded revocation is never served at cold start", async () => {
        await recordedRevoke("ANALYST", "call_logs.view");
        const db = switchableDb();
        db.delays.tables = 300;
        const runtime = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, db, logger: quiet(), notify: async () => ({}) });
        assert.equal(runtime.preflight.pending(), true, "the preflight is still running");
        const call = await start(runtime);
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 403);
        assert.equal(runtime.statsSnapshot().gate.preflightNotPassed, 0, "never passed through as shadow");
    });

    test("a preflight that does not finish in time: 503 when the state is known to be changed; pass-through (as before) when nothing says so", async () => {
        await recordedRevoke("ANALYST", "call_logs.view");
        const db = switchableDb();
        const established = await establish({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, { db, startPreflight: false, gateOptions: { resolveTimeoutMs: 50 } });
        db.delays.tables = 400;
        const call = await start(established);
        const refused = await call("ANALYST", "GET", CALL_LOGS);
        assert.equal(refused.status, 503);
        assert.deepEqual(refused.body, ACCESS_UNAVAILABLE_BODY);
        assert.equal(refused.headers["retry-after"], "5");
        assert.equal((await call("OWNER", "GET", CALL_LOGS)).status, 200, "OWNER unaffected");
        await established.preflight.whenIdle();

        await setPair("ANALYST", "call_logs.view", true);
        await setVersion(0);
        await prisma.$executeRawUnsafe(`DELETE FROM "access_config_revision"`);
        const legacy = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, db, logger: quiet(), startPreflight: false, notify: async () => ({}), gateOptions: { resolveTimeoutMs: 50 } });
        assert.equal((await (await start(legacy))("ANALYST", "GET", CALL_LOGS)).status, 200, "unknown state, clean latch: shadow as in Phase 4");
        await legacy.preflight.whenIdle();
    });

    test("(6) a fault inside the gate: 503 in the changed state, the legacy answer in the baseline state; OWNER unaffected", async () => {
        class FaultySet extends Set {
            has() { throw new Error("fault"); }
        }
        const faulty = (state) => ({ resolveFor: async () => ({ status: "ok", state, permissions: new FaultySet() }) });

        const baseline = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}), gateOptions: faulty(ACCESS_STATE.BASELINE) });
        assert.equal((await baseline.preflight.run()).status, PREFLIGHT_STATUS.PASSED);
        const atBaseline = await start(baseline);
        assert.equal((await atBaseline("ANALYST", "GET", CALL_LOGS)).status, 200, "baseline: passes through as before");
        assert.equal((await atBaseline("REGISTRATION_DESK", "GET", CALL_LOGS)).status, 403, "the legacy tier still decides");
        assert.equal(baseline.statsSnapshot().gate.errors, 2);

        await recordedRevoke("JOB_HANDLER", "jobs.view");
        const changed = createPermissionRuntime({ env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}), gateOptions: faulty(ACCESS_STATE.CHANGED) });
        assert.equal((await changed.preflight.run()).status, PREFLIGHT_STATUS.PASSED);
        const atChanged = await start(changed);
        const refused = await atChanged("ANALYST", "GET", CALL_LOGS);
        assert.equal(refused.status, 503);
        assert.deepEqual(refused.body, ACCESS_UNAVAILABLE_BODY);
        assert.equal(refused.headers["cache-control"], "no-store");
        assert.equal((await atChanged("OWNER", "GET", CALL_LOGS)).status, 200);
    });
});

// ---------------------------------------------------------------- the startup guard

describe("startup guard (blocker 4): establishPermissionRuntime", () => {
    test("(1) baseline (v0): the configured mode, the same mode line and the same answers as the Phase 4 runtime; off adds only a dormant gate", async () => {
        const envs = [{}, { PERMISSIONS_ENFORCE: "off" }, { PERMISSIONS_ENFORCE: "shadow" }, { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "reports" }];
        const paths = [CALL_LOGS, "/api/admin/reports/daily", "/api/admin/users", "/api/admin/audit-logs"];
        for (const env of envs) {
            const alerts = [];
            const established = await establish(env, { alerts, startPreflight: false });
            const legacy = createPermissionRuntime({ env, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}) });
            if (legacy.gate) await legacy.preflight.run();
            if (established.config.mode === "enforce") await established.preflight.run();
            assert.deepEqual({ ...established.config }, { ...legacy.config }, JSON.stringify(env));
            assert.equal(formatModeLine(established), formatModeLine(legacy));
            assert.equal(typeof established.gate, "function", "a gate is always mounted (dormant unless enforcing)");
            assert.equal(established.shadow === null, legacy.shadow === null);
            const a = await start(established);
            const b = await start(legacy);
            for (const role of ALL_ROLES) {
                for (const path of paths) {
                    const [x, y] = [await a(role, "GET", path), await b(role, "GET", path)];
                    const timeless = (text) => text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>");
                    assert.deepEqual({ status: x.status, text: timeless(x.text), cache: x.headers["cache-control"] }, { status: y.status, text: timeless(y.text), cache: y.headers["cache-control"] }, `${JSON.stringify(env)} ${role} ${path}`);
                }
            }
            await flush();
            assert.deepEqual(alerts, []);
        }
    });

    test("(2) CHANGED: off, unset, shadow or a group subset is REFUSED -> enforce on all 14 groups, a loud mode line, an ACCESS_FLAG_REFUSED alert; a revoked pair gives 403", async () => {
        await recordedRevoke("ANALYST", "call_logs.view");
        for (const env of [{ PERMISSIONS_ENFORCE: "off" }, {}, { PERMISSIONS_ENFORCE: "shadow" }, { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "reports" }]) {
            const alerts = [];
            const logger = quiet();
            const runtime = await establish(env, { alerts, logger });
            assert.equal(runtime.config.mode, "enforce", JSON.stringify(env));
            assert.deepEqual([...runtime.config.enforcedGroups], ROUTE_GROUP_IDS);
            assert.equal(runtime.config.refused, "changed");
            const line = formatModeLine(runtime);
            assert.match(line, / refused: settings version > 0, groups=reports,audit_logs,/);
            if (env.PERMISSIONS_ENFORCE === "off") assert.match(line, /^Permission mode: enforce \(PERMISSIONS_ENFORCE="off" refused: settings version > 0, /);
            assert.ok(logger.lines.some((l) => l.level === "warn" && / refused: settings version > 0/.test(l.message)), "loud: a warning");
            const call = await start(runtime);
            assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 403);
            assert.equal((await call("TEAM_LEAD", "GET", CALL_LOGS)).status, 200);
            await flush();
            assert.deepEqual(alerts.filter((a) => a === ALERT_ISSUE.FLAG_REFUSED), [ALERT_ISSUE.FLAG_REFUSED]);
        }
        const alerts = [];
        const all = await establish({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, { alerts });
        assert.equal(all.config.refused, undefined, "enforce on all 14 groups is not refused");
        await flush();
        assert.deepEqual(alerts, []);
    });

    test("(4) UNDETERMINED at startup: closed (503 for non-OWNERs, OWNER served); a re-check (at most every 5 s, outside the request) that reads 0 opens it to the configured mode", async () => {
        let clock = 10_000_000;
        const db = switchableDb();
        db.failures.version = "throw";
        const alerts = [];
        const runtime = await establish({ PERMISSIONS_ENFORCE: "off" }, { db, alerts, now: () => clock });
        assert.equal(runtime.control.closed(), true);
        assert.equal(runtime.config.refused, "undetermined");
        assert.match(formatModeLine(runtime), /refused: settings version undetermined, .*, closed\)$/);
        const call = await start(runtime);
        const refused = await call("ANALYST", "GET", CALL_LOGS);
        assert.equal(refused.status, 503);
        assert.deepEqual(refused.body, ACCESS_UNAVAILABLE_BODY);
        assert.equal(refused.headers["retry-after"], "5");
        assert.equal((await call("OWNER", "GET", CALL_LOGS)).status, 200, "OWNER unaffected");
        assert.equal((await call("ANALYST", "GET", "/auth/me")).status, 200, "/auth/me is never gated");

        db.failures.version = null;
        clock += 4_000;
        await call("ANALYST", "GET", CALL_LOGS);
        await runtime.control.whenIdle();
        assert.equal(runtime.control.closed(), true, "not re-checked before 5 s");
        clock += 1_000;
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 503, "the re-check runs in the background, never awaited by the request");
        await runtime.control.whenIdle();
        assert.equal(runtime.control.closed(), false);
        assert.equal(runtime.config.mode, "off", "baseline read: the configured mode");
        assert.equal(runtime.control.dormant(), true);
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 200);
        assert.equal((await call("REGISTRATION_DESK", "GET", CALL_LOGS)).status, 403, "legacy tier");
    });

    test("UNDETERMINED at startup that turns out CHANGED: opens to enforce on all groups (refused), never to the configured mode", async () => {
        let clock = 20_000_000;
        await recordedRevoke("ANALYST", "call_logs.view");
        const db = switchableDb();
        db.failures.version = "throw";
        const alerts = [];
        const runtime = await establish({ PERMISSIONS_ENFORCE: "shadow" }, { db, alerts, now: () => clock });
        const call = await start(runtime);
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 503);
        db.failures.version = null;
        clock += 5_000;
        await call("ANALYST", "GET", CALL_LOGS);
        await runtime.control.whenIdle();
        assert.equal(runtime.config.refused, "changed");
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 403);
        assert.equal((await call("TEAM_LEAD", "GET", CALL_LOGS)).status, 200);
        await flush();
        assert.ok(alerts.includes(ALERT_ISSUE.FLAG_REFUSED));
    });

    test("BASELINE in off mode: dormant, re-read at most every 60 s outside the request; a change saved later switches to enforce on all groups (refused)", async () => {
        let clock = 30_000_000;
        const alerts = [];
        const runtime = await establish({}, { alerts, now: () => clock });
        assert.equal(runtime.control.dormant(), true);
        const call = await start(runtime);
        await recordedRevoke("ANALYST", "call_logs.view");
        clock += 59_000;
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 200, "off: legacy until the state is re-read");
        await runtime.control.whenIdle();
        assert.equal(runtime.control.dormant(), true, "not before 60 s");
        clock += 1_000;
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 200, "the re-read is never awaited by the request");
        await runtime.control.whenIdle();
        assert.equal(runtime.config.refused, "changed");
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 403, "now enforced");
        await flush();
        assert.ok(alerts.includes(ALERT_ISSUE.FLAG_REFUSED));
        await setVersion(0);
        clock += 120_000;
        assert.equal((await call("ANALYST", "GET", CALL_LOGS)).status, 403, "one way: a later 0 never restores the configured mode");
    });

    test("(13) NOT_INSTALLED (production today): enforce stays shadow (no 503), off stays off", async () => {
        const fresh = await createTestDatabase({ upTo: migrationNames().at(-2) });
        let runtime;
        try {
            const alerts = [];
            runtime = await establish({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, { db: fresh.prisma, alerts });
            assert.equal(runtime.config.refused, undefined);
            assert.equal(runtime.control.closed(), false);
            const state = await runtime.preflight.run();
            assert.deepEqual([state.check, state.held], [PREFLIGHT_CHECK.TABLES, false]);
            const call = await start(runtime);
            for (const role of ALL_ROLES) assert.equal((await call(role, "GET", CALL_LOGS)).status, role === "REGISTRATION_DESK" ? 403 : 200, role);
            assert.deepEqual(runtime.statsSnapshot().gate.unavailable503, {});
            const off = await establish({}, { db: fresh.prisma, alerts });
            assert.equal(off.control.dormant(), true);
            assert.equal(formatModeLine(off), "Permission mode: off (PERMISSIONS_ENFORCE=null)");
            await flush();
            assert.deepEqual(alerts, [ALERT_ISSUE.PREFLIGHT_FAILED], "the preflight failure only (as in Phase 4), never a refusal");
        } finally {
            for (let i = 0; i < 2000 && runtime?.shadow && runtime.shadow.stats().done < ALL_ROLES.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
            await fresh.prisma.$queryRawUnsafe("SELECT 1");
            await fresh.close();
        }
    });
});
