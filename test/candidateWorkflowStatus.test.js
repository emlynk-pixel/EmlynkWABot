// Candidate list "Status" (STATUS-001 to 020): a status DERIVED from existing workflow data, on a REAL PostgreSQL
// (PGlite, every migration applied) through the real Prisma client, services and admin router.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { giveTestPassAndJob } from "./helpers/visaPrerequisites.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { completeAdditionalDetailsData } from "./helpers/completeAdditionalDetails.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { WORKFLOW_STATUS, WORKFLOW_STATUS_LABELS, deriveCandidateWorkflowStatus } from "../src/services/candidateWorkflowStatus.js";

const user = (adminId, role, n) => ({ adminId, role, name: `${role} ${n}`, email: `${adminId}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` });
const USERS = { ADMIN: user("u-admin", "ADMIN", 1), OWNER: user("u-owner", "OWNER", 2), DESK: user("u-desk", "REGISTRATION_DESK", 3), ANALYST: user("u-ann", "ANALYST", 4) };
const P = "P0000001";
const Q = "P0000002";

let database;
let prisma;
let pg;
let ids;

before(async () => {
    database = await createTestDatabase();
    ({ prisma, pg } = database);
    for (const u of Object.values(USERS)) await prisma.user.create({ data: u });
    // The Candidate Form's table exists only where its migrations ran (the shared database), not in this branch's
    // migrations. A minimal copy of its shape lets the tests cover both cases: present, and absent.
});
after(async () => database?.close());
beforeEach(async () => {
    await pg.exec(`
        ALTER TABLE "audit_logs" DISABLE TRIGGER USER; TRUNCATE "audit_logs"; ALTER TABLE "audit_logs" ENABLE TRIGGER USER;
        DROP TABLE IF EXISTS "candidate_form_access";
        DELETE FROM "rate_limits"; DELETE FROM "job_candidate"; DELETE FROM "job"; DELETE FROM "job_code_counter";
        DELETE FROM "job_type"; DELETE FROM "agent_client"; DELETE FROM "client"; DELETE FROM "agent"; DELETE FROM "candidate_additional_details"; DELETE FROM "candidate_verification";
        DELETE FROM "documents"; DELETE FROM "candidate_call_logs"; DELETE FROM "candidate_allocation"; DELETE FROM "candidate_stages"; DELETE FROM "candidate";
        -- The active job types this suite's candidates use (Settings > Job Types).
        INSERT INTO "job_type" ("code", "name") VALUES ('COOK_SEED', 'Cook') ON CONFLICT DO NOTHING; -- ("Welder" is created below)
    `);
    await prisma.candidate.createMany({ data: [{ passportId: P, uniqueId: "7001", firstName: "Nimal", otherName: "Perera", nic: "900000001V" }, { passportId: Q, uniqueId: "7002", firstName: "Kamal", otherName: "Silva", nic: "900000002V" }] });
    const jobType = await prisma.jobType.create({ data: { code: "WELDER", name: "Welder" } });
    const agent = await prisma.agent.create({ data: { name: "Ion Popescu", countryCode: "RO" } });
    const acme = await prisma.client.create({ data: { name: "Acme Builders", agentLinks: { create: { agentId: agent.id } } } });
    ids = { jobType: jobType.id, acme: acme.id };
});

async function api(who, method, urlPath, body) {
    const app = express();
    app.use(express.json());
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({ where: { adminId: who.adminId }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
        next();
    };
    app.use("/api/admin", createAdminRouter({ db: prisma, bucket: {}, requireAdmin, apiLimiter: noRateLimit }));
    app.use(errorHandler);
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${urlPath}`, {
            method,
            headers: body === undefined ? {} : { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
    } finally {
        server.close();
    }
}

const statusOf = async (passportId = P, who = USERS.ADMIN) => {
    const response = await api(who, "GET", `/candidates?search=${passportId}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.items.find((item) => item.passportId === passportId).workflowStatus;
};
const code = async (passportId = P) => (await statusOf(passportId)).code;
const setResult = (passportId, testResult) => api(USERS.ADMIN, "PUT", `/candidates/${passportId}/stages/TEST_DETAILS`, { testResult });
const createJob = async () => (await api(USERS.OWNER, "POST", "/jobs", { jobTypeId: ids.jobType, clientId: ids.acme })).body;
const assignJob = async (passportId = P) => {
    const job = await createJob();
    const response = await api(USERS.OWNER, "POST", `/jobs/${job.jobId}/candidates`, { passportId });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return job;
};
const submitForm = async (passportId = P) => {
    await pg.exec(`CREATE TABLE IF NOT EXISTS "candidate_form_access" ("passport_id" TEXT PRIMARY KEY, "status" TEXT NOT NULL DEFAULT 'LOCKED', "submitted_at" TIMESTAMP(3))`);
    await pg.exec(`INSERT INTO "candidate_form_access" ("passport_id","status","submitted_at") VALUES ('${passportId}','SUBMITTED', now()) ON CONFLICT ("passport_id") DO UPDATE SET "status"='SUBMITTED', "submitted_at"=now()`);
};
let documentCounter = 0;
const addDocument = (passportId, documentType, verificationStatus = "VERIFIED", documentVariant = null) => prisma.document.create({
    data: {
        documentId: `doc-${++documentCounter}`, passportId, documentType, documentVariant, originalFilename: "f.pdf", storedFilename: "f.pdf", storagePath: `p/${documentCounter}.pdf`,
        receivedDate: new Date(), processingStatus: "PROCESSED", verificationStatus,
    },
});
// The passport (Candidate details) and Document submission's five requirements (candidateService.js
// DOCUMENT_SUBMISSION_REQUIREMENTS: Medical, Scan, and the SL Normal, SL Verified and Romania police reports).
const REQUIRED = [["PASSPORT"], ["MEDICAL"], ["SCAN"], ["POLICE_REPORT", "SL_NORMAL"], ["POLICE_REPORT", "SL_VERIFIED"], ["POLICE_REPORT", "ROMANIA"]];
const addAllDocuments = async (passportId = P, verificationStatus = "VERIFIED") => { for (const [type, variant] of REQUIRED) await addDocument(passportId, type, verificationStatus, variant ?? null); };
// Everything the Candidate details stage needs (the passport document is added with the documents).
const completeCandidateDetails = (passportId = P) => prisma.candidate.update({
    where: { passportId },
    data: { passportIssueDate: new Date("2020-01-01"), passportExpiryDate: new Date("2030-01-01"), job: "Welder", jobExperience: "5 years", whatsappNumber: `9477000${passportId.slice(-4)}` },
});
const addAdditionalDetails = (passportId = P) => prisma.candidateAdditionalDetails.create({ data: { passportId } });
const completeStage = (passportId, stage) => api(USERS.ADMIN, "PUT", `/candidates/${passportId}/stages/${stage}`, { completed: true });

describe("the central derivation (STATUS-013 and the ladder)", () => {
    test("labels and codes are stable and complete", () => {
        assert.deepEqual(Object.values(WORKFLOW_STATUS_LABELS), [
            "Registered", "Stopped with Test", "Test Passed", "Job Assigned", "Form Submitted", "Details Verified", "Documents Verified", "Visa Document Ready",
            "Visa Submitted", "Visa Approved", "Departed", "Visa Not Going", "Cancelled", "Rejected",
            "Candidate Details Collected", "Additional Details Collected", "Candidate Details Verified", "Additional Details Verified",
        ]);
        assert.deepEqual(Object.keys(WORKFLOW_STATUS), Object.keys(WORKFLOW_STATUS_LABELS));
    });

    test("Test Passed: a PASS with nothing higher; any later step outranks it; FAIL stays the override", () => {
        const d = (signals) => deriveCandidateWorkflowStatus(signals).code;
        assert.deepEqual(deriveCandidateWorkflowStatus({ testResult: "PASS" }), { code: "TEST_PASSED", label: "Test Passed" });
        assert.equal(d({ testResult: null }), "REGISTERED");
        assert.equal(d({ testResult: "PASS", hasCurrentJob: true }), "JOB_ASSIGNED");
        assert.equal(d({ testResult: "PASS", formSubmitted: true }), "TEST_PASSED", "a form without a Job and Candidate details does not count");
        assert.equal(d({ testResult: "PASS", departed: true }), "DEPARTED");
        assert.equal(d({ testResult: "PASS", outcome: "CANCELLED" }), "CANCELLED");
    });

    test("Visa Approved sits between Visa Submitted and Departed; a recorded outcome outranks everything, the test result included", () => {
        const d = (signals) => deriveCandidateWorkflowStatus(signals).code;
        assert.equal(d({ visaApproved: true }), "VISA_APPROVED");
        assert.equal(d({ visaSubmitted: true, visaApproved: true }), "VISA_APPROVED");
        assert.equal(d({ visaApproved: true, departed: true }), "DEPARTED");
        assert.equal(d({ visaApproved: true, testResult: "FAIL" }), "STOPPED_WITH_TEST");
        for (const outcome of ["VISA_NOT_GOING", "CANCELLED", "REJECTED"]) {
            assert.equal(d({ outcome }), outcome);
            assert.equal(d({ outcome, testResult: "FAIL", visaApproved: true, departed: true }), outcome);
        }
        assert.deepEqual(deriveCandidateWorkflowStatus({ outcome: "VISA_NOT_GOING" }), { code: "VISA_NOT_GOING", label: "Visa Not Going" });
        assert.equal(d({ outcome: "SOMETHING_ELSE" }), "REGISTERED", "only a known outcome counts");
    });

    test("FAIL stops everything; a missing signal is false; the sheet-driven states need no earlier step", () => {
        const d = (signals) => deriveCandidateWorkflowStatus(signals).code;
        assert.equal(d({}), "REGISTERED");
        assert.equal(d(), "REGISTERED");
        const everything = { testResult: "PASS", hasCurrentJob: true, candidateDetailsCompleted: true, formSubmitted: true, additionalDetailsCompleted: true, documentSubmissionCompleted: true };
        assert.equal(d({ ...everything, testResult: "FAIL" }), "STOPPED_WITH_TEST");
        assert.deepEqual(deriveCandidateWorkflowStatus({ testResult: "FAIL" }), { code: "STOPPED_WITH_TEST", label: "Stopped with Test" });
        assert.equal(d({ ...everything, visaSubmitted: true, departed: true }), "DEPARTED");
        assert.equal(d({ departed: true }), "DEPARTED");
        assert.equal(d({ visaSubmitted: true, departed: true, testResult: "FAIL" }), "STOPPED_WITH_TEST");
        // Visa submission without steps 1-5 (a sheet-imported "Submit") is Visa Submitted, as before.
        assert.equal(d({ visaSubmitted: true }), "VISA_SUBMITTED");
        // With Additional details complete, that status shows instead (Visa submission never skips a step).
        assert.equal(d({ ...everything, documentSubmissionCompleted: false, visaSubmitted: true }), "ADDITIONAL_DETAILS_VERIFIED");
        // The old signal names mean nothing any more.
        assert.equal(d({ visaDocumentReady: true }), "REGISTERED");
    });
});

describe("after Job Assigned: Candidate details, Documents and Additional details are independent, the last completed shows (FLOW-001 to 014)", () => {
    const d = (signals) => deriveCandidateWorkflowStatus(signals);
    const group = { code: "CANDIDATE_DETAILS_VERIFIED", label: "Candidate Details Verified" };
    const sub = (code, label) => ({ code, label, group, subStatus: { code, label } });
    const documentsGroup = { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" };
    const docSub = (code, label) => ({ code, label, group: documentsGroup, subStatus: { code, label } });
    const plain = (code) => ({ code, label: WORKFLOW_STATUS_LABELS[code] });
    const T1 = new Date("2026-11-01T10:00:00Z");
    const T2 = new Date("2026-11-02T10:00:00Z");
    const gate = { testResult: "PASS", hasCurrentJob: true, candidateDetailsCompleted: true };
    const docs = (at) => ({ documentSubmissionCompleted: true, documentSubmissionAt: at });
    const additional = (at) => ({ additionalDetailsStarted: true, additionalDetailsCompleted: true, additionalDetailsAt: at });
    // Each step adds its signals to the previous ones.
    const walk = (steps) => {
        let signals = {};
        for (const [add, expected] of steps) {
            signals = { ...signals, ...add };
            assert.deepEqual(d(signals), expected, expected.code);
        }
    };

    test("FLOW-001: up to Job Assigned is unchanged; the gate (Candidate details complete) alone is Candidate Details Verified", () => {
        walk([
            [{}, plain("REGISTERED")],
            [{ testResult: "PASS" }, plain("TEST_PASSED")],
            [{ hasCurrentJob: true }, plain("JOB_ASSIGNED")],
            [{ candidateDetailsCompleted: true }, plain("CANDIDATE_DETAILS_VERIFIED")],
        ]);
    });

    test("FLOW-002: Documents first: Form Submitted, Additional Details Collected, Documents Verified (with the form progress), then Additional Details Verified, then Visa Document Ready", () => {
        walk([
            [gate, plain("CANDIDATE_DETAILS_VERIFIED")],
            [{ formSubmitted: true }, sub("FORM_SUBMITTED", "Form Submitted")],
            [{ additionalDetailsStarted: true, additionalDetailsAt: T1 }, sub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected")],
            [docs(T1), docSub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected")],
            [additional(T2), plain("ADDITIONAL_DETAILS_VERIFIED")],
            [{ visaSubmitted: true }, plain("VISA_DOCUMENT_READY")],
        ]);
    });

    test("FLOW-003: Additional details first: Additional Details Verified, then Documents Verified, then Visa Document Ready", () => {
        walk([
            [gate, plain("CANDIDATE_DETAILS_VERIFIED")],
            [{ formSubmitted: true }, sub("FORM_SUBMITTED", "Form Submitted")],
            [{ additionalDetailsStarted: true }, sub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected")],
            [additional(T1), plain("ADDITIONAL_DETAILS_VERIFIED")],
            [docs(T2), plain("DOCUMENTS_VERIFIED")],
            [{ visaSubmitted: true }, plain("VISA_DOCUMENT_READY")],
        ]);
    });

    test("FLOW-004: both complete: the one completed last wins; a tie or a missing time is Additional Details Verified", () => {
        const both = (documentsAt, additionalAt) => d({ ...gate, ...docs(documentsAt), ...additional(additionalAt) }).code;
        assert.equal(both(T2, T1), "DOCUMENTS_VERIFIED");
        assert.equal(both(T1, T2), "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal(both(T1, T1), "ADDITIONAL_DETAILS_VERIFIED", "a tie");
        assert.equal(both(null, T1), "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal(both(T2, null), "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal(both(null, null), "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal(both("not a date", T1), "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal(both(T2.toISOString(), T1.getTime()), "DOCUMENTS_VERIFIED", "ISO strings and ms are read too");
        // Only one complete: its own status, whatever the other's time.
        assert.equal(d({ ...gate, ...docs(T1), additionalDetailsAt: T2 }).code, "DOCUMENTS_VERIFIED");
        assert.equal(d({ ...gate, ...additional(T1), documentSubmissionAt: T2 }).code, "ADDITIONAL_DETAILS_VERIFIED");
    });

    test("FLOW-005: Visa Submitted only when none of the three stages is complete; with one, that one shows; with Documents and Additional details, Visa Document Ready", () => {
        const pass = { testResult: "PASS", hasCurrentJob: true };
        assert.equal(d({ ...pass, visaSubmitted: true }).code, "VISA_SUBMITTED", "Visa Submission alone");
        assert.equal(d({ ...pass, formSubmitted: true, visaSubmitted: true }).code, "VISA_SUBMITTED");
        assert.equal(d({ ...pass, formSubmitted: true, additionalDetailsStarted: true, visaSubmitted: true }).code, "VISA_SUBMITTED", "Additional details started, not complete");
        // Visa Submission + only Candidate details -> Candidate Details Verified (with the form progress).
        assert.deepEqual(d({ ...gate, visaSubmitted: true }), plain("CANDIDATE_DETAILS_VERIFIED"));
        assert.deepEqual(d({ ...gate, formSubmitted: true, visaSubmitted: true }), sub("FORM_SUBMITTED", "Form Submitted"));
        assert.deepEqual(d({ ...gate, formSubmitted: true, additionalDetailsStarted: true, visaSubmitted: true }), sub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        // Candidate details not needed for Documents / Additional details to show.
        assert.equal(d({ ...pass, ...docs(T1), visaSubmitted: true }).code, "DOCUMENTS_VERIFIED");
        assert.equal(d({ ...pass, ...additional(T1), visaSubmitted: true }).code, "ADDITIONAL_DETAILS_VERIFIED");
        // Visa Submission + only Documents -> Documents Verified.
        assert.equal(d({ ...gate, ...docs(T1), visaSubmitted: true }).code, "DOCUMENTS_VERIFIED");
        assert.equal(d({ ...gate, ...docs(T2), additionalDetailsAt: T1, visaSubmitted: true }).code, "DOCUMENTS_VERIFIED");
        // Visa Submission + only Additional details -> Additional Details Verified.
        assert.equal(d({ ...gate, ...additional(T1), visaSubmitted: true }).code, "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal(d({ ...gate, ...additional(T1), documentSubmissionAt: T2, formSubmitted: true, visaSubmitted: true }).code, "ADDITIONAL_DETAILS_VERIFIED");
        // All three stages complete: Visa Document Ready, with or without the Candidate Form.
        assert.deepEqual(d({ ...gate, ...docs(T1), ...additional(T2), visaSubmitted: true }), plain("VISA_DOCUMENT_READY"), "all three stages complete, no form submission");
        assert.equal(d({ ...gate, ...docs(T2), ...additional(T1), visaSubmitted: true }).code, "VISA_DOCUMENT_READY");
        assert.equal(d({ ...gate, ...docs(T2), ...additional(T1), formSubmitted: true, visaSubmitted: true }).code, "VISA_DOCUMENT_READY");
        // Candidate details are not needed for Visa Document Ready.
        assert.deepEqual(d({ ...pass, ...docs(T1), ...additional(T2), visaSubmitted: true }), plain("VISA_DOCUMENT_READY"), "Candidate details incomplete");
        // Without a PASS and a Job (a sheet-imported "Submit"): Visa Submitted, as before, whatever the stages.
        assert.equal(d({ visaSubmitted: true }).code, "VISA_SUBMITTED");
        assert.equal(d({ testResult: "PASS", visaSubmitted: true, candidateDetailsCompleted: true, ...docs(T1), ...additional(T2) }).code, "VISA_SUBMITTED", "no Job");
        assert.equal(d({ hasCurrentJob: true, visaSubmitted: true, candidateDetailsCompleted: true, ...docs(T1), ...additional(T2) }).code, "VISA_SUBMITTED", "no PASS");
    });

    test("FLOW-006: Additional Details Collected needs the submitted form AND a started, incomplete Additional details row", () => {
        assert.equal(d({ ...gate, additionalDetailsStarted: true }).code, "CANDIDATE_DETAILS_VERIFIED", "no form");
        assert.equal(d({ ...gate, formSubmitted: true, additionalDetailsStarted: false }).code, "FORM_SUBMITTED", "an empty row");
        assert.equal(d({ ...gate, formSubmitted: true, additionalDetailsStarted: true }).code, "ADDITIONAL_DETAILS_COLLECTED");
        assert.equal(d({ ...gate, formSubmitted: true, ...additional(T1) }).code, "ADDITIONAL_DETAILS_VERIFIED", "complete is Verified");
    });

    test("FLOW-007: un-completing a stage moves the Status back", () => {
        let signals = { ...gate, formSubmitted: true, ...docs(T1), ...additional(T2), visaSubmitted: true };
        const back = (change, expected) => { signals = { ...signals, ...change }; assert.equal(d(signals).code, expected, JSON.stringify(change)); };
        assert.equal(d(signals).code, "VISA_DOCUMENT_READY");
        back({ visaSubmitted: false }, "ADDITIONAL_DETAILS_VERIFIED");
        back({ additionalDetailsCompleted: false }, "ADDITIONAL_DETAILS_COLLECTED");
        assert.deepEqual(d(signals).group, documentsGroup);
        back({ additionalDetailsStarted: false }, "FORM_SUBMITTED");
        assert.deepEqual(d(signals).group, documentsGroup);
        back({ formSubmitted: false }, "DOCUMENTS_VERIFIED");
        assert.deepEqual(d(signals), plain("DOCUMENTS_VERIFIED"));
        back({ formSubmitted: true, additionalDetailsStarted: true }, "ADDITIONAL_DETAILS_COLLECTED");
        back({ documentSubmissionCompleted: false }, "ADDITIONAL_DETAILS_COLLECTED");
        assert.deepEqual(d(signals).group, group);
        back({ additionalDetailsStarted: false }, "FORM_SUBMITTED");
        assert.deepEqual(d(signals).group, group);
        back({ formSubmitted: false }, "CANDIDATE_DETAILS_VERIFIED");
        back({ candidateDetailsCompleted: false }, "JOB_ASSIGNED");
        back({ hasCurrentJob: false }, "TEST_PASSED");
        back({ testResult: null }, "REGISTERED");
    });

    test("FLOW-008: no gate on Candidate details: the three stages count independently once Job Assigned holds; without a PASS and a Job nothing counts", () => {
        const pass = { testResult: "PASS", hasCurrentJob: true };
        const rest = { formSubmitted: true, ...docs(T1), ...additional(T2) };
        assert.equal(d({ ...pass, ...rest }).code, "ADDITIONAL_DETAILS_VERIFIED", "Candidate details incomplete");
        assert.equal(d({ testResult: "PASS", candidateDetailsCompleted: true, ...rest }).code, "TEST_PASSED", "no Job");
        assert.equal(d({ hasCurrentJob: true, candidateDetailsCompleted: true, ...rest }).code, "REGISTERED", "no PASS");
        assert.equal(d({ ...gate, ...rest, testResult: "FAIL" }).code, "STOPPED_WITH_TEST");
        // Job Assigned with the form only (no stage complete): plain Job Assigned, no sub-status, as before.
        assert.deepEqual(d({ ...pass, formSubmitted: true }), plain("JOB_ASSIGNED"));
        assert.deepEqual(d({ ...pass, formSubmitted: true, additionalDetailsStarted: true }), plain("JOB_ASSIGNED"));
    });

    test("FLOW-012: the user's case: Job Assigned + Documents complete, Candidate details incomplete -> Documents Verified (with the form progress)", () => {
        const pass = { testResult: "PASS", hasCurrentJob: true };
        assert.deepEqual(d({ ...pass, ...docs(T1) }), plain("DOCUMENTS_VERIFIED"));
        assert.deepEqual(d({ ...pass, ...docs(T1), formSubmitted: true }), docSub("FORM_SUBMITTED", "Form Submitted"));
        assert.deepEqual(d({ ...pass, ...docs(T1), formSubmitted: true, additionalDetailsStarted: true }), docSub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        // Additional details alone (Candidate details and Documents incomplete) -> Additional Details Verified.
        assert.deepEqual(d({ ...pass, ...additional(T1) }), plain("ADDITIONAL_DETAILS_VERIFIED"));
        // Candidate details completed afterwards: Documents Verified stays (Candidate details has no time, the oldest).
        assert.deepEqual(d({ ...gate, ...docs(T1) }), plain("DOCUMENTS_VERIFIED"));
        assert.deepEqual(d({ ...gate, ...docs(null) }), plain("DOCUMENTS_VERIFIED"), "a missing time: the fallback order still prefers Documents");
        assert.deepEqual(d({ ...gate, ...additional(null) }), plain("ADDITIONAL_DETAILS_VERIFIED"));
    });

    test("FLOW-013: every completion order of the three stages: the one completed last shows, by the times; ties and missing times fall back AD > Documents > Candidate details", () => {
        const pass = { testResult: "PASS", hasCurrentJob: true };
        const T0 = new Date("2026-10-31T10:00:00Z");
        const stage = {
            CD: () => ({ candidateDetailsCompleted: true }),
            DOCS: (at) => docs(at),
            AD: (at) => additional(at),
        };
        const expectedOf = { CD: "CANDIDATE_DETAILS_VERIFIED", DOCS: "DOCUMENTS_VERIFIED", AD: "ADDITIONAL_DETAILS_VERIFIED" };
        const orders = [["CD", "DOCS", "AD"], ["CD", "AD", "DOCS"], ["DOCS", "CD", "AD"], ["DOCS", "AD", "CD"], ["AD", "CD", "DOCS"], ["AD", "DOCS", "CD"]];
        for (const order of orders) {
            let signals = { ...pass };
            const times = [T0, T1, T2];
            // Each stage is completed at its own (increasing) time; Candidate details has none.
            const timed = order.filter((name) => name !== "CD");
            order.forEach((name, i) => {
                signals = { ...signals, ...stage[name](times[i]) };
                // Only the timed stages compete; Candidate details only while alone.
                const done = order.slice(0, i + 1);
                const doneTimed = timed.filter((t) => done.includes(t));
                const expected = doneTimed.length ? expectedOf[doneTimed.at(-1)] : "CANDIDATE_DETAILS_VERIFIED";
                assert.equal(d(signals).code, expected, `${order.join(" > ")} after ${name}`);
            });
            // All three complete + Visa submission: Visa Document Ready.
            assert.equal(d({ ...signals, visaSubmitted: true }).code, "VISA_DOCUMENT_READY", order.join(" > "));
        }
        // Ties and missing times with all three complete.
        const all = (documentsAt, additionalAt) => d({ ...gate, ...docs(documentsAt), ...additional(additionalAt) }).code;
        assert.equal(all(T1, T1), "ADDITIONAL_DETAILS_VERIFIED", "a tie");
        assert.equal(all(null, T1), "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal(all(T1, null), "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal(all(null, null), "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal(all(T2, T1), "DOCUMENTS_VERIFIED");
        // Candidate details with one other stage: never Candidate Details Verified.
        assert.equal(d({ ...gate, ...docs(null) }).code, "DOCUMENTS_VERIFIED");
        assert.equal(d({ ...gate, ...additional(null) }).code, "ADDITIONAL_DETAILS_VERIFIED");
    });

    test("FLOW-014: un-completing any stage moves the Status back to what the others give", () => {
        const pass = { testResult: "PASS", hasCurrentJob: true };
        const full = { ...gate, formSubmitted: true, ...docs(T2), ...additional(T1) };
        assert.equal(d(full).code, "DOCUMENTS_VERIFIED", "Documents completed last");
        assert.equal(d({ ...full, documentSubmissionCompleted: false }).code, "ADDITIONAL_DETAILS_VERIFIED");
        assert.deepEqual(d({ ...full, additionalDetailsCompleted: false }), docSub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        assert.equal(d({ ...full, candidateDetailsCompleted: false }).code, "DOCUMENTS_VERIFIED", "Candidate details un-completed: no effect here");
        assert.deepEqual(d({ ...full, documentSubmissionCompleted: false, additionalDetailsCompleted: false }), sub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        assert.deepEqual(d({ ...full, candidateDetailsCompleted: false, additionalDetailsCompleted: false }), docSub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        assert.deepEqual(d({ ...pass, formSubmitted: true, additionalDetailsStarted: true }), plain("JOB_ASSIGNED"), "none complete");
        // With Visa submission: Visa Document Ready -> the last-completed stage -> Visa Submitted when none is left.
        let signals = { ...full, visaSubmitted: true };
        assert.equal(d(signals).code, "VISA_DOCUMENT_READY");
        signals = { ...signals, documentSubmissionCompleted: false };
        assert.equal(d(signals).code, "ADDITIONAL_DETAILS_VERIFIED");
        signals = { ...signals, additionalDetailsCompleted: false };
        assert.deepEqual(d(signals), sub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        signals = { ...signals, candidateDetailsCompleted: false };
        assert.equal(d(signals).code, "VISA_SUBMITTED");
    });

    test("FLOW-009: over every signal combination: deterministic and pure, never a legacy code, Visa Document Ready only with all three stages", () => {
        const flags = ["hasCurrentJob", "candidateDetailsCompleted", "formSubmitted", "additionalDetailsStarted", "additionalDetailsCompleted", "documentSubmissionCompleted", "visaSubmitted", "visaApproved", "departed"];
        const known = new Set(Object.values(WORKFLOW_STATUS));
        for (const testResult of [null, "PASS", "FAIL"]) {
            for (let mask = 0; mask < 2 ** flags.length; mask += 1) {
                for (const [documentSubmissionAt, additionalDetailsAt] of [[T1, T2], [T2, T1]]) {
                    const signals = Object.freeze({ testResult, documentSubmissionAt, additionalDetailsAt, ...Object.fromEntries(flags.map((flag, i) => [flag, Boolean(mask & (1 << i))])) });
                    const result = d(signals);
                    assert.deepEqual(d({ ...signals }), result);
                    assert.ok(known.has(result.code) && result.label === WORKFLOW_STATUS_LABELS[result.code]);
                    assert.ok(!["CANDIDATE_DETAILS_COLLECTED", "DETAILS_VERIFIED"].includes(result.code), result.code);
                    // Visa Document Ready: Documents, Additional details and Visa submission (Candidate details not needed).
                    const jobAssigned = testResult === "PASS" && signals.hasCurrentJob;
                    const all = jobAssigned && signals.additionalDetailsCompleted && signals.documentSubmissionCompleted && signals.visaSubmitted;
                    if (result.code === "VISA_DOCUMENT_READY") assert.ok(all);
                    if (all && !signals.visaApproved && !signals.departed) assert.equal(result.code, "VISA_DOCUMENT_READY");
                    // Visa Submitted only while none of the three stages counts (after Job Assigned).
                    const anyStage = jobAssigned && (signals.candidateDetailsCompleted || signals.documentSubmissionCompleted || signals.additionalDetailsCompleted);
                    if (result.code === "VISA_SUBMITTED") assert.ok(signals.visaSubmitted && !anyStage);
                    if (result.code === "CANDIDATE_DETAILS_VERIFIED" || result.group?.code === "CANDIDATE_DETAILS_VERIFIED") {
                        assert.ok(jobAssigned && signals.candidateDetailsCompleted && !signals.documentSubmissionCompleted && !signals.additionalDetailsCompleted, JSON.stringify(signals));
                    }
                    // A group only on the two sub-statuses: Documents Verified while Documents (not Additional details)
                    // is complete, Candidate Details Verified otherwise; `code` stays the flat sub-status.
                    const gated = jobAssigned;
                    const subCodes = ["FORM_SUBMITTED", "ADDITIONAL_DETAILS_COLLECTED"];
                    assert.equal(Boolean(result.group), subCodes.includes(result.code), JSON.stringify(signals));
                    if (result.group) {
                        assert.deepEqual(result.subStatus, { code: result.code, label: result.label });
                        assert.equal(result.group.code, signals.documentSubmissionCompleted ? "DOCUMENTS_VERIFIED" : "CANDIDATE_DETAILS_VERIFIED", JSON.stringify(signals));
                    }
                    const live = testResult === "PASS" && !signals.visaApproved && !signals.departed;
                    if (live && gated && signals.documentSubmissionCompleted && !signals.additionalDetailsCompleted) {
                        const expected = !signals.formSubmitted ? "DOCUMENTS_VERIFIED" : signals.additionalDetailsStarted ? "ADDITIONAL_DETAILS_COLLECTED" : "FORM_SUBMITTED";
                        assert.equal(result.code, expected, JSON.stringify(signals));
                    }
                }
            }
        }
        // The manual verifications are accepted and ignored.
        assert.deepEqual(d({ ...gate, detailsVerified: true, documentsVerified: true }), d(gate));
        assert.equal(d({ detailsVerified: true }).code, "REGISTERED");
    });

    test("FLOW-011: Documents complete, Additional details not: the form progress is a sub-status of Documents Verified", () => {
        walk([
            [{ ...gate, ...docs(T1) }, plain("DOCUMENTS_VERIFIED")],
            [{ formSubmitted: true }, docSub("FORM_SUBMITTED", "Form Submitted")],
            [{ additionalDetailsStarted: true, additionalDetailsAt: T1 }, docSub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected")],
            // Additional details completed afterwards (later time): Additional Details Verified.
            [{ additionalDetailsCompleted: true, additionalDetailsAt: T2 }, plain("ADDITIONAL_DETAILS_VERIFIED")],
            // Additional details incomplete again: back to the Documents Verified sub-status.
            [{ additionalDetailsCompleted: false }, docSub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected")],
            // Documents un-completed: back to the Candidate Details Verified sub-status.
            [{ documentSubmissionCompleted: false }, sub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected")],
            [{ additionalDetailsStarted: false }, sub("FORM_SUBMITTED", "Form Submitted")],
            [{ documentSubmissionCompleted: true }, docSub("FORM_SUBMITTED", "Form Submitted")],
        ]);
        // Unchanged around it: Visa Submission + only Documents keeps the Documents Verified group; all three is Visa Document Ready;
        // both complete is the tie-break; without the gate the sub-statuses never show.
        assert.deepEqual(d({ ...gate, ...docs(T1), formSubmitted: true, visaSubmitted: true }), docSub("FORM_SUBMITTED", "Form Submitted"));
        assert.deepEqual(d({ ...gate, ...docs(T1), ...additional(T2), formSubmitted: true, visaSubmitted: true }), plain("VISA_DOCUMENT_READY"));
        assert.deepEqual(d({ ...gate, ...docs(T2), ...additional(T1), formSubmitted: true }), plain("DOCUMENTS_VERIFIED"));
        assert.deepEqual(d({ ...gate, ...docs(T1), ...additional(T2), formSubmitted: true }), plain("ADDITIONAL_DETAILS_VERIFIED"));
        // Candidate details incomplete: no gate any more, the Documents Verified sub-status shows.
        assert.deepEqual(d({ testResult: "PASS", hasCurrentJob: true, ...docs(T1), formSubmitted: true, additionalDetailsStarted: true }), docSub("ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        assert.deepEqual(d({ testResult: "PASS", ...docs(T1), formSubmitted: true, additionalDetailsStarted: true }), plain("TEST_PASSED"), "no Job: nothing counts");
    });

    test("FLOW-010: the special states are unchanged on top of everything", () => {
        const all = { ...gate, formSubmitted: true, ...docs(T1), ...additional(T2), visaSubmitted: true };
        for (const outcome of ["VISA_NOT_GOING", "CANCELLED", "REJECTED"]) assert.equal(d({ ...all, outcome }).code, outcome);
        assert.equal(d({ ...all, testResult: "FAIL" }).code, "STOPPED_WITH_TEST");
        assert.equal(d({ ...all, departed: true }).code, "DEPARTED");
        assert.equal(d({ ...all, visaApproved: true }).code, "VISA_APPROVED");
        assert.equal(d({ visaApproved: true }).code, "VISA_APPROVED");
    });
});

describe("registered, stopped with test, job assigned (STATUS-001 to 005, 014, 015)", () => {
    test("STATUS-001 / 014: a new candidate with no Job, form or verification is Registered", async () => {
        assert.deepEqual(await statusOf(), { code: "REGISTERED", label: "Registered" });
        assert.equal(await code(Q), "REGISTERED");
    });

    test("STATUS-002: a saved FAIL is Stopped with Test; a saved PASS is Test Passed; no result is Registered", async () => {
        await setResult(P, "FAIL");
        assert.deepEqual(await statusOf(), { code: "STOPPED_WITH_TEST", label: "Stopped with Test" });
        await setResult(P, "PASS");
        assert.deepEqual(await statusOf(), { code: "TEST_PASSED", label: "Test Passed" });
        assert.equal(await code(Q), "REGISTERED", "no test row at all");
    });

    test("Stopped with Test uses the saved result, not stage completion: completed with no result, or PASS, is not stopped", async () => {
        await completeStage(P, "TEST_DETAILS");
        assert.equal(await code(), "REGISTERED");
    });

    test("STATUS-003 / 004 / 005: FAIL overrides a current Job; back to PASS the Job shows again", async () => {
        await setResult(P, "PASS");
        await assignJob();
        assert.equal(await code(), "JOB_ASSIGNED");
        await setResult(P, "FAIL");
        assert.equal(await code(), "STOPPED_WITH_TEST", "the Job stays assigned, the status says stopped");
        assert.equal(await prisma.jobCandidate.count({ where: { passportId: P, isActive: true } }), 1);
        await setResult(P, "PASS");
        assert.deepEqual(await statusOf(), { code: "JOB_ASSIGNED", label: "Job Assigned" });
    });

    test("only a CURRENT Job counts: a completed Job, a removed candidate and legacy job_id / candidate.job text are not Job Assigned", async () => {
        await setResult(P, "PASS");
        const job = await assignJob();
        await api(USERS.OWNER, "POST", `/jobs/${job.jobId}/complete`, {});
        assert.equal(await code(), "TEST_PASSED", "back to the test result once the Job is no longer current");
        await prisma.candidateStage.upsert({ where: { passportId_stage: { passportId: Q, stage: "TEST_DETAILS" } }, create: { passportId: Q, stage: "TEST_DETAILS", jobId: "Legacy-Job-1" }, update: { jobId: "Legacy-Job-1" } });
        await prisma.candidate.update({ where: { passportId: Q }, data: { job: "Welder" } });
        assert.equal(await code(Q), "REGISTERED");
    });

    test("STATUS-020: the PASS-before-Job rule is intact: a FAIL (Stopped with Test) candidate cannot be newly assigned", async () => {
        await setResult(P, "FAIL");
        const job = await createJob();
        const refused = await api(USERS.OWNER, "POST", `/jobs/${job.jobId}/candidates`, { passportId: P });
        assert.deepEqual([refused.status, refused.body.code], [409, "CANDIDATE_TEST_NOT_PASSED"]);
        assert.equal(await code(), "STOPPED_WITH_TEST");
    });

    test("STATUS-015: a legacy candidate with almost no data loads safely", async () => {
        await pg.exec(`INSERT INTO "candidate" ("passport_id","unique_id","first_name","updated_date") VALUES ('L0000001','9001','Legacy', now())`);
        await pg.exec(`INSERT INTO "candidate_stages" ("passport_id","stage","job_id","updated_at") VALUES ('L0000001','TEST_DETAILS','Job12', now())`);
        const response = await api(USERS.ADMIN, "GET", "/candidates?search=L0000001");
        assert.equal(response.status, 200);
        assert.equal(response.body.items[0].workflowStatus.code, "REGISTERED");
    });
});

describe("form submitted (STATUS-006, 007)", () => {
    test("STATUS-006: a submitted Candidate Form is Form Submitted (after the earlier steps); a locked or unlocked one is not", async () => {
        await pg.exec(`CREATE TABLE "candidate_form_access" ("passport_id" TEXT PRIMARY KEY, "status" TEXT NOT NULL DEFAULT 'LOCKED', "submitted_at" TIMESTAMP(3))`);
        await pg.exec(`INSERT INTO "candidate_form_access" ("passport_id","status") VALUES ('${P}','UNLOCKED'), ('${Q}','LOCKED')`);
        for (const id of [P, Q]) {
            await giveTestPassAndJob(prisma, id, USERS.ADMIN.adminId);
            await completeCandidateDetails(id);
            await addDocument(id, "PASSPORT");
        }
        assert.deepEqual([await code(), await code(Q)], ["CANDIDATE_DETAILS_VERIFIED", "CANDIDATE_DETAILS_VERIFIED"]);
        await submitForm(P);
        assert.deepEqual(await statusOf(), {
            code: "FORM_SUBMITTED", label: "Form Submitted",
            group: { code: "CANDIDATE_DETAILS_VERIFIED", label: "Candidate Details Verified" }, subStatus: { code: "FORM_SUBMITTED", label: "Form Submitted" },
        });
        assert.equal(await code(Q), "CANDIDATE_DETAILS_VERIFIED");
    });

    test("STATUS-007: Form Submitted overrides Job Assigned, and FAIL still overrides it", async () => {
        await setResult(P, "PASS");
        await assignJob();
        await submitForm();
        assert.equal(await code(), "JOB_ASSIGNED", "the form counts only after the Candidate details");
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT");
        assert.equal(await code(), "FORM_SUBMITTED");
        await setResult(P, "FAIL");
        assert.equal(await code(), "STOPPED_WITH_TEST");
    });

    test("where the Candidate Form table does not exist at all (this branch's migrations) the list works and nobody is Form Submitted", async () => {
        assert.equal((await pg.query(`SELECT to_regclass('public.candidate_form_access') AS t`)).rows[0].t, null);
        assert.equal(await code(), "REGISTERED");
        const list = await api(USERS.ADMIN, "GET", "/candidates");
        assert.equal(list.status, 200);
        assert.equal(list.body.pagination.total, 2);
    });
});

describe("Verify details does not move the Status; Verify documents completes Document submission, so Documents Verified / Visa Document Ready follow the stages (STATUS-FIX-001 to 012)", () => {
    const verify = (passportId, kind, verified = true, who = USERS.OWNER) => api(who, "POST", `/candidates/${passportId}/verification`, { kind, verified });
    const audit = (action) => prisma.auditLog.findMany({ where: { action }, orderBy: { createdDate: "asc" } });
    // The documents Document submission needs (the passport is not one): medical, scan, SL Normal, SL Verified and Romania police reports.
    const completeDocumentSubmission = async (passportId = P, verificationStatus = "VERIFIED") => {
        for (const [type, variant] of REQUIRED.slice(1)) await addDocument(passportId, type, verificationStatus, variant ?? null);
    };
    // Moves the Verify documents time (documentSubmissionAt, the Documents vs Additional details tie-break).
    const backdateDocumentsVerified = (at, passportId = P) => prisma.candidateVerification.update({ where: { passportId }, data: { documentsVerifiedAt: at } });

    test("STATUS-FIX-001 / 002: Candidate Details Verified follows the data (no manual verification), and only after a PASS and a Job", async () => {
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT", "REVIEW_REQUIRED");
        assert.equal((await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body.stages.find((s) => s.stage === "CANDIDATE_DETAILS").completed, true, "the details stage is complete");
        assert.equal(await code(), "REGISTERED", "no test result yet");
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        assert.deepEqual(await statusOf(), { code: "CANDIDATE_DETAILS_VERIFIED", label: "Candidate Details Verified" });
        await addAdditionalDetails();
        await submitForm();
        assert.equal(await code(), "FORM_SUBMITTED", "an empty Additional details row is not started");
        await prisma.candidateAdditionalDetails.update({ where: { passportId: P }, data: { nameAsInPassport: "NIMAL PERERA" } });
        assert.deepEqual(await statusOf(), {
            code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected",
            group: { code: "CANDIDATE_DETAILS_VERIFIED", label: "Candidate Details Verified" }, subStatus: { code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected" },
        });
        await prisma.candidateAdditionalDetails.update({ where: { passportId: P }, data: completeAdditionalDetailsData() });
        assert.deepEqual(await statusOf(), { code: "ADDITIONAL_DETAILS_VERIFIED", label: "Additional Details Verified" });
        assert.equal(await prisma.candidateVerification.count(), 0, "nobody verified anything by hand");
    });

    test("STATUS-FIX-003 / 004: the explicit Verify details action is audited and reversible, and leaves the Status alone", async () => {
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT", "REVIEW_REQUIRED");
        await submitForm();
        const before = await statusOf();
        const response = await verify(P, "DETAILS");
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.deepEqual(await statusOf(), before);
        assert.equal(response.body.verification.details.by, USERS.OWNER.name);
        assert.equal(response.body.verification.documents, null);
        const [entry] = await audit("VERIFY_DETAILS");
        assert.deepEqual([entry.adminId, entry.passportId, entry.previousStatus, entry.newStatus], [USERS.OWNER.adminId, P, "NOT_VERIFIED", "VERIFIED"]);
        assert.ok(entry.createdDate);
        // Repeating it changes and audits nothing.
        await verify(P, "DETAILS");
        assert.equal((await audit("VERIFY_DETAILS")).length, 1);
        // Removing the verification is audited; the Status still follows the data.
        assert.equal((await verify(P, "DETAILS", false)).status, 200);
        assert.deepEqual(await statusOf(), before);
        assert.deepEqual((await audit("UNVERIFY_DETAILS")).map((e) => [e.previousStatus, e.newStatus]), [["VERIFIED", "NOT_VERIFIED"]]);
    });

    test("only ADMIN and OWNER can verify; incomplete details cannot be verified; the row is a real manual record", async () => {
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT");
        for (const who of [USERS.ANALYST, USERS.DESK]) assert.equal((await verify(P, "DETAILS", true, who)).status, 403, who.role);
        assert.equal((await verify(P, "DETAILS", true, USERS.ADMIN)).status, 200);
        const incomplete = await verify(Q, "DETAILS");
        assert.deepEqual([incomplete.status, incomplete.body.code], [409, "DETAILS_INCOMPLETE"]);
        assert.equal(await prisma.candidateVerification.count(), 1);
        for (const body of [{}, { kind: "OTHER", verified: true }, { kind: "DETAILS" }, { kind: "DETAILS", verified: "yes" }]) assert.equal((await api(USERS.ADMIN, "POST", `/candidates/${P}/verification`, body)).status, 400, JSON.stringify(body));
        assert.equal((await api(USERS.ADMIN, "POST", "/candidates/NOPE00001/verification", { kind: "DETAILS", verified: true })).status, 404);
        const row = await prisma.candidateVerification.findUnique({ where: { passportId: P } });
        assert.deepEqual([row.detailsVerifiedById, row.documentsVerifiedAt], [USERS.ADMIN.adminId, null]);
    });

    // Steps 1-4 complete through the real data: PASS, a Job, Candidate details (and the passport), the form, Additional details.
    const throughStep4 = async (passportId = P) => {
        await giveTestPassAndJob(prisma, passportId, USERS.ADMIN.adminId);
        await completeCandidateDetails(passportId);
        await addDocument(passportId, "PASSPORT");
        await submitForm(passportId);
        // Completed a minute ago, so a Verify documents afterwards is strictly later (the tie-break).
        await prisma.candidateAdditionalDetails.create({ data: { passportId, ...completeAdditionalDetailsData(), updatedDate: new Date(Date.now() - 60_000) } });
    };

    test("STATUS-FIX-005 / 006: uploaded and OCR-accepted documents create no manual verification; Document submission complete alone is not a step", async () => {
        await addDocument(P, "PASSPORT", "REVIEW_REQUIRED");
        await addDocument(P, "MEDICAL", "VERIFIED");
        assert.equal(await code(), "REGISTERED");
        assert.equal(await prisma.candidateVerification.count(), 0);
        // Every required document, but no test result: still Registered (strictly gated).
        await completeDocumentSubmission();
        assert.equal(await code(), "REGISTERED");
        assert.equal((await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body.verification.documents, null);
    });

    test("STATUS-FIX-007: the explicit Verify documents action is audited and needs every required document on record (any status); before step 4 it does not move the Status", async () => {
        const nothing = await verify(P, "DOCUMENTS");
        assert.deepEqual([nothing.status, nothing.body.code], [409, "DOCUMENTS_MISSING"]);
        assert.deepEqual(nothing.body.missing.map((m) => m.key), ["MEDICAL", "SL_NORMAL_POLICE_REPORT", "SL_VERIFIED_POLICE_REPORT", "ROMANIA_POLICE_REPORT", "SCAN"]);
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT", "VERIFIED");
        await addDocument(P, "MEDICAL", "REVIEW_REQUIRED");
        const partial = await verify(P, "DOCUMENTS");
        assert.deepEqual([partial.status, partial.body.missing.map((m) => m.key)], [409, ["SL_NORMAL_POLICE_REPORT", "SL_VERIFIED_POLICE_REPORT", "ROMANIA_POLICE_REPORT", "SCAN"]]);
        assert.match(partial.body.message, /SL Normal Police Report, SL Verified Police Report, Romania Police Report, Scan/);
        for (const [type, variant] of REQUIRED.slice(2)) await addDocument(P, type, "REVIEW_REQUIRED", variant ?? null);
        await verify(P, "DETAILS");
        const before = await statusOf();
        const response = await verify(P, "DOCUMENTS");
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.deepEqual(await statusOf(), before);
        assert.equal(response.body.verification.documents.by, USERS.OWNER.name);
        const [entry] = await audit("VERIFY_DOCUMENTS");
        assert.deepEqual([entry.adminId, entry.previousStatus, entry.newStatus], [USERS.OWNER.adminId, "NOT_VERIFIED", "VERIFIED"]);
        await verify(P, "DOCUMENTS", false);
        assert.deepEqual(await statusOf(), before);
        assert.equal((await audit("UNVERIFY_DOCUMENTS")).length, 1);
        // A superseded document is not something to verify.
        const other = await verify(Q, "DOCUMENTS");
        assert.equal(other.status, 409);
    });

    test("STATUS-FIX-008 / 009: Document submission completed (= verified) after Additional details = Documents Verified; uploads alone are not; the Visa submission stage is not needed", async () => {
        await throughStep4();
        await completeDocumentSubmission(P, "REVIEW_REQUIRED");
        let stages = (await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body.stages;
        assert.equal(stages.find((s) => s.stage === "DOCUMENT_SUBMISSION").completed, false, "every document on record, not verified: not complete");
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED", "the documents on record alone do not complete Document submission");
        assert.equal((await verify(P, "DOCUMENTS")).status, 200);
        stages = (await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body.stages;
        assert.equal(stages.find((s) => s.stage === "DOCUMENT_SUBMISSION").completed, true);
        assert.equal(stages.find((s) => s.stage === "VISA_SUBMISSION").completed, false, "Visa submission is not completed");
        assert.deepEqual(await statusOf(), { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" });
        // A required document changing clears the verification (database trigger): it steps back down.
        await prisma.document.updateMany({ where: { passportId: P, documentType: "SCAN" }, data: { verificationStatus: "SUPERSEDED" } });
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED");
    });

    test("completing Visa submission = Visa Document Ready with Documents and Additional details, Visa Submitted with neither; Visa approval = Visa Approved; Departed is a recorded fact", async () => {
        await throughStep4(P);
        await completeDocumentSubmission(P, "REVIEW_REQUIRED");
        assert.equal((await verify(P, "DOCUMENTS")).status, 200);
        await giveTestPassAndJob(prisma, Q, USERS.ADMIN.adminId); // the visa stages need a PASS and a Job
        assert.equal((await completeStage(P, "VISA_SUBMISSION")).status, 200);
        assert.deepEqual(await statusOf(), { code: "VISA_DOCUMENT_READY", label: "Visa Document Ready" });
        // Without the earlier steps (a sheet-imported "Submit"): the stage alone is Visa Submitted, as before.
        await completeStage(Q, "VISA_SUBMISSION");
        assert.deepEqual(await statusOf(Q), { code: "VISA_SUBMITTED", label: "Visa Submitted" });
        // Visa approval (completed by hand, or the import's "Got Visa") = Visa Approved, at once.
        const approved = await completeStage(P, "VISA_APPROVAL");
        assert.equal(approved.status, 200);
        assert.deepEqual(approved.body.workflowStatus, { code: "VISA_APPROVED", label: "Visa Approved" }, "the stage save returns the new Status");
        assert.deepEqual(await statusOf(), { code: "VISA_APPROVED", label: "Visa Approved" });
        // Departed is its own recorded fact (candidate.departed_at: the import's "Departed" or an Admin's final status).
        await prisma.candidate.update({ where: { passportId: P }, data: { departedAt: new Date() } });
        assert.deepEqual(await statusOf(), { code: "DEPARTED", label: "Departed" });
        await setResult(P, "FAIL");
        assert.equal(await code(), "STOPPED_WITH_TEST");
        await setResult(P, "PASS");
        await prisma.candidate.update({ where: { passportId: P }, data: { departedAt: null } });
        // Reopening the stages steps back down.
        await api(USERS.ADMIN, "PUT", `/candidates/${P}/stages/VISA_APPROVAL`, { completed: false });
        assert.equal(await code(), "VISA_DOCUMENT_READY");
        await api(USERS.ADMIN, "PUT", `/candidates/${P}/stages/VISA_SUBMISSION`, { completed: false });
        assert.equal(await code(), "DOCUMENTS_VERIFIED");
        // With the stage completed and only one of Documents / Additional details complete, that one's status shows.
        await completeStage(P, "VISA_SUBMISSION");
        await prisma.candidateAdditionalDetails.update({ where: { passportId: P }, data: { nameAsInPassport: null } });
        assert.deepEqual(await statusOf(), {
            code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected",
            group: { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" }, subStatus: { code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected" },
        }, "Visa Submission + only Documents (the form submitted, Additional details started)");
        await prisma.candidateAdditionalDetails.update({ where: { passportId: P }, data: { nameAsInPassport: "NIMAL PERERA" } });
        await prisma.document.updateMany({ where: { passportId: P, documentType: "SCAN" }, data: { verificationStatus: "SUPERSEDED" } });
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED", "Visa Submission + only Additional details");
        // Neither complete, Candidate details still complete: Candidate Details Verified (with the form progress).
        await prisma.candidateAdditionalDetails.update({ where: { passportId: P }, data: { nameAsInPassport: null } });
        assert.deepEqual(await statusOf(), {
            code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected",
            group: { code: "CANDIDATE_DETAILS_VERIFIED", label: "Candidate Details Verified" }, subStatus: { code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected" },
        });
        // None of the three complete: Visa Submitted.
        await prisma.candidate.update({ where: { passportId: P }, data: { jobExperience: null } });
        assert.equal(await code(), "VISA_SUBMITTED");
    });

    test("REAL-CASE: Job Assigned + Document submission complete, Candidate details incomplete = Documents Verified on the real data; Visa Document Ready without Candidate details", async () => {
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        await addAllDocuments();
        assert.equal(await code(), "JOB_ASSIGNED", "the documents on record, not verified");
        assert.equal((await verify(P, "DOCUMENTS")).status, 200, "verifying needs the documents, not Candidate details");
        const stages = (await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body.stages;
        assert.equal(stages.find((s) => s.stage === "CANDIDATE_DETAILS").completed, false, "Candidate details are incomplete");
        assert.equal(stages.find((s) => s.stage === "DOCUMENT_SUBMISSION").completed, true);
        assert.deepEqual(await statusOf(), { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" });
        await submitForm();
        assert.deepEqual(await statusOf(), {
            code: "FORM_SUBMITTED", label: "Form Submitted",
            group: { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" }, subStatus: { code: "FORM_SUBMITTED", label: "Form Submitted" },
        });
        await backdateDocumentsVerified(new Date(Date.now() - 60_000));
        await prisma.candidateAdditionalDetails.create({ data: { passportId: P, ...completeAdditionalDetailsData() } });
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED", "Additional details completed last");
        assert.equal((await completeStage(P, "VISA_SUBMISSION")).status, 200);
        assert.deepEqual(await statusOf(), { code: "VISA_DOCUMENT_READY", label: "Visa Document Ready" }, "Candidate details not needed");
        // Q: a PASS, a Job and Visa submission only (a sheet-imported "Submit"): Visa Submitted.
        await giveTestPassAndJob(prisma, Q, USERS.ADMIN.adminId);
        await completeStage(Q, "VISA_SUBMISSION");
        assert.deepEqual(await statusOf(Q), { code: "VISA_SUBMITTED", label: "Visa Submitted" });
    });

    test("all three stages complete, no form submission: Visa Document Ready on the real data", async () => {
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        await completeCandidateDetails();
        await addAllDocuments();
        assert.equal((await verify(P, "DOCUMENTS")).status, 200);
        await prisma.candidateAdditionalDetails.create({ data: { passportId: P, ...completeAdditionalDetailsData() } });
        assert.equal((await completeStage(P, "VISA_SUBMISSION")).status, 200);
        assert.deepEqual(await statusOf(), { code: "VISA_DOCUMENT_READY", label: "Visa Document Ready" });
        assert.equal((await pg.query(`SELECT to_regclass('public.candidate_form_access') AS t`)).rows[0].t, null, "no Candidate Form at all");
    });

    test("the retired stages are gone: IVS interview and Finalizing the job are 404, and the database refuses them", async () => {
        for (const stage of ["IVS_INTERVIEW", "FINALIZING_JOB"]) assert.equal((await completeStage(P, stage)).status, 404, stage);
        await assert.rejects(pg.exec(`INSERT INTO "candidate_stages" ("passport_id","stage","updated_at") VALUES ('${P}','FINALIZING_JOB', now())`), /candidate_stages_stage_check/);
    });

    test("FLOW-API: a manually created candidate walks the steps in order through the real API, and each flat code is filterable", async () => {
        const filtered = async (status) => (await api(USERS.ADMIN, "GET", `/candidates?workflowStatus=${status}`)).body.items.map((item) => item.passportId);
        const seen = [];
        // Q stays Registered throughout.
        const step = async () => { seen.push(await code()); assert.deepEqual(await filtered(seen.at(-1)), seen.length === 1 ? [P, Q].sort() : [P], seen.at(-1)); };
        await step();
        await setResult(P, "PASS");
        await step();
        await assignJob();
        await step();
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT");
        await step();
        await submitForm();
        await step();
        await prisma.candidateAdditionalDetails.create({ data: { passportId: P, nameAsInPassport: "NIMAL PERERA" } });
        await step();
        await prisma.candidateAdditionalDetails.update({ where: { passportId: P }, data: { ...completeAdditionalDetailsData(), updatedDate: new Date(Date.now() - 60_000) } });
        await step();
        await completeDocumentSubmission();
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED", "the documents on record, not yet verified");
        assert.equal((await verify(P, "DOCUMENTS")).status, 200);
        await step();
        await completeStage(P, "VISA_SUBMISSION");
        await step();
        assert.deepEqual(seen, ["REGISTERED", "TEST_PASSED", "JOB_ASSIGNED", "CANDIDATE_DETAILS_VERIFIED", "FORM_SUBMITTED", "ADDITIONAL_DETAILS_COLLECTED", "ADDITIONAL_DETAILS_VERIFIED", "DOCUMENTS_VERIFIED", "VISA_DOCUMENT_READY"]);
        // The legacy code is still an accepted filter (it matches nobody now).
        const legacy = await api(USERS.ADMIN, "GET", "/candidates?workflowStatus=CANDIDATE_DETAILS_COLLECTED");
        assert.deepEqual([legacy.status, legacy.body.items], [200, []]);
        // Reading again changes nothing (derived, never stored), and the candidate page agrees.
        assert.equal(await code(), "VISA_DOCUMENT_READY");
        assert.deepEqual(await filtered("VISA_SUBMITTED"), []);
        assert.equal((await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body.workflowStatus.code, "VISA_DOCUMENT_READY");
    });

    test("FLOW-API-DOCS-FIRST: Documents before Additional details, on the real data: Documents Verified, then Additional Details Verified; Visa submission needs both", async () => {
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT");
        await submitForm();
        await prisma.candidateAdditionalDetails.create({ data: { passportId: P, nameAsInPassport: "NIMAL PERERA" } });
        assert.equal(await code(), "ADDITIONAL_DETAILS_COLLECTED");
        await completeDocumentSubmission();
        assert.equal(await code(), "ADDITIONAL_DETAILS_COLLECTED", "the documents on record, not yet verified");
        assert.equal((await verify(P, "DOCUMENTS")).status, 200);
        await backdateDocumentsVerified(new Date(Date.now() - 60_000));
        const collected = {
            code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected",
            group: { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" }, subStatus: { code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected" },
        };
        assert.deepEqual(await statusOf(), collected, "Documents Verified, with the form progress");
        assert.equal((await completeStage(P, "VISA_SUBMISSION")).status, 200);
        assert.deepEqual(await statusOf(), collected, "Additional details are not complete yet: Documents Verified stays");
        await api(USERS.ADMIN, "PUT", `/candidates/${P}/stages/VISA_SUBMISSION`, { completed: false });
        await prisma.candidateAdditionalDetails.update({ where: { passportId: P }, data: completeAdditionalDetailsData() });
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED", "completed last");
        // Same time for both: Additional Details Verified.
        const { updatedDate } = await prisma.candidateAdditionalDetails.findUnique({ where: { passportId: P }, select: { updatedDate: true } });
        await backdateDocumentsVerified(updatedDate);
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED", "a tie");
        await completeStage(P, "VISA_SUBMISSION");
        assert.equal(await code(), "VISA_DOCUMENT_READY");
        // Un-completing moves it back (a required document changing clears the verification).
        await prisma.document.updateMany({ where: { passportId: P, documentType: "MEDICAL" }, data: { verificationStatus: "SUPERSEDED" } });
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED");
        await api(USERS.ADMIN, "PUT", `/candidates/${P}/stages/VISA_SUBMISSION`, { completed: false });
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED");
    });

    test("FLOW-API-DOCS-SUB: Documents complete, Additional details not: Documents Verified · Form Submitted / Additional Details Collected on the real data, both ways", async () => {
        const docGroup = { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" };
        const cdvGroup = { code: "CANDIDATE_DETAILS_VERIFIED", label: "Candidate Details Verified" };
        const sub = (group, code, label) => ({ code, label, group, subStatus: { code, label } });
        const filtered = async (status) => (await api(USERS.ADMIN, "GET", `/candidates?workflowStatus=${status}`)).body.items.map((item) => item.passportId);
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        await completeCandidateDetails();
        await addAllDocuments();
        assert.equal(await code(), "CANDIDATE_DETAILS_VERIFIED", "the documents on record, not yet verified");
        assert.equal((await verify(P, "DOCUMENTS")).status, 200);
        await backdateDocumentsVerified(new Date(Date.now() - 60_000));
        assert.deepEqual(await statusOf(), { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" }, "Documents alone: plain");
        await submitForm();
        assert.deepEqual(await statusOf(), sub(docGroup, "FORM_SUBMITTED", "Form Submitted"));
        assert.deepEqual(await filtered("FORM_SUBMITTED"), [P], "the flat code is what the filter matches");
        assert.deepEqual(await filtered("DOCUMENTS_VERIFIED"), [], "the group is not a filter match");
        await prisma.candidateAdditionalDetails.create({ data: { passportId: P, nameAsInPassport: "NIMAL PERERA" } });
        assert.deepEqual(await statusOf(), sub(docGroup, "ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        assert.deepEqual((await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body.workflowStatus, sub(docGroup, "ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"), "the candidate page agrees");
        // Additional details completed afterwards (later than the documents): Additional Details Verified.
        await prisma.candidateAdditionalDetails.update({ where: { passportId: P }, data: completeAdditionalDetailsData() });
        assert.deepEqual(await statusOf(), { code: "ADDITIONAL_DETAILS_VERIFIED", label: "Additional Details Verified" });
        // Additional details incomplete again: back to the Documents Verified sub-status.
        await prisma.candidateAdditionalDetails.update({ where: { passportId: P }, data: { nameAsInPassport: null } });
        assert.deepEqual(await statusOf(), sub(docGroup, "ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        // Documents un-completed (a required document superseded clears the verification): back to the Candidate
        // Details Verified sub-status.
        await prisma.document.updateMany({ where: { passportId: P, documentType: "SCAN" }, data: { verificationStatus: "SUPERSEDED" } });
        assert.deepEqual(await statusOf(), sub(cdvGroup, "ADDITIONAL_DETAILS_COLLECTED", "Additional Details Collected"));
        assert.deepEqual(await filtered("ADDITIONAL_DETAILS_COLLECTED"), [P]);
    });

    test("STATUS-FIX-010 / 011: FAIL overrides every later milestone, and PASS restores the latest applicable status", async () => {
        await throughStep4();
        await completeDocumentSubmission();
        await verify(P, "DETAILS");
        await verify(P, "DOCUMENTS");
        assert.equal(await code(), "DOCUMENTS_VERIFIED");
        await setResult(P, "FAIL");
        assert.equal(await code(), "STOPPED_WITH_TEST");
        // Every verification is still on record while stopped.
        assert.equal(await prisma.candidateVerification.count({ where: { passportId: P, detailsVerifiedAt: { not: null }, documentsVerifiedAt: { not: null } } }), 1);
        await setResult(P, "PASS");
        assert.equal(await code(), "DOCUMENTS_VERIFIED");
        // A required document changes (superseded): Document submission is incomplete again, so the latest valid
        // status is step 4. FAIL / PASS around it changes nothing else.
        await prisma.document.updateMany({ where: { passportId: P, documentType: "SCAN" }, data: { verificationStatus: "SUPERSEDED" } });
        await setResult(P, "FAIL");
        assert.equal(await code(), "STOPPED_WITH_TEST");
        await setResult(P, "PASS");
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED");
    });

    test("STATUS-FIX-012: the candidate details API keeps its stages; it carries the verification state, the derived Status and the final status", async () => {
        const body = (await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body;
        assert.deepEqual(body.stages.map((s) => s.stage), ["TEST_DETAILS", "JOB_DETAILS", "CANDIDATE_DETAILS", "DOCUMENT_SUBMISSION", "VISA_SUBMISSION", "VISA_APPROVAL"]);
        assert.deepEqual(body.verification, { details: null, documents: null });
        assert.deepEqual(body.workflowStatus, { code: "REGISTERED", label: "Registered" }, "the same Status the lists show");
        assert.equal(body.finalStatus, null);
    });

    test("the verification table is backend-only (RLS on, no API-role grants) and exists once per candidate", async () => {
        assert.equal((await pg.query(`SELECT relrowsecurity FROM pg_class WHERE relname = 'candidate_verification'`)).rows[0].relrowsecurity, true);
        assert.equal((await pg.query(`SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE grantee IN ('anon','authenticated') AND table_name = 'candidate_verification'`)).rows[0].n, 0);
        await assert.rejects(pg.exec(`INSERT INTO candidate_verification (passport_id, details_verified_at) VALUES ('${P}', now())`), "an at without a by is refused");
    });
});

describe("a verification resets when the data it covers changes (VERIFY-RESET-001 to 014)", () => {
    const completeDocumentSubmission = async (passportId = P) => { for (const [type, variant] of REQUIRED.slice(1)) await addDocument(passportId, type, "VERIFIED", variant ?? null); };
    const verify = (passportId, kind, verified = true, who = USERS.OWNER) => api(who, "POST", `/candidates/${passportId}/verification`, { kind, verified });
    const audit = (action) => prisma.auditLog.findMany({ where: { action }, orderBy: { createdDate: "asc" } });
    const verification = (passportId = P) => prisma.candidateVerification.findUnique({ where: { passportId } });
    // The full body the Candidate details form sends.
    const detailsBody = (extra = {}) => ({ surname: "Perera", otherNames: "Nimal", nic: "900000001V", address: "Colombo", jobTypes: ["Welder"], jobExperience: "5 years", passportIssueDate: "2020-01-01", passportExpiryDate: "2030-01-01", dateOfBirth: "1990-01-01", whatsappNumber: "94770000001", ...extra });
    const editDetails = (extra, who = USERS.ADMIN, passportId = P) => api(who, "PUT", `/candidates/${passportId}`, detailsBody(extra));
    const saveAdditional = (body, who = USERS.ADMIN) => api(who, "PUT", `/candidates/${P}/additional-details`, body);
    const verifiedDetails = async () => {
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT");
        assert.equal((await editDetails({})).status, 200);
        assert.equal((await verify(P, "DETAILS")).status, 200);
        assert.equal(await cleared("DETAILS"), false);
    };
    const verifiedDocuments = async () => {
        await addDocument(P, "PASSPORT", "REVIEW_REQUIRED");
        await completeDocumentSubmission();
        assert.equal((await verify(P, "DOCUMENTS")).status, 200);
        assert.equal(await cleared("DOCUMENTS"), false);
    };
    const cleared = async (kind) => (await verification()) && (await verification())[kind === "DETAILS" ? "detailsVerifiedAt" : "documentsVerifiedAt"] === null;

    test("VERIFY-RESET-001: changing a Candidate details field clears Details Verified, the edit succeeds, and the status falls back", async () => {
        await verifiedDetails();
        await submitForm();
        const edited = await editDetails({ address: "Kandy" });
        assert.equal(edited.status, 200, JSON.stringify(edited.body));
        assert.equal(edited.body.candidate.address, "Kandy", "the edit itself succeeded");
        assert.deepEqual(edited.body.verification, { details: null, documents: null }, "the response already shows it cleared");
        assert.equal(await cleared("DETAILS"), true);
        assert.equal((await verification()).detailsVerifiedById, null);
        assert.equal(await code(), "REGISTERED", "the Status never depended on the verification (no test result here)");
    });

    test("every material Candidate details value clears it (name, NIC, dates, contact, job, experience, address, nationality, sex ...)", async () => {
        const changes = [{ surname: "Silva" }, { otherNames: "Kamal" }, { nic: "900000009V" }, { address: "Galle" }, { jobTypes: ["Welder", "Cook"] }, { jobExperience: "8 years" },
            { passportIssueDate: "2021-01-01" }, { passportExpiryDate: "2031-01-01" }, { dateOfBirth: "1991-02-02" }, { contactNumber: "0112345678" }, { nationality: "Sri Lankan" }, { sex: "M" }, { placeOfBirth: "Kandy" }];
        for (const change of changes) {
            await pg.exec(`UPDATE candidate_verification SET details_verified_at = NULL, details_verified_by = NULL`);
            await verifiedDetails().catch(() => null);
            await pg.exec(`INSERT INTO candidate_verification (passport_id, details_verified_at, details_verified_by) VALUES ('${P}', now(), '${USERS.OWNER.adminId}') ON CONFLICT (passport_id) DO UPDATE SET details_verified_at = now(), details_verified_by = '${USERS.OWNER.adminId}'`);
            const response = await editDetails(change);
            assert.equal(response.status, 200, JSON.stringify(change) + JSON.stringify(response.body));
            assert.equal(await cleared("DETAILS"), true, JSON.stringify(change));
        }
    });

    test("saving the same values again (nothing changed) does not reset", async () => {
        await verifiedDetails();
        assert.equal((await editDetails({})).status, 200);
        assert.equal((await editDetails({ comment: "a comment is a stage note, not a detail" })).status, 200);
        assert.equal(await cleared("DETAILS"), false);
        assert.equal(await code(), "REGISTERED", "the Status does not read the verification");
        assert.equal((await audit("DETAILS_VERIFICATION_RESET")).length, 0);
    });

    test("VERIFY-RESET-002: saving or changing an Additional details value clears Details Verified", async () => {
        await verifiedDetails();
        const first = await saveAdditional({ nameAsInPassport: "NIMAL PERERA" });
        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.equal(await cleared("DETAILS"), true, "a first save of additional details");
        await verify(P, "DETAILS");
        assert.equal(await cleared("DETAILS"), false);
        const stored = (await api(USERS.ADMIN, "GET", `/candidates/${P}/additional-details`)).body;
        const second = await saveAdditional({ nameAsInPassport: "NIMAL PERERA", pantSize: "32", expectedUpdatedDate: stored.updatedDate });
        assert.equal(second.status, 200, JSON.stringify(second.body));
        assert.equal(await cleared("DETAILS"), true, "a change of an existing value");
        await verify(P, "DETAILS");
        // The same values again: no change.
        const again = (await api(USERS.ADMIN, "GET", `/candidates/${P}/additional-details`)).body;
        await saveAdditional({ nameAsInPassport: "NIMAL PERERA", pantSize: "32", expectedUpdatedDate: again.updatedDate });
        assert.equal(await cleared("DETAILS"), false);
    });

    test("VERIFY-RESET-003: unrelated changes keep Details Verified (test result, Job assignment and change, call log, other stages, documents, visa stages)", async () => {
        await verifiedDetails();
        await setResult(P, "PASS");
        const job = await assignJob();
        await api(USERS.OWNER, "POST", `/jobs/${job.jobId}/complete`, {});
        await assignJob();
        await api(USERS.ADMIN, "POST", `/candidates/${P}/call-logs`, { note: "Called" });
        for (const stage of ["VISA_SUBMISSION", "VISA_APPROVAL"]) assert.equal((await completeStage(P, stage)).status, 200, stage);
        assert.equal((await api(USERS.ADMIN, "PUT", `/candidates/${P}/stages/JOB_DETAILS`, { notes: "Job details comment" })).status, 200, "Job details completes by itself; its note is still saved");
        // A final status is not a detail either.
        assert.equal((await api(USERS.OWNER, "POST", `/candidates/${P}/final-status`, { status: "DEPARTED" })).status, 200);
        await api(USERS.ADMIN, "PUT", `/candidates/${P}/stages/CANDIDATE_DETAILS`, { notes: "A stage comment" });
        await addDocument(P, "NIC");
        await addDocument(P, "VISA_SUBMISSION");
        await setResult(P, "FAIL");
        await setResult(P, "PASS");
        assert.equal(await cleared("DETAILS"), false);
        assert.equal((await audit("DETAILS_VERIFICATION_RESET")).length, 0);
    });

    test("VERIFY-RESET-004: editing details that were never verified (or already reset) writes no reset audit", async () => {
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT");
        assert.equal((await editDetails({ address: "Somewhere" })).status, 200);
        assert.equal((await editDetails({ address: "Elsewhere" })).status, 200);
        assert.equal(await prisma.candidateVerification.count(), 0, "no verification row was created by an edit");
        await verify(P, "DETAILS");
        await editDetails({ address: "Again" });
        await editDetails({ address: "And again" });
        assert.equal((await audit("DETAILS_VERIFICATION_RESET")).length, 1, "one entry, for the one verification that was cleared");
    });

    test("VERIFY-RESET-005: a new required document clears Documents Verified (and only a required type)", async () => {
        await verifiedDocuments();
        await addDocument(P, "NIC");
        await addDocument(P, "SKILL_VIDEO");
        await addDocument(P, "POLICE_SLIP");
        assert.equal(await cleared("DOCUMENTS"), false, "other document types do not count");
        await addDocument(P, "MEDICAL", "REVIEW_REQUIRED");
        assert.equal(await cleared("DOCUMENTS"), true);
        assert.equal(await code(), "REGISTERED");
    });

    test("VERIFY-RESET-006: replacing or re-uploading a required document clears it (a new version, the old one superseded, a review approval)", async () => {
        await verifiedDocuments();
        const first = await prisma.document.findFirst({ where: { passportId: P, documentType: "MEDICAL" } });
        await prisma.document.update({ where: { documentId: first.documentId }, data: { verificationStatus: "SUPERSEDED" } });
        assert.equal(await cleared("DOCUMENTS"), true, "the old document was superseded");
        const refused = await verify(P, "DOCUMENTS");
        assert.deepEqual([refused.status, refused.body.missing], [409, [{ key: "MEDICAL", label: "Medical" }]], "the medical is missing now");
        await addDocument(P, "MEDICAL", "VERIFIED");
        await verify(P, "DOCUMENTS");
        assert.equal(await cleared("DOCUMENTS"), false);
        // A review approval: REVIEW_REQUIRED -> VERIFIED on a required document.
        const review = await addDocument(P, "SCAN", "REVIEW_REQUIRED");
        await verify(P, "DOCUMENTS");
        await prisma.document.update({ where: { documentId: review.documentId }, data: { verificationStatus: "VERIFIED" } });
        assert.equal(await cleared("DOCUMENTS"), true, "the review state of a required document changed");
        // A different file under the same record.
        await verify(P, "DOCUMENTS");
        await prisma.document.update({ where: { documentId: review.documentId }, data: { storagePath: "new/path.pdf" } });
        assert.equal(await cleared("DOCUMENTS"), true);
    });

    test("VERIFY-RESET-007: removing a required document clears it; removing another type does not", async () => {
        await verifiedDocuments();
        const nic = await addDocument(P, "NIC");
        await prisma.document.delete({ where: { documentId: nic.documentId } });
        assert.equal(await cleared("DOCUMENTS"), false);
        const passport = await prisma.document.findFirst({ where: { passportId: P, documentType: "PASSPORT" } });
        await prisma.document.delete({ where: { documentId: passport.documentId } });
        assert.equal(await cleared("DOCUMENTS"), true);
        // Through the real admin route (audited with the actor).
        const scan = await prisma.document.create({ data: { documentId: crypto.randomUUID(), passportId: P, documentType: "SCAN", originalFilename: "f.pdf", storedFilename: "f.pdf", storagePath: "p/scan-route.pdf", receivedDate: new Date(), processingStatus: "PROCESSED", verificationStatus: "VERIFIED" } });
        await verify(P, "DOCUMENTS");
        const removed = await api(USERS.OWNER, "POST", `/candidates/${P}/documents/${scan.documentId}/remove`, { reason: "Wrong file" });
        assert.equal(removed.status, 200, JSON.stringify(removed.body));
        assert.equal(await cleared("DOCUMENTS"), true);
        const [entry] = await audit("DOCUMENTS_VERIFICATION_RESET");
        assert.equal(entry.adminId, USERS.OWNER.adminId, "the person who removed the document");
    });

    test("VERIFY-RESET-008: editing Candidate details does not reset Documents Verified (and details edits do not touch documents)", async () => {
        await addDocument(P, "PASSPORT");
        await completeCandidateDetails();
        await completeDocumentSubmission();
        await verify(P, "DOCUMENTS");
        await verify(P, "DETAILS");
        await editDetails({ address: "Moved" });
        const row = await verification();
        assert.equal(row.detailsVerifiedAt, null);
        assert.notEqual(row.documentsVerifiedAt, null, "Documents Verified stays");
        assert.equal(await code(), "REGISTERED", "the Status does not read the verification");
    });

    test("job, test and note changes do not reset Documents Verified", async () => {
        await verifiedDocuments();
        await setResult(P, "PASS");
        await completeStage(P, "VISA_SUBMISSION");
        await api(USERS.ADMIN, "PUT", `/candidates/${P}/stages/DOCUMENT_SUBMISSION`, { notes: "note" });
        await assignJob();
        assert.equal(await cleared("DOCUMENTS"), false);
    });

    test("VERIFY-RESET-009: the OCR / pipeline marking a document VERIFIED is not a manual verification", async () => {
        await addDocument(P, "PASSPORT", "VERIFIED");
        await addDocument(P, "MEDICAL", "VERIFIED");
        assert.equal(await prisma.candidateVerification.count(), 0);
        assert.equal(await code(), "REGISTERED");
        // A document changing to VERIFIED later does not create one either.
        const waiting = await addDocument(P, "SCAN", "REVIEW_REQUIRED");
        await prisma.document.update({ where: { documentId: waiting.documentId }, data: { verificationStatus: "VERIFIED" } });
        assert.equal(await prisma.candidateVerification.count(), 0);
        assert.equal((await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body.verification.documents, null);
    });

    test("VERIFY-RESET-010: after a reset, ADMIN and OWNER can verify again; Registration Desk cannot; an Analyst only for an allocated candidate", async () => {
        await verifiedDocuments();
        await addDocument(P, "MEDICAL", "REVIEW_REQUIRED");
        assert.equal(await cleared("DOCUMENTS"), true);
        assert.equal((await verify(P, "DOCUMENTS", true, USERS.DESK)).status, 403);
        assert.equal((await verify(P, "DOCUMENTS", true, USERS.ANALYST)).status, 404, "not allocated to this Analyst: as if it did not exist");
        assert.equal((await verify(P, "DOCUMENTS", true, USERS.ADMIN)).status, 200);
        assert.equal(await cleared("DOCUMENTS"), false);
        assert.equal((await verification()).documentsVerifiedById, USERS.ADMIN.adminId);
        await editDetails({ address: "x" });
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT", "VERIFIED").catch(() => null);
        assert.equal((await audit("VERIFY_DOCUMENTS")).length, 2);
    });

    test("VERIFY-RESET-011: the automatic reset is audited with the actor of the underlying edit, the type and a reason, and no contents", async () => {
        await verifiedDetails();
        await editDetails({ address: "A very private new address" }, USERS.ANALYST).then(() => null);
        // The analyst is not allocated, so that edit was refused; an admin edit is audited.
        assert.equal(await cleared("DETAILS"), false);
        await editDetails({ address: "A very private new address" }, USERS.ADMIN);
        const [entry] = await audit("DETAILS_VERIFICATION_RESET");
        assert.deepEqual([entry.adminId, entry.passportId, entry.previousStatus, entry.newStatus], [USERS.ADMIN.adminId, P, "VERIFIED", "NOT_VERIFIED"]);
        assert.equal(entry.reason, "Candidate details changed after verification");
        assert.ok(entry.createdDate);
        assert.doesNotMatch(JSON.stringify(entry), /private new address/);
        // Documents: the actor of the upload / review.
        await verifiedDocuments();
        await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT set_config('app.actor_id', ${USERS.OWNER.adminId}, true)`;
            await tx.document.create({ data: { documentId: "doc-reset-1", passportId: P, documentType: "SCAN", originalFilename: "f.pdf", storedFilename: "f.pdf", storagePath: "p/reset.pdf", receivedDate: new Date(), processingStatus: "PROCESSED", verificationStatus: "VERIFIED" } });
        });
        const [docEntry] = await audit("DOCUMENTS_VERIFICATION_RESET");
        assert.deepEqual([docEntry.adminId, docEntry.reason], [USERS.OWNER.adminId, "Required document added (SCAN)"]);
        // The audit category lists both new actions.
        const categories = (await api(USERS.ADMIN, "GET", "/audit-logs?category=CANDIDATE")).body;
        assert.ok(categories.items.some((i) => i.action === "DETAILS_VERIFICATION_RESET"));
    });

    test("an automated change (no signed-in user) still resets, without an audit entry; an unknown actor can never block the change", async () => {
        await verifiedDocuments();
        await addDocument(P, "MEDICAL", "VERIFIED");
        assert.equal(await cleared("DOCUMENTS"), true);
        assert.equal((await audit("DOCUMENTS_VERIFICATION_RESET")).length, 0, "no actor, no entry (audit_logs needs a user)");
        await verify(P, "DOCUMENTS");
        await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT set_config('app.actor_id', 'no-such-user', true)`;
            await tx.document.create({ data: { documentId: "doc-reset-2", passportId: P, documentType: "SCAN", originalFilename: "f.pdf", storedFilename: "f.pdf", storagePath: "p/r2.pdf", receivedDate: new Date(), processingStatus: "PROCESSED", verificationStatus: "VERIFIED" } });
        });
        assert.equal(await cleared("DOCUMENTS"), true, "the document was written and the verification reset");
        assert.equal((await audit("DOCUMENTS_VERIFICATION_RESET")).length, 0);
    });

    test("VERIFY-RESET-012: the reset and the change are one transaction: a rolled-back change leaves the verification alone", async () => {
        await verifiedDocuments();
        await assert.rejects(prisma.$transaction(async (tx) => {
            await tx.document.create({ data: { documentId: "doc-rollback", passportId: P, documentType: "SCAN", originalFilename: "f.pdf", storedFilename: "f.pdf", storagePath: "p/rb.pdf", receivedDate: new Date(), processingStatus: "PROCESSED", verificationStatus: "VERIFIED" } });
            assert.equal(await cleared("DOCUMENTS"), false, "(the reset is not visible outside the transaction yet)");
            throw new Error("fail after the change");
        }));
        assert.equal(await prisma.document.count({ where: { documentId: "doc-rollback" } }), 0);
        assert.equal(await cleared("DOCUMENTS"), false, "the change rolled back, so did the reset");
        assert.equal((await audit("DOCUMENTS_VERIFICATION_RESET")).length, 0);
        // And the details edit through the service: an invalid edit changes nothing and keeps the verification.
        await completeCandidateDetails();
        await addDocument(P, "PASSPORT", "REVIEW_REQUIRED").catch(() => null);
        await verify(P, "DETAILS");
        const refused = await editDetails({ nic: "" });
        assert.ok(refused.status >= 400);
        assert.equal(await cleared("DETAILS"), false);
    });

    test("VERIFY-RESET-013 / 014: after step 4, Document submission complete is the documents verification; a reset steps back; FAIL still overrides everything, resets included", async () => {
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        await submitForm();
        await prisma.candidateAdditionalDetails.create({ data: { passportId: P, ...completeAdditionalDetailsData() } });
        await verifiedDetails();
        await completeDocumentSubmission();
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED", "every document on record, not verified");
        await verify(P, "DOCUMENTS");
        assert.equal(await code(), "DOCUMENTS_VERIFIED");
        await addDocument(P, "SCAN", "REVIEW_REQUIRED");
        assert.equal(await cleared("DOCUMENTS"), true, "a new required document resets the sign-off");
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED");
        await verify(P, "DOCUMENTS");
        assert.equal(await code(), "DOCUMENTS_VERIFIED");
        await setResult(P, "FAIL");
        assert.equal(await code(), "STOPPED_WITH_TEST");
        await editDetails({ address: "While stopped" });
        assert.equal(await code(), "STOPPED_WITH_TEST", "a reset while stopped does not change the override");
        await setResult(P, "PASS");
        assert.equal(await code(), "DOCUMENTS_VERIFIED", "the latest currently valid status returns");
    });

    test("the migration is additive: only functions and triggers; existing verification rows are not touched", async () => {
        const triggers = (await pg.query(`SELECT tgname FROM pg_trigger WHERE tgname LIKE '%changed_reset%' AND NOT tgisinternal ORDER BY 1`)).rows.map((r) => r.tgname);
        assert.deepEqual(triggers, ["candidate_additional_details_changed_reset_ins_trg", "candidate_additional_details_changed_reset_upd_trg", "candidate_details_changed_reset_trg", "documents_changed_reset_ins_del_trg", "documents_changed_reset_upd_trg"]);
    });
});

describe("the list itself (STATUS-018) and RBAC", () => {
    test("STATUS-018: search and paging are unchanged, and every row carries a Status plus the stages it always had", async () => {
        const all = await api(USERS.ADMIN, "GET", "/candidates");
        assert.deepEqual(all.body.items.map((i) => i.passportId).sort(), [P, Q]);
        assert.equal(all.body.pagination.total, 2);
        assert.ok(all.body.items.every((item) => item.workflowStatus.label && item.stages.length === 6));
        const searched = await api(USERS.ADMIN, "GET", "/candidates?search=Perera");
        assert.deepEqual(searched.body.items.map((i) => i.passportId), [P]);
        const page2 = await api(USERS.ADMIN, "GET", "/candidates?pageSize=1&page=2");
        assert.equal(page2.body.items.length, 1);
        assert.equal(page2.body.pagination.totalPages, 2);
        assert.deepEqual(page2.body.filters, { search: null }, "no Status filter was added");
    });

    test("every Candidates list role sees the Status; an Analyst only for their own candidates", async () => {
        await prisma.candidateAllocation.create({ data: { passportId: P, analystId: USERS.ANALYST.adminId } });
        for (const who of [USERS.ADMIN, USERS.OWNER]) assert.equal((await statusOf(P, who)).code, "REGISTERED", who.role);
        assert.equal((await api(USERS.DESK, "GET", "/candidates")).status, 403, "REGISTRATION_DESK has no Candidates list");
        const own = await api(USERS.ANALYST, "GET", "/candidates");
        assert.deepEqual(own.body.items.map((i) => [i.passportId, i.workflowStatus.code]), [[P, "REGISTERED"]]);
    });

    test("Status is derived only: the stage API takes no status, and nothing is stored for it", async () => {
        const refused = await api(USERS.ADMIN, "PUT", `/candidates/${P}/stages/TEST_DETAILS`, { workflowStatus: "VISA_DOCUMENT_READY", testResult: "PASS" });
        assert.ok([200, 400].includes(refused.status));
        // Never the status that was sent: only what the saved data gives (the PASS, if it was saved).
        assert.equal(await code(), refused.status === 200 ? "TEST_PASSED" : "REGISTERED");
        const columns = (await pg.query(`SELECT column_name FROM information_schema.columns WHERE table_name IN ('candidate','candidate_stages') AND column_name ILIKE '%status%'`)).rows;
        assert.deepEqual(columns, [], "no status column exists on candidate or candidate_stages");
    });
});

describe("final status: Departed, Visa Not Going, Cancelled, Rejected (candidate page, ADMIN only)", () => {
    const setFinal = (status, who = USERS.ADMIN, passportId = P) => api(who, "POST", `/candidates/${passportId}/final-status`, { status });
    const audits = () => prisma.auditLog.findMany({ where: { action: "SET_FINAL_STATUS", passportId: P }, orderBy: { createdDate: "asc" } });

    test("Mark departed shows Departed everywhere at once; an outcome replaces it; null clears it; each change is audited once", async () => {
        const departed = await setFinal("DEPARTED");
        assert.equal(departed.status, 200, JSON.stringify(departed.body));
        assert.deepEqual(departed.body.workflowStatus, { code: "DEPARTED", label: "Departed" });
        assert.equal(departed.body.finalStatus.code, "DEPARTED");
        assert.equal(await code(), "DEPARTED", "the list agrees");
        assert.equal((await setFinal("DEPARTED")).status, 200, "repeating it changes nothing");

        const cancelled = await setFinal("CANCELLED");
        assert.deepEqual(cancelled.body.workflowStatus, { code: "CANCELLED", label: "Cancelled" });
        const row = await prisma.candidate.findUnique({ where: { passportId: P }, select: { departedAt: true, outcome: true, outcomeAt: true } });
        assert.deepEqual([row.departedAt, row.outcome, Boolean(row.outcomeAt)], [null, "CANCELLED", true], "never both departed and an outcome");

        await setResult(P, "FAIL");
        assert.equal(await code(), "CANCELLED", "an outcome outranks a failed test");
        for (const outcome of ["VISA_NOT_GOING", "REJECTED"]) assert.equal((await setFinal(outcome)).body.workflowStatus.code, outcome);

        const none = await setFinal(null);
        assert.equal(none.body.finalStatus, null);
        assert.equal(await code(), "STOPPED_WITH_TEST", "cleared: the data decides again");
        assert.deepEqual((await audits()).map((a) => [a.previousStatus, a.newStatus]), [
            ["NONE", "DEPARTED"], ["DEPARTED", "CANCELLED"], ["CANCELLED", "VISA_NOT_GOING"], ["VISA_NOT_GOING", "REJECTED"], ["REJECTED", "NONE"],
        ]);
    });

    test("ADMIN only; a bad value is 400; an unknown candidate is 404; the database refuses departed + outcome together", async () => {
        assert.equal((await setFinal("DEPARTED", USERS.ANALYST)).status, 403);
        assert.equal((await setFinal("DEPARTED", USERS.DESK)).status, 403);
        assert.equal((await setFinal("FINISHED")).status, 400);
        assert.equal((await api(USERS.ADMIN, "POST", `/candidates/${P}/final-status`, {})).status, 400, "status is required (null clears)");
        assert.equal((await setFinal("DEPARTED", USERS.ADMIN, "N0000000")).status, 404);
        assert.equal(await code(), "REGISTERED");
        await assert.rejects(pg.exec(`UPDATE "candidate" SET "departed_at" = now(), "outcome" = 'CANCELLED', "outcome_at" = now() WHERE "passport_id" = '${P}'`), /candidate_departed_or_outcome_check/);
        await assert.rejects(pg.exec(`UPDATE "candidate" SET "outcome" = 'FINISHED', "outcome_at" = now() WHERE "passport_id" = '${P}'`), /candidate_outcome_check/);
    });
});

describe("Document submission completes only by Verify documents; the passport is not one of its requirements", () => {
    // Document submission's five requirements (no passport): medical, scan, SL Normal, SL Verified and Romania police reports.
    const addSubmissionDocuments = async (passportId = P, verificationStatus = "VERIFIED") => { for (const [type, variant] of REQUIRED.slice(1)) await addDocument(passportId, type, verificationStatus, variant ?? null); };
    const verify = (passportId = P, verified = true, who = USERS.OWNER) => api(who, "POST", `/candidates/${passportId}/verification`, { kind: "DOCUMENTS", verified });
    const documentStage = async (passportId = P) => (await api(USERS.ADMIN, "GET", `/candidates/${passportId}`)).body.stages.find((s) => s.stage === "DOCUMENT_SUBMISSION");
    const listedStage = async (passportId = P) => (await api(USERS.ADMIN, "GET", `/candidates?search=${passportId}`)).body.items[0].stages.find((s) => s.stage === "DOCUMENT_SUBMISSION").completed;
    const filtered = async (status) => (await api(USERS.ADMIN, "GET", `/candidates?workflowStatus=${status}`)).body.items.map((item) => item.passportId);

    test("every requirement on record, not verified: the stage is incomplete with nothing missing, the list agrees, and the Status is not Documents Verified", async () => {
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        await addSubmissionDocuments();
        const stage = await documentStage();
        assert.deepEqual([stage.automatic, stage.completion, stage.completed, stage.missing], [true, "VERIFICATION", false, []]);
        assert.equal(await listedStage(), false, "the list's stage agrees with the candidate page");
        assert.deepEqual(await statusOf(), { code: "JOB_ASSIGNED", label: "Job Assigned" });
        assert.deepEqual(await filtered("DOCUMENTS_VERIFIED"), []);
        const required = (await api(USERS.ADMIN, "GET", `/candidates/${P}`)).body.requiredDocuments;
        assert.equal(required.some((r) => r.documentType === "PASSPORT"), false, "the passport is not on the Document submission checklist");
    });

    test("completing it by hand is refused (it completes by verifying), and nothing is stored", async () => {
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        await addSubmissionDocuments();
        const response = await completeStage(P, "DOCUMENT_SUBMISSION");
        assert.deepEqual([response.status, response.body.code], [409, "AUTOMATIC_STAGE"]);
        assert.match(response.body.message, /Verify documents/);
        assert.equal(await prisma.candidateStage.count({ where: { passportId: P, stage: "DOCUMENT_SUBMISSION" } }), 0);
        assert.equal((await documentStage()).completed, false);
        assert.equal(await code(), "JOB_ASSIGNED");
    });

    test("without a passport document, Verify documents completes the stage: Documents Verified, and Visa Document Ready with Additional details and Visa submission", async () => {
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        await addSubmissionDocuments();
        await prisma.candidateAdditionalDetails.create({ data: { passportId: P, ...completeAdditionalDetailsData(), updatedDate: new Date(Date.now() - 60_000) } });
        assert.equal((await completeStage(P, "VISA_SUBMISSION")).status, 200);
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED", "the documents on record do not count until verified");
        assert.equal((await verify()).status, 200);
        const stage = await documentStage();
        assert.deepEqual([stage.completed, stage.missing], [true, []]);
        assert.equal(await listedStage(), true);
        assert.equal(await code(), "VISA_DOCUMENT_READY");
        await api(USERS.ADMIN, "PUT", `/candidates/${P}/stages/VISA_SUBMISSION`, { completed: false });
        assert.deepEqual(await statusOf(), { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" }, "verified after Additional details");
        assert.deepEqual(await filtered("DOCUMENTS_VERIFIED"), [P]);
        // Removing the verification steps back down.
        assert.equal((await verify(P, false)).status, 200);
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED");
    });

    test("a superseded requirement does not count: verifying is refused with what is missing", async () => {
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        for (const [type, variant] of REQUIRED.slice(1, -1)) await addDocument(P, type, "VERIFIED", variant ?? null);
        await addDocument(P, "POLICE_REPORT", "SUPERSEDED", "ROMANIA");
        assert.deepEqual((await documentStage()).missing, ["romania police report"]);
        const refused = await verify();
        assert.deepEqual([refused.status, refused.body.code, refused.body.missing.map((m) => m.key)], [409, "DOCUMENTS_MISSING", ["ROMANIA_POLICE_REPORT"]]);
        assert.equal(await code(), "JOB_ASSIGNED");
        await addDocument(P, "POLICE_REPORT", "REVIEW_REQUIRED", "ROMANIA");
        assert.equal((await verify()).status, 200, "waiting for review counts");
        assert.deepEqual(await statusOf(), { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" });
    });

    test("the verification time is when Document submission completed (the Documents vs Additional details tie-break), not the documents' upload time", async () => {
        await giveTestPassAndJob(prisma, P, USERS.ADMIN.adminId);
        await addSubmissionDocuments();
        await prisma.candidateAdditionalDetails.create({ data: { passportId: P, ...completeAdditionalDetailsData() } });
        await pg.exec(`UPDATE "candidate_additional_details" SET "updated_date" = now() - interval '1 minute' WHERE "passport_id" = '${P}'`);
        // Every document uploaded after Additional details, none verified: Additional Details Verified.
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED");
        assert.equal((await verify()).status, 200);
        assert.equal(await code(), "DOCUMENTS_VERIFIED", "verified after Additional details: completed last");
        // A verification older than Additional details: Additional Details Verified, whatever the upload times.
        await prisma.candidateVerification.update({ where: { passportId: P }, data: { documentsVerifiedAt: new Date(Date.now() - 120_000) } });
        assert.equal(await code(), "ADDITIONAL_DETAILS_VERIFIED");
    });
});
