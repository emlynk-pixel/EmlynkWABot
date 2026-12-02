// Phase 8 Step 4: permissions decide instead of requireRole (while keeping fixed-in-code rules,
// REVOKE narrowing, and enforce-flag reversibility at baseline). PGlite + fakes; no real database.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { ALL_ROLES } from "../src/middleware/requireRole.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { PERMISSION_KEYS } from "../src/access/permissionCatalog.js";
import { ROUTE_GROUP_IDS } from "../src/access/routeGroups.js";
import { createPermissionRuntime } from "../src/access/permissionEnforcement.js";

const quiet = { warn() {}, info() {} };
const ALL_GROUPS = ROUTE_GROUP_IDS.join(",");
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
    ADMIN2: userOf("u-admin2", "ADMIN", 3),
    TEAM_LEAD: userOf("u-team-lead", "TEAM_LEAD", 4),
    ANALYST: userOf("u-analyst", "ANALYST", 5),
    REGISTRATION_DESK: userOf("u-rd", "REGISTRATION_DESK", 6),
    JOB_HANDLER: userOf("u-jh", "JOB_HANDLER", 7),
    SUPERVISOR: userOf("u-sup", "SUPERVISOR", 8),
    REVIEW_CLERK: userOf("u-rev", "REVIEW_CLERK", 9),
};

const PID_ANALYST = "PP000001";
const PID_TEAM_LEAD = "PP000002";
const PID_SUPERVISOR = "PP000003";
const PID_UNALLOCATED = "PP000099";

const REVIEW_ID_UNALLOC = "11111111-1111-4111-8111-111111111111";
const REVIEW_ID_SUPERVISOR = "22222222-2222-4222-8222-222222222222";
const REVIEW_ID_UNLINKED = "44444444-4444-4444-8444-444444444444";
const REVIEW_PARAM_UNALLOC = `pending-${REVIEW_ID_UNALLOC}`;
const REVIEW_PARAM_SUPERVISOR = `pending-${REVIEW_ID_SUPERVISOR}`;
const REVIEW_PARAM_UNLINKED = `pending-${REVIEW_ID_UNLINKED}`;
const IMPORT_ID = "33333333-3333-4333-8333-333333333333";

const failingBucket = new Proxy({}, {
    get: (target, name) => {
        if (name === "then") return undefined;
        if (name === "remove") return async () => ({ data: [], error: null });
        if (name === "download") return async () => ({ data: { arrayBuffer: async () => Buffer.from("%PDF-1.4") }, error: null });
        return async () => ({ data: null, error: { statusCode: "500", message: "storage unavailable in this test" } });
    },
});

const okBucket = {
    remove: async () => ({ data: [], error: null }),
    download: async () => ({ data: { arrayBuffer: async () => Buffer.from("%PDF-1.4") }, error: null }),
    createSignedUploadUrl: async () => ({ data: { signedUrl: "https://example.invalid/upload", token: "tok" }, error: null }),
};

let database;
let prisma;
let visaDocs = {};
let jobs = {};

async function insertRole(key, label, { candidateScope = "allocated", grantedKeys = [] } = {}) {
    await prisma.$executeRawUnsafe(
        `INSERT INTO "access_role" ("key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change")
         VALUES ($1, $2, false, false, $3, false, false)`,
        key, label, candidateScope,
    );
    const granted = new Set(grantedKeys);
    for (const perm of PERMISSION_KEYS) {
        await prisma.$executeRawUnsafe(
            `INSERT INTO "access_role_permission" ("role_key", "permission_key", "granted") VALUES ($1, $2, $3::boolean)`,
            key, perm, granted.has(perm),
        );
    }
}

async function seedRolesAndOverrides({ supervisorKeys = [], reviewClerkKeys = [], overrides = [], roleUpdates = [] } = {}) {
    await prisma.$executeRawUnsafe(`DELETE FROM "user_permission_override"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role" WHERE NOT "is_system"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
    await seedAccessBaseline(prisma, { apply: true });
    await insertRole("SUPERVISOR", "Supervisor", { candidateScope: "all", grantedKeys: supervisorKeys });
    await insertRole("REVIEW_CLERK", "Review Clerk", { candidateScope: "allocated", grantedKeys: reviewClerkKeys });
    for (const [role, key, granted] of roleUpdates) {
        await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = $3::boolean WHERE "role_key" = $1 AND "permission_key" = $2`, role, key, granted);
    }
    for (const [userId, key, effect] of overrides) {
        await prisma.$executeRawUnsafe(
            `INSERT INTO "user_permission_override" ("user_id", "permission_key", "effect", "set_by") VALUES ($1, $2, $3, $4)`,
            userId, key, effect, USERS.OWNER.adminId,
        );
    }
    await prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = 1::bigint`);
}

async function startApp(env, { bucket = okBucket, passPreflight = true } = {}) {
    const runtime = createPermissionRuntime({
        env,
        db: prisma,
        logger: quiet,
        startPreflight: false,
        notify: async () => ({}),
        resolverOptions: { roleCacheTtlMs: 0 },
        shadowOptions: { maxInFlight: 10_000 },
    });
    if (runtime.gate && passPreflight) await runtime.preflight.run();
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({
            where: { adminId: req.get("x-test-user") ?? "" },
            select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true },
        });
        if (!req.user) return res.status(401).json({ message: "Invalid or Expired Token" });
        return next();
    };
    const app = createApp({
        adminApiRouter: createAdminRouter({ db: prisma, bucket, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate: runtime.gate }),
        authRouter: createAuthRouter({ db: prisma, verifyAccessToken: async () => null, apiLimiter: noRateLimit }),
        permissionShadow: runtime.shadow,
    });
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (userKey, method, path, body) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: { "x-test-user": USERS[userKey].adminId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, text, body: text ? JSON.parse(text) : null };
    };
    return { call, runtime, close: () => new Promise((resolve) => server.close(resolve)) };
}

before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    await seedAccessBaseline(prisma, { apply: true });
    await insertRole("SUPERVISOR", "Supervisor", { candidateScope: "all" });
    await insertRole("REVIEW_CLERK", "Review Clerk", { candidateScope: "allocated" });
    for (const user of Object.values(USERS)) {
        await prisma.user.create({ data: user });
    }
    const candidates = [
        [PID_ANALYST, "9401", USERS.ANALYST.adminId],
        [PID_TEAM_LEAD, "9402", USERS.TEAM_LEAD.adminId],
        [PID_SUPERVISOR, "9403", USERS.SUPERVISOR.adminId],
        [PID_UNALLOCATED, "9404", null],
    ];
    for (const [passportId, uniqueId, analystId] of candidates) {
        await prisma.candidate.create({
            data: {
                passportId,
                uniqueId,
                firstName: `First${uniqueId}`,
                otherName: "Perera",
                nic: `19920000${uniqueId}`,
                passportIssueDate: new Date("2020-01-01T00:00:00Z"),
                passportExpiryDate: new Date("2030-01-01T00:00:00Z"),
                job: "Driver",
                jobExperience: "2 years",
                whatsappNumber: `+9477111${uniqueId}`,
            },
        });
        await prisma.candidateStage.create({ data: { passportId, stage: "TEST_DETAILS", testResult: "PASS" } });
        await prisma.candidateStage.create({ data: { passportId, stage: "CANDIDATE_DETAILS", completed: true, notes: "ready" } });
        if (analystId) await prisma.candidateAllocation.create({ data: { passportId, analystId } });
        const docId = crypto.randomUUID();
        await prisma.document.create({
            data: {
                documentId: docId,
                passportId,
                documentType: "VISA_SUBMISSION",
                originalFilename: "v.pdf",
                storedFilename: "v.pdf",
                storagePath: `clients/${passportId}/${docId}.pdf`,
                mimeType: "application/pdf",
                fileSize: BigInt(100),
                receivedDate: new Date("2026-11-01T00:00:00Z"),
                processingStatus: "STORED",
                verificationStatus: "VERIFIED",
            },
        });
        visaDocs[passportId] = docId;
    }

    const reqDocs = [
        ["PASSPORT", "NONE"],
        ["MEDICAL", "NONE"],
        ["POLICE_REPORT", "SL_NORMAL"],
        ["POLICE_REPORT", "SL_VERIFIED"],
        ["POLICE_REPORT", "ROMANIA"],
        ["SCAN", "NONE"],
    ];
    for (const [documentType, documentVariant] of reqDocs) {
        const docId = crypto.randomUUID();
        await prisma.document.create({
            data: {
                documentId: docId,
                passportId: PID_TEAM_LEAD,
                documentType,
                documentVariant,
                originalFilename: `${documentType}.pdf`,
                storedFilename: `${documentType}.pdf`,
                storagePath: `clients/${PID_TEAM_LEAD}/${docId}.pdf`,
                mimeType: "application/pdf",
                fileSize: BigInt(50),
                receivedDate: new Date("2026-11-01T00:00:00Z"),
                processingStatus: "STORED",
                verificationStatus: "VERIFIED",
            },
        });
    }

    await prisma.temporaryData.create({
        data: {
            temporaryId: REVIEW_ID_UNALLOC,
            passportId: PID_UNALLOCATED,
            whatsappNumber: "+94770000001",
            documentType: "POLICE_REPORT",
            originalFilename: "p1.pdf",
            temporaryStoragePath: "tmp/p1.pdf",
            pendingStoragePath: "pending/p1.pdf",
            receivedAt: new Date("2026-11-01T00:00:00Z"),
            processingStatus: "PENDING",
        },
    });
    await prisma.temporaryData.create({
        data: {
            temporaryId: REVIEW_ID_SUPERVISOR,
            passportId: PID_SUPERVISOR,
            whatsappNumber: "+94770000002",
            documentType: "POLICE_REPORT",
            originalFilename: "p2.pdf",
            temporaryStoragePath: "tmp/p2.pdf",
            pendingStoragePath: "pending/p2.pdf",
            receivedAt: new Date("2026-11-01T00:00:00Z"),
            processingStatus: "PENDING",
        },
    });
    await prisma.temporaryData.create({
        data: {
            temporaryId: REVIEW_ID_UNLINKED,
            passportId: null,
            whatsappNumber: "+94770000003",
            documentType: "POLICE_REPORT",
            originalFilename: "p3.pdf",
            temporaryStoragePath: "tmp/p3.pdf",
            pendingStoragePath: "pending/p3.pdf",
            receivedAt: new Date("2026-11-01T00:00:00Z"),
            processingStatus: "PENDING",
        },
    });

    const agent = await prisma.agent.create({ data: { name: "Step4 Agent", countryCode: "RO" } });
    const client = await prisma.client.create({ data: { name: "Step4 Client", agentLinks: { create: { agentId: agent.id } } } });
    const job = await prisma.job.create({
        data: { jobCode: "JOB-2026-110101", clientId: client.id, responsibleAgentId: agent.id, countryCode: "RO", createdById: USERS.ADMIN.adminId },
    });
    await prisma.importJobGroup.create({
        data: { interviewDate: new Date("2026-11-01T00:00:00Z"), hundredsBlock: 94, suffix: "01", jobId: job.id },
    });
    jobs.importJob = job.id;

    await prisma.candidateImport.create({
        data: {
            importId: IMPORT_ID,
            adminId: USERS.ADMIN.adminId,
            fileName: "step4.xlsx",
            status: "COMPLETED",
            totalRows: 1,
            chunkSize: 100,
            chunkHashes: [],
        },
    });
});

after(async () => {
    await database?.close();
});

beforeEach(async () => {
    await seedRolesAndOverrides();
});

describe("Step 4: permissions decide custom roles and overrides when enforced", () => {
    test("custom role with granted permissions decides routes across notifications, reports, jobs and visa", async () => {
        await seedRolesAndOverrides({
            supervisorKeys: [
                "notifications.view_own",
                "reports.daily",
                "reports.daily_roles",
                "jobs.view",
                "jobs.edit_import_suffix",
                "visa.submit",
            ],
        });
        const on = await startApp({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS });
        try {
            assert.equal((await on.call("SUPERVISOR", "GET", "/api/admin/notifications")).status, 200);
            assert.equal((await on.call("SUPERVISOR", "GET", "/api/admin/reports/daily")).status, 200);
            assert.equal((await on.call("SUPERVISOR", "GET", "/api/admin/reports/daily/roles?role=ANALYST")).status, 200);
            assert.equal((await on.call("SUPERVISOR", "GET", "/api/admin/jobs")).status, 200);
            assert.equal((await on.call("SUPERVISOR", "PATCH", `/api/admin/jobs/${jobs.importJob}/import-suffix`, { suffix: "02" })).status, 200);
            assert.equal((await on.call("SUPERVISOR", "GET", `/api/admin/candidates/${PID_UNALLOCATED}/visa-submission/manifest`)).status, 200);

            // Ungranted routes / custom role with zero permissions are refused 403
            assert.equal((await on.call("SUPERVISOR", "GET", "/api/admin/audit-logs")).status, 403);
            assert.equal((await on.call("SUPERVISOR", "GET", "/api/admin/review")).status, 403);
            assert.equal((await on.call("REVIEW_CLERK", "GET", "/api/admin/notifications")).status, 403);
            assert.equal((await on.call("REVIEW_CLERK", "GET", "/api/admin/reports/daily")).status, 403);
        } finally {
            await on.close();
        }
    });

    test("review & police date: custom role with review.view + review.act decides; candidate scope still applies on reviewId", async () => {
        await seedRolesAndOverrides({
            supervisorKeys: ["review.view", "review.act", "review.police_date"],
            reviewClerkKeys: ["review.view", "review.act"],
        });
        const on = await startApp({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS }, { bucket: failingBucket });
        try {
            // SUPERVISOR has scope=all and review.police_date=true: sees unallocated review item and can send police date (passes access to storage)
            assert.equal((await on.call("SUPERVISOR", "GET", `/api/admin/review/${REVIEW_PARAM_UNALLOC}`)).status, 200);
            const supPolice = await on.call("SUPERVISOR", "POST", `/api/admin/review/${REVIEW_PARAM_UNALLOC}/approve`, { policeSubmittedDate: "2026-11-01" });
            assert.notEqual(supPolice.status, 403);

            // REVIEW_CLERK has scope=allocated and no review.police_date: unallocated review item is 404 (not leaked), unlinked review item is 200 on GET,
            // and sending policeSubmittedDate on unlinked review item gets 403 POLICE_DATE_ADMIN_ONLY
            assert.equal((await on.call("REVIEW_CLERK", "GET", `/api/admin/review/${REVIEW_PARAM_UNALLOC}`)).status, 404);
            assert.equal((await on.call("REVIEW_CLERK", "GET", `/api/admin/review/${REVIEW_PARAM_UNLINKED}`)).status, 200);
            const clerkPolice = await on.call("REVIEW_CLERK", "POST", `/api/admin/review/${REVIEW_PARAM_UNLINKED}/approve`, { policeSubmittedDate: "2026-11-01" });
            assert.equal(clerkPolice.status, 403);
            assert.equal(clerkPolice.body.code, "POLICE_DATE_ADMIN_ONLY");
        } finally {
            await on.close();
        }
    });

    test("user GRANT overrides take effect for built-in roles (REGISTRATION_DESK full view/stages/docs, TEAM_LEAD details verification, ANALYST visa removal)", async () => {
        await seedRolesAndOverrides({
            overrides: [
                [USERS.REGISTRATION_DESK.adminId, "candidates.view", "GRANT"],
                [USERS.REGISTRATION_DESK.adminId, "candidates.stage_all", "GRANT"],
                [USERS.REGISTRATION_DESK.adminId, "candidate_documents.upload", "GRANT"],
                [USERS.REGISTRATION_DESK.adminId, "candidates.see_allocated_to_all", "GRANT"],
                [USERS.TEAM_LEAD.adminId, "candidates.verify_details", "GRANT"],
                [USERS.TEAM_LEAD.adminId, "reports.daily_roles", "GRANT"],
                [USERS.ANALYST.adminId, "visa.submit", "GRANT"],
            ],
        });
        const on = await startApp({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS });
        try {
            // REGISTRATION_DESK granted full candidate view & see_allocated_to_all gets permissions + allocatedTo
            const rdCandidate = await on.call("REGISTRATION_DESK", "GET", `/api/admin/candidates/${PID_TEAM_LEAD}`);
            assert.equal(rdCandidate.status, 200);
            assert.equal(typeof rdCandidate.body.permissions, "object");
            assert.equal(rdCandidate.body.allocatedTo[0].role, "TEAM_LEAD");

            // REGISTRATION_DESK granted stage_all & upload can edit TEST_DETAILS and upload MEDICAL
            assert.equal((await on.call("REGISTRATION_DESK", "PUT", `/api/admin/candidates/${PID_TEAM_LEAD}/stages/TEST_DETAILS`, { notes: "updated" })).status, 200);
            assert.equal((await on.call("REGISTRATION_DESK", "POST", `/api/admin/candidates/${PID_TEAM_LEAD}/documents/upload-target`, { type: "MEDICAL", mimeType: "application/pdf", fileName: "medical.pdf", fileSize: 100 })).status, 200);

            // TEAM_LEAD granted verify_details & daily_roles succeeds (including inside candidateVerificationService)
            assert.equal((await on.call("TEAM_LEAD", "POST", `/api/admin/candidates/${PID_TEAM_LEAD}/verification`, { kind: "DETAILS", verified: true })).status, 200);
            assert.equal((await on.call("TEAM_LEAD", "GET", "/api/admin/reports/daily/roles?role=ANALYST")).status, 200);

            // ANALYST granted visa.submit can remove VISA_SUBMISSION on their allocated candidate (service check obeys permission)
            assert.equal((await on.call("ANALYST", "POST", `/api/admin/candidates/${PID_ANALYST}/documents/${visaDocs[PID_ANALYST]}/remove`, { reason: "test" })).status, 200);
        } finally {
            await on.close();
        }
    });

    test("REVOKE overrides always narrow access even when built-in role normally allows it", async () => {
        await seedRolesAndOverrides({
            overrides: [
                [USERS.ADMIN.adminId, "reports.daily", "REVOKE"],
                [USERS.ADMIN.adminId, "candidates.verify_details", "REVOKE"],
                [USERS.TEAM_LEAD.adminId, "visa.submit", "REVOKE"],
            ],
        });
        const on = await startApp({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS });
        try {
            assert.equal((await on.call("ADMIN", "GET", "/api/admin/reports/daily")).status, 403);
            assert.equal((await on.call("ADMIN", "POST", `/api/admin/candidates/${PID_TEAM_LEAD}/verification`, { kind: "DETAILS", verified: false })).status, 403);
            const tlVisa = await on.call("TEAM_LEAD", "POST", `/api/admin/candidates/${PID_TEAM_LEAD}/documents/${visaDocs[PID_TEAM_LEAD]}/remove`, { reason: "test" });
            assert.equal(tlVisa.status, 403);
            assert.equal(tlVisa.body.code, "VISA_SUBMISSION_FORBIDDEN");
        } finally {
            await on.close();
        }
    });

    test("enforce flags stay switchable when baseline: off or unforced group uses legacy requireRole and handler rules", async () => {
        // Baseline version = 0 (required for off/shadow)
        await prisma.$executeRawUnsafe(`DELETE FROM "user_permission_override"`);
        await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission"`);
        await prisma.$executeRawUnsafe(`DELETE FROM "access_role" WHERE NOT "is_system"`);
        await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
        await seedAccessBaseline(prisma, { apply: true });
        await insertRole("SUPERVISOR", "Supervisor", { candidateScope: "all", grantedKeys: ["reports.daily"] });

        const off = await startApp({ PERMISSIONS_ENFORCE: "off" });
        const reportsOnly = await startApp({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "reports" });
        try {
            // SUPERVISOR has reports.daily in DB, but with PERMISSIONS_ENFORCE=off requireRole rejects SUPERVISOR
            assert.equal((await off.call("SUPERVISOR", "GET", "/api/admin/reports/daily")).status, 403);
            // With enforce=reports only: /reports/daily works for SUPERVISOR, /jobs stays legacy 403
            assert.equal((await reportsOnly.call("SUPERVISOR", "GET", "/api/admin/reports/daily")).status, 200);
            assert.equal((await reportsOnly.call("SUPERVISOR", "GET", "/api/admin/jobs")).status, 403);
            // Built-in ADMIN unchanged in both
            assert.equal((await off.call("ADMIN", "GET", "/api/admin/reports/daily")).status, 200);
            assert.equal((await reportsOnly.call("ADMIN", "GET", "/api/admin/reports/daily")).status, 200);
        } finally {
            await off.close();
            await reportsOnly.close();
        }
    });

    test("fixed-in-code rules stay enforced under full enforcement: user hierarchy and import rollback ownership", async () => {
        // Even if DB rows artificially set users.manage on a custom role, fixed hierarchy rejects non-manager and ADMIN cannot touch ADMIN/OWNER
        await seedRolesAndOverrides({
            supervisorKeys: ["users.manage", "sheet_sync.manage", "candidate_import.manage"],
        });
        const on = await startApp({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ALL_GROUPS });
        try {
            // User hierarchy: non-manager SUPERVISOR still rejected by assertUserManager inside userAccountService;
            // ADMIN cannot change another ADMIN's role or assign ADMIN
            const adminEditsAdmin = await on.call("ADMIN", "PUT", `/api/admin/users/${USERS.ADMIN2.adminId}/role`, { role: "ANALYST" });
            assert.equal(adminEditsAdmin.status, 403);
            assert.equal(adminEditsAdmin.body.code, "OWNER_REQUIRED");

            const supInvites = await on.call("SUPERVISOR", "POST", "/api/admin/users/invite", { email: "new@example.invalid", name: "New", role: "ANALYST" });
            assert.equal(supInvites.status, 403);

            // Import rollback: only the importing admin (ADMIN) or OWNER can rollback, never ADMIN2 or SUPERVISOR
            const admin2Preview = await on.call("ADMIN2", "GET", `/api/admin/settings/sheet-sync/import/${IMPORT_ID}/rollback/preview`);
            assert.equal(admin2Preview.status, 403);
            assert.equal(admin2Preview.body.code, "NOT_YOUR_IMPORT");

            const supPreview = await on.call("SUPERVISOR", "GET", `/api/admin/settings/sheet-sync/import/${IMPORT_ID}/rollback/preview`);
            assert.equal(supPreview.status, 403);
            assert.equal(supPreview.body.code, "NOT_YOUR_IMPORT");

            const importerPreview = await on.call("ADMIN", "GET", `/api/admin/settings/sheet-sync/import/${IMPORT_ID}/rollback/preview`);
            assert.equal(importerPreview.status, 200);
            const ownerPreview = await on.call("OWNER", "GET", `/api/admin/settings/sheet-sync/import/${IMPORT_ID}/rollback/preview`);
            assert.equal(ownerPreview.status, 200);
        } finally {
            await on.close();
        }
    });
});
