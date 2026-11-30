// Document Submission completed by the manual Verify documents only (candidate_verification.documents_verified_at),
// who may verify (ADMIN, OWNER, TEAM_LEAD, an allocated ANALYST; never REGISTRATION_DESK / JOB_HANDLER), the five
// required documents (Medical, SL Normal, SL Verified and Romania police reports, Scan; any status but SUPERSEDED),
// the reset trigger, the candidate payload's readiness and permissions, and the signed Visa Submission upload gate
// (Candidate Details, Additional Details, Document Submission verified) that applies to the signed upload only.
// On a REAL PostgreSQL (PGlite, every migration applied: the reset triggers are real) through the real Prisma
// client and the real admin router; the storage bucket is an in-memory fake. SYNTHETIC data only.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { giveTestPassAndJob, giveVisaUploadPrerequisites } from "./helpers/visaPrerequisites.js";
import { completeAdditionalDetailsData } from "./helpers/completeAdditionalDetails.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { ALL_ROLES } from "../src/middleware/requireRole.js";
import { DOCUMENT_SUBMISSION_REQUIREMENTS, VISA_UPLOAD_PREREQUISITES, updateStage } from "../src/services/candidateService.js";
import { DOCUMENTS_VERIFIER_ROLES, setCandidateVerification } from "../src/services/candidateVerificationService.js";

const user = (role, n) => ({ adminId: `dv-${role.toLowerCase()}`, role, name: `${role} user`, email: `dv.${role.toLowerCase()}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n + 600).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = Object.fromEntries(ALL_ROLES.map((role, n) => [role, user(role, n + 1)]));
const MINE = "DV0000001";     // allocated to the ANALYST
const OTHER = "DV0000002";    // allocated to nobody
const pdf = (tag) => Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from(String(tag)), Buffer.alloc(64, 0x20)]);
const FIVE = DOCUMENT_SUBMISSION_REQUIREMENTS.map((r) => [r.documentType, r.variant]);

function createBucket() {
    const objects = new Map();
    const meta = new Map();
    const signedUploads = [];
    const notFound = () => ({ statusCode: "404", message: "Object not found" });
    const store = (path, buffer, contentType) => { objects.set(path, buffer); meta.set(path, { contentType }); };
    return {
        objects, signedUploads,
        upload: async (path, buffer, { contentType } = {}) => { store(path, buffer, contentType); return { error: null }; },
        remove: async (paths) => { paths.forEach((p) => { objects.delete(p); meta.delete(p); }); return { error: null }; },
        createSignedUploadUrl: async (path) => { signedUploads.push(path); return { data: { signedUrl: `https://storage.example.invalid/upload/${signedUploads.length}`, path }, error: null }; },
        browserPut: (path, buffer, contentType) => store(path, buffer, contentType),
        info: async (path) => (objects.has(path) ? { data: { size: objects.get(path).length, contentType: meta.get(path).contentType }, error: null } : { data: null, error: notFound() }),
        exists: async (path) => ({ data: objects.has(path), error: null }),
        move: async (from, to) => {
            if (!objects.has(from)) return { data: null, error: notFound() };
            store(to, objects.get(from), meta.get(from).contentType);
            objects.delete(from);
            return { data: {}, error: null };
        },
        list: async () => ({ data: [], error: null }),
        download: async (path) => (objects.has(path) ? { data: objects.get(path), error: null } : { data: null, error: notFound() }),
    };
}

let database;
let prisma;
let pg;
let server;
let baseUrl;
let bucket;
let sequence = 0;

before(async () => {
    database = await createTestDatabase();
    ({ prisma, pg } = database);
    for (const u of Object.values(USERS)) await prisma.user.create({ data: u });
    const app = express();
    app.use(express.json());
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({ where: { adminId: req.get("x-test-user") }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
        if (!req.user) return res.status(401).json({ message: "Invalid or Expired Token" });
        return next();
    };
    const bucketProxy = new Proxy({}, { get: (_, property) => (typeof bucket[property] === "function" ? bucket[property].bind(bucket) : bucket[property]) });
    app.use("/api/admin", createAdminRouter({ db: prisma, bucket: bucketProxy, requireAdmin, apiLimiter: noRateLimit }));
    app.use(errorHandler);
    await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin`;
});
after(async () => {
    server?.close();
    await database?.close();
});
beforeEach(async () => {
    await pg.exec(`
        ALTER TABLE "audit_logs" DISABLE TRIGGER USER; TRUNCATE "audit_logs"; ALTER TABLE "audit_logs" ENABLE TRIGGER USER;
        DELETE FROM "rate_limits"; DELETE FROM "job_candidate"; DELETE FROM "job_job_type"; DELETE FROM "job"; DELETE FROM "job_code_counter";
        DELETE FROM "agent_client"; DELETE FROM "client"; DELETE FROM "agent";
        DELETE FROM "documents"; DELETE FROM "candidate_verification"; DELETE FROM "candidate_additional_details"; DELETE FROM "candidate_allocation";
        DELETE FROM "candidate_stages"; DELETE FROM "candidate";
    `);
    bucket = createBucket();
    for (const [passportId, uniqueId] of [[MINE, "8101"], [OTHER, "8102"]]) {
        await prisma.candidate.create({ data: { passportId, uniqueId, firstName: "Nimal", otherName: "Perera" } });
    }
    await prisma.candidateAllocation.create({ data: { passportId: MINE, analystId: USERS.ANALYST.adminId } });
});

async function api(who, method, path, body) {
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { "x-test-user": who.adminId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text && (response.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : null };
}
const ok = (response, status = 200) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
};

async function addDocument(passportId, documentType, variant = null, verificationStatus = "VERIFIED") {
    sequence += 1;
    return prisma.document.create({
        data: {
            documentId: crypto.randomUUID(), passportId, documentType, documentVariant: variant, originalFilename: "f.pdf", storedFilename: `f${sequence}.pdf`,
            storagePath: `clients/${passportId}/${documentType.toLowerCase()}/f${sequence}.pdf`, receivedDate: new Date(), processingStatus: "STORED", verificationStatus,
        },
    });
}
const addFive = async (passportId = MINE, status = "VERIFIED") => { for (const [type, variant] of FIVE) await addDocument(passportId, type, variant, status); };
const verify = (who, passportId = MINE, verified = true) => api(who, "POST", `/candidates/${passportId}/verification`, { kind: "DOCUMENTS", verified });
const verifiedAt = async (passportId = MINE) => (await prisma.candidateVerification.findUnique({ where: { passportId } }))?.documentsVerifiedAt ?? null;
const docStage = (details) => details.stages.find((s) => s.stage === "DOCUMENT_SUBMISSION");

// ---------------------------------------------------------------- the required documents

describe("the five required documents", () => {
    test("the list: Medical, SL Normal, SL Verified, Romania, Scan (in this order); the passport and the police slip are not in it", () => {
        assert.deepEqual(DOCUMENT_SUBMISSION_REQUIREMENTS.map((r) => [r.key, r.label, r.documentType, r.variant]), [
            ["MEDICAL", "Medical", "MEDICAL", null],
            ["SL_NORMAL_POLICE_REPORT", "SL Normal Police Report", "POLICE_REPORT", "SL_NORMAL"],
            ["SL_VERIFIED_POLICE_REPORT", "SL Verified Police Report", "POLICE_REPORT", "SL_VERIFIED"],
            ["ROMANIA_POLICE_REPORT", "Romania Police Report", "POLICE_REPORT", "ROMANIA"],
            ["SCAN", "Scan", "SCAN", null],
        ]);
        assert.ok(!DOCUMENT_SUBMISSION_REQUIREMENTS.some((r) => ["PASSPORT", "POLICE_SLIP"].includes(r.documentType)));
    });

    test("verify is refused (409 DOCUMENTS_MISSING, the missing ones listed) until all five are on record; nothing is written", async () => {
        await addDocument(MINE, "PASSPORT");
        await addDocument(MINE, "POLICE_SLIP");
        await addDocument(MINE, "POLICE_REPORT", null);          // a police report without a variant fills no requirement
        await addDocument(MINE, "MEDICAL", null, "SUPERSEDED");  // a superseded one does not count
        const refused = await verify(USERS.ADMIN);
        assert.deepEqual([refused.status, refused.body.code], [409, "DOCUMENTS_MISSING"]);
        assert.deepEqual(refused.body.missing, DOCUMENT_SUBMISSION_REQUIREMENTS.map(({ key, label }) => ({ key, label })));
        assert.match(refused.body.message, /^Add every required document before verifying the documents: Medical, SL Normal Police Report, SL Verified Police Report, Romania Police Report, Scan\.$/);
        for (const [type, variant] of FIVE.slice(0, 4)) await addDocument(MINE, type, variant, "REVIEW_REQUIRED");
        const oneLeft = await verify(USERS.ADMIN);
        assert.deepEqual([oneLeft.status, oneLeft.body.missing], [409, [{ key: "SCAN", label: "Scan" }]]);
        assert.equal(await prisma.candidateVerification.count(), 0);
        assert.equal(await prisma.auditLog.count({ where: { action: "VERIFY_DOCUMENTS" } }), 0);
    });

    test("any status counts (REVIEW_REQUIRED, VERIFIED): VERIFIED is not required; no passport and no police slip needed", async () => {
        await addFive(MINE, "REVIEW_REQUIRED");
        const done = ok(await verify(USERS.ADMIN));
        assert.equal(docStage(done).completed, true);
        assert.ok(await verifiedAt());
        const [entry] = await prisma.auditLog.findMany({ where: { action: "VERIFY_DOCUMENTS" } });
        assert.deepEqual([entry.adminId, entry.passportId, entry.previousStatus, entry.newStatus], [USERS.ADMIN.adminId, MINE, "NOT_VERIFIED", "VERIFIED"]);
    });
});

// ---------------------------------------------------------------- completion

describe("Document Submission completes by verification only", () => {
    test("uploading every document through the real upload flow does not complete the stage; Verify documents does; the list agrees", async () => {
        for (const [index, [type, variant]] of FIVE.entries()) {
            const described = { type, ...(variant ? { variant } : {}), mimeType: "application/pdf", fileName: "f.pdf" };
            if (type === "SCAN") await giveTestPassAndJob(prisma, MINE, USERS.ADMIN.adminId); // a Scan needs a Job
            const buffer = pdf(`up-${index}`);
            const target = ok(await api(USERS.ANALYST, "POST", `/candidates/${MINE}/documents/upload-target`, { ...described, fileSize: buffer.length }));
            bucket.browserPut(bucket.signedUploads.at(-1), buffer, "application/pdf");
            ok(await api(USERS.ANALYST, "POST", `/candidates/${MINE}/documents/finalize`, { ...described, uploadId: target.uploadId }));
        }
        let details = ok(await api(USERS.ANALYST, "GET", `/candidates/${MINE}`));
        assert.deepEqual([docStage(details).completed, docStage(details).missing, docStage(details).completion], [false, [], "VERIFICATION"]);
        assert.deepEqual(details.documentSubmission, { ready: true, completed: false, missing: [], verifiedAt: null, verifiedBy: null });
        assert.equal(await prisma.candidateVerification.count(), 0, "no upload verifies anything");
        const listStage = async () => ok(await api(USERS.ADMIN, "GET", "/candidates")).items.find((i) => i.passportId === MINE).stages.find((s) => s.stage === "DOCUMENT_SUBMISSION").completed;
        assert.equal(await listStage(), false);

        details = ok(await verify(USERS.ANALYST));
        assert.equal(docStage(details).completed, true);
        assert.equal(details.documentSubmission.completed, true);
        assert.equal(details.documentSubmission.verifiedBy, USERS.ANALYST.name);
        assert.equal(details.permissions.verifyDocuments, true);
        assert.equal(await listStage(), true);
    });

    test("the current-stage filter reads the same rule: all five documents but not verified is still at Document submission", async () => {
        const throughCandidateDetails = async (passportId) => {
            for (const stage of ["TEST_DETAILS", "JOB_DETAILS"]) await prisma.candidateStage.create({ data: { passportId, stage, completed: true, completedAt: new Date() } });
            await giveVisaUploadPrerequisites(prisma, passportId, USERS.ADMIN.adminId);   // Candidate details complete (and verified, undone below)
            await prisma.candidateVerification.update({ where: { passportId }, data: { documentsVerifiedAt: null, documentsVerifiedById: null } });
            await addFive(passportId);
        };
        await throughCandidateDetails(MINE);
        await throughCandidateDetails(OTHER);
        ok(await verify(USERS.ADMIN, OTHER));
        const atStage = async (stage) => ok(await api(USERS.ADMIN, "GET", `/candidates?stage=${stage}`)).items.map((i) => i.passportId);
        assert.deepEqual(await atStage("DOCUMENT_SUBMISSION"), [MINE]);
        assert.deepEqual(await atStage("VISA_SUBMISSION"), [OTHER]);
    });

    test("the stage can't be completed (or reopened) on the stage form: 409 AUTOMATIC_STAGE; notes still save", async () => {
        await addFive();
        for (const completed of [true, false]) {
            const refused = await api(USERS.ADMIN, "PUT", `/candidates/${MINE}/stages/DOCUMENT_SUBMISSION`, { completed });
            assert.deepEqual([refused.status, refused.body.code], [409, "AUTOMATIC_STAGE"]);
            assert.match(refused.body.message, /verifying the documents/);
        }
        assert.equal(docStage(ok(await api(USERS.ADMIN, "PUT", `/candidates/${MINE}/stages/DOCUMENT_SUBMISSION`, { notes: "Checked" }))).notes, "Checked");
        assert.equal(await prisma.candidateStage.count({ where: { stage: "DOCUMENT_SUBMISSION", completed: true } }), 0);
    });

    test("a change of a required document clears the verification (database trigger): the stage reopens; another type does not", async () => {
        await addFive();
        ok(await verify(USERS.TEAM_LEAD));
        await addDocument(MINE, "NIC");
        await addDocument(MINE, "POLICE_SLIP");
        assert.ok(await verifiedAt(), "other types never clear it");
        await addDocument(MINE, "POLICE_REPORT", "SL_NORMAL", "REVIEW_REQUIRED");
        assert.equal(await verifiedAt(), null, "a new SL Normal police report cleared it");
        assert.equal(docStage(ok(await api(USERS.ADMIN, "GET", `/candidates/${MINE}`))).completed, false);
        ok(await verify(USERS.ADMIN));
        // The trigger (unchanged) also covers the passport, which is not one of the five: a passport change clears it too.
        await addDocument(MINE, "PASSPORT");
        assert.equal(await verifiedAt(), null);
    });

    test("removing the verification takes the same permission and reopens the stage; audited", async () => {
        await addFive();
        ok(await verify(USERS.ADMIN));
        assert.equal((await verify(USERS.REGISTRATION_DESK, MINE, false)).status, 403);
        assert.equal((await verify(USERS.JOB_HANDLER, MINE, false)).status, 403);
        assert.ok(await verifiedAt());
        const removed = ok(await verify(USERS.ANALYST, MINE, false));
        assert.equal(docStage(removed).completed, false);
        assert.equal(await verifiedAt(), null);
        assert.deepEqual((await prisma.auditLog.findMany({ where: { action: "UNVERIFY_DOCUMENTS" } })).map((a) => [a.adminId, a.previousStatus, a.newStatus]), [[USERS.ANALYST.adminId, "VERIFIED", "NOT_VERIFIED"]]);
    });
});

// ---------------------------------------------------------------- who may verify

describe("who may verify documents", () => {
    test("the roles: ADMIN, OWNER (through hasRole), TEAM_LEAD and ANALYST; nobody else", () => {
        assert.deepEqual(DOCUMENTS_VERIFIER_ROLES, ["ADMIN", "TEAM_LEAD", "ANALYST"]);
    });

    test("OWNER, ADMIN, TEAM_LEAD verify any candidate; an ANALYST only an allocated one (404 otherwise); REGISTRATION_DESK and JOB_HANDLER 403", async () => {
        await addFive(MINE);
        await addFive(OTHER);
        for (const who of [USERS.OWNER, USERS.ADMIN, USERS.TEAM_LEAD]) {
            ok(await verify(who, OTHER));
            ok(await verify(who, OTHER, false));
        }
        for (const who of [USERS.REGISTRATION_DESK, USERS.JOB_HANDLER]) {
            assert.deepEqual([(await verify(who)).status, (await verify(who)).body], [403, { message: "Insufficient permissions" }], who.role);
        }
        const notMine = await verify(USERS.ANALYST, OTHER);
        assert.deepEqual([notMine.status, notMine.body.code], [404, "NOT_FOUND"]);
        assert.equal(await verifiedAt(OTHER), null);
        ok(await verify(USERS.ANALYST, MINE));
        assert.equal((await prisma.candidateVerification.findUnique({ where: { passportId: MINE } })).documentsVerifiedById, USERS.ANALYST.adminId);
    });

    test("Verify details stays ADMIN / OWNER only (TEAM_LEAD and ANALYST 403)", async () => {
        for (const who of [USERS.TEAM_LEAD, USERS.ANALYST]) {
            assert.equal((await api(who, "POST", `/candidates/${MINE}/verification`, { kind: "DETAILS", verified: true })).status, 403, who.role);
        }
    });

    test("the service checks again: a role or scope the route would refuse is refused there too", async () => {
        await addFive(OTHER);
        await assert.rejects(setCandidateVerification({ db: prisma, actor: USERS.REGISTRATION_DESK, passportId: OTHER, kind: "DOCUMENTS", verified: true }), { status: 403, code: "VERIFICATION_FORBIDDEN" });
        await assert.rejects(setCandidateVerification({ db: prisma, actor: USERS.JOB_HANDLER, passportId: OTHER, kind: "DOCUMENTS", verified: true }), { status: 403 });
        await assert.rejects(setCandidateVerification({ db: prisma, actor: USERS.ANALYST, passportId: OTHER, kind: "DOCUMENTS", verified: true }), { status: 404, code: "NOT_FOUND" });
        await assert.rejects(setCandidateVerification({ db: prisma, actor: USERS.TEAM_LEAD, passportId: OTHER, kind: "DETAILS", verified: true }), { status: 403 });
        await assert.rejects(setCandidateVerification({ db: prisma, actor: { adminId: USERS.ADMIN.adminId }, passportId: OTHER, kind: "DOCUMENTS", verified: true }), { status: 403 }, "no role: refused");
        assert.equal(await prisma.candidateVerification.count(), 0);
    });

    test("the candidate payload says what the user may do and what is missing (REGISTRATION_DESK gets the registration view only)", async () => {
        await addDocument(MINE, "MEDICAL");
        const expected = {
            ADMIN: { verifyDocuments: true, verifyDetails: true, visaSubmission: true },
            OWNER: { verifyDocuments: true, verifyDetails: true, visaSubmission: true },
            TEAM_LEAD: { verifyDocuments: true, verifyDetails: false, visaSubmission: true },
            ANALYST: { verifyDocuments: true, verifyDetails: false, visaSubmission: false },
            JOB_HANDLER: { verifyDocuments: false, verifyDetails: false, visaSubmission: false },
        };
        for (const [role, permissions] of Object.entries(expected)) {
            const details = ok(await api(USERS[role], "GET", `/candidates/${MINE}`));
            assert.deepEqual(details.permissions, permissions, role);
            assert.deepEqual(details.documentSubmission.missing.map((m) => m.key), ["SL_NORMAL_POLICE_REPORT", "SL_VERIFIED_POLICE_REPORT", "ROMANIA_POLICE_REPORT", "SCAN"], role);
            assert.equal(details.documentSubmission.ready, false);
            assert.deepEqual(details.requiredDocuments.map((r) => [r.key, r.included]), [["MEDICAL", true], ["SL_NORMAL_POLICE_REPORT", false], ["SL_VERIFIED_POLICE_REPORT", false], ["ROMANIA_POLICE_REPORT", false], ["SCAN", false]]);
        }
        const desk = ok(await api(USERS.REGISTRATION_DESK, "GET", `/candidates/${MINE}`));
        for (const field of ["permissions", "documentSubmission", "visaSubmissionUpload"]) assert.equal(desk[field], undefined, field);
    });
});

// ---------------------------------------------------------------- the signed upload gate

describe("the signed Visa Submission upload gate", () => {
    const target = (who = USERS.ADMIN, passportId = MINE) => api(who, "POST", `/candidates/${passportId}/documents/upload-target`, { type: "VISA_SUBMISSION", mimeType: "application/pdf", fileSize: 1000 });
    const finalize = (uploadId, who = USERS.ADMIN) => api(who, "POST", `/candidates/${MINE}/documents/finalize`, { type: "VISA_SUBMISSION", mimeType: "application/pdf", uploadId });
    const keys = (body) => body.missing.map((m) => m.key);

    test("nothing in place: 409 VISA_PREREQUISITES_MISSING naming all three, no URL issued", async () => {
        const refused = await target();
        assert.deepEqual([refused.status, refused.body.code, keys(refused.body)], [409, "VISA_PREREQUISITES_MISSING", ["CANDIDATE_DETAILS", "ADDITIONAL_DETAILS", "DOCUMENT_SUBMISSION"]]);
        assert.deepEqual(refused.body.missing, VISA_UPLOAD_PREREQUISITES.map(({ key, label, message }) => ({ key, label, message })));
        assert.equal(refused.body.message, "The signed Visa Submission can't be uploaded yet: Candidate Details are not complete; Additional Details are not complete; Document Submission is not verified.");
        assert.equal(bucket.signedUploads.length, 0);
        const details = ok(await api(USERS.ADMIN, "GET", `/candidates/${MINE}`));
        assert.deepEqual([details.visaSubmissionUpload.ready, details.visaSubmissionUpload.missing.map((m) => m.key)], [false, ["CANDIDATE_DETAILS", "ADDITIONAL_DETAILS", "DOCUMENT_SUBMISSION"]]);
    });

    test("each prerequisite on its own is reported when it is the only one missing", async () => {
        await giveVisaUploadPrerequisites(prisma, MINE, USERS.ADMIN.adminId);
        ok(await target());
        // Candidate Details: a required detail missing.
        await prisma.candidate.update({ where: { passportId: MINE }, data: { jobExperience: null } });
        await prisma.candidateVerification.update({ where: { passportId: MINE }, data: { documentsVerifiedAt: new Date(), documentsVerifiedById: USERS.ADMIN.adminId } });
        assert.deepEqual(keys((await target()).body), ["CANDIDATE_DETAILS"]);
        await prisma.candidate.update({ where: { passportId: MINE }, data: { jobExperience: "5 years" } });
        // Additional Details: one applicable field blank (the existing completion rule).
        await prisma.candidateAdditionalDetails.update({ where: { passportId: MINE }, data: { shoeSize: null } });
        await prisma.candidateVerification.update({ where: { passportId: MINE }, data: { documentsVerifiedAt: new Date(), documentsVerifiedById: USERS.ADMIN.adminId } });
        assert.deepEqual(keys((await target()).body), ["ADDITIONAL_DETAILS"]);
        await prisma.candidateAdditionalDetails.update({ where: { passportId: MINE }, data: completeAdditionalDetailsData() });
        // Document Submission not verified.
        await prisma.candidateVerification.update({ where: { passportId: MINE }, data: { documentsVerifiedAt: null, documentsVerifiedById: null } });
        assert.deepEqual(keys((await target()).body), ["DOCUMENT_SUBMISSION"]);
        await prisma.candidateVerification.update({ where: { passportId: MINE }, data: { documentsVerifiedAt: new Date(), documentsVerifiedById: USERS.ADMIN.adminId } });
        assert.equal(ok(await api(USERS.ADMIN, "GET", `/candidates/${MINE}`)).visaSubmissionUpload.ready, true);
        ok(await target());
    });

    test("finalize is gated too: a prerequisite lost after the URL was issued discards the staged file", async () => {
        await giveVisaUploadPrerequisites(prisma, MINE, USERS.ADMIN.adminId);
        const issued = ok(await target());
        bucket.browserPut(bucket.signedUploads.at(-1), pdf("signed"), "application/pdf");
        await prisma.candidateVerification.update({ where: { passportId: MINE }, data: { documentsVerifiedAt: null, documentsVerifiedById: null } });
        const refused = await finalize(issued.uploadId);
        assert.deepEqual([refused.status, refused.body.code, keys(refused.body)], [409, "VISA_PREREQUISITES_MISSING", ["DOCUMENT_SUBMISSION"]]);
        assert.equal(bucket.objects.size, 0, "the staged upload is removed");
        assert.equal(await prisma.document.count({ where: { documentType: "VISA_SUBMISSION" } }), 0);
    });

    test("with every prerequisite the upload works; the visa rules (test PASS, active Job) still decide the stage, unchanged", async () => {
        await giveVisaUploadPrerequisites(prisma, MINE, USERS.ADMIN.adminId);
        const issued = ok(await target(USERS.TEAM_LEAD));
        bucket.browserPut(bucket.signedUploads.at(-1), pdf("signed-1"), "application/pdf");
        const stored = ok(await finalize(issued.uploadId, USERS.TEAM_LEAD));
        assert.deepEqual([stored.stageCompletion.completed, stored.stageCompletion.code], [false, "VISA_NEEDS_TEST_PASS"]);
        await giveTestPassAndJob(prisma, MINE, USERS.ADMIN.adminId);
        const again = ok(await target());
        bucket.browserPut(bucket.signedUploads.at(-1), pdf("signed-2"), "application/pdf");
        assert.equal(ok(await finalize(again.uploadId)).stageCompletion.completed, true);
    });

    test("other document types are not gated; the role rule is checked first (ANALYST 403 VISA_SUBMISSION_FORBIDDEN, not 409)", async () => {
        ok(await api(USERS.ANALYST, "POST", `/candidates/${MINE}/documents/upload-target`, { type: "MEDICAL", mimeType: "application/pdf", fileSize: 1000 }));
        const analyst = await target(USERS.ANALYST);
        assert.deepEqual([analyst.status, analyst.body.code], [403, "VISA_SUBMISSION_FORBIDDEN"]);
    });

    test("NOT gated: the merged download (manifest, files, audit) and the manual / sheet-import completion of the stage", async () => {
        await addDocument(MINE, "PASSPORT");
        const manifest = ok(await api(USERS.ADMIN, "GET", `/candidates/${MINE}/visa-submission/manifest`));
        assert.equal(manifest.slots[0].status, "VERIFIED");
        ok(await api(USERS.ADMIN, "POST", `/candidates/${MINE}/visa-submission/merged-download`, { includedSlots: ["PASSPORT"] }), 201);
        // The stage completion the sheet import's "Submit" relies on (requireVisaPrerequisites: PASS and a Job only).
        await giveTestPassAndJob(prisma, OTHER, USERS.ADMIN.adminId);
        const done = await updateStage({ db: prisma, passportId: OTHER, stage: "VISA_SUBMISSION", values: { completed: true }, actor: USERS.ADMIN });
        assert.equal(done.stages.find((s) => s.stage === "VISA_SUBMISSION").completed, true);
        assert.equal(done.visaSubmissionUpload.ready, false, "the signed upload's prerequisites do not hold, and were not needed");
    });
});

// ---------------------------------------------------------------- grandfathered data

describe("existing data is not changed", () => {
    test("a candidate whose stage used to be complete from the documents alone now shows not complete; no row is written by reading", async () => {
        await addFive(MINE);
        await prisma.candidateStage.create({ data: { passportId: MINE, stage: "VISA_SUBMISSION", completed: true, completedAt: new Date() } });
        const before = await pg.query(`SELECT count(*)::int AS n FROM candidate_verification`);
        const details = ok(await api(USERS.ADMIN, "GET", `/candidates/${MINE}`));
        assert.equal(docStage(details).completed, false);
        assert.equal(details.stages.find((s) => s.stage === "VISA_SUBMISSION").completed, true, "a completed Visa submission stays completed");
        assert.deepEqual((await pg.query(`SELECT count(*)::int AS n FROM candidate_verification`)).rows, before.rows);
    });
});
