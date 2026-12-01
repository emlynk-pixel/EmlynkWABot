// Phase 4a parity: with the seed equal to the baseline, every response is identical whatever the mode.
// All 129 routes x the six roles, through the real createApp, admin router, services and Prisma client,
// each run on its own fresh PGlite database with identical data and the same request sequence:
//   off | shadow | enforce (all 14 groups) | enforce with ONLY one group, for each of the 14 groups.
// Each run's status, body (generated ids and timestamps normalised), content type and cache-control must
// equal the off run's; shadow mismatches 0; the gate never answers 503 and never errs. No real database.
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { ALL_ROLES } from "../src/middleware/requireRole.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { ADMIN_ROUTE_PERMISSIONS } from "../src/access/routePermissions.js";
import { ROUTE_GROUP_IDS } from "../src/access/routeGroups.js";
import { createPermissionRuntime } from "../src/access/permissionEnforcement.js";

const quiet = { warn() {}, info() {} };
const userOf = (role, n) => ({ adminId: `u-${role.toLowerCase()}`, role, name: `${role} user`, email: `${role.toLowerCase()}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = Object.fromEntries(ALL_ROLES.map((role, n) => [role, userOf(role, n + 1)]));
const pid = (tag) => `PP${tag}`.slice(0, 20);
const ALLOCATED = Object.fromEntries(ALL_ROLES.map((role, n) => [role, pid(`00000${n + 1}`)]));
const FREE = pid("000099");
const UUID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const failingBucket = new Proxy({}, {
    get: (target, name) => {
        if (name === "then") return undefined;
        if (name === "remove") return async () => ({ data: [], error: null });
        return async () => ({ data: null, error: { statusCode: "500", message: "storage unavailable in this test" } });
    },
});

const fill = (pattern, role) => pattern
    .replace(":passportId", ALLOCATED[role])
    .replace(":stage", "CANDIDATE_DETAILS")
    .replace(":userId", "u-nobody")
    .replace(":index", "0")
    .replace(":temporaryId", "tmp-nobody")
    .replace(/:\w+/g, UUID);
const REQUESTS = Object.keys(ADMIN_ROUTE_PERMISSIONS).flatMap((key) => {
    const [method, pattern] = key.split(" ");
    return ALL_ROLES.map((role) => ({ role, method, path: fill(pattern, role), body: method === "GET" || method === "DELETE" ? undefined : {} }));
});

// Generated values differ between databases and moments: ids, timestamps, random tokens.
const normalise = (text) => text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?/g, "<time>")
    .replace(/[A-Za-z0-9_-]{32,}/g, "<token>");

async function run(env) {
    const database = await createTestDatabase();
    const { prisma } = database;
    let server;
    try {
        await seedAccessBaseline(prisma, { apply: true });
        for (const user of Object.values(USERS)) await prisma.user.create({ data: user });
        let n = 0;
        for (const [role, passportId] of [...Object.entries(ALLOCATED), ["", FREE]]) {
            n += 1;
            await prisma.candidate.create({ data: { passportId, uniqueId: `94${String(n).padStart(2, "0")}`, firstName: `Name${n}`, otherName: "Perera", nic: `19921234${String(n).padStart(4, "0")}` } });
            await prisma.candidateStage.create({ data: { passportId, stage: "TEST_DETAILS", testResult: "PASS" } });
            if (role) await prisma.candidateAllocation.create({ data: { passportId, analystId: USERS[role].adminId } });
        }
        const runtime = createPermissionRuntime({ env, db: prisma, logger: quiet, startPreflight: false, notify: async () => ({}), shadowOptions: { maxInFlight: 10_000 } });
        if (runtime.gate) assert.equal((await runtime.preflight.run()).status, "passed");
        const requireAdmin = async (req, res, next) => {
            req.user = await prisma.user.findUnique({ where: { adminId: req.get("x-test-user") ?? "" }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
            if (!req.user) return res.status(401).json({ message: "Invalid or Expired Token" });
            return next();
        };
        const app = createApp({
            adminApiRouter: createAdminRouter({ db: prisma, bucket: failingBucket, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate: runtime.gate }),
            authRouter: createAuthRouter({ db: prisma, verifyAccessToken: async () => null, apiLimiter: noRateLimit }),
            permissionShadow: runtime.shadow,
        });
        server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
        const base = `http://127.0.0.1:${server.address().port}`;
        const responses = [];
        for (const { role, method, path, body } of REQUESTS) {
            const response = await fetch(`${base}${path}`, {
                method,
                headers: { "x-test-user": USERS[role].adminId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            responses.push({ status: response.status, body: normalise(await response.text()), contentType: response.headers.get("content-type"), cacheControl: response.headers.get("cache-control") });
        }
        if (runtime.shadow) {
            for (let i = 0; i < 3000 && runtime.shadow.stats().done < REQUESTS.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
        }
        return { responses, stats: runtime.statsSnapshot() };
    } finally {
        server?.close();
        await database.close();
    }
}

const differences = (a, b) => a.flatMap((response, i) => (JSON.stringify(response) === JSON.stringify(b[i]) ? [] : [`${REQUESTS[i].role} ${REQUESTS[i].method} ${REQUESTS[i].path}: ${response.status} vs ${b[i].status}`]));

describe("identical responses: off vs shadow vs enforce (seed = baseline), every route x every role", () => {
    test("off, shadow, enforce with all groups, and enforce with each single group", async () => {
        const off = await run({});
        const summary = [];
        const variants = [
            ["shadow", { PERMISSIONS_ENFORCE: "shadow" }],
            ["enforce:all", { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ROUTE_GROUP_IDS.join(",") }],
            ...ROUTE_GROUP_IDS.map((group) => [`enforce:${group}`, { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: group }]),
        ];
        for (const [name, env] of variants) {
            const result = await run(env);
            assert.deepEqual(differences(result.responses, off.responses), [], `${name}: identical to off`);
            const { shadow, gate } = result.stats;
            assert.equal(shadow.done, REQUESTS.length, `${name}: every request observed`);
            assert.equal(shadow.mismatched, 0, `${name}: zero mismatches`);
            assert.equal(shadow.errors, 0, name);
            assert.deepEqual(gate.unavailable503, {}, `${name}: no 503`);
            assert.equal(gate.errors, 0, name);
            const denied = Object.values(gate.denied).reduce((sum, v) => sum + v, 0);
            const checked = Object.values(gate.checked).reduce((sum, v) => sum + v, 0);
            if (name.startsWith("enforce")) {
                assert.ok(checked > 0, `${name}: the gate ran`);
                for (const group of Object.keys(gate.checked)) assert.ok(name === "enforce:all" || name === `enforce:${group}`, `${name}: only its group is gated`);
            }
            summary.push(`${name}: checked=${checked} gateDenied=${denied} matched=${shadow.matched} mismatched=${shadow.mismatched}`);
        }
        console.log(`parity (${REQUESTS.length} requests per run):\n  ${summary.join("\n  ")}`);
    });
});
