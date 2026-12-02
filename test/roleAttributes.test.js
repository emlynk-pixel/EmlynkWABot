// Phase 8 step 3: stored role attributes (candidate_scope, allocation_target,
// unallocates_on_role_change) replace role-name checks across candidateAccess, scoped
// services (jobService, candidateVerificationService, importJobGroups), workAllocationService,
// candidateListFilters, and notification recipient rules.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { authIdFor, createFakeAuthAdmin, createFakeVerifier, tokenFor } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { setPermissionRuntimeProvider } from "../src/middleware/permissionGateRegistry.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { establishPermissionRuntime } from "../src/access/permissionEnforcement.js";
import { ROUTE_GROUP_IDS } from "../src/access/routeGroups.js";
import { resetNotificationRecipientRules } from "../src/access/notificationRecipientRules.js";
import { accessiblePassportIds, canAccessCandidate, candidateScope, isCandidateScoped, resolveUserCandidateScope } from "../src/services/candidateAccess.js";
import { listCandidateFilterOptions } from "../src/services/candidateListFilters.js";
import { getJob, listJobs } from "../src/services/jobService.js";
import { setCandidateVerification } from "../src/services/candidateVerificationService.js";
import { updateImportJobSuffix } from "../src/services/importJobGroups.js";
import { assignCandidates, autoAllocateCandidates, listAllocationAnalysts, unallocateForRoleChange } from "../src/services/workAllocationService.js";
import { convertRetiredRole } from "../src/services/retiredRoleService.js";
import { notifyAll } from "../src/services/notificationService.js";
import { NOTIFICATION_TYPE } from "../src/services/notificationEvents.js";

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
    makeUser("u-team_lead", "TEAM_LEAD"),
    makeUser("u-analyst", "ANALYST"),
    makeUser("u-analyst2", "ANALYST"),
    makeUser("u-desk", "REGISTRATION_DESK"),
    makeUser("u-handler", "JOB_HANDLER"),
    makeUser("u-manager", "MANAGER"),
];

const PIDS = ["PA000001", "PA000002", "PA000003"];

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
    resetNotificationRecipientRules();
    await prisma.$executeRawUnsafe(`ALTER TABLE "audit_logs" DISABLE TRIGGER USER; TRUNCATE "audit_logs"; ALTER TABLE "audit_logs" ENABLE TRIGGER USER;`);
    await prisma.$executeRawUnsafe(`DELETE FROM "notification"; DELETE FROM "rate_limits"; DELETE FROM "job_candidate"; DELETE FROM "import_job_group"; DELETE FROM "job"; DELETE FROM "client"; DELETE FROM "agent"; DELETE FROM "candidate_verification"; DELETE FROM "candidate_allocation"; DELETE FROM "candidate_stages"; DELETE FROM "documents"; DELETE FROM "candidate"; DELETE FROM "user";`);
    for (const table of ["notification_recipient_rule", "notification_type_setting", "user_permission_override", "access_role_permission", "access_role", "access_config_revision", "access_settings_version"]) {
        await prisma.$executeRawUnsafe(`DELETE FROM "${table}"`);
    }
    for (const row of FIXTURES) await prisma.user.create({ data: row });
    for (const [i, passportId] of PIDS.entries()) {
        await prisma.candidate.create({
            data: {
                passportId,
                uniqueId: `88${i}`,
                firstName: `First${i}`,
                otherName: "Silva",
                nic: `19921234${String(i).padStart(4, "0")}`,
                whatsappNumber: `+9477000010${i}`,
            },
        });
    }
    await seedAccessBaseline(prisma, { apply: true });
    authAdmin.calls.length = 0;
    currentRuntime = await establishPermissionRuntime({ env: WRITES_ON, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}) });
    await currentRuntime.preflight.run();
});

async function call(token, method, path, body) {
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
}

async function createCustomRole(key, attrs = {}) {
    const [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
    const res = await call(tokenFor("u-owner"), "POST", "/api/admin/settings/access/roles", {
        expectedVersion: Number(version),
        key,
        label: key.toLowerCase(),
        ...attrs,
    });
    assert.equal(res.status, 200, res.text);
    return res.body.role;
}

async function patchCustomRole(key, attrs = {}) {
    const [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
    const res = await call(tokenFor("u-owner"), "PATCH", `/api/admin/settings/access/roles/${key}`, {
        expectedVersion: Number(version),
        ...attrs,
    });
    assert.equal(res.status, 200, res.text);
    return res.body;
}

describe("built-in role attributes reproduce legacy behaviour", () => {
    test("candidate_scope: ANALYST is allocated; OWNER, ADMIN, TEAM_LEAD, RD, JH are all; unknown/MANAGER fail closed", async () => {
        await prisma.candidateAllocation.create({ data: { passportId: PIDS[0], analystId: "u-analyst" } });
        await prisma.candidateAllocation.create({ data: { passportId: PIDS[1], analystId: "u-analyst2" } });

        assert.equal(isCandidateScoped({ role: "ANALYST", adminId: "u-analyst" }), true);
        assert.deepEqual(candidateScope({ role: "ANALYST", adminId: "u-analyst" }), { allocation: { is: { analystId: "u-analyst" } } });
        assert.deepEqual([...(await accessiblePassportIds(prisma, { role: "ANALYST", adminId: "u-analyst" }))], [PIDS[0]]);

        for (const role of ["OWNER", "ADMIN", "TEAM_LEAD", "REGISTRATION_DESK", "JOB_HANDLER"]) {
            assert.equal(isCandidateScoped({ role, adminId: `u-${role.toLowerCase()}` }), false, role);
            assert.deepEqual(candidateScope({ role, adminId: `u-${role.toLowerCase()}` }), {}, role);
            assert.equal(await accessiblePassportIds(prisma, { role, adminId: "x" }), null, role);
        }
        for (const role of ["MANAGER", "UNKNOWN"]) {
            assert.equal(isCandidateScoped({ role, adminId: "x" }), true, role);
            assert.deepEqual(candidateScope({ role, adminId: "x" }), { passportId: { in: [] } }, role);
        }
    });

    test("allocation_target and unallocates_on_role_change for built-ins", async () => {
        const analysts = await listAllocationAnalysts({ db: prisma });
        assert.deepEqual(analysts.analysts.map((a) => a.analystId).sort(), ["u-analyst", "u-analyst2", "u-team_lead"]);

        await prisma.candidateAllocation.createMany({
            data: [{ passportId: PIDS[0], analystId: "u-analyst" }, { passportId: PIDS[1], analystId: "u-analyst2" }],
        });

        // ADMIN keeps allocations; REGISTRATION_DESK and JOB_HANDLER unallocate.
        await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-analyst/role", { role: "ADMIN" });
        assert.equal(await prisma.candidateAllocation.count({ where: { analystId: "u-analyst" } }), 1);

        await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-analyst/role", { role: "REGISTRATION_DESK" });
        assert.equal(await prisma.candidateAllocation.count({ where: { analystId: "u-analyst" } }), 0);

        await call(tokenFor("u-owner"), "PUT", "/api/admin/users/u-analyst2/role", { role: "JOB_HANDLER" });
        assert.equal(await prisma.candidateAllocation.count({ where: { analystId: "u-analyst2" } }), 0);
    });
});

describe("custom role attributes", () => {
    test("candidate_scope: custom roles default to allocated, restrict all scoped services, and switch to all when updated", async () => {
        const role = await createCustomRole("SUPERVISOR");
        assert.equal(role.candidateScope, "allocated", "custom roles default to narrowest scope");

        await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "SUPERVISOR" });
        const customUser = { adminId: "u-analyst", role: "SUPERVISOR" };

        await prisma.candidateAllocation.createMany({
            data: [{ passportId: PIDS[0], analystId: "u-analyst" }, { passportId: PIDS[1], analystId: "u-analyst2" }],
        });

        // Direct candidateAccess + resolveUserCandidateScope
        assert.deepEqual([...(await accessiblePassportIds(prisma, customUser))], [PIDS[0]]);
        assert.equal(await canAccessCandidate(prisma, customUser, PIDS[0]), true);
        assert.equal(await canAccessCandidate(prisma, customUser, PIDS[1]), false);

        // Scoped services: jobService, importJobGroups, candidateVerificationService
        const agent = await prisma.agent.create({ data: { id: crypto.randomUUID(), name: "Agent A", countryCode: "RO" } });
        const client = await prisma.client.create({ data: { id: crypto.randomUUID(), name: "Client C" } });
        const job1 = await prisma.job.create({ data: { id: crypto.randomUUID(), jobCode: "JOB-2026-000001", clientId: client.id, responsibleAgentId: agent.id, countryCode: "RO", vacancies: 2, createdById: "u-admin" } });
        const job2 = await prisma.job.create({ data: { id: crypto.randomUUID(), jobCode: "JOB-2026-101001", clientId: client.id, responsibleAgentId: agent.id, countryCode: "RO", vacancies: 2, createdById: "u-admin" } });
        await prisma.jobCandidate.createMany({
            data: [
                { jobId: job1.id, passportId: PIDS[0], assignedBy: "u-admin", isActive: true },
                { jobId: job2.id, passportId: PIDS[1], assignedBy: "u-admin", isActive: true },
            ],
        });
        const importGroup = await prisma.importJobGroup.create({ data: { id: crypto.randomUUID(), interviewDate: new Date("2026-10-10T00:00:00Z"), hundredsBlock: 100, suffix: "01", jobId: job2.id } });

        const jobsAllocated = await listJobs({ db: prisma, params: { view: "PROCESSING", page: 1, pageSize: 20 }, user: customUser });
        assert.deepEqual(jobsAllocated.items.map((j) => j.jobId), [job1.id]);
        await assert.rejects(getJob({ db: prisma, jobId: job2.id, user: customUser }), { code: "JOB_NOT_FOUND" });
        await assert.rejects(updateImportJobSuffix({ db: prisma, actor: customUser, jobId: job2.id, suffix: "02" }), { code: "JOB_NOT_FOUND" });
        // candidateVerificationService: ANALYST is scoped to allocated candidates (NOT_FOUND for PIDS[1]).
        await assert.rejects(setCandidateVerification({ db: prisma, actor: { adminId: "u-analyst", role: "ANALYST" }, passportId: PIDS[1], kind: "DOCUMENTS", verified: true }), { code: "NOT_FOUND" });
        assert.equal(importGroup.suffix, "01");

        // Update candidateScope to "all" -> immediately sees both candidates and both jobs.
        await patchCustomRole("SUPERVISOR", { candidateScope: "all" });
        const resolvedAll = await resolveUserCandidateScope(prisma, customUser);
        assert.equal(isCandidateScoped(resolvedAll), false);
        assert.deepEqual(candidateScope(resolvedAll), {});
        assert.equal(await accessiblePassportIds(prisma, customUser), null);
        const jobsAll = await listJobs({ db: prisma, params: { view: "PROCESSING", page: 1, pageSize: 20 }, user: customUser });
        assert.equal(jobsAll.items.length, 2);
        const updatedSuffix = await updateImportJobSuffix({ db: prisma, actor: customUser, jobId: job2.id, suffix: "02" });
        assert.equal(updatedSuffix.jobCode, "JOB-2026-101002");
    });

    test("allocation_target: custom role with allocationTarget=true appears in lists and accepts allocations; false is refused", async () => {
        await createCustomRole("NO_ALLOC", { allocationTarget: false });
        await createCustomRole("COORDINATOR", { allocationTarget: true });
        await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-desk/role", { role: "NO_ALLOC" });
        await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-handler/role", { role: "COORDINATOR" });

        const analysts = await listAllocationAnalysts({ db: prisma });
        const ids = analysts.analysts.map((a) => a.analystId);
        assert.ok(ids.includes("u-handler"), "custom role with allocation_target=true included");
        assert.ok(!ids.includes("u-desk"), "custom role with allocation_target=false excluded");

        const filters = await listCandidateFilterOptions({ db: prisma, user: { adminId: "u-admin", role: "ADMIN" } });
        const officerIds = filters.officers.map((o) => o.id);
        assert.ok(officerIds.includes("u-handler"));
        assert.ok(!officerIds.includes("u-desk"));

        await assert.rejects(
            assignCandidates({ db: prisma, actor: { adminId: "u-admin", role: "ADMIN" }, candidateIds: [PIDS[0]], allocations: [{ analystId: "u-desk", count: 1 }] }),
            { code: "NOT_AN_ANALYST" }
        );

        const assigned = await assignCandidates({
            db: prisma,
            actor: { adminId: "u-admin", role: "ADMIN" },
            candidateIds: [PIDS[0]],
            allocations: [{ analystId: "u-handler", count: 1 }],
        });
        assert.equal(assigned.assigned, 1);

        const auto = await autoAllocateCandidates({
            db: prisma,
            actor: { adminId: "u-admin", role: "ADMIN" },
            candidateIds: [PIDS[1], PIDS[2]],
            analystIds: ["u-handler", "u-analyst"],
        });
        assert.equal(auto.allocatedCount, 2);
    });

    test("unallocates_on_role_change: custom role attribute controls unallocation on role change and retired-role conversion", async () => {
        await createCustomRole("KEEPER", { allocationTarget: false, unallocatesOnRoleChange: false });
        await createCustomRole("CLEARER", { allocationTarget: false, unallocatesOnRoleChange: true });

        await prisma.candidateAllocation.createMany({
            data: [{ passportId: PIDS[0], analystId: "u-analyst" }, { passportId: PIDS[1], analystId: "u-analyst2" }],
        });

        await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "KEEPER" });
        assert.equal(await prisma.candidateAllocation.count({ where: { analystId: "u-analyst" } }), 1, "KEEPER keeps allocations");

        await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst2/role", { role: "CLEARER" });
        assert.equal(await prisma.candidateAllocation.count({ where: { analystId: "u-analyst2" } }), 0, "CLEARER unallocates");

        // Retired role conversion also honours unallocates_on_role_change.
        await prisma.candidateAllocation.create({ data: { passportId: PIDS[2], analystId: "u-manager" } });
        await convertRetiredRole({ db: prisma, retiredRole: "MANAGER", replacementRole: "CLEARER", actorId: "u-owner" });
        assert.equal(await prisma.candidateAllocation.count({ where: { analystId: "u-manager" } }), 0);

        // Direct unallocateForRoleChange without explicit boolean reads access_role.
        await prisma.candidateAllocation.create({ data: { passportId: PIDS[1], analystId: "u-analyst" } });
        const count = await unallocateForRoleChange(prisma, { actor: { adminId: "u-admin" }, holder: { adminId: "u-analyst", name: "u-analyst" }, newRole: "KEEPER" });
        assert.equal(count, 0);
        assert.equal(await prisma.candidateAllocation.count({ where: { analystId: "u-analyst" } }), 2);
    });

    test("notification recipients use existing notification rules for custom roles", async () => {
        await createCustomRole("COORDINATOR");
        await call(tokenFor("u-admin"), "PUT", "/api/admin/users/u-analyst/role", { role: "COORDINATOR" });

        await notifyAll(prisma, [{
            type: NOTIFICATION_TYPE.E3,
            title: "New Candidates Added",
            message: "1 new candidate",
            dedupeKey: "E3:custom-default",
            roles: ["OWNER", "ADMIN", "TEAM_LEAD"],
        }]);
        assert.equal(await prisma.notification.count({ where: { recipientId: "u-analyst" } }), 0, "custom role gets nothing by default");

        // Add COORDINATOR via notification_recipient_rule (Phase 9).
        const [{ version }] = await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`);
        const updated = await call(tokenFor("u-owner"), "PATCH", `/api/admin/settings/access/notifications/${NOTIFICATION_TYPE.E3}/recipients`, {
            expectedVersion: Number(version),
            roles: ["OWNER", "ADMIN", "TEAM_LEAD", "COORDINATOR"],
        });
        assert.equal(updated.status, 200, updated.text);

        await notifyAll(prisma, [{
            type: NOTIFICATION_TYPE.E3,
            title: "New Candidates Added",
            message: "2 new candidates",
            dedupeKey: "E3:custom-added",
            roles: ["OWNER", "ADMIN", "TEAM_LEAD"],
        }]);
        assert.equal(await prisma.notification.count({ where: { recipientId: "u-analyst" } }), 1, "custom role receives notification when added via rules");
    });
});
