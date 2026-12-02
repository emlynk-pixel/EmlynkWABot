// Phase 8 step 2: data-driven role validation across requireActiveUser, user management
// (invite and role change with grant ceiling and hierarchy), daily report role filter,
// retired role conversion, provisioning and access-management overrides.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { authIdFor, createFakeAuthAdmin, createFakeVerifier, tokenFor, tokenForAuthId } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { createRequireActiveUser } from "../src/middleware/requireActiveUser.js";
import { ALL_ROLES } from "../src/middleware/requireRole.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { setPermissionRuntimeProvider } from "../src/middleware/permissionGateRegistry.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { establishPermissionRuntime } from "../src/access/permissionEnforcement.js";
import { ROUTE_GROUP_IDS } from "../src/access/routeGroups.js";
import { checkRoleGrantCeiling, validateRole } from "../src/access/roleValidation.js";
import { convertRetiredRole } from "../src/services/retiredRoleService.js";
import { provisionUser, UserProvisioningError } from "../src/services/userProvisioningService.js";

const quiet = () => ({ warn() {}, info() {} });
const ALL_GROUPS = ROUTE_GROUP_IDS.join(",");
const WRITES_ON = { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS, ACCESS_MGMT_WRITES_ENABLED: "true" };

const makeUser = (adminId, role, status = "ACTIVE") => ({
    adminId,
    role,
    name: adminId,
    email: `${adminId}@example.invalid`,
    authUserId: authIdFor(adminId),
    status,
    activatedAt: new Date("2026-10-01T00:00:00Z"),
});

const FIXTURES = [
    makeUser("u-owner", "OWNER"),
    makeUser("u-admin", "ADMIN"),
    makeUser("u-admin2", "ADMIN"),
    makeUser("u-team_lead", "TEAM_LEAD"),
    makeUser("u-analyst", "ANALYST"),
    makeUser("u-desk", "REGISTRATION_DESK"),
    makeUser("u-handler", "JOB_HANDLER"),
    makeUser("u-manager", "MANAGER"),
];

let database;
let prisma;
let server;
let baseUrl;
let authAdmin;
let verifyAccessToken;
let currentRuntime = null;

before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    process.env.APP_BASE_URL = "https://app.example.invalid/";
    authAdmin = createFakeAuthAdmin();
    verifyAccessToken = createFakeVerifier();
    setPermissionRuntimeProvider(() => currentRuntime, { replace: true });

    const app = createApp({
        adminApiRouter: createAdminRouter({
            db: prisma,
            bucket: {},
            verifyAccessToken,
            authAdmin,
            apiLimiter: noRateLimit,
            permissionGate: (req, res, next) => (currentRuntime?.gate ? currentRuntime.gate(req, res, next) : next()),
        }),
        authRouter: createAuthRouter({ db: prisma, verifyAccessToken, apiLimiter: noRateLimit }),
        permissionShadow: null,
    });
    app.use(errorHandler);
    server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    server?.close();
    delete process.env.APP_BASE_URL;
    await database?.close();
});

beforeEach(async () => {
    await prisma.$executeRawUnsafe(`ALTER TABLE "audit_logs" DISABLE TRIGGER USER; TRUNCATE "audit_logs"; ALTER TABLE "audit_logs" ENABLE TRIGGER USER; DELETE FROM "rate_limits"; DELETE FROM "candidate_allocation"; DELETE FROM "user";`);
    for (const table of ["notification_recipient_rule", "notification_type_setting", "user_permission_override", "access_role_permission", "access_role", "access_config_revision", "access_settings_version"]) {
        await prisma.$executeRawUnsafe(`DELETE FROM "${table}"`);
    }
    for (const row of FIXTURES) await prisma.user.create({ data: row });
    await seedAccessBaseline(prisma, { apply: true });
    authAdmin.calls.length = 0;
    authAdmin.users.clear?.();
    currentRuntime = await establishPermissionRuntime({ env: WRITES_ON, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}) });
    await currentRuntime.preflight.run();
});

async function call(token, method, path, body) {
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
}

const createCustomRole = async (key, { label = key.toLowerCase(), granted = [] } = {}) => {
    const [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
    const created = await call(tokenFor("u-owner"), "POST", "/api/admin/settings/access/roles", {
        expectedVersion: Number(version),
        key,
        label,
    });
    assert.equal(created.status, 200, created.text);
    if (granted.length) {
        for (const permissionKey of granted) {
            await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = true WHERE "role_key" = $1 AND "permission_key" = $2`, key, permissionKey);
        }
        await prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = "version" + 1`);
    }
    return created.body;
};

describe("requireActiveUser & validateRole", () => {
    test("six built-in roles are accepted with zero access_role database lookups", async () => {
        let accessRoleQueries = 0;
        const wrappedDb = new Proxy(prisma, {
            get(target, prop) {
                if (prop === "$queryRawUnsafe") {
                    return (sql, ...args) => {
                        if (String(sql).includes("access_role")) accessRoleQueries += 1;
                        return target.$queryRawUnsafe(sql, ...args);
                    };
                }
                return Reflect.get(target, prop);
            },
        });
        const [, loadActiveUser] = createRequireActiveUser({ db: wrappedDb, verifyAccessToken });
        for (const role of ALL_ROLES) {
            const adminId = `u-${role === "REGISTRATION_DESK" ? "desk" : role === "JOB_HANDLER" ? "handler" : role.toLowerCase()}`;
            const req = { identity: { authUserId: authIdFor(adminId) } };
            let nextCalled = false;
            let statusCode = null;
            await loadActiveUser(req, { status: (s) => { statusCode = s; return { json: () => {} }; } }, () => { nextCalled = true; });
            assert.equal(nextCalled, true, role);
            assert.equal(statusCode, null);
            assert.equal(req.user.role, role);
        }
        assert.equal(accessRoleQueries, 0, "built-in roles never query access_role");
    });

    test("MANAGER is refused (403 ROLE_NOT_SUPPORTED) before any lookup", async () => {
        let queries = 0;
        const wrappedDb = {
            user: prisma.user,
            $queryRawUnsafe: async () => {
                queries += 1;
                throw new Error("should never be called for MANAGER");
            },
        };
        const [, loadActiveUser] = createRequireActiveUser({ db: wrappedDb, verifyAccessToken });
        const req = { identity: { authUserId: FIXTURES.find((f) => f.adminId === "u-manager").authUserId } };
        let statusCode = null;
        let jsonBody = null;
        await loadActiveUser(req, { status: (s) => { statusCode = s; return { json: (b) => { jsonBody = b; } }; } }, () => assert.fail("must not call next"));
        assert.equal(statusCode, 403);
        assert.equal(jsonBody.code, "ROLE_NOT_SUPPORTED");
        assert.equal(queries, 0);

        const me = await call(tokenFor("u-manager"), "GET", "/auth/me");
        assert.deepEqual([me.status, me.body.code], [403, "ROLE_NOT_SUPPORTED"]);
    });

    test("custom role is accepted by requireActiveUser and /auth/me; unknown role gets 403 ROLE_NOT_SUPPORTED", async () => {
        await createCustomRole("SUPERVISOR");
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "role" = 'SUPERVISOR' WHERE "admin_id" = 'u-analyst'`);

        const me = await call(tokenFor("u-analyst"), "GET", "/auth/me");
        assert.equal(me.status, 200, me.text);
        assert.equal(me.body.user.role, "SUPERVISOR");
        assert.deepEqual(me.body.permissions, []);

        await prisma.$executeRawUnsafe(`UPDATE "user" SET "role" = 'UNKNOWN_ROLE' WHERE "admin_id" = 'u-analyst'`);
        const unknownMe = await call(tokenFor("u-analyst"), "GET", "/auth/me");
        assert.deepEqual([unknownMe.status, unknownMe.body.code], [403, "ROLE_NOT_SUPPORTED"]);
    });

    test("custom-role lookup failure (error or timeout) returns 503 ACCESS_UNAVAILABLE with Retry-After", async () => {
        const app = express();
        const failingDb = {
            user: {
                findUnique: async () => ({ adminId: "u-custom", authUserId: "00000000-0000-4000-8000-000000000099", email: "c@example.invalid", name: "C", role: "SUPERVISOR", status: "ACTIVE" }),
            },
            $queryRawUnsafe: async () => { throw new Error("connection lost"); },
        };
        const [auth, loadActive] = createRequireActiveUser({ db: failingDb, verifyAccessToken });
        app.get("/probe", auth, loadActive, (req, res) => res.json({ ok: true }));
        const probeServer = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
        try {
            const port = probeServer.address().port;
            const res = await fetch(`http://127.0.0.1:${port}/probe`, { headers: { Authorization: `Bearer ${tokenForAuthId("00000000-0000-4000-8000-000000000099")}` } });
            const body = await res.json();
            assert.equal(res.status, 503);
            assert.equal(res.headers.get("retry-after"), "5");
            assert.equal(res.headers.get("cache-control"), "no-store");
            assert.equal(body.code, "ACCESS_UNAVAILABLE");
        } finally {
            probeServer.close();
        }

        const timedOut = await validateRole({ $queryRawUnsafe: () => new Promise(() => {}) }, "SUPERVISOR", { queryTimeoutMs: 5 });
        assert.deepEqual(timedOut, { valid: false, builtIn: false, retired: false, roleRow: null, unavailable: true });
    });
});

describe("user management with custom roles (invite, role change, ceiling, hierarchy)", () => {
    test("OWNER and ADMIN can invite and reassign users to custom roles, and manage accounts on custom roles", async () => {
        await createCustomRole("CLERK");
        const invited = await call(tokenFor("u-admin"), "POST", "/api/admin/users/invite", { email: "clerk1@example.invalid", name: "Clerk One", role: "clerk" });
        assert.equal(invited.status, 201, invited.text);
        assert.equal(invited.body.user.role, "CLERK");

        const clerkAuthId = authAdmin.users.get("clerk1@example.invalid").authUserId;
        const completed = await call(tokenForAuthId(clerkAuthId), "POST", "/auth/complete-invite");
        assert.equal(completed.status, 200);
        assert.equal(completed.body.user.role, "CLERK");

        const me = await call(tokenForAuthId(clerkAuthId), "GET", "/auth/me");
        assert.equal(me.status, 200);
        assert.equal(me.body.user.role, "CLERK");

        const changed = await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "CLERK" });
        assert.equal(changed.status, 200, changed.text);
        assert.equal(changed.body.user.role, "CLERK");

        const deactivated = await call(tokenFor("u-admin"), "POST", `/api/admin/users/${invited.body.user.userId}/deactivate`);
        assert.equal(deactivated.status, 200, deactivated.text);
        assert.equal(deactivated.body.user.status, "INACTIVE");

        const backToAnalyst = await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "ANALYST" });
        assert.equal(backToAnalyst.status, 200);
    });

    test("grant ceiling: ADMIN cannot invite or change a user to a custom role holding permissions ADMIN lacks; OWNER can", async () => {
        await createCustomRole("SUPERVISOR", { granted: ["call_logs.create"] });
        // Revoke call_logs.create from ADMIN role.
        const [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
        const revoke = await call(tokenFor("u-owner"), "PATCH", "/api/admin/settings/access/roles/ADMIN/permissions", {
            expectedVersion: Number(version),
            changes: [{ key: "call_logs.create", granted: false }],
        });
        assert.equal(revoke.status, 200, revoke.text);

        const refusedInvite = await call(tokenFor("u-admin"), "POST", "/api/admin/users/invite", { email: "sup@example.invalid", name: "Sup", role: "SUPERVISOR" });
        assert.deepEqual([refusedInvite.status, refusedInvite.body.code], [403, "GRANT_CEILING"]);
        assert.equal(authAdmin.calls.length, 0, "Supabase never called on ceiling refusal");

        const refusedChange = await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "SUPERVISOR" });
        assert.deepEqual([refusedChange.status, refusedChange.body.code], [403, "GRANT_CEILING"]);
        assert.equal((await prisma.user.findUnique({ where: { adminId: "u-analyst" } })).role, "ANALYST");

        const ownerInvite = await call(tokenFor("u-owner"), "POST", "/api/admin/users/invite", { email: "sup@example.invalid", name: "Sup", role: "SUPERVISOR" });
        assert.equal(ownerInvite.status, 201, ownerInvite.text);
        const ownerChange = await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-analyst/role", { role: "SUPERVISOR" });
        assert.equal(ownerChange.status, 200, ownerChange.text);
    });

    test("hierarchy, unknown roles and MANAGER stay enforced; non-managers get 403; overrides allowed on custom roles", async () => {
        await createCustomRole("CLERK");
        const unknownInvite = await call(tokenFor("u-admin"), "POST", "/api/admin/users/invite", { email: "x@example.invalid", name: "X", role: "GHOST" });
        assert.equal(unknownInvite.status, 400);
        const managerInvite = await call(tokenFor("u-owner"), "POST", "/api/admin/users/invite", { email: "x@example.invalid", name: "X", role: "MANAGER" });
        assert.equal(managerInvite.status, 400);

        const unknownChange = await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "GHOST" });
        assert.deepEqual([unknownChange.status, unknownChange.body.code], [400, "INVALID_ROLE"]);
        const managerChange = await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-analyst/role", { role: "MANAGER" });
        assert.deepEqual([managerChange.status, managerChange.body.code], [400, "INVALID_ROLE"]);

        assert.equal((await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-admin2/role", { role: "CLERK" })).body.code, "OWNER_REQUIRED");
        assert.equal((await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-admin2/role", { role: "OWNER" })).body.code, "OWNER_LOCKED");
        assert.equal((await call(tokenFor("u-team_lead"), "POST", "/api/admin/users/invite", { email: "x@example.invalid", name: "X", role: "CLERK" })).status, 403);

        // Overrides on a user holding a custom role work for both ADMIN and OWNER.
        await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "CLERK" });
        const [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
        const overrideRes = await call(tokenFor("u-admin"), "PATCH", "/api/admin/settings/access/users/u-analyst/overrides", {
            expectedVersion: Number(version),
            changes: [{ key: "call_logs.view", effect: "REVOKE" }],
        });
        assert.equal(overrideRes.status, 200, overrideRes.text);
    });

    test("daily report role filter, retiredRoleService and userProvisioningService accept custom roles", async () => {
        await createCustomRole("CLERK");
        const report = await call(tokenFor("u-admin"), "GET", "/api/admin/reports/daily/roles?date=2026-10-10&role=CLERK");
        assert.equal(report.status, 200, report.text);
        assert.equal(report.body.role, "CLERK");

        const converted = await convertRetiredRole({ db: prisma, retiredRole: "MANAGER", replacementRole: "CLERK", actorId: "u-owner" });
        assert.equal(converted.length, 1);
        assert.equal((await prisma.user.findUnique({ where: { adminId: "u-manager" } })).role, "CLERK");

        const provisioned = await provisionUser(
            { name: "Prov Clerk", email: "prov@example.invalid", password: "Long-Synthetic-Pass-42", role: "CLERK" },
            { db: prisma, authAdmin }
        );
        assert.equal(provisioned.status, "ACTIVE");
        assert.equal((await prisma.user.findUnique({ where: { adminId: provisioned.userId } })).role, "CLERK");

        await assert.rejects(
            provisionUser({ name: "Bad", email: "bad@example.invalid", password: "Long-Synthetic-Pass-42", role: "UNKNOWN" }, { db: prisma, authAdmin }),
            (error) => error instanceof UserProvisioningError && error.code === "INVALID_ROLE"
        );
    });
});

describe("security invariants before Step 4", () => {
    test("non-OWNER ADMIN cannot assign the ADMIN role or edit ADMIN users across all user and access endpoints", async () => {
        await createCustomRole("CLERK");
        await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-analyst/role", { role: "CLERK" });

        // Invite ADMIN -> 403, Supabase never called
        const inv = await call(tokenFor("u-admin"), "POST", "/api/admin/users/invite", { email: "newadmin@example.invalid", name: "New Admin", role: "ADMIN" });
        assert.equal(inv.status, 403);
        assert.equal(authAdmin.calls.length, 0);

        // Promote user to ADMIN -> 403 OWNER_REQUIRED
        const prom = await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "ADMIN" });
        assert.deepEqual([prom.status, prom.body.code], [403, "OWNER_REQUIRED"]);

        // Edit another ADMIN user (role change, deactivate, overrides, reset) -> 403 OWNER_REQUIRED
        for (const role of ["ANALYST", "CLERK", "ADMIN"]) {
            const chg = await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-admin2/role", { role });
            assert.deepEqual([chg.status, chg.body.code], [403, "OWNER_REQUIRED"]);
        }
        const deact = await call(tokenFor("u-admin"), "POST", "/api/admin/users/u-admin2/deactivate");
        assert.deepEqual([deact.status, deact.body.code], [403, "OWNER_REQUIRED"]);

        const [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
        const ov = await call(tokenFor("u-admin"), "PATCH", "/api/admin/settings/access/users/u-admin2/overrides", {
            expectedVersion: Number(version),
            changes: [{ key: "call_logs.view", effect: "REVOKE" }],
        });
        assert.deepEqual([ov.status, ov.body.code], [403, "OWNER_REQUIRED"]);
        const rst = await call(tokenFor("u-admin"), "POST", "/api/admin/settings/access/users/u-admin2/overrides/reset", { expectedVersion: Number(version) });
        assert.deepEqual([rst.status, rst.body.code], [403, "OWNER_REQUIRED"]);

        // Delete custom role with reassignTo: "ADMIN" -> 403 ROLE_NOT_ASSIGNABLE
        const del = await call(tokenFor("u-admin"), "DELETE", "/api/admin/settings/access/roles/CLERK", { expectedVersion: Number(version), reassignTo: "ADMIN" });
        assert.deepEqual([del.status, del.body.code], [403, "ROLE_NOT_ASSIGNABLE"]);

        // Edit ADMIN role permissions -> 400 SELF_CHANGE (own role) or 403 OWNER_REQUIRED (never editable by ADMIN)
        const adminRole = await call(tokenFor("u-admin"), "PATCH", "/api/admin/settings/access/roles/ADMIN/permissions", {
            expectedVersion: Number(version),
            changes: [{ key: "call_logs.view", granted: false }],
        });
        assert.ok(adminRole.status === 400 || adminRole.status === 403);
    });

    test("access.manage and users.manage can never be granted to a custom role or via override, including through checkRoleGrantCeiling", async () => {
        for (const fixedKey of ["access.manage", "users.manage"]) {
            const [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
            const created = await call(tokenFor("u-owner"), "POST", "/api/admin/settings/access/roles", {
                expectedVersion: Number(version),
                key: "BAD_ROLE",
                label: "Bad Role",
                permissions: [fixedKey],
            });
            assert.deepEqual([created.status, created.body.code], [400, "KEY_NOT_GRANTABLE"]);

            const ovGrant = await call(tokenFor("u-owner"), "PATCH", "/api/admin/settings/access/users/u-analyst/overrides", {
                expectedVersion: Number(version),
                changes: [{ key: fixedKey, effect: "GRANT" }],
            });
            assert.deepEqual([ovGrant.status, ovGrant.body.code], [400, "KEY_NOT_GRANTABLE"]);
        }

        // Even if access.manage or users.manage is injected directly into DB for a custom role (or non-ADMIN built-in),
        // checkRoleGrantCeiling does NOT skip it and refuses even OWNER.
        await createCustomRole("INJECTED");
        await createCustomRole("HOLDER_SRC");
        await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-analyst/role", { role: "HOLDER_SRC" });

        for (const fixedKey of ["access.manage", "users.manage"]) {
            await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = true WHERE "role_key" = 'INJECTED' AND "permission_key" = $1`, fixedKey);
            await prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = "version" + 1`);

            const ceilingOwner = await checkRoleGrantCeiling(prisma, { adminId: "u-owner", role: "OWNER" }, "INJECTED", { builtIn: false });
            assert.deepEqual(ceilingOwner, { allowed: false, refusedKeys: [fixedKey], unavailable: false });

            const ceilingAdmin = await checkRoleGrantCeiling(prisma, { adminId: "u-admin", role: "ADMIN" }, "INJECTED", { builtIn: false });
            assert.deepEqual(ceilingAdmin, { allowed: false, refusedKeys: [fixedKey], unavailable: false });

            // Even with builtIn: true forged for a non-ADMIN role, OWNER is refused.
            await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = true WHERE "role_key" = 'ANALYST' AND "permission_key" = $1`, fixedKey);
            const nonAdminBuiltIn = await checkRoleGrantCeiling(prisma, { adminId: "u-owner", role: "OWNER" }, "ANALYST", { builtIn: true });
            assert.deepEqual(nonAdminBuiltIn, { allowed: false, refusedKeys: [fixedKey], unavailable: false });
            await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = 'ANALYST' AND "permission_key" = $1`, fixedKey);

            // Invite, role change, and delete-reassign to INJECTED all refuse with 403 GRANT_CEILING, even for OWNER.
            const invOwner = await call(tokenFor("u-owner"), "POST", "/api/admin/users/invite", { email: "inj@example.invalid", name: "Inj", role: "INJECTED" });
            assert.deepEqual([invOwner.status, invOwner.body.code], [403, "GRANT_CEILING"]);

            const chgOwner = await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-desk/role", { role: "INJECTED" });
            assert.deepEqual([chgOwner.status, chgOwner.body.code], [403, "GRANT_CEILING"]);

            const [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
            const delOwner = await call(tokenFor("u-owner"), "DELETE", "/api/admin/settings/access/roles/HOLDER_SRC", {
                expectedVersion: Number(version),
                reassignTo: "INJECTED",
            });
            assert.deepEqual([delOwner.status, delOwner.body.code], [403, "GRANT_CEILING"]);

            await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = 'INJECTED' AND "permission_key" = $1`, fixedKey);
        }
    });

    test("a custom role cannot hold or be assigned permissions above the actor's ceiling", async () => {
        await createCustomRole("SUPERVISOR", { granted: ["review.act"] });
        await createCustomRole("SOURCE_ROLE");
        await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-desk/role", { role: "SOURCE_ROLE" });

        // OWNER revokes review.act from ADMIN (via user override on u-admin)
        let [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
        const revoke = await call(tokenFor("u-owner"), "PATCH", "/api/admin/settings/access/users/u-admin/overrides", {
            expectedVersion: Number(version),
            changes: [{ key: "review.act", effect: "REVOKE" }],
        });
        assert.equal(revoke.status, 200);
        [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);

        // ADMIN cannot create a custom role with review.act
        const createAbove = await call(tokenFor("u-admin"), "POST", "/api/admin/settings/access/roles", {
            expectedVersion: Number(version),
            key: "ABOVE",
            label: "Above",
            permissions: ["review.act"],
        });
        assert.deepEqual([createAbove.status, createAbove.body.code], [403, "GRANT_CEILING"]);

        // ADMIN cannot invite, change role, or delete-reassign to SUPERVISOR (which holds review.act)
        const inv = await call(tokenFor("u-admin"), "POST", "/api/admin/users/invite", { email: "above@example.invalid", name: "Above", role: "SUPERVISOR" });
        assert.deepEqual([inv.status, inv.body.code], [403, "GRANT_CEILING"]);
        const chg = await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "SUPERVISOR" });
        assert.deepEqual([chg.status, chg.body.code], [403, "GRANT_CEILING"]);
        const del = await call(tokenFor("u-admin"), "DELETE", "/api/admin/settings/access/roles/SOURCE_ROLE", {
            expectedVersion: Number(version),
            reassignTo: "SUPERVISOR",
        });
        assert.deepEqual([del.status, del.body.code], [403, "GRANT_CEILING"]);
    });
});
