// scripts/auditWorkflowStatusTransition.mjs: the read-only dry run of the post-Job-Assigned Status order, run
// against a disposable PostgreSQL (PGlite, every migration applied), and its pure report over a signal
// matrix. Synthetic candidates only.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { giveTestPassAndJob } from "./helpers/visaPrerequisites.js";
import { ACK_VALUE, ACK_VARIABLE, allocationViewOf, auditWorkflowStatusTransition, previousWorkflowStatusCode, refusalReason, transitionReport } from "../scripts/auditWorkflowStatusTransition.mjs";
import { deriveCandidateWorkflowStatus } from "../src/services/candidateWorkflowStatus.js";

let database;
let prisma;

before(async () => { database = await createTestDatabase(); ({ prisma } = database); });
after(async () => database?.close());

// The passport and Document submission's five requirements (SL Normal included since the five-document rule).
const REQUIRED = [["PASSPORT"], ["MEDICAL"], ["SCAN"], ["POLICE_REPORT", "SL_NORMAL"], ["POLICE_REPORT", "SL_VERIFIED"], ["POLICE_REPORT", "ROMANIA"]];
let documents = 0;
const addAllDocuments = async (passportId) => {
    for (const [documentType, documentVariant = null] of REQUIRED) {
        documents += 1;
        await prisma.document.create({ data: {
            documentId: `doc-${documents}`, passportId, documentType, documentVariant, originalFilename: "f.pdf", storedFilename: "f.pdf",
            storagePath: `p/${documents}.pdf`, receivedDate: new Date(), processingStatus: "PROCESSED", verificationStatus: "VERIFIED",
        } });
    }
};

describe("workflow Status transition audit (read-only dry run)", () => {
    test("counts OLD -> NEW per manual / imported candidate, codes only, and writes nothing", async () => {
        const admin = await prisma.user.create({ data: { adminId: "u-admin", authUserId: "00000000-0000-4000-8000-000000000001", name: "Admin", email: "a@example.invalid", role: "ADMIN" } });
        await prisma.candidate.createMany({ data: [
            { passportId: "M0000001", uniqueId: "8001", firstName: "Manual" },
            { passportId: "M0000002", uniqueId: "8002", firstName: "Manual", departedAt: new Date() },
            { passportId: "M0000003", uniqueId: "8003", firstName: "Manual", otherName: "Three", nic: "900000003V", passportIssueDate: new Date("2020-01-01"), passportExpiryDate: new Date("2030-01-01"), job: "Welder", jobExperience: "5 years", whatsappNumber: "94770000003" },
            { passportId: "I0000001", uniqueId: "9001", firstName: "Imported" },
        ] });
        // Manual: every document but no test result (Registered); one departed (Completed view); one with a PASS, a Job and
        // the Candidate details stage complete, allocated (was Candidate Details Collected, now Candidate Details Verified).
        await addAllDocuments("M0000001");
        await giveTestPassAndJob(prisma, "M0000003", admin.adminId);
        await addAllDocuments("M0000003");
        await prisma.document.deleteMany({ where: { passportId: "M0000003", documentType: { not: "PASSPORT" } } });
        await prisma.candidateAllocation.create({ data: { passportId: "M0000003", analystId: admin.adminId } });
        // Imported: a PASS, a Job and VISA STATUS "Submit" (Visa Submitted, before and after).
        await giveTestPassAndJob(prisma, "I0000001", admin.adminId);
        await prisma.candidateStage.create({ data: { passportId: "I0000001", stage: "VISA_SUBMISSION", completed: true, completedAt: new Date() } });
        const importId = crypto.randomUUID();
        await prisma.candidateImport.create({ data: { importId, adminId: admin.adminId, fileName: "sheet.xlsx", status: "COMPLETED", totalRows: 1, chunkSize: 100, chunkHashes: [] } });
        await prisma.candidateImportChange.create({ data: {
            importId, chunkIndex: 0, entityType: "CANDIDATE", entityKey: "9001", candidateUniqueId: "9001", op: "CREATE", preExisting: false,
            rollbackAction: "NONE", changesDigest: "d",
        } });
        const counts = { candidates: await prisma.candidate.count(), stages: await prisma.candidateStage.count() };

        const result = await auditWorkflowStatusTransition(prisma);
        assert.deepEqual(result, {
            total: 4,
            changed: 1,
            manual: { candidates: 3, changed: 1, transitions: { "CANDIDATE_DETAILS_COLLECTED -> CANDIDATE_DETAILS_VERIFIED": 1, "DEPARTED -> DEPARTED": 1, "REGISTERED -> REGISTERED": 1 } },
            imported: { candidates: 1, changed: 0, transitions: { "VISA_SUBMITTED -> VISA_SUBMITTED": 1 } },
            views: {
                UNALLOCATED: { candidates: 2, changed: 0, transitions: { "REGISTERED -> REGISTERED": 1, "VISA_SUBMITTED -> VISA_SUBMITTED": 1 } },
                ALLOCATED: { candidates: 1, changed: 1, transitions: { "CANDIDATE_DETAILS_COLLECTED -> CANDIDATE_DETAILS_VERIFIED": 1 } },
                COMPLETED: { candidates: 1, changed: 0, transitions: { "DEPARTED -> DEPARTED": 1 } },
            },
        });
        assert.doesNotMatch(JSON.stringify(result), /M000|I000|8001|8002|8003|9001|Manual|Imported/, "no identifiers");
        assert.deepEqual({ candidates: await prisma.candidate.count(), stages: await prisma.candidateStage.count() }, counts);
    });

    test("the transaction is READ ONLY: a write inside it is refused", async () => {
        await assert.rejects(prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
            await tx.candidate.create({ data: { passportId: "X0000001", uniqueId: "9999", firstName: "X" } });
        }), /read-only/i);
    });

    test("in memory over a signal matrix: what moves, and what never does", () => {
        const flags = ["hasCurrentJob", "candidateDetailsCompleted", "formSubmitted", "additionalDetailsStarted", "additionalDetailsCompleted", "documentSubmissionCompleted", "visaSubmitted", "visaApproved", "departed"];
        const T1 = new Date("2026-11-01T00:00:00Z");
        const T2 = new Date("2026-11-02T00:00:00Z");
        const entries = [];
        for (const testResult of [null, "PASS", "FAIL"]) {
            for (let mask = 0; mask < 2 ** flags.length; mask += 1) {
                for (const [documentSubmissionAt, additionalDetailsAt] of [[T1, T2], [T2, T1], [T1, T1]]) {
                    const signals = { testResult, documentSubmissionAt, additionalDetailsAt, ...Object.fromEntries(flags.map((flag, i) => [flag, Boolean(mask & (1 << i))])) };
                    const before = previousWorkflowStatusCode(signals);
                    const after = deriveCandidateWorkflowStatus(signals).code;
                    // The three stages count independently once Job Assigned holds (no Candidate details gate).
                    const gate = testResult === "PASS" && signals.hasCurrentJob;
                    // Up to Job Assigned, the sheet-driven states and the overrides: unchanged.
                    if (!gate || signals.visaApproved || signals.departed || testResult === "FAIL") assert.equal(after, before, JSON.stringify(signals));
                    // Visa Submitted stays only while none of Candidate details, Documents, Additional details counts (after
                    // Job Assigned); with any complete it moves to that stage's status (plain, or its Form Submitted /
                    // Additional Details Collected sub-status) / Visa Document Ready.
                    const laterDone = gate && (signals.candidateDetailsCompleted || signals.documentSubmissionCompleted || signals.additionalDetailsCompleted);
                    const derived = deriveCandidateWorkflowStatus(signals);
                    if (before === "VISA_SUBMITTED") {
                        if (laterDone) assert.ok(["CANDIDATE_DETAILS_VERIFIED", "DOCUMENTS_VERIFIED", "ADDITIONAL_DETAILS_VERIFIED", "VISA_DOCUMENT_READY"].includes(derived.group?.code ?? after), JSON.stringify(signals));
                        else assert.equal(after, "VISA_SUBMITTED", JSON.stringify(signals));
                    }
                    // Job Assigned with none of the three complete: plain Job Assigned (the form alone shows nothing).
                    if (gate && !laterDone && !signals.visaSubmitted && !signals.visaApproved && !signals.departed) assert.deepEqual(derived, { code: "JOB_ASSIGNED", label: "Job Assigned" }, JSON.stringify(signals));
                    // Documents complete, Additional details not (after Job Assigned, not an override; Candidate details either
                    // way): the form progress is a sub-status of Documents Verified.
                    const live = testResult === "PASS" && !signals.visaApproved && !signals.departed;
                    if (live && gate && signals.documentSubmissionCompleted && !signals.additionalDetailsCompleted) {
                        if (signals.formSubmitted) {
                            assert.equal(after, signals.additionalDetailsStarted ? "ADDITIONAL_DETAILS_COLLECTED" : "FORM_SUBMITTED", JSON.stringify(signals));
                            assert.equal(derived.group?.code, "DOCUMENTS_VERIFIED", JSON.stringify(signals));
                        } else {
                            assert.deepEqual(derived, { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" }, JSON.stringify(signals));
                        }
                    }
                    if (derived.group) {
                        assert.equal(derived.group.code, signals.documentSubmissionCompleted ? "DOCUMENTS_VERIFIED" : "CANDIDATE_DETAILS_VERIFIED", JSON.stringify(signals));
                        assert.ok(gate && !signals.additionalDetailsCompleted && signals.formSubmitted, JSON.stringify(signals));
                    }
                    // Documents and Additional details both complete, no Visa submission: the one completed last
                    // (a tie is Additional Details Verified), whatever Candidate details.
                    if (live && gate && signals.documentSubmissionCompleted && signals.additionalDetailsCompleted && !signals.visaSubmitted) {
                        assert.equal(after, documentSubmissionAt > additionalDetailsAt ? "DOCUMENTS_VERIFIED" : "ADDITIONAL_DETAILS_VERIFIED", JSON.stringify(signals));
                    }
                    if (after === "VISA_SUBMITTED") assert.ok(signals.visaSubmitted && !laterDone, JSON.stringify(signals));
                    if (before === "VISA_DOCUMENT_READY") assert.equal(after, "VISA_DOCUMENT_READY");
                    assert.notEqual(after, "CANDIDATE_DETAILS_COLLECTED");
                    entries.push({ signals, imported: mask % 2 === 0, view: ["UNALLOCATED", "ALLOCATED", "COMPLETED"][mask % 3] });
                }
            }
        }
        const report = transitionReport(entries);
        assert.equal(report.total, entries.length);
        assert.equal(report.manual.candidates + report.imported.candidates, entries.length);
        assert.equal(Object.values(report.views).reduce((n, view) => n + view.candidates, 0), entries.length);
        const sum = (transitions) => Object.values(transitions).reduce((n, count) => n + count, 0);
        assert.equal(sum(report.manual.transitions) + sum(report.imported.transitions), entries.length);
        assert.ok(report.changed > 0 && report.changed < entries.length);
        // Pure: the same entries give the same report.
        assert.deepEqual(transitionReport(entries), report);
        const empty = { candidates: 0, changed: 0, transitions: {} };
        assert.deepEqual(transitionReport([]), { total: 0, changed: 0, manual: empty, imported: empty, views: { UNALLOCATED: empty, ALLOCATED: empty, COMPLETED: empty } });
        assert.deepEqual(["CANCELLED", "REJECTED", "VISA_NOT_GOING", null].map((outcome) => allocationViewOf({ outcome, allocation: null })), ["COMPLETED", "COMPLETED", "UNALLOCATED", "UNALLOCATED"]);
        assert.equal(allocationViewOf({ departedAt: new Date(), allocation: { analystId: "a" } }), "COMPLETED");
        assert.equal(allocationViewOf({ allocation: { analystId: "a" } }), "ALLOCATED");
    });

    test("refuses production and non-local hosts unless acknowledged", () => {
        assert.match(refusalReason({ NODE_ENV: "production", DATABASE_URL: "postgresql://u@localhost/db" }), /production/);
        assert.match(refusalReason({ DATABASE_URL: "postgresql://u@db.remote.example/db" }), /not a local database/);
        assert.match(refusalReason({}), /not set/);
        assert.equal(refusalReason({ DATABASE_URL: "postgresql://u@127.0.0.1:5432/db" }), null);
        assert.equal(refusalReason({ NODE_ENV: "production", DATABASE_URL: "postgresql://u@db.remote.example/db", [ACK_VARIABLE]: ACK_VALUE }), null);
        assert.doesNotMatch(refusalReason({ DATABASE_URL: "postgresql://secret@db.remote.example/db" }), /secret|remote/, "never echoes the URL");
    });
});
