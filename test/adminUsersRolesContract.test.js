// Contract: GET /api/admin/users returns `roles: [{ key, label, isSystem }]` next to `users` (the admin UI pickers
// depend on it). The real createApp + admin router + roles listing against PGlite (no mocks, .env never read).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";

let database;
let prisma;
let server;
let base;

before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    await prisma.user.create({ data: { adminId: "u-owner", role: "OWNER", name: "Owner", email: "owner@example.invalid", authUserId: "00000000-0000-4000-8000-000000000001", status: "ACTIVE" } });
    await seedAccessBaseline(prisma, { apply: true });
    await prisma.$executeRawUnsafe(
        `INSERT INTO "access_role" ("key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change")
         VALUES ('SUPERVISOR', 'Supervisor', false, false, 'ALL', false, false)`
    ).catch(async () => {
        // The scope value set differs by schema version: reuse a built-in role's attributes.
        await prisma.$executeRawUnsafe(
            `INSERT INTO "access_role" ("key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change")
             SELECT 'SUPERVISOR', 'Supervisor', false, false, "candidate_scope", false, false FROM "access_role" WHERE "key" = 'ANALYST'`
        );
    });
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({ where: { adminId: "u-owner" }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
        return next();
    };
    const app = createApp({
        adminApiRouter: createAdminRouter({ db: prisma, bucket: {}, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate: (req, res, next) => next() }),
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

describe("GET /api/admin/users roles contract", () => {
    test("returns roles with exactly { key, label, isSystem }, built-in and custom", async () => {
        const response = await fetch(`${base}/api/admin/users`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.ok(Array.isArray(body.users), "users array kept");
        assert.ok(Array.isArray(body.roles), "roles array present");
        assert.ok(body.roles.length > 0);
        for (const role of body.roles) {
            assert.deepEqual(Object.keys(role).sort(), ["isSystem", "key", "label"]);
            assert.equal(typeof role.key, "string");
            assert.equal(typeof role.label, "string");
            assert.equal(typeof role.isSystem, "boolean");
        }
        const byKey = new Map(body.roles.map((role) => [role.key, role]));
        for (const key of ["OWNER", "ADMIN", "ANALYST"]) {
            assert.equal(byKey.get(key)?.isSystem, true, `${key} is a built-in role`);
        }
        assert.deepEqual(byKey.get("SUPERVISOR"), { key: "SUPERVISOR", label: "Supervisor", isSystem: false });
    });
});
