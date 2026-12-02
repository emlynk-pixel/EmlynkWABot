// Phase 6b (access-notification-audit.md 4.1, 7.1-7.4, 11g, 11o): the access-management API, security cases only.
// The real createApp + admin router, PGlite only (no real database, .env never read), an established permission
// runtime (enforce on all 14 groups, ACCESS_MGMT_WRITES_ENABLED=true) for the write cases.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { setPermissionRuntimeProvider } from "../src/middleware/permissionGateRegistry.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { snapshotAccessConfig } from "../src/access/accessSnapshot.js";
import { ROUTE_GROUP_IDS } from "../src/access/routeGroups.js";
import { AccessManagementError, updateRolePermissions, updateUserOverrides } from "../src/access/accessManagement.js";
import { PREFLIGHT_STATUS, createPermissionRuntime, establishPermissionRuntime, formatModeLine, formatWritesLine } from "../src/access/permissionEnforcement.js";

const quiet = () => {
    const lines = [];
    return { lines, warn: (message) => lines.push({ level: "warn", message }), info: (message) => lines.push({ level: "info", message }) };
};
const ALL = ROUTE_GROUP_IDS.join(",");
const ENFORCE_ALL = { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL };
const WRITES_ON = { ...ENFORCE_ALL, ACCESS_MGMT_WRITES_ENABLED: "true" };

const user = (adminId, role, n) => ({ adminId, role, name: adminId, email: `${adminId}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = [
    user("u-owner", "OWNER", 1), user("u-admin", "ADMIN", 2), user("u-admin2", "ADMIN", 3), user("u-team_lead", "TEAM_LEAD", 4),
    user("u-analyst", "ANALYST", 5), user("u-registration_desk", "REGISTRATION_DESK", 6), user("u-job_handler", "JOB_HANDLER", 7), user("u-manager", "MANAGER", 8),
];
const PID = "PP000001";
const CALL_LOGS = `/api/admin/candidates/${PID}/call-logs`;
const A = "/api/admin/settings/access";
const INSUFFICIENT = '{"message":"Insufficient permissions"}';

let database;
let prisma;
let server;
let base;
let auditSince = new Date(0);
let current = null; // the permission runtime the app uses (registry provider and gate)

before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    for (const row of USERS) await prisma.user.create({ data: row });
    await prisma.candidate.create({ data: { passportId: PID, uniqueId: "9301", firstName: "Name", otherName: "Perera", nic: "199112340001" } });
    await prisma.candidateAllocation.create({ data: { passportId: PID, analystId: "u-analyst" } });
    setPermissionRuntimeProvider(() => current, { replace: true });
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({ where: { adminId: req.get("x-test-user") ?? "" }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
        if (!req.user || req.user.status !== "ACTIVE") return res.status(401).json({ message: "Invalid or Expired Token" });
        return next();
    };
    const permissionGate = (req, res, next) => (current?.gate ? current.gate(req, res, next) : next());
    const app = createApp({
        adminApiRouter: createAdminRouter({ db: prisma, bucket: {}, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate }),
        authRouter: createAuthRouter({ db: prisma, verifyAccessToken: async () => null, apiLimiter: noRateLimit }),
        permissionShadow: null,
    });
    server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    server?.close();
    await database?.close();
});

async function resetAccess() {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "fault" ON "audit_logs"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "user_permission_override"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_config_revision"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
    // audit_logs is append-only: each test reads only the rows written after it started.
    auditSince = (await prisma.$queryRawUnsafe(`SELECT clock_timestamp() AS "at"`))[0].at;
    await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'ACTIVE'`);
    await seedAccessBaseline(prisma, { apply: true });
}

// An established runtime (the startup guard), its first preflight run.
async function runtimeWith(env, { logger = quiet() } = {}) {
    const runtime = await establishPermissionRuntime({ env, db: prisma, logger, startPreflight: false, notify: async () => ({}) });
    if (runtime.config.mode === "enforce" && !runtime.control.closed()) await runtime.preflight.run();
    return runtime;
}

beforeEach(async () => {
    await resetAccess();
    current = await runtimeWith(WRITES_ON);
    assert.equal(current.preflight.state().status, PREFLIGHT_STATUS.PASSED);
    assert.equal(current.writesPermitted(), true);
});

const call = async (adminId, method, path, body) => {
    const response = await fetch(`${base}${path}`, {
        method,
        headers: { "x-test-user": adminId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null, retryAfter: response.headers.get("retry-after") };
};

const version = async () => Number((await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`))[0].version);
const revisionCount = async () => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "access_config_revision"`))[0].n);
const audits = () => prisma.$queryRawUnsafe(`SELECT "admin_id", "action", "previous_status", "new_status", "reason", "new_value" FROM "audit_logs" WHERE "action" LIKE 'ACCESS_CONFIG_%' AND "created_date" >= $1 ORDER BY "created_date"`, auditSince);
const pair = async (role, key) => (await prisma.$queryRawUnsafe(`SELECT "granted" FROM "access_role_permission" WHERE "role_key" = $1 AND "permission_key" = $2`, role, key))[0]?.granted;
const overrides = (userId) => prisma.$queryRawUnsafe(`SELECT "permission_key", "effect", "set_by" FROM "user_permission_override" WHERE "user_id" = $1 ORDER BY "permission_key"`, userId);
const fingerprint = async () => JSON.stringify(await snapshotAccessConfig(prisma));

// Nothing written: same configuration, version, revisions and access audit rows as before `run`.
async function assertNothingWritten(run) {
    const before = { config: await fingerprint(), version: await version(), revisions: await revisionCount(), audits: (await audits()).length };
    const result = await run();
    assert.deepEqual({ config: await fingerprint(), version: await version(), revisions: await revisionCount(), audits: (await audits()).length }, before, "nothing written");
    return result;
}

const rolePatch = (role, changes, expectedVersion = 0) => ["PATCH", `${A}/roles/${role}/permissions`, { expectedVersion, changes }];
const userPatch = (userId, changes, expectedVersion = 0) => ["PATCH", `${A}/users/${userId}/overrides`, { expectedVersion, changes }];
const userReset = (userId, expectedVersion = 0) => ["POST", `${A}/users/${userId}/overrides/reset`, { expectedVersion }];
const as = (adminId, [method, path, body]) => call(adminId, method, path, body);

const ALL_ROUTES = [
    ["GET", A], ["GET", `${A}/users/u-analyst`], rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }]),
    userPatch("u-analyst", [{ key: "call_logs.view", effect: "REVOKE" }]), userReset("u-analyst"),
];

// ---------------------------------------------------------------- tier and write flag

describe("tier and the write flag", () => {
    test("non-admin roles get the tier 403 on all five routes, flag on or off, so they cannot probe the flag", async () => {
        for (const env of [WRITES_ON, {}, ENFORCE_ALL]) {
            current = await runtimeWith(env);
            for (const adminId of ["u-team_lead", "u-analyst", "u-registration_desk", "u-job_handler"]) {
                for (const route of ALL_ROUTES) {
                    const response = await assertNothingWritten(() => as(adminId, route));
                    assert.deepEqual([response.status, response.text], [403, INSUFFICIENT], `${adminId} ${route[0]} ${route[1]}`);
                }
            }
        }
    });

    test("flag unset, empty or not \"true\": writes refused 409 ACCESS_WRITES_DISABLED; GETs still answer and report it; one warning that never prints the value", async () => {
        for (const value of [undefined, "", "yes-secret-value"]) {
            const logger = quiet();
            current = await runtimeWith({ ...ENFORCE_ALL, ...(value === undefined ? {} : { ACCESS_MGMT_WRITES_ENABLED: value }) }, { logger });
            const warnings = logger.lines.filter((l) => l.message.includes("ACCESS_MGMT_WRITES_ENABLED"));
            assert.equal(warnings.length, value ? 1 : 0);
            assert.ok(!logger.lines.some((l) => l.message.includes("yes-secret-value")));
            for (const route of ALL_ROUTES.slice(2)) {
                const response = await assertNothingWritten(() => as("u-owner", route));
                assert.deepEqual([response.status, response.body.code], [409, "ACCESS_WRITES_DISABLED"]);
            }
            const overview = await call("u-admin", "GET", A);
            assert.equal(overview.status, 200);
            assert.deepEqual(overview.body.writes, { enabled: false, reason: "ACCESS_WRITES_DISABLED" });
            assert.equal((await call("u-admin", "GET", `${A}/users/u-analyst`)).status, 200);
        }
        current = await runtimeWith({ ...WRITES_ON, ACCESS_MGMT_WRITES_ENABLED: "  TRUE " });
        assert.equal(current.writesPermitted(), true, "trimmed, any case");
        assert.deepEqual((await call("u-admin", "GET", A)).body.writes, { enabled: true, reason: null });
    });

    test("flag on but not enforce-all (a group subset, shadow, off, not established, preflight pending): 409 ACCESS_WRITES_NOT_ENFORCED", async () => {
        const flag = { ACCESS_MGMT_WRITES_ENABLED: "true" };
        const runtimes = [
            await runtimeWith({ ...flag, PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "settings,users" }),
            await runtimeWith({ ...flag, PERMISSIONS_ENFORCE: "shadow" }),
            await runtimeWith(flag),
            createPermissionRuntime({ env: WRITES_ON, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}) }),
            await establishPermissionRuntime({ env: WRITES_ON, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}) }),
        ];
        await runtimes[3].preflight.run();
        for (const runtime of runtimes) {
            current = runtime;
            assert.equal(runtime.writesPermitted(), false);
            const response = await assertNothingWritten(() => as("u-owner", rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }])));
            assert.deepEqual([response.status, response.body.code], [409, "ACCESS_WRITES_NOT_ENFORCED"]);
        }
    });

    test("flag on but refused (changed state, configured shadow: a forced enforce-all does not count) or held (failed preflight in the changed state)", async () => {
        current = await runtimeWith(WRITES_ON);
        assert.equal((await as("u-owner", rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }]))).status, 200);
        const refused = await runtimeWith({ ACCESS_MGMT_WRITES_ENABLED: "true", PERMISSIONS_ENFORCE: "shadow" });
        assert.equal(refused.config.refused, "changed");
        assert.equal(refused.preflight.state().status, PREFLIGHT_STATUS.PASSED);
        current = refused;
        let response = await assertNothingWritten(() => as("u-owner", rolePatch("ANALYST", [{ key: "call_logs.create", granted: false }], 1)));
        assert.deepEqual([response.status, response.body.code], [409, "ACCESS_WRITES_NOT_ENFORCED"]);

        current = await runtimeWith(WRITES_ON);
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "role" = 'OWNER'`);
        const state = await current.preflight.run();
        assert.deepEqual([state.status, state.held], [PREFLIGHT_STATUS.FAILED, true]);
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'ACTIVE' WHERE "role" = 'OWNER'`);
        response = await assertNothingWritten(() => as("u-owner", rolePatch("ANALYST", [{ key: "call_logs.create", granted: false }], 1)));
        assert.deepEqual([response.status, response.body.code], [409, "ACCESS_WRITES_NOT_ENFORCED"]);
    });

    test("the flag is checked again inside the transaction: refused there, nothing is written", async () => {
        const refuse = () => { throw new AccessManagementError(409, "ACCESS_WRITES_NOT_ENFORCED", "no"); };
        await assertNothingWritten(() => assert.rejects(
            updateRolePermissions(prisma, { actor: { adminId: "u-owner", role: "OWNER" }, roleKey: "ANALYST", values: { expectedVersion: 0, changes: [{ key: "call_logs.view", granted: false }], reason: null }, assertWritable: refuse }),
            (error) => error.code === "ACCESS_WRITES_NOT_ENFORCED"
        ));
    });

    test("the mode line is byte-identical whatever the flag; the writes state is a separate line", async () => {
        const without = await runtimeWith(ENFORCE_ALL);
        const withFlag = await runtimeWith(WRITES_ON);
        assert.equal(formatModeLine(withFlag), formatModeLine(without));
        assert.equal(formatWritesLine(without), "Access management writes: off (ACCESS_MGMT_WRITES_ENABLED=null)");
        assert.equal(formatWritesLine(withFlag), 'Access management writes: permitted (ACCESS_MGMT_WRITES_ENABLED="true")');
    });

    test("flag unset: other routes answer exactly as with the flag on (only the access-management writes differ)", async () => {
        const paths = [["u-admin", "/api/admin/users"], ["u-admin", "/api/admin/settings/form-branding"], ["u-analyst", CALL_LOGS], ["u-team_lead", "/api/admin/users"], ["u-admin", "/api/admin/notifications/unread-count"]];
        const answers = async () => Promise.all(paths.map(async ([adminId, path]) => {
            const response = await call(adminId, "GET", path);
            return [response.status, response.text];
        }));
        current = await runtimeWith(ENFORCE_ALL);
        const unset = await answers();
        current = await runtimeWith(WRITES_ON);
        assert.deepEqual(await answers(), unset);
    });
});

// ---------------------------------------------------------------- body and hierarchy

describe("body, self-edit and hierarchy", () => {
    test("body: INVALID_BODY, DUPLICATE_KEY, UNKNOWN_PERMISSION, KEY_NOT_GRANTABLE (access.manage, users.manage)", async () => {
        const cases = [
            [["PATCH", `${A}/roles/ANALYST/permissions`, { changes: [{ key: "call_logs.view", granted: false }] }], "INVALID_BODY"],
            [["PATCH", `${A}/roles/ANALYST/permissions`, { expectedVersion: 0, changes: [{ key: "call_logs.view", granted: "no" }] }], "INVALID_BODY"],
            [["PATCH", `${A}/roles/ANALYST/permissions`, { expectedVersion: 0, changes: [], extra: 1 }], "INVALID_BODY"],
            [["PATCH", `${A}/users/u-analyst/overrides`, { expectedVersion: 0, changes: [{ key: "call_logs.view", effect: "ALLOW" }] }], "INVALID_BODY"],
            [["PATCH", `${A}/roles/ANALYST/permissions`, { expectedVersion: 0, changes: [{ key: "call_logs.view", granted: false }], reason: "x".repeat(501) }], "INVALID_BODY"],
            [["POST", `${A}/users/u-analyst/overrides/reset`, { expectedVersion: -1 }], "INVALID_BODY"],
            [rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }, { key: "call_logs.view", granted: true }]), "DUPLICATE_KEY"],
            [rolePatch("ANALYST", [{ key: "nope.key", granted: false }]), "UNKNOWN_PERMISSION"],
            [rolePatch("ADMIN", [{ key: "access.manage", granted: false }]), "KEY_NOT_GRANTABLE"],
            [userPatch("u-analyst", [{ key: "users.manage", effect: "GRANT" }]), "KEY_NOT_GRANTABLE"],
            [userPatch("u-analyst", [{ key: "access.manage", effect: null }]), "KEY_NOT_GRANTABLE"],
        ];
        for (const [route, code] of cases) {
            const response = await assertNothingWritten(() => as("u-owner", route));
            assert.deepEqual([response.status, response.body.code], [400, code], JSON.stringify(route[2]));
        }
    });

    test("self-edit: own overrides, own reset, an ADMIN editing the ADMIN role, the OWNER editing the OWNER role: 400 SELF_CHANGE", async () => {
        for (const [adminId, route] of [
            ["u-admin", userPatch("u-admin", [{ key: "call_logs.view", effect: "REVOKE" }])],
            ["u-admin", userReset("u-admin")],
            ["u-admin", rolePatch("ADMIN", [{ key: "call_logs.view", granted: false }])],
            ["u-owner", rolePatch("OWNER", [{ key: "call_logs.view", granted: false }])],
        ]) {
            const response = await assertNothingWritten(() => as(adminId, route));
            assert.deepEqual([response.status, response.body.code], [400, "SELF_CHANGE"]);
        }
    });

    test("ADMIN vs another ADMIN user: 403 OWNER_REQUIRED (before the grant ceiling); the OWNER succeeds", async () => {
        // audit_logs.view revoked from u-admin first: the hierarchy answer comes before any ceiling answer.
        assert.equal((await as("u-owner", userPatch("u-admin", [{ key: "audit_logs.view", effect: "REVOKE" }]))).status, 200);
        for (const route of [userPatch("u-admin2", [{ key: "call_logs.view", effect: "REVOKE" }], 1), userPatch("u-admin2", [{ key: "audit_logs.view", effect: "REVOKE" }], 1), userReset("u-admin2", 1)]) {
            const response = await assertNothingWritten(() => as("u-admin", route));
            assert.deepEqual([response.status, response.body.code], [403, "OWNER_REQUIRED"]);
        }
        const response = await as("u-owner", userPatch("u-admin2", [{ key: "call_logs.view", effect: "REVOKE" }], 1));
        assert.deepEqual([response.status, response.body.changed], [200, true]);
        assert.deepEqual(await overrides("u-admin2"), [{ permission_key: "call_logs.view", effect: "REVOKE", set_by: "u-owner" }]);
        assert.equal((await as("u-owner", rolePatch("ADMIN", [{ key: "audit_logs.export", granted: false }], 2))).status, 200, "the OWNER edits the ADMIN role");
    });

    test("OWNER role and OWNER user: 403 OWNER_LOCKED; unknown role, user: 404; retired role: OWNER 409 TARGET_ROLE_NOT_SUPPORTED, ADMIN 403 OWNER_REQUIRED", async () => {
        const cases = [
            ["u-admin", rolePatch("OWNER", [{ key: "call_logs.view", granted: false }]), 403, "OWNER_LOCKED"],
            ["u-admin", userPatch("u-owner", [{ key: "call_logs.view", effect: "REVOKE" }]), 403, "OWNER_LOCKED"],
            ["u-admin", userReset("u-owner"), 403, "OWNER_LOCKED"],
            ["u-admin", rolePatch("SUPERVISOR", [{ key: "call_logs.view", granted: false }]), 404, "ROLE_NOT_FOUND"],
            ["u-admin", rolePatch("MANAGER", [{ key: "call_logs.view", granted: false }]), 404, "ROLE_NOT_FOUND"],
            ["u-admin", userPatch("u-nobody", [{ key: "call_logs.view", effect: "REVOKE" }]), 404, "USER_NOT_FOUND"],
            ["u-owner", userPatch("u-manager", [{ key: "call_logs.view", effect: "REVOKE" }]), 409, "TARGET_ROLE_NOT_SUPPORTED"],
            ["u-admin", userPatch("u-manager", [{ key: "call_logs.view", effect: "REVOKE" }]), 403, "OWNER_REQUIRED"],
        ];
        for (const [adminId, route, status, code] of cases) {
            const response = await assertNothingWritten(() => as(adminId, route));
            assert.deepEqual([response.status, response.body.code], [status, code], `${adminId} ${route[1]}`);
        }
        assert.equal((await call("u-admin", "GET", `${A}/users/u-nobody`)).body.code, "USER_NOT_FOUND");
    });

    test("an actor no longer ACTIVE when the transaction re-reads it: 403 with the tier body", async () => {
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "admin_id" = 'u-admin'`);
        await assertNothingWritten(() => assert.rejects(
            updateUserOverrides(prisma, { actor: { adminId: "u-admin", role: "ADMIN" }, userId: "u-analyst", values: { expectedVersion: 0, changes: [{ key: "call_logs.view", effect: "REVOKE" }], reason: null }, assertWritable: () => {} }),
            (error) => error.status === 403 && JSON.stringify(error.body) === INSUFFICIENT
        ));
    });
});

// ---------------------------------------------------------------- escalation

describe("grant ceiling (no escalation)", () => {
    test("the OWNER revokes a key from the ADMIN role; that ADMIN can then neither grant, revoke nor reset it (only the refused keys listed)", async () => {
        assert.equal((await as("u-owner", rolePatch("ADMIN", [{ key: "call_logs.create", granted: false }]))).status, 200);
        assert.equal((await as("u-owner", userPatch("u-team_lead", [{ key: "call_logs.create", effect: "REVOKE" }], 1))).status, 200);
        for (const route of [
            rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }, { key: "call_logs.create", granted: false }], 2),
            rolePatch("TEAM_LEAD", [{ key: "call_logs.create", granted: true }], 2),
            userPatch("u-analyst", [{ key: "call_logs.create", effect: "REVOKE" }, { key: "call_logs.view", effect: null }], 2),
            userPatch("u-team_lead", [{ key: "call_logs.create", effect: null }], 2),
            userReset("u-team_lead", 2),
        ]) {
            const response = await assertNothingWritten(() => as("u-admin", route));
            assert.deepEqual([response.status, response.body.code, response.body.keys], [403, "GRANT_CEILING", ["call_logs.create"]], route[1]);
        }
        assert.equal((await as("u-admin", rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }], 2))).status, 200, "a key the ADMIN holds");
    });

    test("the actor's own REVOKE override counts (read inside the transaction)", async () => {
        assert.equal((await as("u-owner", userPatch("u-admin", [{ key: "clients.manage", effect: "REVOKE" }]))).status, 200);
        const response = await assertNothingWritten(() => as("u-admin", rolePatch("JOB_HANDLER", [{ key: "clients.manage", granted: false }], 1)));
        assert.deepEqual([response.status, response.body.keys], [403, ["clients.manage"]]);
    });

    test("narrower keys: holding candidates.view covers candidates.view_registration; without it the narrower key is refused", async () => {
        assert.equal((await as("u-admin", rolePatch("REGISTRATION_DESK", [{ key: "candidates.view_registration", granted: false }]))).status, 200, "covered by candidates.view");
        assert.equal((await as("u-admin", rolePatch("REGISTRATION_DESK", [{ key: "candidates.view_registration", granted: true }], 1))).status, 200);
        assert.equal((await as("u-owner", rolePatch("ADMIN", [{ key: "candidates.view", granted: false }], 2))).status, 200);
        const response = await assertNothingWritten(() => as("u-admin", rolePatch("REGISTRATION_DESK", [{ key: "candidates.view_registration", granted: false }], 3)));
        assert.deepEqual([response.status, response.body.code, response.body.keys], [403, "GRANT_CEILING", ["candidates.view_registration"]]);
    });

    test("GRANT_NOT_EFFECTIVE: a role grant or user GRANT of a key outside the role's code baseline; re-granting a baseline key is allowed", async () => {
        for (const route of [rolePatch("TEAM_LEAD", [{ key: "audit_logs.view", granted: true }]), userPatch("u-team_lead", [{ key: "audit_logs.view", effect: "GRANT" }])]) {
            const response = await assertNothingWritten(() => as("u-admin", route));
            assert.deepEqual([response.status, response.body.code, response.body.keys], [409, "GRANT_NOT_EFFECTIVE", ["audit_logs.view"]]);
        }
        assert.equal((await as("u-admin", rolePatch("TEAM_LEAD", [{ key: "reports.daily", granted: false }]))).status, 200);
        assert.equal((await as("u-admin", rolePatch("TEAM_LEAD", [{ key: "reports.daily", granted: true }], 1))).status, 200);
        assert.equal((await as("u-admin", userPatch("u-team_lead", [{ key: "reports.daily", effect: "GRANT" }], 2))).status, 200);
        assert.equal((await as("u-admin", userPatch("u-team_lead", [{ key: "audit_logs.view", effect: "REVOKE" }], 3))).status, 200, "a REVOKE is always allowed");
        // GET reports each role's code baseline, so the UI can block the same grants before sending them.
        const roles = (await call("u-admin", "GET", A)).body.roles;
        const teamLead = roles.find((role) => role.key === "TEAM_LEAD").baseline;
        assert.deepEqual([teamLead.includes("reports.daily"), teamLead.includes("audit_logs.view")], [true, false]);
    });
});

// ---------------------------------------------------------------- owners, versions, atomicity, success

describe("last OWNER, versions, atomicity and the success path", () => {
    test("zero ACTIVE OWNERs: 409 NO_ACTIVE_OWNER, nothing written", async () => {
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "role" = 'OWNER'`);
        const response = await assertNothingWritten(() => as("u-admin", rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }])));
        assert.deepEqual([response.status, response.body.code], [409, "NO_ACTIVE_OWNER"]);
    });

    test("concurrent deactivation of the OWNER: the version row is locked first, then the actor, target and every OWNER row FOR UPDATE in admin_id order; the outcome is consistent", async () => {
        const statements = [];
        const recording = (client) => ({
            $queryRawUnsafe: (sql, ...params) => { statements.push(sql); return client.$queryRawUnsafe(sql, ...params); },
            $executeRawUnsafe: (sql, ...params) => { statements.push(sql); return client.$executeRawUnsafe(sql, ...params); },
        });
        const db = { $transaction: (fn, options) => prisma.$transaction((tx) => fn(recording(tx)), options) };
        await updateUserOverrides(db, { actor: { adminId: "u-admin", role: "ADMIN" }, userId: "u-analyst", values: { expectedVersion: 0, changes: [{ key: "call_logs.view", effect: "REVOKE" }], reason: null }, assertWritable: () => {} });
        const versionLock = statements.findIndex((sql) => /FROM "access_settings_version".*FOR UPDATE/s.test(sql));
        const userLock = statements.findIndex((sql) => /FROM "user" WHERE "admin_id" IN \(\$1, \$2\) OR "role" = 'OWNER' ORDER BY "admin_id" FOR UPDATE/.test(sql));
        assert.ok(versionLock >= 0 && userLock > versionLock, "version row first, then user rows");

        const [write] = await Promise.all([
            as("u-admin", rolePatch("ANALYST", [{ key: "call_logs.create", granted: false }], 1)),
            prisma.$transaction(async (tx) => tx.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "role" = 'OWNER'`)),
        ]);
        if (write.status === 200) assert.equal(await pair("ANALYST", "call_logs.create"), false);
        else {
            assert.deepEqual([write.status, write.body.code], [409, "NO_ACTIVE_OWNER"]);
            assert.equal(await pair("ANALYST", "call_logs.create"), true);
        }
        const now = await version();
        const after = await assertNothingWritten(() => as("u-admin", rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }], now)));
        assert.equal(after.body.code, "NO_ACTIVE_OWNER", "no OWNER left: every later write refused");
    });

    test("stale expectedVersion: 409 VERSION_CONFLICT with the current version, nothing written", async () => {
        assert.equal((await as("u-admin", rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }]))).status, 200);
        const response = await assertNothingWritten(() => as("u-admin", rolePatch("ANALYST", [{ key: "call_logs.create", granted: false }], 0)));
        assert.deepEqual([response.status, response.body.code, response.body.settingsVersion], [409, "VERSION_CONFLICT", 1]);
    });

    test("atomicity: a fault after the change (the audit insert fails) leaves no revision, no bump, no rows, no audit row", async () => {
        await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "fault_audit"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fault'; END $$`);
        await prisma.$executeRawUnsafe(`CREATE TRIGGER "fault" BEFORE INSERT ON "audit_logs" FOR EACH ROW EXECUTE FUNCTION "fault_audit"()`);
        await prisma.$executeRawUnsafe(`INSERT INTO "user_permission_override" ("user_id", "permission_key", "effect", "set_by") VALUES ('u-ghost', 'call_logs.view', 'REVOKE', 'x')`);
        for (const route of [rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }]), userPatch("u-analyst", [{ key: "call_logs.view", effect: "REVOKE" }]), userReset("u-analyst")]) {
            const response = await assertNothingWritten(() => as("u-admin", route));
            assert.equal(response.status, 500);
        }
        assert.equal((await overrides("u-ghost")).length, 1, "the orphan clean-up rolled back too");
    });

    test("success: one revision, one +1 bump, one audit row; the next request sees the change and the revoked pair 403s through the gate", async () => {
        assert.equal((await call("u-analyst", "GET", CALL_LOGS)).status, 200);
        const saved = await call("u-admin", "PATCH", `${A}/roles/ANALYST/permissions`, { expectedVersion: 0, changes: [{ key: "call_logs.view", granted: false }, { key: "call_logs.create", granted: true }], reason: "  test reason " });
        assert.deepEqual(saved.body, { changed: true, settingsVersion: 1, changes: [{ key: "call_logs.view", before: true, after: false }], orphansRemoved: 0 });
        assert.equal(await version(), 1);
        assert.equal(await revisionCount(), 1);
        const [revision] = await prisma.$queryRawUnsafe(`SELECT "settings_version", "created_by" FROM "access_config_revision"`);
        assert.deepEqual([Number(revision.settings_version), revision.created_by], [0, "u-admin"]);
        const rows = await audits();
        assert.equal(rows.length, 1);
        assert.deepEqual({ ...rows[0], new_value: JSON.parse(rows[0].new_value) }, {
            admin_id: "u-admin", action: "ACCESS_CONFIG_ROLE_PERMISSIONS", previous_status: "v0", new_status: "v1", reason: "test reason",
            new_value: { target: { kind: "ROLE", roleKey: "ANALYST" }, changes: [{ key: "call_logs.view", before: true, after: false }], orphansRemoved: 0 },
        });
        assert.equal((await call("u-analyst", "GET", CALL_LOGS)).text, INSUFFICIENT, "the gate serves the new pair on the next request");
        const overview = (await call("u-admin", "GET", A)).body;
        assert.equal(overview.settingsVersion, 1);
        assert.equal(overview.roles.find((r) => r.key === "ANALYST").pairs.find((p) => p.key === "call_logs.view").granted, false);
        assert.deepEqual(overview.catalog.find((c) => c.key === "access.manage"), { key: "access.manage", module: "access", label: overview.catalog.find((c) => c.key === "access.manage").label, grantable: false });

        const again = await as("u-admin", rolePatch("ANALYST", [{ key: "call_logs.view", granted: false }], 1));
        assert.deepEqual(again.body, { changed: false, settingsVersion: 1 });
        assert.deepEqual([await version(), await revisionCount(), (await audits()).length], [1, 1, 1], "nothing changed: nothing written");
    });

    test("overrides: set, seen by GET and the gate, cleared; orphan overrides removed and counted; reset audited as USER_RESET", async () => {
        await prisma.$executeRawUnsafe(`INSERT INTO "user_permission_override" ("user_id", "permission_key", "effect", "set_by") VALUES ('u-ghost', 'call_logs.view', 'REVOKE', 'x')`);
        const set = await as("u-admin", userPatch("u-analyst", [{ key: "call_logs.view", effect: "REVOKE" }, { key: "call_logs.create", effect: null }]));
        assert.deepEqual(set.body, { changed: true, settingsVersion: 1, changes: [{ key: "call_logs.view", before: null, after: "REVOKE" }], orphansRemoved: 1 });
        assert.deepEqual(JSON.parse((await audits()).at(-1).new_value).orphansRemoved, 1);
        assert.equal((await call("u-analyst", "GET", CALL_LOGS)).status, 403);
        const view = (await call("u-admin", "GET", `${A}/users/u-analyst`)).body;
        assert.deepEqual([view.role, view.overrides.map((o) => [o.key, o.effect, o.setBy]), view.effective.includes("call_logs.view"), view.settingsVersion], ["ANALYST", [["call_logs.view", "REVOKE", "u-admin"]], false, 1]);

        const reset = await as("u-admin", userReset("u-analyst", 1));
        assert.deepEqual(reset.body, { changed: true, settingsVersion: 2, changes: [{ key: "call_logs.view", before: "REVOKE", after: null }], orphansRemoved: 0 });
        assert.deepEqual((await audits()).map((r) => r.action), ["ACCESS_CONFIG_USER_OVERRIDES", "ACCESS_CONFIG_USER_RESET"]);
        assert.equal((await call("u-analyst", "GET", CALL_LOGS)).status, 200);
        assert.deepEqual((await as("u-admin", userReset("u-analyst", 2))).body, { changed: false, settingsVersion: 2 });
    });
});
