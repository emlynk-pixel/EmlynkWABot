// Bulk candidate import: the process columns of the legacy sheet, end to end on a real PostgreSQL
// (PGlite, every migration): OFFICER -> allocation, the new errors / warnings and their messages,
// VISA STATUS -> stages, Interview -> the Test details stage and the Test ID, COMPANY / AGENT /
// COMPANY NUMBER -> Clients and Agents, re-import idempotency, and the API's roles.
// SYNTHETIC candidates, users, Clients and Agents only.
import "./helpers/importLedgerKey.js";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { authIdFor, fakeVerifyAccessToken, tokenFor } from "./helpers/fakeSupabaseAuth.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createRequireActiveUser } from "../src/middleware/requireActiveUser.js";
import { abortImport, chunkRows, commitChunk, finishImport, previewImport } from "../src/services/candidateImportService.js";
import { ISSUE_CATALOG, describeIssues } from "../src/services/candidateImportIssues.js";
import { normalizeTestResult, normalizeVisaStatus } from "../src/services/candidateImportNormalizers.js";
import { formatTestId } from "../src/services/testId.js";
import { WORKFLOW_STATUS_SELECT, candidateWorkflowStatuses, updateStage } from "../src/services/candidateService.js";
import { createJob } from "../src/services/jobService.js";
import { listAllocationAnalysts, listAllocationCandidates, unassignCandidates } from "../src/services/workAllocationService.js";

const ADMIN = { adminId: "admin-ADMIN", role: "ADMIN", name: "ADMIN" };
// id -> [name, role, status]. First names: john (one active Analyst), mary (an Admin), owen (the
// Owner), kamal (inactive only), nimal (two active users), tara (a Team Lead).
const USERS = {
    "admin-ADMIN": ["Admin User", "ADMIN", "ACTIVE"],
    "admin-OWNER": ["Owen Owner", "OWNER", "ACTIVE"],
    "u-john": ["John Silva", "ANALYST", "ACTIVE"],
    "u-mary": ["Mary Perera", "ADMIN", "ACTIVE"],
    "u-kamal": ["Kamal Inactive", "ANALYST", "INACTIVE"],
    "u-nimal1": ["Nimal One", "ANALYST", "ACTIVE"],
    "u-nimal2": ["nimal Two", "TEAM_LEAD", "ACTIVE"],
    "u-tara": ["Tara Lead", "TEAM_LEAD", "ACTIVE"],
    "admin-ANALYST": ["Ann Analyst", "ANALYST", "ACTIVE"],
    "admin-TEAM_LEAD": ["Tim Lead", "TEAM_LEAD", "ACTIVE"],
    "admin-REGISTRATION_DESK": ["Rita Desk", "REGISTRATION_DESK", "ACTIVE"],
    "admin-JOB_HANDLER": ["Jay Handler", "JOB_HANDLER", "ACTIVE"],
};
const HEADERS = ["PASSPORT NUMBER", "SURNAME", "OTHER NAME", "NIC NUMBER", "WHATSAPP NUMBER", "JOB ROLE", "OFFICER", "VISA STATUS",
    "INTERVIEW DATE", "INTERVIEW PASS FAIL", "COMPANY", "COMPANY NUMBER", "AGENT"];
const TODAY = new Date("2026-11-04T06:00:00Z");

let database;
let prisma;
let pg;
let server;
let baseUrl;

before(async () => {
    database = await createTestDatabase();
    ({ prisma, pg } = database);
    for (const [adminId, [name, role, status]] of Object.entries(USERS)) {
        await prisma.user.create({ data: { adminId, authUserId: authIdFor(adminId), name, email: `${adminId}@example.invalid`, role, status } });
    }
    await prisma.jobType.upsert({ where: { code: "PLASTER" }, create: { code: "PLASTER", name: "PLASTER" }, update: {} }).catch(() => null);
    const app = express();
    app.use("/api/admin", createAdminRouter({ db: prisma, requireAdmin: createRequireActiveUser({ db: prisma, verifyAccessToken: fakeVerifyAccessToken }), apiLimiter: (req, res, next) => next() }));
    app.use((error, req, res, next) => res.status(500).json({ message: "Internal server error" })); // eslint-disable-line no-unused-vars
    await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await database?.close();
});
beforeEach(async () => {
    await pg.exec(`
        DELETE FROM "candidate_import"; DELETE FROM "candidate_allocation"; DELETE FROM "candidate_verification"; DELETE FROM "candidate_additional_details";
        DELETE FROM "job_candidate"; DELETE FROM "job_job_type"; DELETE FROM "job"; DELETE FROM "candidate_stages"; DELETE FROM "candidate";
        DELETE FROM "agent_client"; DELETE FROM "client"; DELETE FROM "agent"; DELETE FROM "sheet_sync_queue"; DELETE FROM "sheet_sync_runs";
    `);
});

const pad = (n, width) => String(n).padStart(width, "0");
const passportOf = (i) => `N8${pad(i, 6)}`;
function row(i, overrides = {}) {
    return {
        rowNumber: i + 1,
        values: {
            "PASSPORT NUMBER": passportOf(i), SURNAME: `SYNTHSURNAME${i}`, "OTHER NAME": `SYNTH GIVEN ${i}`, "NIC NUMBER": `${700000000 + i}V`,
            "WHATSAPP NUMBER": `076${pad(i, 7)}`, "JOB ROLE": "Plaster", OFFICER: "John", "VISA STATUS": "", "INTERVIEW DATE": "", "INTERVIEW PASS FAIL": "",
            COMPANY: "", "COMPANY NUMBER": "", AGENT: "",
            ...overrides,
        },
    };
}
const renumber = (rows) => rows.map((r, k) => ({ ...r, rowNumber: k + 2 }));
const preview = (rows) => previewImport({ db: prisma, actor: ADMIN, fileName: "legacy.xlsx", headers: HEADERS, rows, now: TODAY });
async function importRows(rows) {
    const p = await preview(rows);
    const chunks = [];
    for (const [index, chunk] of chunkRows(rows, p.chunkSize).entries()) chunks.push(await commitChunk({ db: prisma, actor: ADMIN, importId: p.importId, chunkIndex: index, rows: chunk, now: TODAY }));
    const finished = await finishImport({ db: prisma, actor: ADMIN, importId: p.importId });
    return { preview: p, chunks, finished };
}
const issuesOf = (p, rowNumber) => p.rowIssues.find((r) => r.rowNumber === rowNumber) ?? { errors: [], warnings: [] };
const allocationOf = async (i) => (await prisma.candidateAllocation.findUnique({ where: { passportId: passportOf(i) } }))?.analystId ?? null;
const statusOf = async (i) => {
    const users = await prisma.candidate.findMany({ where: { passportId: passportOf(i) }, select: WORKFLOW_STATUS_SELECT });
    return (await candidateWorkflowStatuses(prisma, users)).get(passportOf(i)).code;
};
const stageOf = (i, stage) => prisma.candidateStage.findUnique({ where: { passportId_stage: { passportId: passportOf(i), stage } } });

// ---------------------------------------------------------------- OFFICER

describe("OFFICER -> automatic allocation", () => {
    test("1-3. matched by first name, case-insensitively and with spaces trimmed; the candidate is assigned", async () => {
        const rows = renumber([row(1, { OFFICER: "John" }), row(2, { OFFICER: "  jOHN   " }), row(3, { OFFICER: "john Silva" })]);
        const { preview: p, chunks } = await importRows(rows);
        assert.equal(p.summary.allocations, 3);
        assert.deepEqual(p.actions.officers, [{ sheetName: "John", userName: "John Silva", rows: 3 }]);
        assert.equal(chunks[0].counts.allocated, 3);
        for (const i of [1, 2, 3]) assert.equal(await allocationOf(i), "u-john");
        const audits = await prisma.auditLog.findMany({ where: { action: "ASSIGN_CANDIDATE", passportId: { in: [1, 2, 3].map(passportOf) } } });
        assert.equal(audits.length, 3, "the allocation history is written like a manual allocation");
    });

    test("any active role can be the officer (Admin, Owner, Team Lead)", async () => {
        await importRows(renumber([row(1, { OFFICER: "Mary" }), row(2, { OFFICER: "Owen" }), row(3, { OFFICER: "Tara" })]));
        assert.deepEqual([await allocationOf(1), await allocationOf(2), await allocationOf(3)], ["u-mary", "admin-OWNER", "u-tara"]);
    });

    test("4-6. unmatched, ambiguous and inactive officers are WARNINGS: the rows are imported unallocated; nobody is guessed", async () => {
        const rows = renumber([row(1, { OFFICER: "Nobody" }), row(2, { OFFICER: "Nimal" }), row(3, { OFFICER: "Kamal" }), row(4, { OFFICER: "" })]);
        const { preview: p, chunks, finished } = await importRows(rows);
        assert.deepEqual(issuesOf(p, 2), { rowNumber: 2, errors: [], warnings: ["Officer does not match a system user: assignment not changed (a new candidate is imported unallocated)"] });
        assert.deepEqual(issuesOf(p, 3), { rowNumber: 3, errors: [], warnings: ["Officer matches more than one active user with that first name: assignment not changed"] });
        assert.deepEqual(issuesOf(p, 4), { rowNumber: 4, errors: [], warnings: ["Officer matches a user who is not active: assignment not changed"] });
        assert.deepEqual(issuesOf(p, 5), { rowNumber: 5, errors: [], warnings: ["Officer is missing: the candidate is not assigned"] });
        assert.equal(p.summary.invalid, 0);
        assert.deepEqual(p.problems.find((problem) => problem.rowNumber === 2).codes, ["OFFICER_NOT_FOUND"]);
        assert.equal(chunks[0].counts.created, 4, "every row is imported (unassigned)");
        assert.equal(await prisma.candidateAllocation.count(), 0);
        for (const result of [p, chunks[0], finished]) assert.deepEqual(result.unmatchedOfficers, [{ name: "Nobody", rows: 1 }]);
    });

    test("an existing candidate whose sheet officer is ambiguous, inactive or unknown keeps its holder (warning only)", async () => {
        await importRows(renumber([row(81), row(82), row(83)]));
        const { preview: p, chunks } = await importRows(renumber([row(81, { OFFICER: "Nimal" }), row(82, { OFFICER: "Kamal" }), row(83, { OFFICER: "Nobody" })]));
        assert.deepEqual([p.summary.invalid, p.summary.reassignments, chunks[0].counts.reassigned], [0, 0, 0]);
        assert.deepEqual(await Promise.all([81, 82, 83].map(allocationOf)), ["u-john", "u-john", "u-john"]);
    });

    test("no unmatched officer: unmatchedOfficers is an empty list in the preview and the commit results", async () => {
        const { preview: p, chunks, finished } = await importRows(renumber([row(221, { OFFICER: "John" }), row(222, { OFFICER: "" })]));
        for (const result of [p, chunks[0], finished]) assert.deepEqual(result.unmatchedOfficers, []);
    });

    test("unmatched officers are listed once per name (any case and spacing, first spelling), with their rows; the rows land in their views", async () => {
        // Passports of their own: this suite keeps audit_logs between tests.
        const rows = renumber([
            row(201, { OFFICER: "Zed Person", "VISA STATUS": "departed " }),
            row(202, { OFFICER: "  zed   person ", "VISA STATUS": "DEPARTED" }),
            row(203, { OFFICER: "Nobody", "VISA STATUS": " Cancelled" }),
            row(204, { OFFICER: "NOBODY", "VISA STATUS": "rejected" }),
            row(205, { OFFICER: "Nobody", "VISA STATUS": "Got Visa Not Going" }),
            row(206, { OFFICER: "Nobody" }),
            row(207, { OFFICER: "John", "VISA STATUS": "Departed" }),
            row(208, { OFFICER: "Ghost", "JOB ROLE": "" }), // an ERROR row for its own reason: not imported, not listed
        ]);
        const { preview: p, chunks, finished } = await importRows(rows);
        const expected = [{ name: "Zed Person", rows: 2 }, { name: "Nobody", rows: 4 }];
        for (const result of [p, chunks[0], finished]) assert.deepEqual(result.unmatchedOfficers, expected);
        assert.equal(chunks[0].counts.created, 7);
        assert.deepEqual(await Promise.all([201, 202, 203, 204, 205, 206].map(allocationOf)), [null, null, null, null, null, null]);
        assert.equal(await allocationOf(207), "u-john");
        assert.deepEqual(await Promise.all([201, 202, 203, 204, 205, 206, 207].map(statusOf)), ["DEPARTED", "DEPARTED", "CANCELLED", "REJECTED", "VISA_NOT_GOING", "REGISTERED", "DEPARTED"]);
        const view = async (status) => (await listAllocationCandidates({ db: prisma, params: { page: 1, pageSize: 100, status } })).items.map((item) => item.passportId).sort();
        assert.deepEqual(await view("COMPLETED"), [201, 202, 203, 204, 207].map(passportOf).sort(), "Departed, Cancelled and Rejected are completed, allocated or not");
        assert.deepEqual(await view("UNALLOCATED"), [205, 206].map(passportOf).sort(), "Visa Not Going is not completed");
        assert.deepEqual(await view("ALLOCATED"), []);
        const counts = await listAllocationAnalysts({ db: prisma });
        assert.deepEqual([counts.unallocatedCount, counts.completedCount], [2, 5]);
    });

    test("an officer removed after the preview: the row is still imported at commit, unallocated, and listed as unmatched", async () => {
        await prisma.user.create({ data: { adminId: "u-zara", authUserId: authIdFor("u-zara"), name: "Zara Temp", email: "u-zara@example.invalid", role: "ANALYST", status: "ACTIVE" } });
        const rows = renumber([row(211, { OFFICER: "Zara" })]);
        const p = await preview(rows);
        assert.deepEqual(p.unmatchedOfficers, []);
        await prisma.user.delete({ where: { adminId: "u-zara" } });
        const result = await commitChunk({ db: prisma, actor: ADMIN, importId: p.importId, chunkIndex: 0, rows, now: TODAY });
        assert.deepEqual([result.counts.created, result.counts.invalid, result.counts.failed], [1, 0, 0]);
        assert.deepEqual(result.unmatchedOfficers, [{ name: "Zara", rows: 1 }]);
        assert.equal(await allocationOf(211), null);
    });

    test("7/8. the same officer again adds nothing; another officer REASSIGNS the candidate (audited like a manual reassignment)", async () => {
        await importRows(renumber([row(71, { OFFICER: "John" })]));
        const audits = (action) => prisma.auditLog.findMany({ where: { action, passportId: passportOf(71) } });
        assert.equal((await audits("ASSIGN_CANDIDATE")).length, 1);
        const again = await importRows(renumber([row(71, { OFFICER: "John" })]));
        assert.equal(again.preview.summary.noChange, 1);
        assert.equal(again.chunks[0].counts.allocated, 0);
        assert.equal((await audits("ASSIGN_CANDIDATE")).length + (await audits("REASSIGN_CANDIDATE")).length, 1);
        const other = await importRows(renumber([row(71, { OFFICER: "Mary" })]));
        assert.deepEqual(issuesOf(other.preview, 2).warnings, ["Candidate was assigned to another user: reassigned to this Officer"]);
        assert.deepEqual([other.preview.summary.allocations, other.preview.summary.reassignments], [0, 1]);
        assert.deepEqual([other.preview.actions.officerAssignments, other.preview.actions.officerReassignments], [[], [{ userName: "Mary Perera", rows: 1 }]]);
        assert.deepEqual([other.chunks[0].counts.allocated, other.chunks[0].counts.reassigned, other.finished.counts.reassigned], [0, 1, 1]);
        assert.equal(await allocationOf(71), "u-mary");
        const [reassign] = await audits("REASSIGN_CANDIDATE");
        assert.deepEqual([reassign.previousStatus, reassign.newStatus, reassign.reason], ["ALLOCATED", "ALLOCATED", "Assigned to Mary Perera"]);
        assert.deepEqual([JSON.parse(reassign.previousValue), JSON.parse(reassign.newValue)], [{ analystId: "u-john", name: "John Silva" }, { analystId: "u-mary", name: "Mary Perera" }]);
    });

    test("departed and cancelled candidates are reassigned to the sheet's officer too", async () => {
        await importRows(renumber([row(91, { "VISA STATUS": "Departed" }), row(92, { "VISA STATUS": "Cancelled" })]));
        const { chunks } = await importRows(renumber([row(91, { OFFICER: "Tara", "VISA STATUS": "Departed" }), row(92, { OFFICER: "Tara", "VISA STATUS": "Cancelled" })]));
        assert.equal(chunks[0].counts.reassigned, 2);
        assert.deepEqual([await allocationOf(91), await allocationOf(92)], ["u-tara", "u-tara"]);
    });

    test("verified details: the sheet's officer is not applied (no reassignment), only reported", async () => {
        await importRows(renumber([row(93)]));
        await prisma.candidateVerification.create({ data: { passportId: passportOf(93), detailsVerifiedAt: new Date(), detailsVerifiedById: "admin-ADMIN" } });
        const { preview: p, chunks } = await importRows(renumber([row(93, { OFFICER: "Mary" })]));
        assert.ok(issuesOf(p, 2).warnings.includes("Candidate is already assigned to another user: not reassigned"));
        assert.ok(!issuesOf(p, 2).warnings.includes("Candidate was assigned to another user: reassigned to this Officer"));
        assert.deepEqual([p.summary.reassignments, chunks[0].counts.reassigned ?? 0], [0, 0]);
        assert.equal(await allocationOf(93), "u-john");
    });

    test("an officer deactivated after the preview: the row is still imported at commit (a warning), nothing is assigned to them", async () => {
        const rows = renumber([row(1, { OFFICER: "Tara" })]);
        const p = await preview(rows);
        await prisma.user.update({ where: { adminId: "u-tara" }, data: { status: "INACTIVE" } });
        try {
            const result = await commitChunk({ db: prisma, actor: ADMIN, importId: p.importId, chunkIndex: 0, rows, now: TODAY });
            assert.deepEqual([result.counts.created, result.counts.invalid, result.counts.failed, result.counts.allocated], [1, 0, 0, 0], "re-checked at commit: now not active");
            assert.equal(await allocationOf(1), null);
        } finally {
            await prisma.user.update({ where: { adminId: "u-tara" }, data: { status: "ACTIVE" } });
        }
    });

    test("Work Allocation lists a candidate held by a non-Analyst officer and can unassign it", async () => {
        await importRows(renumber([row(1, { OFFICER: "Mary" })]));
        const list = await listAllocationCandidates({ db: prisma, params: { page: 1, pageSize: 100, status: "ALLOCATED" } });
        assert.deepEqual(list.items.map((item) => [item.passportId, item.analyst.name, item.analyst.active]), [[passportOf(1), "Mary Perera", true]], "an ACTIVE Admin holder is not shown as inactive");
        const analysts = await listAllocationAnalysts({ db: prisma });
        assert.deepEqual(analysts.unavailableAnalysts.map((a) => [a.name, a.assignedCount]), [["Mary Perera", 1]]);
        await unassignCandidates({ db: prisma, actor: ADMIN, candidateIds: [passportOf(1)] });
        assert.equal(await allocationOf(1), null);
    });
});

// ---------------------------------------------------------------- validation

describe("errors and warnings", () => {
    test("9-14. missing passport / job role are errors (a Cancelled visa is a status, not an error); passport format, missing and invalid NIC are reported", async () => {
        const rows = renumber([
            row(1, { "PASSPORT NUMBER": "" }), row(2, { "JOB ROLE": "" }), row(3, { "VISA STATUS": " cancelled " }),
            row(4, { "PASSPORT NUMBER": "N80000044" }), row(5, { "NIC NUMBER": "" }), row(6, { "NIC NUMBER": "12345" }),
        ]);
        const p = await preview(rows);
        assert.deepEqual(issuesOf(p, 2).errors, ["Passport number is missing"]);
        assert.deepEqual(issuesOf(p, 3).errors, ["Job role is missing"]);
        assert.deepEqual(issuesOf(p, 4).errors, [], "a Cancelled row is imported with the Cancelled status");
        assert.deepEqual(issuesOf(p, 5), { rowNumber: 5, errors: [], warnings: ["Passport number is in the old format (8 digits)"] });
        assert.deepEqual(issuesOf(p, 6).warnings, ["NIC number is missing"]);
        assert.deepEqual(issuesOf(p, 7).warnings, ["NIC NUMBER format is invalid"]);
        assert.equal(p.summary.invalid, 2);
        // A passport in no known format stays an ERROR (it is the identity key).
        assert.deepEqual(issuesOf(await preview(renumber([row(1, { "PASSPORT NUMBER": "X12" })])), 2).errors, ["Passport number format is invalid (P or N followed by 7 digits)"]);
    });

    test("25/28. rowIssues and the problems table carry the same messages; no cell value is in them", async () => {
        const rows = renumber([row(1, { "NIC NUMBER": "", OFFICER: "Nobody", "JOB ROLE": "" }), row(2, { "NIC NUMBER": "12345", "WHATSAPP NUMBER": "" })]);
        const p = await preview(rows);
        for (const problem of p.problems) {
            const issues = issuesOf(p, problem.rowNumber);
            assert.deepEqual([problem.errors, problem.warnings], [issues.errors, issues.warnings]);
        }
        assert.deepEqual(issuesOf(p, 2).errors, ["Job role is missing"], "an invalid row stops at its own errors (the officer is not looked up)");
        assert.deepEqual(issuesOf(p, 2).warnings, ["NIC number is missing"]);
        assert.deepEqual(issuesOf(p, 3).warnings, ["NIC NUMBER format is invalid", "WhatsApp number is missing"]);
        const text = JSON.stringify(p.rowIssues);
        for (const secret of [passportOf(1), passportOf(2), "SYNTHSURNAME", "12345", "Nobody"]) assert.ok(!text.includes(secret), secret);
    });

    test("every code the importer emits has a message and a severity; the same message is listed once", () => {
        for (const [code, entry] of Object.entries(ISSUE_CATALOG)) {
            assert.ok(["ERROR", "WARNING"].includes(entry.severity), code);
            assert.ok(entry.message.length > 5, code);
        }
        assert.deepEqual(describeIssues([{ field: "nic", code: "MISSING_NIC" }, { field: "nic", code: "MISSING_NIC" }]), { errors: [], warnings: ["NIC number is missing"] });
        assert.deepEqual(describeIssues([{ field: "dateOfBirth", code: "INVALID_DATE" }]).warnings, ["BIRTH DATE is not a valid date (use DD.MM.YYYY)"]);
    });
});

// ---------------------------------------------------------------- visa

describe("VISA STATUS", () => {
    test("29/30. Submit -> Visa submission completed (VISA SUBMITTED), Departed -> recorded departed (DEPARTED)", async () => {
        assert.deepEqual(normalizeVisaStatus("  submit "), { value: "VISA_SUBMITTED" });
        assert.deepEqual(normalizeVisaStatus("DEPARTED"), { value: "DEPARTED" });
        assert.deepEqual(normalizeVisaStatus("Approved"), { value: null, warning: "UNKNOWN_VISA_STATUS" });
        // Every VISA STATUS value of the sample workbook, as written there: each one is a Status.
        assert.deepEqual(normalizeVisaStatus("NOT SUBMIT"), { value: null }, "no visa step yet: nothing to do, nothing to report");
        assert.deepEqual(normalizeVisaStatus(" not submit "), { value: null });
        assert.deepEqual(normalizeVisaStatus("SUBMIT"), { value: "VISA_SUBMITTED" });
        assert.deepEqual(normalizeVisaStatus("CANCELED"), { value: "CANCELLED" });
        assert.deepEqual(normalizeVisaStatus("Cancelled"), { value: "CANCELLED" });
        assert.deepEqual(normalizeVisaStatus("GOT VISA"), { value: "VISA_APPROVED" });
        assert.deepEqual(normalizeVisaStatus(" reject "), { value: "REJECTED" });
        assert.deepEqual(normalizeVisaStatus("Rejected"), { value: "REJECTED" });
        assert.deepEqual(normalizeVisaStatus("GOT  VISA NOT GOING"), { value: "VISA_NOT_GOING" });
        const { preview: p } = await importRows(renumber([
            row(1, { "VISA STATUS": "Submit" }), row(2, { "VISA STATUS": "departed" }), row(3, { "VISA STATUS": "Pending" }), row(4, { "VISA STATUS": "NOT SUBMIT" }),
        ]));
        assert.ok(!p.rowIssues.some((r) => r.rowNumber === 5), "NOT SUBMIT: no issue at all");
        assert.equal(await stageOf(4, "VISA_SUBMISSION"), null);
        assert.deepEqual(p.actions.visa, { VISA_SUBMITTED: 1, VISA_APPROVED: 0, DEPARTED: 1, VISA_NOT_GOING: 0, CANCELLED: 0, REJECTED: 0 });
        assert.equal((await stageOf(1, "VISA_SUBMISSION")).completed, true);
        assert.ok((await prisma.candidate.findUnique({ where: { passportId: passportOf(2) } })).departedAt instanceof Date);
        assert.equal(await prisma.auditLog.count({ where: { action: "CANDIDATE_DEPARTED", passportId: passportOf(2) } }), 1);
        assert.equal(await stageOf(3, "VISA_SUBMISSION"), null);
        assert.deepEqual(issuesOf(p, 4).warnings, ["Visa status is not one Emlynk maps (Not Submit, Submit, Got Visa, Got Visa Not Going, Departed, Cancelled, Reject): ignored"]);
        assert.equal(await statusOf(1), "VISA_SUBMITTED");
        assert.equal(await statusOf(2), "DEPARTED");
    });

    test("Got Visa -> Visa Approved; Got Visa Not Going / Cancelled / Reject are imported with that final status", async () => {
        const { preview: p, chunks } = await importRows(renumber([
            row(41, { "VISA STATUS": "GOT VISA" }), row(42, { "VISA STATUS": "REJECT" }), row(43, { "VISA STATUS": "GOT VISA NOT GOING" }), row(44, { "VISA STATUS": "Cancelled" }),
        ]));
        assert.deepEqual(p.actions.visa, { VISA_SUBMITTED: 0, VISA_APPROVED: 2, DEPARTED: 0, VISA_NOT_GOING: 1, CANCELLED: 1, REJECTED: 1 });
        assert.equal(p.rowIssues.length, 0, "every one is a known status");
        assert.equal((await stageOf(41, "VISA_APPROVAL")).completed, true);
        assert.equal(await stageOf(41, "VISA_SUBMISSION"), null, "only the approval stage");
        assert.equal((await stageOf(43, "VISA_APPROVAL")).completed, true, "Got Visa Not Going also got the visa");
        assert.equal(chunks[0].counts.created, 4);
        assert.equal(chunks[0].counts.outcomes, 3);
        assert.deepEqual([await statusOf(41), await statusOf(42), await statusOf(43), await statusOf(44)], ["VISA_APPROVED", "REJECTED", "VISA_NOT_GOING", "CANCELLED"]);
        assert.equal(await prisma.auditLog.count({ where: { action: "SET_FINAL_STATUS", passportId: passportOf(44), newStatus: "CANCELLED" } }), 1);
        // Re-import: the approval stage and the outcomes are already recorded, nothing is written again.
        const again = await importRows(renumber([row(41, { "VISA STATUS": "GOT VISA" }), row(44, { "VISA STATUS": "Cancelled" })]));
        assert.equal(again.preview.summary.noChange, 2);
    });

    test("a final status already recorded is kept: a different one in the sheet is reported (FINAL_STATUS_KEPT), never overwritten", async () => {
        await importRows(renumber([row(51, { "VISA STATUS": "Departed" }), row(52, { "VISA STATUS": "Cancelled" })]));
        const { preview: p } = await importRows(renumber([row(51, { "VISA STATUS": "Cancelled" }), row(52, { "VISA STATUS": "Departed" })]));
        const kept = "Emlynk already has a different final status (Departed, Visa Not Going, Cancelled or Rejected): not changed";
        assert.deepEqual([issuesOf(p, 2).warnings, issuesOf(p, 3).warnings], [[kept], [kept]]);
        assert.deepEqual([await statusOf(51), await statusOf(52)], ["DEPARTED", "CANCELLED"]);
    });

    test("a completed stage and a recorded departure are never touched again; a re-import changes nothing", async () => {
        await importRows(renumber([row(31, { "VISA STATUS": "Submit" }), row(32, { "VISA STATUS": "Departed" })]));
        const first = await stageOf(31, "VISA_SUBMISSION");
        const departed = (await prisma.candidate.findUnique({ where: { passportId: passportOf(32) } })).departedAt;
        const again = await importRows(renumber([row(31, { "VISA STATUS": "Submit" }), row(32, { "VISA STATUS": "Departed" })]));
        assert.equal(again.preview.summary.noChange, 2);
        assert.deepEqual(await stageOf(31, "VISA_SUBMISSION"), first);
        assert.deepEqual((await prisma.candidate.findUnique({ where: { passportId: passportOf(32) } })).departedAt, departed);
        assert.equal(await prisma.auditLog.count({ where: { action: "CANDIDATE_DEPARTED", passportId: passportOf(32) } }), 1);
    });
});

// ---------------------------------------------------------------- Test

describe("Interview -> Test details", () => {
    test("43-48. Interview Date -> Test date; PASS / FAIL kept; blank, spaces and EMPTY -> PASS", async () => {
        for (const [raw, expected] of [["PASS", "PASS"], [" fail ", "FAIL"], ["", "PASS"], ["   ", "PASS"], ["EMPTY", "PASS"], ["empty", "PASS"]]) {
            assert.equal(normalizeTestResult(raw).value, expected, JSON.stringify(raw));
        }
        assert.deepEqual(normalizeTestResult("Absent"), { value: null, warning: "INVALID_TEST_RESULT" });
        const rows = renumber([
            row(1, { "INTERVIEW DATE": "03.11.2026", "INTERVIEW PASS FAIL": "" }),
            row(2, { "INTERVIEW DATE": "03.11.2026", "INTERVIEW PASS FAIL": "FAIL" }),
            row(3, { "INTERVIEW DATE": "", "INTERVIEW PASS FAIL": "" }),
            row(4, { "INTERVIEW DATE": "2026-11-20", "INTERVIEW PASS FAIL": "" }),
            row(5, { "INTERVIEW DATE": "31.02.2026", "INTERVIEW PASS FAIL": "PASS" }),
        ]);
        const { preview: p } = await importRows(rows);
        assert.equal(p.actions.testsBlankResultAsPass, 1);
        const one = await stageOf(1, "TEST_DETAILS");
        assert.deepEqual([one.testDate.toISOString().slice(0, 10), one.testResult, one.testId, one.completed], ["2026-11-03", "PASS", "T261103", false]); // no Agent name in the sheet: not complete (stageCompletion.js)
        assert.deepEqual([(await stageOf(2, "TEST_DETAILS")).testResult, await statusOf(2)], ["FAIL", "STOPPED_WITH_TEST"]);
        assert.equal(await stageOf(3, "TEST_DETAILS"), null, "no date and no result: no test is invented");
        const later = await stageOf(4, "TEST_DETAILS");
        assert.deepEqual([later.testResult, later.testId, later.completed], [null, "T261120", false], "a test scheduled for later has no result yet");
        const invalid = await stageOf(5, "TEST_DETAILS");
        assert.deepEqual([invalid.testDate, invalid.testResult, invalid.testId], [null, "PASS", null]);
        assert.deepEqual(issuesOf(p, 6).warnings, ["INTERVIEW DATE is not a valid date (use DD.MM.YYYY)"]);
    });

    test("49/50. the Test ID is T + YYMMDD, one central generator, shared by a day's session (not unique by design)", async () => {
        assert.equal(formatTestId(new Date("2026-01-05T00:00:00Z")), "T260105");
        assert.equal(formatTestId("2026-12-31"), "T261231");
        assert.equal(formatTestId(null), null);
        await importRows(renumber([row(1, { "INTERVIEW DATE": "02.11.2026" }), row(2, { "INTERVIEW DATE": "02.11.2026" }), row(3, { "INTERVIEW DATE": "01.11.2026" })]));
        assert.deepEqual([(await stageOf(1, "TEST_DETAILS")).testId, (await stageOf(2, "TEST_DETAILS")).testId, (await stageOf(3, "TEST_DETAILS")).testId], ["T261102", "T261102", "T261101"]);
    });

    test("the Test details stage generates the Test ID when saved with a date and no ID; a typed ID is kept", async () => {
        await importRows(renumber([row(1)]));
        await updateStage({ db: prisma, passportId: passportOf(1), stage: "TEST_DETAILS", values: { testDate: new Date("2026-10-10T00:00:00Z") }, actor: ADMIN });
        assert.equal((await stageOf(1, "TEST_DETAILS")).testId, "T261010");
        await updateStage({ db: prisma, passportId: passportOf(1), stage: "TEST_DETAILS", values: { testId: "TYPED-1", testDate: new Date("2026-10-11T00:00:00Z") }, actor: ADMIN });
        assert.equal((await stageOf(1, "TEST_DETAILS")).testId, "TYPED-1");
    });

    test("51. fill-only: an existing Test is never overwritten; a re-import creates nothing", async () => {
        await importRows(renumber([row(1, { "INTERVIEW DATE": "01.11.2026", "INTERVIEW PASS FAIL": "FAIL" })]));
        const first = await stageOf(1, "TEST_DETAILS");
        const same = await importRows(renumber([row(1, { "INTERVIEW DATE": "01.11.2026", "INTERVIEW PASS FAIL": "FAIL" })]));
        assert.equal(same.preview.summary.noChange, 1);
        const other = await importRows(renumber([row(1, { "INTERVIEW DATE": "02.11.2026", "INTERVIEW PASS FAIL": "PASS" })]));
        assert.deepEqual(issuesOf(other.preview, 2).warnings, ["Emlynk already has different test details: not changed"]);
        assert.deepEqual(await stageOf(1, "TEST_DETAILS"), first);
        assert.equal(await prisma.candidateStage.count({ where: { stage: "TEST_DETAILS" } }), 1);
    });
});

// ---------------------------------------------------------------- Client / Agent

describe("COMPANY / AGENT / COMPANY NUMBER", () => {
    const createAgent = (name, countryCode = "RO", isActive = true) => prisma.agent.create({ data: { name, countryCode, isActive } });
    const createClient = async (name, agentId, registrationNumber = null) => {
        const client = await prisma.client.create({ data: { name, registrationNumber } });
        if (agentId) await prisma.agentClient.create({ data: { agentId, clientId: client.id } });
        return client;
    };

    test("33/37/39. a new Company with a new Agent: both created (generated ids, country not set), linked, audited", async () => {
        const { preview: p, chunks } = await importRows(renumber([
            row(1, { COMPANY: "  ABC   Construction Ltd ", AGENT: "XYZ Agency", "COMPANY NUMBER": "PV 1234" }),
            row(2, { COMPANY: "abc construction LTD", AGENT: "xyz agency" }),
        ]));
        assert.deepEqual(p.actions.clients, [{ name: "ABC Construction Ltd", action: "CREATE", rows: 2 }]);
        assert.deepEqual(p.actions.agents, [{ name: "XYZ Agency", action: "CREATE", rows: 2 }]);
        assert.equal(chunks[0].counts.clientsCreated, 1);
        assert.equal(chunks[0].counts.agentsCreated, 1);
        const [client] = await prisma.client.findMany({ include: { agentLinks: { include: { agent: true } } } });
        assert.equal(client.name, "ABC Construction Ltd", "the sheet's name, trimmed");
        assert.equal(client.registrationNumber, "PV 1234");
        assert.match(client.id, /^[0-9a-f-]{36}$/, "the database generates the id");
        assert.deepEqual(client.agentLinks.map((l) => [l.agent.name, l.agent.countryCode]), [["XYZ Agency", null]]);
        assert.equal(await prisma.auditLog.count({ where: { action: { in: ["CLIENT_CREATED", "AGENT_CREATED"] }, reason: { contains: p.importId } } }), 2);
    });

    test("32/34/36/38. existing Client and Agent are reused, whatever the case and spacing; a re-import duplicates nothing", async () => {
        const agent = await createAgent("XYZ Agency");
        const client = await createClient("ABC Construction Ltd", agent.id);
        const rows = renumber([row(1, { COMPANY: "abc construction ltd", AGENT: "XYZ AGENCY" })]);
        const { preview: p } = await importRows(rows);
        assert.deepEqual(p.actions.clients, [{ name: "ABC Construction Ltd", action: "REUSE", rows: 1 }]);
        assert.deepEqual(p.actions.agents, [{ name: "XYZ AGENCY", action: "REUSE", rows: 1 }]);
        await importRows(rows);
        assert.equal(await prisma.client.count(), 1);
        assert.equal(await prisma.agent.count(), 1);
        assert.equal(await prisma.agentClient.count({ where: { clientId: client.id } }), 1);
    });

    test("whitespace: \"ABC Ltd\", \"ABC  Ltd\" and \" abc ltd \" are one Client; a new one keeps the cleaned sheet name", async () => {
        const { preview: p, chunks } = await importRows(renumber([
            row(1, { COMPANY: "ABC  Ltd", AGENT: "Space  Agent" }), row(2, { COMPANY: " abc ltd ", AGENT: "space agent" }), row(3, { COMPANY: "ABC Ltd", AGENT: " SPACE AGENT" }),
        ]));
        assert.deepEqual(p.actions.clients, [{ name: "ABC Ltd", action: "CREATE", rows: 3 }]);
        assert.equal(chunks[0].counts.clientsCreated, 1);
        assert.deepEqual((await prisma.client.findMany()).map((c) => c.name), ["ABC Ltd"], "trimmed, spaces collapsed, the sheet's case");
        assert.deepEqual((await prisma.agent.findMany()).map((a) => a.name), ["Space Agent"]);
    });

    test("whitespace: an existing record saved with extra spaces is found (preview and commit); nothing is duplicated", async () => {
        // Saved directly with the extra spaces an older record could have.
        const agent = await createAgent("  Old   Agent ");
        const client = await createClient("  Spaced   Builders  Ltd ", agent.id);
        const rows = renumber([row(1, { COMPANY: "spaced builders ltd", AGENT: "OLD AGENT" }), row(2, { COMPANY: "Spaced Builders Ltd", AGENT: "Old Agent" })]);
        const { preview: p } = await importRows(rows);
        assert.deepEqual(p.actions.clients.map((c) => c.action), ["REUSE"]);
        assert.deepEqual(p.actions.agents.map((a) => a.action), ["REUSE"]);
        assert.equal(await prisma.client.count(), 1);
        assert.equal(await prisma.agent.count(), 1);
        assert.equal((await prisma.client.findUnique({ where: { id: client.id } })).name, "  Spaced   Builders  Ltd ", "an existing name is never rewritten");
        // A Client created between the preview and the commit, with other spacing, is found at commit too.
        const late = renumber([row(3, { COMPANY: "Late   Co", AGENT: "Old Agent" })]);
        const preview = await previewImport({ db: prisma, actor: ADMIN, fileName: "legacy.xlsx", headers: HEADERS, rows: late, now: TODAY });
        await createClient(" LATE co", agent.id);
        await commitChunk({ db: prisma, actor: ADMIN, importId: preview.importId, chunkIndex: 0, rows: late, now: TODAY });
        assert.equal(await prisma.client.count({ where: { name: { contains: "late", mode: "insensitive" } } }), 1);
    });

    test("a new Agent for an existing Client is created and linked; an existing Agent is linked", async () => {
        const first = await createAgent("First Agent");
        const second = await createAgent("Second Agent", "LK");
        const client = await createClient("ABC Ltd", first.id);
        await importRows(renumber([row(1, { COMPANY: "ABC Ltd", AGENT: "Brand New Agent" }), row(2, { COMPANY: "ABC Ltd", AGENT: "second agent" })]));
        const links = await prisma.agentClient.findMany({ where: { clientId: client.id }, include: { agent: true } });
        assert.deepEqual(links.map((l) => l.agent.name).sort(), ["Brand New Agent", "First Agent", "Second Agent"]);
        assert.ok(links.some((l) => l.agentId === second.id));
    });

    test("no Agent for a new Company, an Agent without a Company, an ambiguous or inactive Agent: warnings, nothing created, the candidate imported", async () => {
        await createAgent("Twin Agent", "RO");
        await createAgent("Twin Agent", "LK");
        await createAgent("Sleepy Agent", "RO", false);
        const { preview: p, chunks } = await importRows(renumber([
            row(1, { COMPANY: "Lonely Co" }), row(2, { AGENT: "Free Agent" }), row(3, { COMPANY: "Twin Co", AGENT: "twin agent" }), row(4, { COMPANY: "Sleepy Co", AGENT: "Sleepy Agent" }),
        ]));
        assert.deepEqual(issuesOf(p, 2).warnings, ["Company is new and has no Agent: the Client is not created"]);
        assert.deepEqual(issuesOf(p, 3).warnings, ["Agent given without a Company: the Agent is not created"]);
        assert.deepEqual(issuesOf(p, 4).warnings, ["Agent name matches agents in more than one country: not linked"]);
        assert.deepEqual(issuesOf(p, 5).warnings, ["Agent is inactive: not linked to the Client"]);
        assert.equal(chunks[0].counts.created, 4);
        assert.equal(await prisma.client.count(), 0);
        assert.equal(await prisma.agent.count(), 3);
    });

    test("40-42. Company Number: saved for a new Client, fills a blank one, a different one is a conflict and never overwritten", async () => {
        const agent = await createAgent("Agent A");
        await createClient("Blank Co", agent.id);
        await createClient("Numbered Co", agent.id, "PV-1");
        await createClient("Cased Co", agent.id, "PV-3");
        const { preview: p } = await importRows(renumber([
            row(1, { COMPANY: "Blank Co", "COMPANY NUMBER": "PV-9" }),
            row(2, { COMPANY: "Numbered Co", "COMPANY NUMBER": "PV-2" }),
            row(3, { COMPANY: "Cased Co", "COMPANY NUMBER": "pv-3" }),
            row(4, { COMPANY: "Split Co", AGENT: "Agent A", "COMPANY NUMBER": "A1" }),
            row(5, { COMPANY: "split co", AGENT: "Agent A", "COMPANY NUMBER": "A2" }),
        ]));
        const number = async (name) => (await prisma.client.findFirst({ where: { name: { equals: name, mode: "insensitive" } } }))?.registrationNumber ?? null;
        assert.equal(await number("Blank Co"), "PV-9");
        assert.equal(await number("Numbered Co"), "PV-1");
        assert.deepEqual(issuesOf(p, 3).warnings, ["Company number differs from the Client's number (in Emlynk or on another row): not changed"]);
        assert.ok(!p.rowIssues.some((r) => r.rowNumber === 4), "the same number in another case is not a conflict");
        assert.equal(await number("Split Co"), null, "two numbers for one Company in the file: neither is written");
        assert.equal(issuesOf(p, 5).warnings.length, 1);
    });

    test("a Job can't be created with an Agent that has no country yet", async () => {
        await importRows(renumber([row(1, { COMPANY: "Jobless Co", AGENT: "Countryless Agent" })]));
        const client = await prisma.client.findFirst();
        const jobType = await prisma.jobType.findFirst();
        await assert.rejects(
            createJob({ db: prisma, actor: ADMIN, values: { clientId: client.id, jobTypeIds: [jobType.id], candidateIds: [] } }),
            (error) => error.code === "AGENT_COUNTRY_MISSING",
        );
    });
});

// ---------------------------------------------------------------- idempotency and transactions

describe("re-import and row atomicity", () => {
    test("19. the same sheet twice: no duplicate candidates, Clients, Agents, Tests, stages, allocations or audits", async () => {
        const rows = renumber([
            row(1, { COMPANY: "Idem Co", AGENT: "Idem Agent", "COMPANY NUMBER": "N-1", "INTERVIEW DATE": "01.11.2026", "VISA STATUS": "Submit" }),
            row(2, { COMPANY: "Idem Co", AGENT: "Idem Agent", OFFICER: "Mary", "INTERVIEW DATE": "01.11.2026", "INTERVIEW PASS FAIL": "FAIL" }),
        ]);
        await importRows(rows);
        const snapshot = async () => ({
            candidates: await prisma.candidate.count(), clients: await prisma.client.count(), agents: await prisma.agent.count(), links: await prisma.agentClient.count(),
            stages: await prisma.candidateStage.count(), allocations: await prisma.candidateAllocation.count(),
            audits: await prisma.auditLog.count({ where: { OR: [{ passportId: { in: [passportOf(1), passportOf(2)] } }, { action: { startsWith: "CLIENT_" } }, { action: { startsWith: "AGENT_" } }] } }),
        });
        const before = await snapshot();
        const again = await importRows(rows);
        assert.equal(again.preview.summary.noChange, 2);
        assert.deepEqual(again.preview.actions.clients, [{ name: "Idem Co", action: "REUSE", rows: 2 }]);
        assert.equal(again.chunks[0].counts.clientsCreated + again.chunks[0].counts.agentsCreated + again.chunks[0].counts.testsSet, 0);
        assert.deepEqual(await snapshot(), before);
    });

    test("18. a row that fails rolls back alone: its Client and Agent are not left behind", async () => {
        const rows = renumber([row(1, { COMPANY: "Orphan Co", AGENT: "Orphan Agent" })]);
        const p = await preview(rows);
        // The passport is taken (with another NIC) between the preview and the commit.
        await prisma.candidate.create({ data: { passportId: passportOf(1), uniqueId: "9999", firstName: "X", nic: "799999999V" } });
        const result = await commitChunk({ db: prisma, actor: ADMIN, importId: p.importId, chunkIndex: 0, rows, now: TODAY });
        assert.equal(result.counts.created, 0);
        assert.equal(await prisma.client.count(), 0);
        assert.equal(await prisma.agent.count(), 0);
    });

    test("verified details: no detail or allocation is written (SKIPPED_VERIFIED), but the Test details and the visa status are", async () => {
        await importRows(renumber([row(1, { OFFICER: "" })]));
        await prisma.candidateVerification.create({ data: { passportId: passportOf(1), detailsVerifiedAt: new Date(), detailsVerifiedById: "admin-ADMIN" } });
        const { preview: p } = await importRows(renumber([row(1, { OFFICER: "John", "VISA STATUS": "Submit", "INTERVIEW DATE": "01.11.2026" })]));
        assert.ok(issuesOf(p, 2).warnings.includes("Candidate details are verified in Emlynk: details not changed (the Test details and a visa status are still applied)"));
        assert.equal(await allocationOf(1), null);
        const stages = await prisma.candidateStage.findMany({ select: { stage: true, completed: true, testResult: true }, orderBy: { stage: "asc" } });
        assert.deepEqual(stages, [{ stage: "TEST_DETAILS", completed: false, testResult: "PASS" }, { stage: "VISA_SUBMISSION", completed: true, testResult: null }], "the Test is written (PASS: the visa step); it has no Agent name, so it is not complete");
        assert.equal(await statusOf(1), "VISA_SUBMITTED");
        assert.ok((await prisma.candidateVerification.findUnique({ where: { passportId: passportOf(1) } })).detailsVerifiedAt, "the verification is kept");
        // Nothing new (the same Test, no visa status): nothing is written (SKIPPED_VERIFIED as before).
        const { preview: plain } = await importRows(renumber([row(1, { OFFICER: "John", "INTERVIEW DATE": "01.11.2026" })]));
        assert.equal(plain.summary.skippedVerified, 1);
    });

    test("verified details with only a Test to write: the Test details are filled, details and verification stay", async () => {
        await importRows(renumber([row(2, { OFFICER: "" })]));
        await prisma.candidateVerification.create({ data: { passportId: passportOf(2), detailsVerifiedAt: new Date(), detailsVerifiedById: "admin-ADMIN" } });
        const before = await prisma.candidate.findUnique({ where: { passportId: passportOf(2) } });
        const { preview: p } = await importRows(renumber([row(2, { OFFICER: "John", "INTERVIEW DATE": "02.11.2026", "INTERVIEW PASS FAIL": "PASS", "OTHER NAME": "CHANGED NAME" })]));
        assert.ok(issuesOf(p, 2).warnings.includes("Candidate details are verified in Emlynk: details not changed (the Test details and a visa status are still applied)"));
        assert.equal((await prisma.candidateStage.findFirst({ where: { passportId: passportOf(2), stage: "TEST_DETAILS" } })).testResult, "PASS");
        const after = await prisma.candidate.findUnique({ where: { passportId: passportOf(2) } });
        assert.equal(after.otherName, before.otherName, "verified details unchanged");
        assert.equal(await allocationOf(2), null);
        assert.ok((await prisma.candidateVerification.findUnique({ where: { passportId: passportOf(2) } })).detailsVerifiedAt);
    });
});

// ---------------------------------------------------------------- API

async function call(method, path, adminId, body) {
    const headers = { Accept: "application/json", Authorization: `Bearer ${tokenFor(adminId)}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${baseUrl}/api/admin/settings/sheet-sync${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
}

describe("API: the validation data has the Upload's own roles", () => {
    for (const role of ["ANALYST", "TEAM_LEAD", "REGISTRATION_DESK", "JOB_HANDLER"]) {
        test(`27. ${role}: 403 on the preview (and so on its row issues)`, async () => {
            const result = await call("POST", "/import/preview", `admin-${role}`, { fileName: "legacy.xlsx", headers: HEADERS, rows: renumber([row(1)]) });
            assert.equal(result.status, 403);
            assert.equal(result.body.rowIssues, undefined);
        });
    }

    test("ADMIN and OWNER get rowIssues and actions over HTTP; there is no file endpoint (the sheet is built in the browser)", async () => {
        for (const actor of ["admin-ADMIN", "admin-OWNER"]) {
            const result = await call("POST", "/import/preview", actor, { fileName: "legacy.xlsx", headers: HEADERS, rows: renumber([row(1, { "NIC NUMBER": "" })]) });
            assert.equal(result.status, 200);
            assert.deepEqual(result.body.rowIssues, [{ rowNumber: 2, errors: [], warnings: ["NIC number is missing"] }]);
            assert.ok(result.body.actions);
            assert.equal((await call("GET", `/import/${result.body.importId}/validation-sheet`, actor)).status, 404);
        }
    });
});

// ---------------------------------------------------------------- in-app notifications (notificationEvents.js)

describe("notifications sent by a committed import", () => {
    beforeEach(() => pg.exec(`DELETE FROM "notification"`));
    const inbox = async () => {
        const rows = await prisma.notification.findMany({ orderBy: [{ recipientId: "asc" }, { type: "asc" }] });
        const by = {};
        for (const r of rows) (by[r.recipientId] ??= []).push(r.type);
        return { by, rows };
    };

    test("A1 once per Analyst officer (not the Team Lead / Admin officers), C2 for the new Agent, E1 for the Cancelled candidate", async () => {
        await importRows(renumber([
            row(301, { OFFICER: "John" }),
            row(302, { OFFICER: "John", COMPANY: "Synth Company", AGENT: "Synth Agency" }),
            row(303, { OFFICER: "Tara" }),
            row(304, { OFFICER: "Nobody", "VISA STATUS": "Cancelled" }),
        ]));
        const { by, rows } = await inbox();
        assert.deepEqual(by["u-john"], ["A1_NEW_CANDIDATES_ALLOCATED"]);
        assert.equal(rows.find((r) => r.recipientId === "u-john").message, "You have received 2 new candidates.");
        assert.deepEqual(by["admin-JOB_HANDLER"], ["C2_MISSING_COUNTRY_INFORMATION"]);
        assert.equal(rows.find((r) => r.type === "C2_MISSING_COUNTRY_INFORMATION").message, "Country information is missing for Synth Agency. Please update the details.");
        // E1: the Admin tier (ADMIN, OWNER) and Team Leads; Tara is a Team Lead officer: E1 only, never A1.
        // The importing Admin marked it Cancelled: not sent to them; the other Admin still gets it.
        for (const id of ["admin-OWNER", "u-mary", "u-tara", "u-nimal2", "admin-TEAM_LEAD"]) assert.deepEqual(by[id], ["E1_CANDIDATE_CANCELLED"], id);
        for (const id of ["admin-ADMIN", "admin-ANALYST", "admin-REGISTRATION_DESK", "u-nimal1", "u-kamal"]) assert.equal(by[id], undefined, id);
        const e1 = rows.find((r) => r.type === "E1_CANDIDATE_CANCELLED");
        assert.match(e1.message, /^ADMIN marked .*SYNTH.* as Cancelled\.$/);
        assert.doesNotMatch(e1.message, new RegExp(passportOf(304)), "never the passport number");

        // The same sheet again writes nothing new: nothing is notified again.
        await importRows(renumber([row(301, { OFFICER: "John" })]));
        assert.equal((await inbox()).rows.length, rows.length);
    });

    test("A1 once per Analyst for the whole import (every chunk together), sent when it is finished; a resumed chunk or a repeated finish adds nothing", async () => {
        // 150 rows: chunk 0 = rows 1-100 (John), chunk 1 = rows 101-120 (John) and 121-150 (Ann).
        const rows = renumber(Array.from({ length: 150 }, (_, k) => row(1001 + k, { OFFICER: k < 120 ? "John" : "Ann" })));
        const p = await preview(rows);
        const chunks = chunkRows(rows, p.chunkSize);
        assert.equal(chunks.length, 2);
        const a1 = () => prisma.notification.findMany({ where: { type: "A1_NEW_CANDIDATES_ALLOCATED" }, orderBy: { recipientId: "asc" } });
        await commitChunk({ db: prisma, actor: ADMIN, importId: p.importId, chunkIndex: 0, rows: chunks[0], now: TODAY });
        assert.equal((await a1()).length, 0, "nothing per chunk");
        // The browser resumes: chunk 0 again (already committed), then chunk 1.
        assert.equal((await commitChunk({ db: prisma, actor: ADMIN, importId: p.importId, chunkIndex: 0, rows: chunks[0], now: TODAY })).alreadyCommitted, true);
        await commitChunk({ db: prisma, actor: ADMIN, importId: p.importId, chunkIndex: 1, rows: chunks[1], now: TODAY });
        assert.equal((await a1()).length, 0, "nothing before the import is finished");

        await finishImport({ db: prisma, actor: ADMIN, importId: p.importId });
        const sent = await a1();
        assert.deepEqual(sent.map((r) => [r.recipientId, r.message, r.dedupeKey]), [
            ["admin-ANALYST", "You have received 30 new candidates.", `A1:import:${p.importId}`],
            ["u-john", "You have received 120 new candidates.", `A1:import:${p.importId}`],
        ]);
        // A repeated finish (double click, retried request) sends nothing again.
        assert.equal((await finishImport({ db: prisma, actor: ADMIN, importId: p.importId })).alreadyFinished, true);
        assert.equal((await a1()).length, 2);
    });

    test("A1 for a candidate the sheet reassigns: the new holder is notified when the import is finished", async () => {
        await importRows(renumber([row(1301, { OFFICER: "Tara" }), row(1302, { OFFICER: "Tara" })]));
        assert.equal(await prisma.notification.count({ where: { type: "A1_NEW_CANDIDATES_ALLOCATED" } }), 0, "a Team Lead officer gets no A1");
        const { preview: p } = await importRows(renumber([row(1301, { OFFICER: "John" }), row(1302, { OFFICER: "John" })]));
        const sent = await prisma.notification.findMany({ where: { type: "A1_NEW_CANDIDATES_ALLOCATED" } });
        assert.deepEqual(sent.map((r) => [r.recipientId, r.message, r.dedupeKey]), [["u-john", "You have received 2 new candidates.", `A1:import:${p.importId}`]]);
    });

    test("A1 for an aborted import: the rows it kept are notified once; an import closed with nothing allocated sends nothing", async () => {
        const rows = renumber([row(1201, { OFFICER: "John" }), row(1202, { OFFICER: "John" })]);
        const p = await preview(rows);
        await commitChunk({ db: prisma, actor: ADMIN, importId: p.importId, chunkIndex: 0, rows: chunkRows(rows, p.chunkSize)[0], now: TODAY });
        await abortImport({ db: prisma, actor: ADMIN, importId: p.importId });
        const sent = await prisma.notification.findMany({ where: { type: "A1_NEW_CANDIDATES_ALLOCATED" } });
        assert.deepEqual(sent.map((r) => [r.recipientId, r.message]), [["u-john", "You have received 2 new candidates."]]);

        await importRows(renumber([row(1203, { OFFICER: "" })]));
        assert.equal(await prisma.notification.count({ where: { type: "A1_NEW_CANDIDATES_ALLOCATED" } }), 1);
    });
});
