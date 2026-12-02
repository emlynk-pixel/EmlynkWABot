// Phase 4e (access-notification-audit.md sections 4.4, 11g D2): the NARROWEST-OF-BOTH value rules. For a route of an
// ENFORCED group the handler takes its legacy value and the permission side (permissionEnforcement.js narrowingRules)
// can only make it narrower. PGlite and fakes only; no real database.
//
//   Overview view / picker     GET /overview[?view=]                           narrowOverview          overview
//   registration view          GET /candidates/:id (and every candidate-page response)   servesRegistrationView  candidates_core
//   page flags                 the candidate page's `permissions`              narrowPageFlags         candidates_core
//   "Allocated To"             the candidate page's `allocatedTo`              narrowAllocatedTo       candidates_core
//   list filters               GET /candidates, /candidate-suggestions         narrowFilterAccess      candidates_core
//   filter choices             GET /candidate-filter-options                   narrowFilterOptions     candidates_core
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
import { createPermissionRuntime } from "../src/access/permissionEnforcement.js";
import { PERMISSION_KEYS } from "../src/access/permissionCatalog.js";

const quiet = { warn() {}, info() {} };
const userOf = (role, n) => ({ adminId: `u-${role.toLowerCase()}`, role, name: `${role} user`, email: `${role.toLowerCase()}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = Object.fromEntries(ALL_ROLES.map((role, n) => [role, userOf(role, n + 1)]));
const pid = (tag) => `PP${tag}`.slice(0, 20);
// One candidate allocated to each role's user, and one with no allocation.
const ALLOCATED = Object.fromEntries(ALL_ROLES.map((role, n) => [role, pid(`00000${n + 1}`)]));
const UNALLOCATED = pid("000099");
const INSUFFICIENT = { message: "Insufficient permissions" };
const FORBIDDEN = { message: "Forbidden" };

// Every key this file revokes or grants is a real catalog key (a typo would silently change nothing).
const KEYS_USED = [
    "overview.view_system", "overview.view_full", "overview.view_own", "candidates.view", "candidates.view_registration",
    "candidates.see_allocated_to_all", "candidates.see_allocated_to_staff", "candidates.see_allocated_to_analysts",
    "candidates.filter_allocation", "candidates.filter_job_relations", "visa.submit",
];

// A fresh database: the baseline seed, the six users, the candidates above, one job (client + agent) holding the
// TEAM_LEAD's candidate. Returns { prisma, close, clientId, agentId }.
async function freshDatabase() {
    const database = await createTestDatabase();
    const { prisma } = database;
    await seedAccessBaseline(prisma, { apply: true });
    for (const user of Object.values(USERS)) await prisma.user.create({ data: user });
    let n = 0;
    for (const passportId of [...Object.values(ALLOCATED), UNALLOCATED]) {
        n += 1;
        await prisma.candidate.create({ data: { passportId, uniqueId: `95${String(n).padStart(2, "0")}`, firstName: `Name${n}`, otherName: "Perera", nic: `19931234${String(n).padStart(4, "0")}` } });
        await prisma.candidateStage.create({ data: { passportId, stage: "TEST_DETAILS", testResult: "PASS" } });
    }
    for (const [role, passportId] of Object.entries(ALLOCATED)) await prisma.candidateAllocation.create({ data: { passportId, analystId: USERS[role].adminId } });
    const agent = await prisma.agent.create({ data: { name: "Agent", countryCode: "RO" } });
    const client = await prisma.client.create({ data: { name: "Client", agentLinks: { create: { agentId: agent.id } } } });
    const job = await prisma.job.create({ data: { jobCode: "JOB-2026-000101", clientId: client.id, responsibleAgentId: agent.id, countryCode: "RO", createdById: USERS.ADMIN.adminId } });
    await prisma.jobCandidate.create({ data: { jobId: job.id, passportId: ALLOCATED.TEAM_LEAD, assignedBy: USERS.ADMIN.adminId } });
    return { ...database, clientId: client.id, agentId: agent.id };
}

// The real createApp + admin router; req.user from a test header; the runtime's gate and shadow. denySources
// records res.locals.denySource (read after every other 'finish' listener).
async function startApp(prisma, runtime) {
    const denySources = [];
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({ where: { adminId: req.get("x-test-user") ?? "" }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
        if (!req.user) return res.status(401).json({ message: "Invalid or Expired Token" });
        return next();
    };
    const app = createApp({
        adminApiRouter: createAdminRouter({ db: prisma, bucket: {}, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate: runtime.gate }),
        authRouter: createAuthRouter({ db: prisma, verifyAccessToken: async () => null, apiLimiter: noRateLimit }),
        permissionShadow: runtime.shadow,
    });
    const outer = (await import("express")).default();
    outer.use((req, res, next) => {
        res.on("finish", () => setImmediate(() => denySources.push(res.locals.denySource ?? null)));
        next();
    });
    outer.use(app);
    const server = await new Promise((resolve) => { const s = outer.listen(0, "127.0.0.1", () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (role, method, path, body) => {
        const response = await fetch(`${base}${path}`, {
            method,
            headers: { "x-test-user": USERS[role].adminId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        await new Promise((resolve) => setImmediate(resolve));
        return { status: response.status, text, body: text ? JSON.parse(text) : null, contentType: response.headers.get("content-type"), cacheControl: response.headers.get("cache-control") };
    };
    return { call, denySources, close: () => new Promise((resolve) => server.close(resolve)) };
}

const enforce = (groups) => ({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: groups });
const ENFORCED = "overview,candidates_core,candidate_documents";

// Every read that carries a narrowed value, for every role.
function narrowingRequests({ clientId, agentId }) {
    const requests = [];
    const A = "/api/admin";
    for (const role of ALL_ROLES) {
        for (const query of ["", "?view=mine", "?view=full"]) requests.push([role, "GET", `${A}/overview${query}`]);
        for (const passportId of [...Object.values(ALLOCATED), UNALLOCATED]) requests.push([role, "GET", `${A}/candidates/${passportId}`]);
        for (const query of ["", "?allocation=ALLOCATED", "?allocation=UNALLOCATED", `?analystId=${USERS.ANALYST.adminId}`, `?clientId=${clientId}`, `?agentId=${agentId}`, `?analystId=${USERS.TEAM_LEAD.adminId}&clientId=${clientId}`]) {
            requests.push([role, "GET", `${A}/candidates${query}`]);
        }
        requests.push([role, "GET", `${A}/candidate-filter-options`]);
        for (const query of ["?q=name", "?q=name&allocation=ALLOCATED", "?q=name&allocation=UNALLOCATED", "?q=perera&allocation=COMPLETED"]) requests.push([role, "GET", `${A}/candidate-suggestions${query}`]);
    }
    return requests;
}

describe("seed = baseline: each narrowing group enforced gives byte-identical responses to enforcement off", () => {
    test("every role, every narrowing read: off vs enforce(overview) vs enforce(candidates_core) vs enforce(candidate_documents) vs enforce(all three)", async () => {
        const database = await freshDatabase();
        try {
            const { prisma } = database;
            const configs = [["off", {}], ["overview", enforce("overview")], ["candidates_core", enforce("candidates_core")], ["candidate_documents", enforce("candidate_documents")], ["all three", enforce(ENFORCED)]];
            const apps = {};
            const runtimes = {};
            for (const [name, env] of configs) {
                runtimes[name] = createPermissionRuntime({ env, db: prisma, logger: quiet, startPreflight: false, notify: async () => ({}), shadowOptions: { maxInFlight: 10_000 } });
                if (runtimes[name].gate) assert.equal((await runtimes[name].preflight.run()).status, "passed", `${name}: preflight passes on the clean seed`);
                apps[name] = await startApp(prisma, runtimes[name]);
            }
            const requests = narrowingRequests(database);
            const differences = [];
            const statuses = {};
            try {
                // One database, read-only requests, interleaved: any difference is the permission side's.
                for (const [role, method, path] of requests) {
                    const off = await apps.off.call(role, method, path);
                    statuses[off.status] = (statuses[off.status] ?? 0) + 1;
                    for (const [name] of configs.slice(1)) {
                        const on = await apps[name].call(role, method, path);
                        const same = on.status === off.status && on.text === off.text && on.contentType === off.contentType && on.cacheControl === off.cacheControl;
                        if (!same) differences.push(`${name}: ${role} ${method} ${path}: ${on.status} vs ${off.status}`);
                    }
                }
            } finally {
                for (const app of Object.values(apps)) await app.close();
            }
            assert.deepEqual(differences, [], "byte-identical to off");
            for (const name of ["overview", "candidates_core", "all three"]) {
                assert.ok(Object.values(runtimes[name].statsSnapshot().gate.checked).reduce((a, b) => a + b, 0) > 0, `${name}: the gate ran`);
            }
            // The run covers success and refusal on both sides (a 200-only run would prove little).
            for (const status of [200, 400, 403]) assert.ok(statuses[status] > 0, `some ${status} responses`);
            console.log(`narrowing requests: ${requests.length}; statuses ${JSON.stringify(statuses)}; identical across ${configs.length} configurations`);
        } finally {
            await database.prisma.$queryRawUnsafe("SELECT 1");
            await database.close();
        }
    });
});

describe("a revoked pair: the value is narrowed while its group is enforced, and not otherwise", () => {
    test("every key used here is a catalog key", () => {
        for (const key of KEYS_USED) assert.ok(PERMISSION_KEYS.includes(key), key);
    });

    // Pairs are changed AFTER the preflight passed (as a later admin change would be; there is no writer before
    // Phase 6) and the role-pair cache is off so each change is seen at once. `off`: a runtime enforcing another group.
    async function withChanged(changes, scenario) {
        const database = await freshDatabase();
        try {
            const { prisma } = database;
            const enforced = createPermissionRuntime({ env: enforce(ENFORCED), db: prisma, logger: quiet, startPreflight: false, notify: async () => ({}), resolverOptions: { roleCacheTtlMs: 0 } });
            const shadowed = createPermissionRuntime({ env: enforce("reports"), db: prisma, logger: quiet, startPreflight: false, notify: async () => ({}), resolverOptions: { roleCacheTtlMs: 0 } });
            assert.equal((await enforced.preflight.run()).status, "passed");
            assert.equal((await shadowed.preflight.run()).status, "passed");
            for (const [role, key, granted] of changes) {
                const updated = await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = $3::boolean WHERE "role_key" = $1 AND "permission_key" = $2`, role, key, granted);
                assert.equal(updated, 1, `${role} ${key}: one pair changed`);
            }
            const on = await startApp(prisma, enforced);
            const off = await startApp(prisma, shadowed);
            try {
                await scenario({ on, off, database });
            } finally {
                await on.close();
                await off.close();
            }
        } finally {
            await database.prisma.$queryRawUnsafe("SELECT 1");
            await database.close();
        }
    }

    test("Overview: TEAM_LEAD without overview.view_full gets mine, no picker, and 403 on ?view=full", async () => {
        await withChanged([["TEAM_LEAD", "overview.view_full", false]], async ({ on, off }) => {
            const mine = await on.call("TEAM_LEAD", "GET", "/api/admin/overview");
            assert.equal(mine.status, 200);
            assert.deepEqual([mine.body.view, mine.body.canChooseView], ["mine", false]);
            const full = await on.call("TEAM_LEAD", "GET", "/api/admin/overview?view=full");
            assert.deepEqual([full.status, full.body], [403, FORBIDDEN], "the legacy refusal's own body");
            assert.equal(on.denySources.at(-1), "handler");
            const legacyFull = await off.call("TEAM_LEAD", "GET", "/api/admin/overview?view=full");
            assert.deepEqual([legacyFull.status, legacyFull.body.view, legacyFull.body.canChooseView], [200, "full", true], "not enforced: the legacy answer");
            assert.equal((await off.call("TEAM_LEAD", "GET", "/api/admin/overview")).body.canChooseView, true);
        });
    });

    test("Overview: ADMIN without overview.view_system (and no other overview key) is refused by the gate", async () => {
        await withChanged([["ADMIN", "overview.view_system", false]], async ({ on, off }) => {
            for (const query of ["", "?view=full", "?view=mine"]) {
                const refused = await on.call("ADMIN", "GET", `/api/admin/overview${query}`);
                assert.deepEqual([refused.status, refused.body], [403, INSUFFICIENT], query);
                assert.equal(on.denySources.at(-1), "gate");
            }
            const legacy = await off.call("ADMIN", "GET", "/api/admin/overview");
            assert.deepEqual([legacy.status, legacy.body.view], [200, "system"]);
        });
    });

    test("Overview: ADMIN with view_system swapped for view_full gets the full/mine view and picker from permissions", async () => {
        await withChanged([["ADMIN", "overview.view_system", false], ["ADMIN", "overview.view_full", true]], async ({ on }) => {
            const mine = await on.call("ADMIN", "GET", "/api/admin/overview");
            assert.deepEqual([mine.status, mine.body.view, mine.body.canChooseView], [200, "mine", true]);
            const full = await on.call("ADMIN", "GET", "/api/admin/overview?view=full");
            assert.deepEqual([full.status, full.body.view, full.body.canChooseView], [200, "full", true]);
        });
    });

    test("Allocated To: ADMIN with see_allocated_to_all swapped for _staff sees only Analyst and Team Lead holders", async () => {
        await withChanged([["ADMIN", "candidates.see_allocated_to_all", false], ["ADMIN", "candidates.see_allocated_to_staff", true]], async ({ on, off }) => {
            const holders = async (app, passportId) => (await app.call("ADMIN", "GET", `/api/admin/candidates/${passportId}`)).body.allocatedTo;
            assert.deepEqual(await holders(on, ALLOCATED.ADMIN), [], "an ADMIN holder is hidden");
            assert.deepEqual(await holders(on, ALLOCATED.OWNER), [], "an OWNER holder is hidden");
            assert.deepEqual((await holders(on, ALLOCATED.ANALYST)).map((h) => h.role), ["ANALYST"]);
            assert.deepEqual((await holders(on, ALLOCATED.TEAM_LEAD)).map((h) => h.role), ["TEAM_LEAD"]);
            assert.deepEqual(await holders(on, UNALLOCATED), []);
            assert.deepEqual((await holders(off, ALLOCATED.ADMIN)).map((h) => h.role), ["ADMIN"], "not enforced: every holder");
        });
    });

    test("Allocated To: ANALYST without any see_allocated_to key gets no field at all", async () => {
        await withChanged([["ANALYST", "candidates.see_allocated_to_analysts", false]], async ({ on, off }) => {
            const page = await on.call("ANALYST", "GET", `/api/admin/candidates/${ALLOCATED.ANALYST}`);
            assert.equal(page.status, 200);
            assert.equal(Object.hasOwn(page.body, "allocatedTo"), false);
            assert.equal(Object.hasOwn((await off.call("ANALYST", "GET", `/api/admin/candidates/${ALLOCATED.ANALYST}`)).body, "allocatedTo"), true);
        });
    });

    test("registration view: TEAM_LEAD with candidates.view swapped for view_registration gets exactly the Registration Desk's view (no permissions, no Allocated To)", async () => {
        await withChanged([["TEAM_LEAD", "candidates.view", false], ["TEAM_LEAD", "candidates.view_registration", true]], async ({ on, off }) => {
            for (const passportId of [ALLOCATED.TEAM_LEAD, ALLOCATED.ANALYST, UNALLOCATED]) {
                const narrowed = await on.call("TEAM_LEAD", "GET", `/api/admin/candidates/${passportId}`);
                const desk = await off.call("REGISTRATION_DESK", "GET", `/api/admin/candidates/${passportId}`);
                assert.equal(narrowed.status, 200);
                assert.equal(narrowed.text, desk.text, `${passportId}: byte-identical to the legacy registration view`);
                assert.equal(Object.hasOwn(narrowed.body, "permissions"), false);
                assert.equal(Object.hasOwn(narrowed.body, "allocatedTo"), false);
                const legacy = await off.call("TEAM_LEAD", "GET", `/api/admin/candidates/${passportId}`);
                assert.ok(Object.hasOwn(legacy.body, "permissions") && Object.hasOwn(legacy.body, "allocatedTo"), "not enforced: the full view");
            }
        });
    });

    test("registration view without any view key (document-only): GET is refused by the gate; another candidate-page response is the registration view", async () => {
        await withChanged([["TEAM_LEAD", "candidates.view", false]], async ({ on }) => {
            const page = await on.call("TEAM_LEAD", "GET", `/api/admin/candidates/${ALLOCATED.TEAM_LEAD}`);
            assert.deepEqual([page.status, page.body], [403, INSUFFICIENT]);
            assert.equal(on.denySources.at(-1), "gate");
            // verify_documents is still held: the verification response carries the candidate page, narrowed to the
            // registration view because the permission side gives no full view.
            const verified = await on.call("TEAM_LEAD", "POST", `/api/admin/candidates/${ALLOCATED.TEAM_LEAD}/verification`, { kind: "DOCUMENTS", verified: false });
            assert.equal(verified.status, 200, verified.text);
            assert.equal(Object.hasOwn(verified.body, "permissions"), false);
            assert.equal(Object.hasOwn(verified.body, "allocatedTo"), false);
            assert.deepEqual(verified.body.verification, { details: null, documents: null });
        });
    });

    test("filters: TEAM_LEAD without candidates.filter_allocation gets the legacy 400 and no officers in the choices", async () => {
        await withChanged([["TEAM_LEAD", "candidates.filter_allocation", false]], async ({ on, off, database }) => {
            for (const query of [`?analystId=${USERS.ANALYST.adminId}`, "?allocation=ALLOCATED"]) {
                const refused = await on.call("TEAM_LEAD", "GET", `/api/admin/candidates${query}`);
                const jobHandler = await off.call("JOB_HANDLER", "GET", `/api/admin/candidates${query}`);
                assert.equal(refused.status, 400, query);
                assert.equal(refused.text, jobHandler.text, `${query}: the legacy refusal (a role without the filter)`);
                assert.equal((await off.call("TEAM_LEAD", "GET", `/api/admin/candidates${query}`)).status, 200, `${query}: not enforced`);
            }
            const suggestions = await on.call("TEAM_LEAD", "GET", "/api/admin/candidate-suggestions?q=name&allocation=ALLOCATED");
            assert.equal(suggestions.status, 400);
            assert.equal(suggestions.text, (await off.call("JOB_HANDLER", "GET", "/api/admin/candidate-suggestions?q=name&allocation=ALLOCATED")).text);
            assert.equal((await on.call("TEAM_LEAD", "GET", `/api/admin/candidates?clientId=${database.clientId}`)).status, 200, "the job-relation filters are unaffected");
            const options = await on.call("TEAM_LEAD", "GET", "/api/admin/candidate-filter-options");
            assert.equal(options.status, 200);
            assert.equal(Object.hasOwn(options.body, "officers"), false);
            assert.ok(options.body.clients.length === 1 && options.body.agents.length === 1, "clients and agents kept");
            assert.ok((await off.call("TEAM_LEAD", "GET", "/api/admin/candidate-filter-options")).body.officers.length > 0, "not enforced: officers listed");
        });
    });

    test("filters: TEAM_LEAD without candidates.filter_job_relations gets the legacy 400 and no clients or agents in the choices", async () => {
        await withChanged([["TEAM_LEAD", "candidates.filter_job_relations", false]], async ({ on, database }) => {
            const refused = await on.call("TEAM_LEAD", "GET", `/api/admin/candidates?clientId=${database.clientId}`);
            assert.equal(refused.status, 400);
            const options = await on.call("TEAM_LEAD", "GET", "/api/admin/candidate-filter-options");
            assert.deepEqual([Object.hasOwn(options.body, "clients"), Object.hasOwn(options.body, "agents"), Object.hasOwn(options.body, "officers")], [false, false, true]);
        });
    });

    test("page flags: TEAM_LEAD without visa.submit gets permissions.visaSubmission false, the other flags unchanged", async () => {
        await withChanged([["TEAM_LEAD", "visa.submit", false]], async ({ on, off }) => {
            const narrowed = await on.call("TEAM_LEAD", "GET", `/api/admin/candidates/${ALLOCATED.TEAM_LEAD}`);
            const legacy = await off.call("TEAM_LEAD", "GET", `/api/admin/candidates/${ALLOCATED.TEAM_LEAD}`);
            assert.equal(narrowed.status, 200);
            assert.deepEqual(narrowed.body.permissions, { ...legacy.body.permissions, visaSubmission: false });
            assert.equal(legacy.body.permissions.visaSubmission, true, "not enforced: the legacy flag");
            assert.deepEqual({ ...narrowed.body, permissions: null }, { ...legacy.body, permissions: null }, "nothing else changes");
        });
    });

    test("grants beyond legacy role take effect when enforced and stay legacy when not enforced (ANALYST given view_full, filter_allocation, visa.submit, see_allocated_to_all)", async () => {
        const grants = ["overview.view_full", "candidates.filter_allocation", "candidates.filter_job_relations", "visa.submit", "candidates.see_allocated_to_all"].map((key) => ["ANALYST", key, true]);
        await withChanged(grants, async ({ on, off, database }) => {
            const grantedFull = await on.call("ANALYST", "GET", "/api/admin/overview?view=full");
            assert.deepEqual([grantedFull.status, grantedFull.body.view, grantedFull.body.canChooseView], [200, "full", true]);
            assert.equal((await off.call("ANALYST", "GET", "/api/admin/overview?view=full")).status, 403, "not enforced: legacy 403");

            const page = await on.call("ANALYST", "GET", `/api/admin/candidates/${ALLOCATED.ANALYST}`);
            assert.equal(page.status, 200);
            assert.equal(page.body.permissions.visaSubmission, true);
            const legacyPage = await off.call("ANALYST", "GET", `/api/admin/candidates/${ALLOCATED.ANALYST}`);
            assert.equal(legacyPage.body.permissions.visaSubmission, false, "not enforced: legacy flag");

            const options = await on.call("ANALYST", "GET", "/api/admin/candidate-filter-options");
            assert.equal(options.status, 200);
            assert.ok(options.body.officers.length > 0 && options.body.clients.length === 1 && options.body.agents.length === 1);
            assert.equal((await off.call("ANALYST", "GET", `/api/admin/candidates?clientId=${database.clientId}`)).status, 400, "not enforced: legacy 400");
            assert.equal((await on.call("ANALYST", "GET", `/api/admin/candidates?clientId=${database.clientId}`)).status, 200);
        });
    });
});
