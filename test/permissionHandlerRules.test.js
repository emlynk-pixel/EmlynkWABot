// Phase 4d (access-notification-audit.md sections 4.4, 11g D2): STACKED in-handler permission rules. Each runs after
// its legacy check passed, only for a route of an ENFORCED group (the gate leaves the bound rules on res.locals),
// refuses only, and answers the legacy check's own error. PGlite and fakes only; no real database.
//
//   verification kind       POST /candidates/:id/verification          mayVerify            candidates_core
//   stage limit             PUT  /candidates/:id/stages/:stage          mayUpdateStage       candidates_core
//   document types / visa   POST /candidates/:id/documents/upload-target, /finalize   documentUploadFor   candidate_documents
//   visa on removal         POST /candidates/:id/documents/:docId/remove (stored type) documentRemoveFor   candidate_documents
//   police date             POST /review/:id/approve, /replace-verified (reviewAction policeDateAdminOnly)  mayEnterPoliceDate  review
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { ALL_ROLES } from "../src/middleware/requireRole.js";
import { CANDIDATE_STAGES, REGISTRATION_DOCUMENT_TYPES } from "../src/services/candidateService.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { createPermissionRuntime } from "../src/access/permissionEnforcement.js";

const quiet = { warn() {}, info() {} };
const userOf = (role, n) => ({ adminId: `u-${role.toLowerCase()}`, role, name: `${role} user`, email: `${role.toLowerCase()}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = Object.fromEntries(ALL_ROLES.map((role, n) => [role, userOf(role, n + 1)]));
const pid = (tag) => `PP${tag}`.slice(0, 20);
const ALLOCATED = Object.fromEntries(ALL_ROLES.map((role, n) => [role, pid(`00000${n + 1}`)]));
const REVIEW_ID = "document-6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const REPLACED_DOCUMENT_ID = "8b1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const INSUFFICIENT = { message: "Insufficient permissions" };
const VISA_FORBIDDEN = { message: "Insufficient permissions", code: "VISA_SUBMISSION_FORBIDDEN" };
const POLICE_DATE_ADMIN_ONLY = { message: "Only an Administrator can enter a police slip's submitted date.", code: "POLICE_DATE_ADMIN_ONLY" };

// Storage always fails (a request past every access rule ends in a storage error, never 403); removal succeeds.
const failingBucket = new Proxy({}, {
    get: (target, name) => {
        if (name === "then") return undefined;
        if (name === "remove") return async () => ({ data: [], error: null });
        return async () => ({ data: null, error: { statusCode: "500", message: "storage unavailable in this test" } });
    },
});

const describedUpload = (type) => ({ type, ...(type === "POLICE_REPORT" ? { variant: "ROMANIA" } : {}), mimeType: type === "SKILL_VIDEO" ? "video/mp4" : "application/pdf", fileName: "file" });

// A fresh database: the baseline seed, the six users, one candidate allocated to each, one stored VISA_SUBMISSION
// document on each candidate. Returns { prisma, close, visaDocument: passportId -> documentId }.
async function freshDatabase() {
    const database = await createTestDatabase();
    const { prisma } = database;
    await seedAccessBaseline(prisma, { apply: true });
    for (const user of Object.values(USERS)) await prisma.user.create({ data: user });
    const visaDocument = {};
    let n = 0;
    for (const [role, passportId] of Object.entries(ALLOCATED)) {
        n += 1;
        await prisma.candidate.create({ data: { passportId, uniqueId: `95${String(n).padStart(2, "0")}`, firstName: `Name${n}`, otherName: "Perera", nic: `19931234${String(n).padStart(4, "0")}` } });
        await prisma.candidateStage.create({ data: { passportId, stage: "TEST_DETAILS", testResult: "PASS" } });
        await prisma.candidateAllocation.create({ data: { passportId, analystId: USERS[role].adminId } });
        const documentId = `66666666-0000-4000-8000-${String(n).padStart(12, "0")}`;
        await prisma.document.create({
            data: {
                documentId, passportId, documentType: "VISA_SUBMISSION", originalFilename: "v.pdf", storedFilename: "v.pdf", storagePath: `clients/${passportId}/${documentId}.pdf`,
                mimeType: "application/pdf", fileSize: BigInt(10), receivedDate: new Date("2026-11-01T00:00:00Z"), processingStatus: "STORED", verificationStatus: "VERIFIED",
            },
        });
        visaDocument[passportId] = documentId;
    }
    return { ...database, visaDocument };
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
        adminApiRouter: createAdminRouter({ db: prisma, bucket: failingBucket, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate: runtime.gate }),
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

async function runtimeFor(prisma, env) {
    const runtime = createPermissionRuntime({ env, db: prisma, logger: quiet, startPreflight: false, notify: async () => ({}), shadowOptions: { maxInFlight: 10_000 } });
    if (runtime.gate) assert.equal((await runtime.preflight.run()).status, "passed", "preflight passes on the clean seed");
    return runtime;
}
const enforce = (groups) => ({ PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: groups });

// Every request that reaches one of the five rules, for every role.
function ruleRequests(visaDocument) {
    const requests = [];
    for (const role of ALL_ROLES) {
        const candidate = ALLOCATED[role];
        for (const stage of CANDIDATE_STAGES) requests.push([role, "PUT", `/api/admin/candidates/${candidate}/stages/${stage}`, {}]);
        for (const kind of ["DOCUMENTS", "DETAILS"]) requests.push([role, "POST", `/api/admin/candidates/${candidate}/verification`, { kind, verified: false }]);
        for (const type of [...REGISTRATION_DOCUMENT_TYPES, "MEDICAL", "POLICE_REPORT", "VISA_SUBMISSION"]) {
            requests.push([role, "POST", `/api/admin/candidates/${candidate}/documents/upload-target`, { ...describedUpload(type), fileSize: 100 }]);
            requests.push([role, "POST", `/api/admin/candidates/${candidate}/documents/finalize`, { ...describedUpload(type), uploadId: "7a1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b" }]);
        }
        requests.push([role, "POST", `/api/admin/candidates/${candidate}/documents/${visaDocument[candidate]}/remove`, { reason: "test" }]);
        requests.push([role, "POST", `/api/admin/review/${REVIEW_ID}/approve`, { policeSubmittedDate: "2026-11-01" }]);
        requests.push([role, "POST", `/api/admin/review/${REVIEW_ID}/replace-verified`, { documentId: REPLACED_DOCUMENT_ID, policeSubmittedDate: "2026-11-01" }]);
    }
    return requests;
}

const normalise = (response) => ({ ...response, text: response.text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>").replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, "<time>"), body: undefined });

describe("seed = baseline: each rule's group enforced gives exactly the responses of enforcement off", () => {
    test("every role, every rule request: off vs enforce(candidates_core) vs enforce(candidate_documents) vs enforce(review) vs enforce(all three)", async () => {
        const runs = {};
        for (const [name, env] of [["off", {}], ["candidates_core", enforce("candidates_core")], ["candidate_documents", enforce("candidate_documents")], ["review", enforce("review")], ["all three", enforce("candidates_core,candidate_documents,review")]]) {
            const database = await freshDatabase();
            try {
                const runtime = await runtimeFor(database.prisma, env);
                const app = await startApp(database.prisma, runtime);
                const responses = [];
                for (const [role, method, path, body] of ruleRequests(database.visaDocument)) responses.push(normalise(await app.call(role, method, path, body)));
                await app.close();
                runs[name] = { responses, stats: runtime.statsSnapshot() };
            } finally {
                await database.prisma.$queryRawUnsafe("SELECT 1");
                await database.close();
            }
        }
        const requests = ruleRequests({}).map(([role, method, path]) => `${role} ${method} ${path.replace(/[0-9a-f-]{36}/g, "<id>")}`);
        for (const name of Object.keys(runs).filter((n) => n !== "off")) {
            const differences = runs[name].responses.flatMap((response, i) => (JSON.stringify(response) === JSON.stringify(runs.off.responses[i]) ? [] : [`${requests[i]}: ${response.status} vs ${runs.off.responses[i].status}`]));
            assert.deepEqual(differences, [], `${name}: identical to off`);
            assert.ok(Object.values(runs[name].stats.gate.checked).reduce((a, b) => a + b, 0) > 0, `${name}: the gate ran`);
        }
        console.log(`rule requests per run: ${requests.length}; identical across ${Object.keys(runs).length} runs`);
    });
});

describe("a revoked pair: the stacked rule refuses with the legacy body while its group is enforced, and not otherwise", () => {
    // Pairs are changed AFTER the preflight passed (as a later admin change would be; there is no writer before
    // Phase 6) and the role-pair cache is off so each change is seen at once.
    async function withRevoked(changes, scenario) {
        const database = await freshDatabase();
        try {
            const { prisma } = database;
            const enforced = createPermissionRuntime({ env: enforce("candidates_core,candidate_documents,review"), db: prisma, logger: quiet, startPreflight: false, notify: async () => ({}), resolverOptions: { roleCacheTtlMs: 0 } });
            const shadowed = createPermissionRuntime({ env: enforce("reports"), db: prisma, logger: quiet, startPreflight: false, notify: async () => ({}), resolverOptions: { roleCacheTtlMs: 0 } });
            assert.equal((await enforced.preflight.run()).status, "passed");
            assert.equal((await shadowed.preflight.run()).status, "passed");
            for (const [role, key, granted] of changes) {
                await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = $3::boolean WHERE "role_key" = $1 AND "permission_key" = $2`, role, key, granted);
            }
            const on = await startApp(prisma, enforced);
            const off = await startApp(prisma, shadowed);
            try {
                await scenario({ on, off, visaDocument: database.visaDocument, enforced });
            } finally {
                await on.close();
                await off.close();
            }
        } finally {
            await database.prisma.$queryRawUnsafe("SELECT 1");
            await database.close();
        }
    }

    test("verification kind: ADMIN without candidates.verify_details (verify_documents kept)", async () => {
        await withRevoked([["ADMIN", "candidates.verify_details", false]], async ({ on, off }) => {
            const path = `/api/admin/candidates/${ALLOCATED.ADMIN}/verification`;
            const refused = await on.call("ADMIN", "POST", path, { kind: "DETAILS", verified: false });
            assert.deepEqual([refused.status, refused.body], [403, INSUFFICIENT]);
            assert.equal(on.denySources.at(-1), "handler");
            assert.notEqual((await on.call("ADMIN", "POST", path, { kind: "DOCUMENTS", verified: false })).status, 403, "the other kind is unaffected");
            assert.notEqual((await off.call("ADMIN", "POST", path, { kind: "DETAILS", verified: false })).status, 403, "group not enforced: the legacy answer");
        });
    });

    test("visa on upload and finalize: TEAM_LEAD without visa.submit", async () => {
        await withRevoked([["TEAM_LEAD", "visa.submit", false]], async ({ on, off }) => {
            const base = `/api/admin/candidates/${ALLOCATED.TEAM_LEAD}/documents`;
            for (const [step, extra] of [["upload-target", { fileSize: 100 }], ["finalize", { uploadId: "7a1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b" }]]) {
                const refused = await on.call("TEAM_LEAD", "POST", `${base}/${step}`, { ...describedUpload("VISA_SUBMISSION"), ...extra });
                assert.deepEqual([refused.status, refused.body], [403, VISA_FORBIDDEN], step);
                assert.equal(on.denySources.at(-1), "handler");
                assert.notEqual((await on.call("TEAM_LEAD", "POST", `${base}/${step}`, { ...describedUpload("MEDICAL"), ...extra })).status, 403, `${step}: other types unaffected`);
                assert.notEqual((await off.call("TEAM_LEAD", "POST", `${base}/${step}`, { ...describedUpload("VISA_SUBMISSION"), ...extra })).status, 403, `${step}: not enforced`);
            }
        });
    });

    test("visa on removal (the stored type, checked in the service): TEAM_LEAD without visa.submit", async () => {
        await withRevoked([["TEAM_LEAD", "visa.submit", false]], async ({ on, off, visaDocument }) => {
            const path = `/api/admin/candidates/${ALLOCATED.TEAM_LEAD}/documents/${visaDocument[ALLOCATED.TEAM_LEAD]}/remove`;
            const refused = await on.call("TEAM_LEAD", "POST", path, { reason: "test" });
            assert.deepEqual([refused.status, refused.body], [403, VISA_FORBIDDEN]);
            const removed = await off.call("TEAM_LEAD", "POST", path, { reason: "test" });
            assert.equal(removed.status, 200, "not enforced: the legacy answer (removed)");
        });
    });

    test("document types: TEAM_LEAD limited to registration uploads (upload revoked, upload_registration granted)", async () => {
        await withRevoked([["TEAM_LEAD", "candidate_documents.upload", false], ["TEAM_LEAD", "candidate_documents.upload_registration", true]], async ({ on, off }) => {
            const path = `/api/admin/candidates/${ALLOCATED.TEAM_LEAD}/documents/upload-target`;
            const refused = await on.call("TEAM_LEAD", "POST", path, { ...describedUpload("MEDICAL"), fileSize: 100 });
            assert.deepEqual([refused.status, refused.body], [403, INSUFFICIENT]);
            assert.equal(on.denySources.at(-1), "handler");
            assert.notEqual((await on.call("TEAM_LEAD", "POST", path, { ...describedUpload("PASSPORT"), fileSize: 100 })).status, 403, "a registration type passes");
            assert.notEqual((await off.call("TEAM_LEAD", "POST", path, { ...describedUpload("MEDICAL"), fileSize: 100 })).status, 403, "not enforced");
        });
    });

    test("stage limit: TEAM_LEAD limited to the details stage (stage_all revoked, stage_details granted)", async () => {
        await withRevoked([["TEAM_LEAD", "candidates.stage_all", false], ["TEAM_LEAD", "candidates.stage_details", true]], async ({ on, off }) => {
            const path = (stage) => `/api/admin/candidates/${ALLOCATED.TEAM_LEAD}/stages/${stage}`;
            const refused = await on.call("TEAM_LEAD", "PUT", path("TEST_DETAILS"), {});
            assert.deepEqual([refused.status, refused.body], [403, INSUFFICIENT]);
            assert.equal(on.denySources.at(-1), "handler");
            assert.notEqual((await on.call("TEAM_LEAD", "PUT", path("CANDIDATE_DETAILS"), {})).status, 403, "the details stage passes");
            assert.notEqual((await off.call("TEAM_LEAD", "PUT", path("TEST_DETAILS"), {})).status, 403, "not enforced");
        });
    });

    test("police date: ADMIN without review.police_date", async () => {
        await withRevoked([["ADMIN", "review.police_date", false]], async ({ on, off }) => {
            const path = `/api/admin/review/${REVIEW_ID}/approve`;
            const refused = await on.call("ADMIN", "POST", path, { policeSubmittedDate: "2026-11-01" });
            assert.deepEqual([refused.status, refused.body], [403, POLICE_DATE_ADMIN_ONLY]);
            assert.equal(on.denySources.at(-1), "handler");
            assert.notEqual((await on.call("ADMIN", "POST", path, {})).status, 403, "no date sent: unaffected");
            assert.notEqual((await off.call("ADMIN", "POST", path, { policeSubmittedDate: "2026-11-01" })).status, 403, "not enforced");
        });
    });

    test("police date on replace-verified (the other reviewAction with policeDateAdminOnly): ADMIN without review.police_date", async () => {
        await withRevoked([["ADMIN", "review.police_date", false]], async ({ on, off }) => {
            const path = `/api/admin/review/${REVIEW_ID}/replace-verified`;
            const refused = await on.call("ADMIN", "POST", path, { documentId: REPLACED_DOCUMENT_ID, policeSubmittedDate: "2026-11-01" });
            assert.deepEqual([refused.status, refused.body], [403, POLICE_DATE_ADMIN_ONLY]);
            assert.equal(on.denySources.at(-1), "handler");
            assert.notEqual((await on.call("ADMIN", "POST", path, { documentId: REPLACED_DOCUMENT_ID })).status, 403, "no date sent: unaffected");
            assert.notEqual((await off.call("ADMIN", "POST", path, { documentId: REPLACED_DOCUMENT_ID, policeSubmittedDate: "2026-11-01" })).status, 403, "not enforced");
        });
    });

    test("police date: review actions without policeDateAdminOnly ignore a sent date (ADMIN without review.police_date)", async () => {
        await withRevoked([["ADMIN", "review.police_date", false]], async ({ on }) => {
            for (const [action, body] of [["keep-pending", { reason: "test" }], ["keep-as-version", {}], ["retry", {}], ["remove", { reason: "test" }]]) {
                const response = await on.call("ADMIN", "POST", `/api/admin/review/${REVIEW_ID}/${action}`, { ...body, policeSubmittedDate: "2026-11-01" });
                assert.notEqual(response.status, 403, `${action}: no police-date rule`);
                assert.notEqual(on.denySources.at(-1), "handler", action);
            }
        });
    });

    test("revocations that fail the route requirement itself are refused by the gate (REGISTRATION_DESK without upload_registration, ANALYST without verify_documents)", async () => {
        await withRevoked([["REGISTRATION_DESK", "candidate_documents.upload_registration", false], ["ANALYST", "candidates.verify_documents", false]], async ({ on, off }) => {
            const upload = await on.call("REGISTRATION_DESK", "POST", `/api/admin/candidates/${ALLOCATED.REGISTRATION_DESK}/documents/upload-target`, { ...describedUpload("PASSPORT"), fileSize: 100 });
            assert.deepEqual([upload.status, upload.body], [403, INSUFFICIENT]);
            assert.equal(on.denySources.at(-1), "gate");
            const verify = await on.call("ANALYST", "POST", `/api/admin/candidates/${ALLOCATED.ANALYST}/verification`, { kind: "DOCUMENTS", verified: false });
            assert.deepEqual([verify.status, verify.body], [403, INSUFFICIENT]);
            assert.equal(on.denySources.at(-1), "gate");
            assert.notEqual((await off.call("REGISTRATION_DESK", "POST", `/api/admin/candidates/${ALLOCATED.REGISTRATION_DESK}/documents/upload-target`, { ...describedUpload("PASSPORT"), fileSize: 100 })).status, 403);
            assert.notEqual((await off.call("ANALYST", "POST", `/api/admin/candidates/${ALLOCATED.ANALYST}/verification`, { kind: "DOCUMENTS", verified: false })).status, 403);
        });
    });

    test("no extra queries: a request refused by a stacked rule costs exactly the gate's resolution", async () => {
        await withRevoked([["ADMIN", "candidates.verify_details", false]], async ({ on, enforced }) => {
            const calls = [];
            const original = enforced.resolver.resolve;
            enforced.resolver.resolve = (user) => {
                calls.push(user.role);
                return original(user);
            };
            await on.call("ADMIN", "POST", `/api/admin/candidates/${ALLOCATED.ADMIN}/verification`, { kind: "DETAILS", verified: false });
            for (let i = 0; i < 500 && enforced.shadow.stats().done < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
            assert.deepEqual(calls, ["ADMIN"], "one resolution for the request, shared by the gate, the in-handler rule and the shadow");
        });
    });
});
