// Phase 8 step 1 (access-notification-audit.md 4.1, 4.4, 7.1, 11g constraint A): custom role create, rename,
// attribute edits and delete with reassignment. Security and role-lifecycle cases only. The real createApp +
// admin router, PGlite only (no real database, .env never read), an established permission runtime (enforce on
// all 14 groups, ACCESS_MGMT_WRITES_ENABLED=true) for the write cases; same harness as accessManagement.test.js.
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
import { restoreAccessConfig } from "../src/access/accessConfigRestore.js";
import { ROUTE_GROUP_IDS } from "../src/access/routeGroups.js";
import { PERMISSION_KEYS } from "../src/access/permissionCatalog.js";
import { BASELINE_ROLE_PERMISSIONS } from "../src/access/permissionBaseline.js";
import { grantTakesEffect } from "../src/access/accessManagement.js";
import { canAssignRoleRow } from "../src/access/accessRoles.js";
import { ALL_ROLES } from "../src/middleware/requireRole.js";
import { establishPermissionRuntime } from "../src/access/permissionEnforcement.js";

const quiet = () => ({ warn() {}, info() {} });
const ALL = ROUTE_GROUP_IDS.join(",");
const ENFORCE_ALL = { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL };
const WRITES_ON = { ...ENFORCE_ALL, ACCESS_MGMT_WRITES_ENABLED: "true" };

const user = (adminId, role, n) => ({ adminId, role, name: adminId, email: `${adminId}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = [
    user("u-owner", "OWNER", 1), user("u-admin", "ADMIN", 2), user("u-admin2", "ADMIN", 3), user("u-team_lead", "TEAM_LEAD", 4),
    user("u-analyst", "ANALYST", 5), user("u-registration_desk", "REGISTRATION_DESK", 6), user("u-job_handler", "JOB_HANDLER", 7), user("u-manager", "MANAGER", 8),
    user("u-c1", "ANALYST", 9), user("u-c2", "ANALYST", 10),
];
const ORIGINAL_ROLE = Object.fromEntries(USERS.map((row) => [row.adminId, row.role]));
const PIDS = ["PR000001", "PR000002", "PR000003"];
const A = "/api/admin/settings/access";
const INSUFFICIENT = '{"message":"Insufficient permissions"}';
const BUILT_IN_BELOW_ADMIN = ["TEAM_LEAD", "ANALYST", "REGISTRATION_DESK", "JOB_HANDLER"];

let database;
let prisma;
let server;
let base;
let auditSince = new Date(0);
let current = null;

before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    for (const row of USERS) await prisma.user.create({ data: row });
    for (const [i, passportId] of PIDS.entries()) {
        await prisma.candidate.create({ data: { passportId, uniqueId: `95${i}`, firstName: `Name${i}`, otherName: "Perera", nic: `19911234${String(i).padStart(4, "0")}` } });
    }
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
    for (const [adminId, role] of Object.entries(ORIGINAL_ROLE)) await prisma.$executeRawUnsafe(`UPDATE "user" SET "role" = $1, "status" = 'ACTIVE' WHERE "admin_id" = $2`, role, adminId);
    await prisma.$executeRawUnsafe(`DELETE FROM "candidate_allocation"`);
    await prisma.candidateAllocation.createMany({ data: [{ passportId: PIDS[0], analystId: "u-c1" }, { passportId: PIDS[1], analystId: "u-c1" }, { passportId: PIDS[2], analystId: "u-c2" }] });
    for (const table of ["notification_recipient_rule", "notification_type_setting", "user_permission_override", "access_role_permission", "access_role", "access_config_revision", "access_settings_version"]) {
        await prisma.$executeRawUnsafe(`DELETE FROM "${table}"`);
    }
    auditSince = (await prisma.$queryRawUnsafe(`SELECT clock_timestamp() AS "at"`))[0].at;
    await seedAccessBaseline(prisma, { apply: true });
}

const runtimeWith = async (env) => {
    const runtime = await establishPermissionRuntime({ env, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}) });
    if (runtime.config.mode === "enforce" && !runtime.control.closed()) await runtime.preflight.run();
    return runtime;
};

beforeEach(async () => {
    await resetAccess();
    current = await runtimeWith(WRITES_ON);
    assert.equal(current.writesPermitted(), true);
});

const call = async (adminId, method, path, body) => {
    const response = await fetch(`${base}${path}`, {
        method,
        headers: { "x-test-user": adminId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
};

const version = async () => Number((await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`))[0].version);
const revisionCount = async () => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "access_config_revision"`))[0].n);
const accessAudits = () => prisma.$queryRawUnsafe(`SELECT "admin_id", "action", "previous_status", "new_status", "reason", "new_value" FROM "audit_logs" WHERE "action" LIKE 'ACCESS_CONFIG_%' AND "created_date" >= $1 ORDER BY "created_date"`, auditSince);
const allAuditCount = async () => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "audit_logs" WHERE "created_date" >= $1`, auditSince))[0].n);
const roleRow = async (key) => (await prisma.$queryRawUnsafe(`SELECT "key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change" FROM "access_role" WHERE "key" = $1`, key))[0];
const pairsOf = (key) => prisma.$queryRawUnsafe(`SELECT "permission_key", "granted" FROM "access_role_permission" WHERE "role_key" = $1 ORDER BY "permission_key"`, key);
const roleOf = async (adminId) => (await prisma.user.findUnique({ where: { adminId } })).role;
const allocations = async () => (await prisma.candidateAllocation.findMany({ orderBy: { passportId: "asc" } })).map((row) => [row.passportId, row.analystId]);
const snapshot = async () => JSON.stringify(await snapshotAccessConfig(prisma));
const builtInState = async () => JSON.stringify(await prisma.$queryRawUnsafe(
    `SELECT r."key", r."label", r."is_system", r."is_protected", r."candidate_scope", r."allocation_target", r."unallocates_on_role_change", p."permission_key", p."granted"
     FROM "access_role" r JOIN "access_role_permission" p ON p."role_key" = r."key" WHERE r."is_system" ORDER BY r."key", p."permission_key"`
));

async function assertNothingWritten(run) {
    const state = async () => ({ config: await snapshot(), version: await version(), revisions: await revisionCount(), audits: await allAuditCount(), allocations: await allocations(), users: JSON.stringify(await prisma.user.findMany({ select: { adminId: true, role: true }, orderBy: { adminId: "asc" } })) });
    const before = await state();
    const result = await run();
    assert.deepEqual(await state(), before, "nothing written");
    return result;
}

const create = (body, expectedVersion = 0) => ["POST", `${A}/roles`, { expectedVersion, ...body }];
const patch = (key, body, expectedVersion = 0) => ["PATCH", `${A}/roles/${key}`, { expectedVersion, ...body }];
const remove = (key, body = {}, expectedVersion = 0) => ["DELETE", `${A}/roles/${key}`, { expectedVersion, ...body }];
const removePost = (key, body = {}, expectedVersion = 0) => ["POST", `${A}/roles/${key}/delete`, { expectedVersion, ...body }];
const as = (adminId, [method, path, body]) => call(adminId, method, path, body);

// A custom role created through the API, then (optionally) users put on it directly (no API assigns a custom role yet).
async function customRole(key = "SUPERVISOR", body = {}, holders = []) {
    const response = await as("u-owner", create({ key, label: key.toLowerCase(), ...body }, await version()));
    assert.equal(response.status, 200, response.text);
    for (const adminId of holders) await prisma.$executeRawUnsafe(`UPDATE "user" SET "role" = $1 WHERE "admin_id" = $2`, key, adminId);
    return response.body;
}

// ---------------------------------------------------------------- tier and write flag

describe("tier, write flag and versions", () => {
    test("non-admin roles get the tier 403 on every new route; the flag off or not enforce-all refuses every write (409), GET still answers", async () => {
        await customRole("SUPERVISOR");
        const routes = [create({ key: "OTHER", label: "Other" }, 1), patch("SUPERVISOR", { label: "x" }, 1), remove("SUPERVISOR", {}, 1), removePost("SUPERVISOR", {}, 1)];
        for (const adminId of ["u-team_lead", "u-analyst", "u-registration_desk", "u-job_handler"]) {
            for (const route of routes) {
                const response = await assertNothingWritten(() => as(adminId, route));
                assert.deepEqual([response.status, response.text], [403, INSUFFICIENT], `${adminId} ${route[0]} ${route[1]}`);
            }
        }
        for (const [env, code] of [[ENFORCE_ALL, "ACCESS_WRITES_DISABLED"], [{ ACCESS_MGMT_WRITES_ENABLED: "true", PERMISSIONS_ENFORCE: "shadow" }, "ACCESS_WRITES_NOT_ENFORCED"], [{ ACCESS_MGMT_WRITES_ENABLED: "true", PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "settings" }, "ACCESS_WRITES_NOT_ENFORCED"]]) {
            current = await runtimeWith(env);
            for (const route of routes) {
                const response = await assertNothingWritten(() => as("u-owner", route));
                assert.deepEqual([response.status, response.body.code], [409, code], `${route[0]} ${route[1]}`);
            }
            assert.equal((await call("u-admin", "GET", A)).status, 200);
        }
    });

    test("stale expectedVersion: 409 VERSION_CONFLICT on create, rename and delete; nothing written", async () => {
        await customRole("SUPERVISOR");
        for (const route of [create({ key: "OTHER", label: "Other" }, 0), patch("SUPERVISOR", { label: "x" }, 0), remove("SUPERVISOR", {}, 0), removePost("SUPERVISOR", {}, 0)]) {
            const response = await assertNothingWritten(() => as("u-admin", route));
            assert.deepEqual([response.status, response.body.code, response.body.settingsVersion], [409, "VERSION_CONFLICT", 1], route[1]);
        }
    });
});

// ---------------------------------------------------------------- create

describe("create", () => {
    test("defaults, all 58 pairs stored denied, one revision, +1, one audit row; built-in rows unchanged; GET lists it (additive fields)", async () => {
        const builtIn = await builtInState();
        const response = await as("u-admin", create({ key: "SUPERVISOR", label: "  Field   Supervisor ", reason: "new team" }));
        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {
            changed: true, settingsVersion: 1,
            role: { key: "SUPERVISOR", label: "Field Supervisor", isSystem: false, isProtected: false, candidateScope: "allocated", allocationTarget: false, unallocatesOnRoleChange: true, granted: [], userCount: 0 },
        });
        assert.deepEqual(await roleRow("SUPERVISOR"), { key: "SUPERVISOR", label: "Field Supervisor", is_system: false, is_protected: false, candidate_scope: "allocated", allocation_target: false, unallocates_on_role_change: true });
        const pairs = await pairsOf("SUPERVISOR");
        assert.equal(pairs.length, PERMISSION_KEYS.length);
        assert.ok(pairs.every((row) => row.granted === false));
        assert.deepEqual([await version(), await revisionCount()], [1, 1]);
        const audits = await accessAudits();
        assert.deepEqual(audits.map((row) => [row.admin_id, row.action, row.previous_status, row.new_status, row.reason]), [["u-admin", "ACCESS_CONFIG_ROLE_CREATE", "v0", "v1", "new team"]]);
        assert.deepEqual(JSON.parse(audits[0].new_value).target, { kind: "ROLE", roleKey: "SUPERVISOR" });
        assert.equal(await builtInState(), builtIn, "built-in roles and pairs unchanged");

        const overview = (await call("u-admin", "GET", A)).body;
        const listed = overview.roles.find((role) => role.key === "SUPERVISOR");
        assert.deepEqual({ ...listed, pairs: listed.pairs.length }, {
            key: "SUPERVISOR", label: "Field Supervisor", isSystem: false, isProtected: false, candidateScope: "allocated", allocationTarget: false, unallocatesOnRoleChange: true,
            pairs: PERMISSION_KEYS.length, baseline: [], userCount: 0,
        });
        const analyst = overview.roles.find((role) => role.key === "ANALYST");
        assert.deepEqual(Object.keys(analyst).sort(), ["allocationTarget", "baseline", "candidateScope", "isProtected", "isSystem", "key", "label", "pairs", "unallocatesOnRoleChange", "userCount"]);
        assert.equal(analyst.userCount, 3);
    });

    test("allocationTarget true defaults unallocatesOnRoleChange to false (4.4); explicit values are stored as given", async () => {
        await as("u-owner", create({ key: "FIELD_OFFICER", label: "Field Officer", allocationTarget: true }));
        assert.deepEqual([(await roleRow("FIELD_OFFICER")).allocation_target, (await roleRow("FIELD_OFFICER")).unallocates_on_role_change], [true, false]);
        await as("u-owner", create({ key: "CLERK", label: "Clerk", candidateScope: "all", allocationTarget: false, unallocatesOnRoleChange: false }, 1));
        const clerk = await roleRow("CLERK");
        assert.deepEqual([clerk.candidate_scope, clerk.allocation_target, clerk.unallocates_on_role_change], ["all", false, false]);
    });

    test("body: INVALID_BODY (key format, label, attributes, extra field), DUPLICATE_KEY, UNKNOWN_PERMISSION, KEY_NOT_GRANTABLE; reserved keys 409 ROLE_KEY_RESERVED", async () => {
        const cases = [
            [{ key: "supervisor", label: "S" }, 400, "INVALID_BODY"],
            [{ key: "S", label: "S" }, 400, "INVALID_BODY"],
            [{ key: `S${"X".repeat(40)}`, label: "S" }, 400, "INVALID_BODY"],
            [{ key: "1ABC", label: "S" }, 400, "INVALID_BODY"],
            [{ key: "SUPER-VISOR", label: "S" }, 400, "INVALID_BODY"],
            [{ key: "SUPERVISOR", label: "   " }, 400, "INVALID_BODY"],
            [{ key: "SUPERVISOR", label: "x".repeat(61) }, 400, "INVALID_BODY"],
            [{ key: "SUPERVISOR" }, 400, "INVALID_BODY"],
            [{ key: "SUPERVISOR", label: "S", candidateScope: "none" }, 400, "INVALID_BODY"],
            [{ key: "SUPERVISOR", label: "S", allocationTarget: "yes" }, 400, "INVALID_BODY"],
            [{ key: "SUPERVISOR", label: "S", isSystem: true }, 400, "INVALID_BODY"],
            [{ key: "SUPERVISOR", label: "S", permissions: "call_logs.view" }, 400, "INVALID_BODY"],
            [{ key: "SUPERVISOR", label: "S", permissions: ["call_logs.view", "call_logs.view"] }, 400, "DUPLICATE_KEY"],
            [{ key: "SUPERVISOR", label: "S", permissions: ["nope.key"] }, 400, "UNKNOWN_PERMISSION"],
            [{ key: "SUPERVISOR", label: "S", permissions: ["access.manage"] }, 400, "KEY_NOT_GRANTABLE"],
            [{ key: "SUPERVISOR", label: "S", permissions: ["users.manage"] }, 400, "KEY_NOT_GRANTABLE"],
            ...[...ALL_ROLES, "MANAGER"].map((key) => [{ key, label: `${key} copy` }, 409, "ROLE_KEY_RESERVED"]),
        ];
        for (const [body, status, code] of cases) {
            const response = await assertNothingWritten(() => as("u-owner", create(body)));
            assert.deepEqual([response.status, response.body.code], [status, code], JSON.stringify(body));
        }
        const missingVersion = await assertNothingWritten(() => call("u-owner", "POST", `${A}/roles`, { key: "SUPERVISOR", label: "S" }));
        assert.equal(missingVersion.body.code, "INVALID_BODY");
    });

    test("collisions: an existing key 409 ROLE_EXISTS; a key users already hold 409 ROLE_KEY_IN_USE; a label taken by any role, case-insensitively, 409 ROLE_LABEL_EXISTS", async () => {
        await customRole("SUPERVISOR");
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "role" = 'STALE_ROLE' WHERE "admin_id" = 'u-c2'`);
        const cases = [
            [{ key: "SUPERVISOR", label: "Another" }, "ROLE_EXISTS"],
            [{ key: "STALE_ROLE", label: "Stale" }, "ROLE_KEY_IN_USE"],
            [{ key: "OTHER", label: "admin" }, "ROLE_LABEL_EXISTS"],
            [{ key: "OTHER", label: "TEAM lead" }, "ROLE_LABEL_EXISTS"],
            [{ key: "OTHER", label: "SUPERVISOR" }, "ROLE_LABEL_EXISTS"],
        ];
        for (const [body, code] of cases) {
            const response = await assertNothingWritten(() => as("u-admin", create(body, 1)));
            assert.deepEqual([response.status, response.body.code], [409, code], JSON.stringify(body));
            assert.ok(!("errors" in response.body) && !JSON.stringify(response.body).includes("u-c2"), "no user is named");
        }
    });

    test("initial permissions: the grant ceiling first (403 GRANT_CEILING, refused keys only), then constraint A (409 GRANT_NOT_EFFECTIVE) through grantTakesEffect; an empty set is accepted", async () => {
        assert.equal((await as("u-owner", ["PATCH", `${A}/roles/ADMIN/permissions`, { expectedVersion: 0, changes: [{ key: "call_logs.create", granted: false }] }])).status, 200);
        let response = await assertNothingWritten(() => as("u-admin", create({ key: "SUPERVISOR", label: "S", permissions: ["call_logs.view", "call_logs.create"] }, 1)));
        assert.deepEqual([response.status, response.body.code, response.body.keys], [403, "GRANT_CEILING", ["call_logs.create"]]);
        response = await assertNothingWritten(() => as("u-admin", create({ key: "SUPERVISOR", label: "S", permissions: ["call_logs.view"] }, 1)));
        assert.deepEqual([response.status, response.body.code, response.body.keys], [409, "GRANT_NOT_EFFECTIVE", ["call_logs.view"]]);
        response = await assertNothingWritten(() => as("u-owner", create({ key: "SUPERVISOR", label: "S", permissions: ["candidates.view_registration"] }, 1)));
        assert.deepEqual([response.status, response.body.code], [409, "GRANT_NOT_EFFECTIVE"]);
        assert.equal((await as("u-admin", create({ key: "SUPERVISOR", label: "S", permissions: [] }, 1))).status, 200);

        // The central rule: a custom role's baseline is empty; built-ins keep theirs.
        assert.equal(grantTakesEffect("SUPERVISOR", "call_logs.view"), false);
        for (const role of ALL_ROLES) for (const key of PERMISSION_KEYS) assert.equal(grantTakesEffect(role, key), BASELINE_ROLE_PERMISSIONS[role].includes(key), `${role} ${key}`);
    });

    test("later grants to a custom role are refused GRANT_NOT_EFFECTIVE; a denial already stored changes nothing", async () => {
        await customRole("SUPERVISOR");
        const route = ["PATCH", `${A}/roles/SUPERVISOR/permissions`, { expectedVersion: 1, changes: [{ key: "call_logs.view", granted: true }] }];
        const response = await assertNothingWritten(() => as("u-admin", route));
        assert.deepEqual([response.status, response.body.code, response.body.keys], [409, "GRANT_NOT_EFFECTIVE", ["call_logs.view"]]);
        const deny = await as("u-admin", ["PATCH", `${A}/roles/SUPERVISOR/permissions`, { expectedVersion: 1, changes: [{ key: "call_logs.view", granted: false }] }]);
        assert.deepEqual(deny.body, { changed: false, settingsVersion: 1 });
    });
});

// ---------------------------------------------------------------- rename and attributes

describe("rename and attributes", () => {
    test("a custom role: label and attributes changed and audited with user counts; the key is immutable; same values change nothing", async () => {
        await customRole("SUPERVISOR", {}, ["u-c1"]);
        const response = await as("u-admin", patch("SUPERVISOR", { label: " Senior  Supervisor ", candidateScope: "all", allocationTarget: true, unallocatesOnRoleChange: false, reason: "re-scope" }, 1));
        assert.equal(response.status, 200);
        assert.deepEqual(response.body, {
            changed: true, settingsVersion: 2, userCount: 1, activeUserCount: 1,
            changes: [
                { field: "label", before: "supervisor", after: "Senior Supervisor" },
                { field: "candidateScope", before: "allocated", after: "all" },
                { field: "allocationTarget", before: false, after: true },
                { field: "unallocatesOnRoleChange", before: true, after: false },
            ],
        });
        assert.deepEqual(await roleRow("SUPERVISOR"), { key: "SUPERVISOR", label: "Senior Supervisor", is_system: false, is_protected: false, candidate_scope: "all", allocation_target: true, unallocates_on_role_change: false });
        const audit = (await accessAudits()).at(-1);
        assert.equal(audit.action, "ACCESS_CONFIG_ROLE_UPDATE");
        assert.deepEqual([JSON.parse(audit.new_value).userCount, JSON.parse(audit.new_value).target], [1, { kind: "ROLE", roleKey: "SUPERVISOR" }]);
        assert.equal(await roleOf("u-c1"), "SUPERVISOR", "users stay on the role");
        assert.deepEqual(await allocations(), [[PIDS[0], "u-c1"], [PIDS[1], "u-c1"], [PIDS[2], "u-c2"]], "an attribute edit never unallocates");

        assert.deepEqual((await as("u-admin", patch("SUPERVISOR", { label: "Senior Supervisor", candidateScope: "all" }, 2))).body, { changed: false, settingsVersion: 2 });
        assert.equal((await as("u-admin", patch("SUPERVISOR", { label: "senior SUPERVISOR" }, 2))).status, 200, "a case-only rename of its own label");
        for (const body of [{}, { key: "OTHER" }, { label: "" }, { candidateScope: "everything" }, { allocationTarget: null }]) {
            const bad = await assertNothingWritten(() => as("u-admin", patch("SUPERVISOR", body, 3)));
            assert.deepEqual([bad.status, bad.body.code], [400, "INVALID_BODY"], JSON.stringify(body));
        }
        await customRole("CLERK");
        const taken = await assertNothingWritten(() => as("u-admin", patch("CLERK", { label: "team LEAD" }, 4)));
        assert.deepEqual([taken.status, taken.body.code], [409, "ROLE_LABEL_EXISTS"]);
    });

    test("built-in roles: no rename, attribute edit or delete (409 ROLE_IS_SYSTEM; ADMIN delete 409 ROLE_PROTECTED); OWNER read-only (403 OWNER_LOCKED); only an OWNER reaches the ADMIN role (an ADMIN: own role, 400 SELF_CHANGE)", async () => {
        const builtIn = await builtInState();
        const cases = [];
        for (const actor of ["u-owner", "u-admin"]) {
            for (const role of BUILT_IN_BELOW_ADMIN) {
                cases.push([actor, patch(role, { label: "Renamed" }), 409, "ROLE_IS_SYSTEM"]);
                cases.push([actor, patch(role, { candidateScope: role === "ANALYST" ? "all" : "allocated" }), 409, "ROLE_IS_SYSTEM"]);
                cases.push([actor, patch(role, { unallocatesOnRoleChange: true }), 409, "ROLE_IS_SYSTEM"]);
                cases.push([actor, remove(role), 409, "ROLE_IS_SYSTEM"]);
                cases.push([actor, removePost(role, { reassignTo: role === "ANALYST" ? "TEAM_LEAD" : "ANALYST" }), 409, "ROLE_IS_SYSTEM"]);
            }
        }
        cases.push(
            ["u-owner", patch("ADMIN", { label: "Administrator" }), 409, "ROLE_IS_SYSTEM"],
            ["u-owner", patch("ADMIN", { allocationTarget: true }), 409, "ROLE_IS_SYSTEM"],
            ["u-owner", remove("ADMIN", { reassignTo: "TEAM_LEAD" }), 409, "ROLE_PROTECTED"],
            ["u-owner", removePost("ADMIN"), 409, "ROLE_PROTECTED"],
            ["u-admin", patch("ADMIN", { label: "Administrator" }), 400, "SELF_CHANGE"],
            ["u-admin", remove("ADMIN"), 400, "SELF_CHANGE"],
            ["u-admin", patch("OWNER", { label: "Boss" }), 403, "OWNER_LOCKED"],
            ["u-admin", remove("OWNER"), 403, "OWNER_LOCKED"],
            ["u-admin", removePost("OWNER"), 403, "OWNER_LOCKED"],
            ["u-owner", patch("OWNER", { label: "Boss" }), 400, "SELF_CHANGE"],
            ["u-owner", remove("OWNER"), 400, "SELF_CHANGE"],
            ["u-admin", patch("NOPE", { label: "x" }), 404, "ROLE_NOT_FOUND"],
            ["u-admin", remove("NOPE"), 404, "ROLE_NOT_FOUND"],
            ["u-owner", patch("MANAGER", { label: "x" }), 404, "ROLE_NOT_FOUND"],
            ["u-owner", remove("MANAGER", { reassignTo: "ANALYST" }), 404, "ROLE_NOT_FOUND"],
        );
        for (const [actor, route, status, code] of cases) {
            const response = await assertNothingWritten(() => as(actor, route));
            assert.deepEqual([response.status, response.body.code], [status, code], `${actor} ${route[0]} ${route[1]} ${JSON.stringify(route[2])}`);
        }
        assert.equal(await builtInState(), builtIn);
        assert.equal(await roleOf("u-manager"), "MANAGER");
    });

    test("a built-in key is protected even if its row's flags were changed outside the API", async () => {
        await prisma.$executeRawUnsafe(`UPDATE "access_role" SET "is_system" = false, "is_protected" = false WHERE "key" IN ('ADMIN', 'TEAM_LEAD')`);
        for (const [route, code] of [[patch("TEAM_LEAD", { label: "x" }), "ROLE_IS_SYSTEM"], [remove("TEAM_LEAD"), "ROLE_IS_SYSTEM"], [remove("ADMIN"), "ROLE_PROTECTED"]]) {
            const response = await assertNothingWritten(() => as("u-owner", route));
            assert.deepEqual([response.status, response.body.code], [409, code]);
        }
    });

    test("zero ACTIVE OWNERs: 409 NO_ACTIVE_OWNER on create, rename and delete", async () => {
        await customRole("SUPERVISOR");
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "role" = 'OWNER'`);
        for (const route of [create({ key: "OTHER", label: "Other" }, 1), patch("SUPERVISOR", { label: "x" }, 1), remove("SUPERVISOR", {}, 1)]) {
            const response = await assertNothingWritten(() => as("u-admin", route));
            assert.deepEqual([response.status, response.body.code], [409, "NO_ACTIVE_OWNER"], route[1]);
        }
    });
});

// ---------------------------------------------------------------- delete

describe("delete", () => {
    test("without users: the role, its pairs (CASCADE) and its ROLE recipient rules removed; audited; DELETE and POST .../delete", async () => {
        await customRole("SUPERVISOR");
        await prisma.$executeRawUnsafe(`INSERT INTO "notification_type_setting" ("type_code") VALUES ('A1')`);
        await prisma.$executeRawUnsafe(`INSERT INTO "notification_recipient_rule" ("type_code", "kind", "subject", "effect") VALUES ('A1', 'ROLE', 'SUPERVISOR', 'INCLUDE'), ('A1', 'ROLE', 'ANALYST', 'INCLUDE')`);
        const response = await as("u-admin", remove("SUPERVISOR", { reason: "unused" }, 1));
        assert.deepEqual(response.body, { changed: true, settingsVersion: 2, deleted: "SUPERVISOR", reassignTo: null, usersReassigned: 0, unallocated: 0, overridesKept: 0, pairsRemoved: PERMISSION_KEYS.length, recipientRulesRemoved: 1 });
        assert.equal(await roleRow("SUPERVISOR"), undefined);
        assert.equal((await pairsOf("SUPERVISOR")).length, 0);
        assert.deepEqual((await prisma.$queryRawUnsafe(`SELECT "subject" FROM "notification_recipient_rule"`)).map((row) => row.subject), ["ANALYST"]);
        const audit = (await accessAudits()).at(-1);
        assert.deepEqual([audit.action, audit.reason, JSON.parse(audit.new_value).deleted], ["ACCESS_CONFIG_ROLE_DELETE", "unused", "SUPERVISOR"]);

        await customRole("CLERK");
        assert.equal((await as("u-owner", removePost("CLERK", {}, 3))).body.deleted, "CLERK");
        assert.equal(await roleRow("CLERK"), undefined);
    });

    test("with users: reassignTo required (409 REASSIGNMENT_REQUIRED with the count only); the target must exist and be assignable by the actor", async () => {
        await customRole("SUPERVISOR", {}, ["u-c1", "u-c2"]);
        await customRole("CLERK");
        const cases = [
            ["u-admin", remove("SUPERVISOR", {}, 2), 409, "REASSIGNMENT_REQUIRED"],
            ["u-admin", remove("SUPERVISOR", { reassignTo: null }, 2), 409, "REASSIGNMENT_REQUIRED"],
            ["u-admin", remove("SUPERVISOR", { reassignTo: "ADMIN" }, 2), 403, "ROLE_NOT_ASSIGNABLE"],
            ["u-admin", remove("SUPERVISOR", { reassignTo: "OWNER" }, 2), 403, "ROLE_NOT_ASSIGNABLE"],
            ["u-owner", remove("SUPERVISOR", { reassignTo: "OWNER" }, 2), 403, "ROLE_NOT_ASSIGNABLE"],
            ["u-owner", remove("SUPERVISOR", { reassignTo: "NOPE" }, 2), 400, "UNKNOWN_ROLE"],
            ["u-owner", remove("SUPERVISOR", { reassignTo: "MANAGER" }, 2), 400, "UNKNOWN_ROLE"],
            ["u-owner", remove("SUPERVISOR", { reassignTo: "SUPERVISOR" }, 2), 400, "INVALID_BODY"],
            ["u-owner", remove("SUPERVISOR", { reassignTo: 7 }, 2), 400, "INVALID_BODY"],
        ];
        for (const [actor, route, status, code] of cases) {
            const response = await assertNothingWritten(() => as(actor, route));
            assert.deepEqual([response.status, response.body.code], [status, code], `${actor} ${JSON.stringify(route[2])}`);
            if (code === "REASSIGNMENT_REQUIRED") {
                assert.equal(response.body.userCount, 2);
                assert.ok(!response.text.includes("u-c1") && !response.text.includes("u-c2"), "no user is named");
            }
        }
        // The hierarchy helper: an ADMIN never assigns ADMIN or OWNER; an OWNER assigns every role but OWNER; any user manager a custom role.
        const row = (key, is_system = true) => ({ key, is_system });
        assert.deepEqual(["OWNER", "ADMIN", ...BUILT_IN_BELOW_ADMIN].map((key) => canAssignRoleRow("ADMIN", row(key))), [false, false, true, true, true, true]);
        assert.deepEqual(["OWNER", "ADMIN", ...BUILT_IN_BELOW_ADMIN].map((key) => canAssignRoleRow("OWNER", row(key))), [false, true, true, true, true, true]);
        assert.deepEqual([canAssignRoleRow("ADMIN", row("CLERK", false)), canAssignRoleRow("TEAM_LEAD", row("CLERK", false)), canAssignRoleRow("OWNER", row("MANAGER", false))], [true, false, false]);
    });

    test("moved to a role WITHOUT unallocates_on_role_change (ANALYST, or a custom role set false): allocations kept; overrides kept and counted; per-user UPDATE_USER_ROLE audit rows", async () => {
        await customRole("SUPERVISOR", {}, ["u-c1", "u-c2"]);
        await prisma.$executeRawUnsafe(`INSERT INTO "user_permission_override" ("user_id", "permission_key", "effect", "set_by") VALUES ('u-c1', 'call_logs.view', 'REVOKE', 'u-owner')`);
        const response = await as("u-admin", remove("SUPERVISOR", { reassignTo: "ANALYST" }, 1));
        assert.deepEqual(response.body, { changed: true, settingsVersion: 2, deleted: "SUPERVISOR", reassignTo: "ANALYST", usersReassigned: 2, unallocated: 0, overridesKept: 1, pairsRemoved: PERMISSION_KEYS.length, recipientRulesRemoved: 0 });
        assert.deepEqual([await roleOf("u-c1"), await roleOf("u-c2"), await roleOf("u-manager")], ["ANALYST", "ANALYST", "MANAGER"]);
        assert.deepEqual(await allocations(), [[PIDS[0], "u-c1"], [PIDS[1], "u-c1"], [PIDS[2], "u-c2"]]);
        assert.equal((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "user_permission_override" WHERE "user_id" = 'u-c1'`))[0].n, 1);
        const roleAudits = await prisma.$queryRawUnsafe(`SELECT "admin_id", "previous_status", "new_status" FROM "audit_logs" WHERE "action" = 'UPDATE_USER_ROLE' AND "created_date" >= $1 ORDER BY "reason"`, auditSince);
        assert.deepEqual(roleAudits, [{ admin_id: "u-admin", previous_status: "SUPERVISOR", new_status: "ANALYST" }, { admin_id: "u-admin", previous_status: "SUPERVISOR", new_status: "ANALYST" }]);
        const access = JSON.parse((await accessAudits()).at(-1).new_value);
        assert.deepEqual([access.usersReassigned, access.reassignTo, access.unallocated, access.overridesKept, access.role.key], [2, "ANALYST", 0, 1, "SUPERVISOR"]);

        await customRole("CLERK", { unallocatesOnRoleChange: false }, []);
        await customRole("TEMP", {}, ["u-c1"]);
        assert.equal((await as("u-owner", remove("TEMP", { reassignTo: "CLERK" }, 4))).body.unallocated, 0);
        assert.deepEqual(await allocations(), [[PIDS[0], "u-c1"], [PIDS[1], "u-c1"], [PIDS[2], "u-c2"]]);
    });

    test("moved to a role WITH unallocates_on_role_change (JOB_HANDLER, or a custom role): the role-change unallocation applies, one UNASSIGN_CANDIDATE row each", async () => {
        await customRole("SUPERVISOR", {}, ["u-c1"]);
        let response = await as("u-admin", remove("SUPERVISOR", { reassignTo: "JOB_HANDLER" }, 1));
        assert.deepEqual([response.status, response.body.usersReassigned, response.body.unallocated], [200, 1, 2]);
        assert.deepEqual(await allocations(), [[PIDS[2], "u-c2"]]);
        const unassigned = await prisma.$queryRawUnsafe(`SELECT "passport_id", "admin_id" FROM "audit_logs" WHERE "action" = 'UNASSIGN_CANDIDATE' AND "created_date" >= $1 ORDER BY "passport_id"`, auditSince);
        assert.deepEqual(unassigned.map((row) => [row.passport_id, row.admin_id]), [[PIDS[0], "u-admin"], [PIDS[1], "u-admin"]]);
        assert.equal(JSON.parse((await accessAudits()).at(-1).new_value).unallocated, 2);

        await customRole("CLERK", { allocationTarget: false }, []); // unallocates by default (4.4)
        await customRole("TEMP", {}, ["u-c2"]);
        response = await as("u-owner", remove("TEMP", { reassignTo: "CLERK" }, 4));
        assert.deepEqual([response.body.unallocated, await roleOf("u-c2")], [1, "CLERK"]);
        assert.deepEqual(await allocations(), []);
    });

    test("an OWNER may reassign to ADMIN (allocations kept: ADMIN does not unallocate)", async () => {
        await customRole("SUPERVISOR", {}, ["u-c1"]);
        const response = await as("u-owner", remove("SUPERVISOR", { reassignTo: "ADMIN" }, 1));
        assert.deepEqual([response.status, response.body.unallocated, await roleOf("u-c1")], [200, 0, "ADMIN"]);
        assert.equal((await allocations()).length, 3);
    });

    test("atomic: a fault at the access audit row leaves the role, its users, allocations, version, revisions and every audit row untouched", async () => {
        await customRole("SUPERVISOR", {}, ["u-c1", "u-c2"]);
        await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "fault_role_delete"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."action" = 'ACCESS_CONFIG_ROLE_DELETE' THEN RAISE EXCEPTION 'fault'; END IF; RETURN NEW; END $$`);
        await prisma.$executeRawUnsafe(`CREATE TRIGGER "fault" BEFORE INSERT ON "audit_logs" FOR EACH ROW EXECUTE FUNCTION "fault_role_delete"()`);
        const response = await assertNothingWritten(() => as("u-admin", remove("SUPERVISOR", { reassignTo: "JOB_HANDLER" }, 1)));
        assert.equal(response.status, 500);
        assert.ok(await roleRow("SUPERVISOR"));
        assert.equal((await pairsOf("SUPERVISOR")).length, PERMISSION_KEYS.length);
        assert.deepEqual([await roleOf("u-c1"), await roleOf("u-c2")], ["SUPERVISOR", "SUPERVISOR"]);
        assert.equal((await allocations()).length, 3);
    });
});

// ---------------------------------------------------------------- restore

describe("snapshot restore with custom roles", () => {
    test("a revision holding a custom role restores it with its attributes; a restore that would leave a user on a missing role is refused (ROLE_MISSING)", async () => {
        await customRole("SUPERVISOR", { candidateScope: "all", allocationTarget: true });
        assert.equal((await as("u-owner", patch("SUPERVISOR", { label: "Renamed", allocationTarget: false }, 1))).status, 200);
        const [beforeRename] = await prisma.$queryRawUnsafe(`SELECT "id" FROM "access_config_revision" WHERE "settings_version" = 1`);
        const restored = await restoreAccessConfig(prisma, { source: { revisionId: String(beforeRename.id) }, ownerAdminId: "u-owner", reason: "undo rename", apply: true });
        assert.equal(restored.changed, true);
        assert.deepEqual(await roleRow("SUPERVISOR"), { key: "SUPERVISOR", label: "supervisor", is_system: false, is_protected: false, candidate_scope: "all", allocation_target: true, unallocates_on_role_change: false });
        assert.equal((await pairsOf("SUPERVISOR")).length, PERMISSION_KEYS.length);

        await prisma.$executeRawUnsafe(`UPDATE "user" SET "role" = 'SUPERVISOR' WHERE "admin_id" = 'u-c1'`);
        const before = { config: await snapshot(), version: await version() };
        await assert.rejects(restoreAccessConfig(prisma, { source: "baseline", ownerAdminId: "u-owner", reason: "back to baseline", apply: true }), (error) => error.code === "ROLE_MISSING");
        assert.deepEqual({ config: await snapshot(), version: await version() }, before);
        assert.equal(await roleOf("u-c1"), "SUPERVISOR");

        await prisma.$executeRawUnsafe(`UPDATE "user" SET "role" = 'ANALYST' WHERE "admin_id" = 'u-c1'`);
        await restoreAccessConfig(prisma, { source: "baseline", ownerAdminId: "u-owner", reason: "back to baseline", apply: true });
        assert.equal(await roleRow("SUPERVISOR"), undefined);
    });
});
