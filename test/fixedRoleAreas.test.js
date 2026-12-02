// requireFixedRole: user management (/api/admin/users) and access management (/api/admin/settings/access)
// stay OWNER / ADMIN only in every mode, even when a custom role holds users.manage / access.manage pairs
// written straight into the database (the API refuses to grant them; raw SQL simulates a bypass) and every
// group is enforced. Built-in roles keep their exact results and bodies. PGlite + fakes; .env never read.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { requireFixedRole, requireRole, USER_MANAGER_ROLES } from "../src/middleware/requireRole.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { PERMISSION_KEYS } from "../src/access/permissionCatalog.js";
import { ROUTE_GROUP_IDS } from "../src/access/routeGroups.js";
import { createPermissionRuntime } from "../src/access/permissionEnforcement.js";

const quiet = { warn() {}, info() {} };
const ALL_GROUPS = ROUTE_GROUP_IDS.join(",");
const INSUFFICIENT = { message: "Insufficient permissions" };
const userOf = (id, role, n) => ({
    adminId: id,
    role,
    name: `${id} user`,
    email: `${id}@example.invalid`,
    authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    status: "ACTIVE",
});

const USERS = {
    OWNER: userOf("u-owner", "OWNER", 1),
    ADMIN: userOf("u-admin", "ADMIN", 2),
    TEAM_LEAD: userOf("u-team-lead", "TEAM_LEAD", 3),
    ANALYST: userOf("u-analyst", "ANALYST", 4),
    REGISTRATION_DESK: userOf("u-rd", "REGISTRATION_DESK", 5),
    JOB_HANDLER: userOf("u-jh", "JOB_HANDLER", 6),
    SUPERVISOR: userOf("u-sup", "SUPERVISOR", 7),
};
const NON_MANAGERS = ["TEAM_LEAD", "ANALYST", "REGISTRATION_DESK", "JOB_HANDLER"];
const PATHS = ["/api/admin/users", "/api/admin/settings/access"];

let database;
let prisma;

async function insertRole(key, label, grantedKeys) {
    await prisma.$executeRawUnsafe(
        `INSERT INTO "access_role" ("key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change")
         VALUES ($1, $2, false, false, 'all', false, false)`,
        key, label,
    );
    const granted = new Set(grantedKeys);
    for (const perm of PERMISSION_KEYS) {
        await prisma.$executeRawUnsafe(
            `INSERT INTO "access_role_permission" ("role_key", "permission_key", "granted") VALUES ($1, $2, $3::boolean)`,
            key, perm, granted.has(perm),
        );
    }
}

async function resetAccess({ changed }) {
    await prisma.$executeRawUnsafe(`DELETE FROM "user_permission_override"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role" WHERE NOT "is_system"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
    await seedAccessBaseline(prisma, { apply: true });
    // The bypass under test: the pairs the API never grants, written straight into the table.
    await insertRole("SUPERVISOR", "Supervisor", ["notifications.view_own", "users.manage", "access.manage"]);
    if (changed) await prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = 1::bigint`);
}

async function startApp(env) {
    const runtime = createPermissionRuntime({
        env,
        db: prisma,
        logger: quiet,
        startPreflight: false,
        notify: async () => ({}),
        resolverOptions: { roleCacheTtlMs: 0 },
        shadowOptions: { maxInFlight: 10_000 },
    });
    if (runtime.gate) await runtime.preflight.run();
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({
            where: { adminId: req.get("x-test-user") ?? "" },
            select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true },
        });
        if (!req.user) return res.status(401).json({ message: "Invalid or Expired Token" });
        return next();
    };
    const app = createApp({
        adminApiRouter: createAdminRouter({ db: prisma, bucket: {}, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate: runtime.gate }),
        authRouter: createAuthRouter({ db: prisma, verifyAccessToken: async () => null, apiLimiter: noRateLimit }),
        permissionShadow: runtime.shadow,
    });
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (userKey, path) => {
        const res = await fetch(`${base}${path}`, { headers: { "x-test-user": USERS[userKey].adminId } });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    await seedAccessBaseline(prisma, { apply: true });
    await insertRole("SUPERVISOR", "Supervisor", []);
    for (const user of Object.values(USERS)) await prisma.user.create({ data: user });
});

after(async () => {
    await database?.close();
});

describe("requireFixedRole (unit)", () => {
    const run = (middleware, req, locals = {}) => {
        const out = { status: 200, body: null, next: false };
        const res = { locals, status(code) { out.status = code; return this; }, json(body) { out.body = body; return this; } };
        middleware(req, res, () => { out.next = true; });
        return out;
    };

    test("401 without a user, 403 with requireRole's body for a role outside the list, next() inside it", () => {
        const fixed = requireFixedRole(USER_MANAGER_ROLES);
        assert.deepEqual(run(fixed, {}), { status: 401, body: { message: "Invalid or Expired Token" }, next: false });
        assert.deepEqual(run(fixed, { user: { role: "SUPERVISOR" } }), { status: 403, body: INSUFFICIENT, next: false });
        assert.deepEqual(run(fixed, { user: { role: "OWNER" } }), { status: 200, body: null, next: true });
        assert.deepEqual(run(fixed, { user: { role: "ADMIN" } }), { status: 200, body: null, next: true });
        // ADMIN listed: OWNER admitted too (hasRole), exactly like requireRole.
        assert.equal(run(requireFixedRole(["ADMIN"]), { user: { role: "OWNER" } }).next, true);
    });

    test("never yields to res.locals.permissionEnforced (requireRole does)", () => {
        const enforced = { permissionEnforced: true };
        assert.equal(run(requireRole(USER_MANAGER_ROLES), { user: { role: "SUPERVISOR" } }, enforced).next, true);
        const fixed = run(requireFixedRole(USER_MANAGER_ROLES), { user: { role: "SUPERVISOR" } }, enforced);
        assert.equal(fixed.next, false);
        assert.equal(fixed.status, 403);
        assert.deepEqual(fixed.body, INSUFFICIENT);
    });
});

describe("user and access management stay OWNER / ADMIN only", () => {
    beforeEach(async () => {
        await resetAccess({ changed: true });
    });

    test("enforce on all groups: a custom role holding users.manage / access.manage is refused 403", async () => {
        const on = await startApp({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS });
        try {
            // Control: the gate is enforcing and decides SUPERVISOR's granted route.
            assert.equal((await on.call("SUPERVISOR", "/api/admin/notifications")).status, 200);
            for (const path of PATHS) {
                const res = await on.call("SUPERVISOR", path);
                assert.equal(res.status, 403, path);
                assert.deepEqual(res.body, INSUFFICIENT, path);
            }
        } finally {
            await on.close();
        }
    });

    test("enforce on all groups: OWNER and ADMIN still get 200 on both", async () => {
        const on = await startApp({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS });
        try {
            for (const who of ["OWNER", "ADMIN"]) {
                for (const path of PATHS) assert.equal((await on.call(who, path)).status, 200, `${who} ${path}`);
            }
        } finally {
            await on.close();
        }
    });

    test("built-in non-managers get the same 403 body as before, enforced and not", async () => {
        const on = await startApp({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS });
        try {
            for (const who of NON_MANAGERS) {
                for (const path of PATHS) {
                    const res = await on.call(who, path);
                    assert.equal(res.status, 403, `${who} ${path}`);
                    assert.deepEqual(res.body, INSUFFICIENT, `${who} ${path}`);
                }
            }
        } finally {
            await on.close();
        }
        await resetAccess({ changed: false });
        const off = await startApp({ PERMISSIONS_ENFORCE: "off" });
        try {
            for (const who of [...NON_MANAGERS, "SUPERVISOR"]) {
                for (const path of PATHS) {
                    const res = await off.call(who, path);
                    assert.equal(res.status, 403, `off ${who} ${path}`);
                    assert.deepEqual(res.body, INSUFFICIENT, `off ${who} ${path}`);
                }
            }
            for (const who of ["OWNER", "ADMIN"]) {
                for (const path of PATHS) assert.equal((await off.call(who, path)).status, 200, `off ${who} ${path}`);
            }
        } finally {
            await off.close();
        }
    });
});
