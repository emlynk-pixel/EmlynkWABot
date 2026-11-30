import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PDFDocument } from "pdf-lib";
import { describe, expect, test, vi } from "vitest";
import { CANDIDATE_STAGES, type CandidateDetails, type VisaSubmissionManifest } from "../api/candidates";
import { RENDER_STEP, documentSubmissionOf, renderApp, requiredDocuments, signedInBackend, userWithRole, type FetchRoutes } from "./helpers";

// Candidate > Visa submission: the signed upload's prerequisite gate (Candidate Details, Additional Details,
// Document Submission verified) and the unsigned copy saved to storage after Download. Synthetic data; the backend is stubbed.

const PASSPORT_ID = "N0000002";
const BASE = `/api/admin/candidates/${PASSPORT_ID}`;

const PERMISSIONS = { verifyDocuments: true, verifyDetails: false, visaSubmission: true };
const READY_GATE = { ready: true, missing: [] };
const PREREQUISITES = {
    CANDIDATE_DETAILS: { key: "CANDIDATE_DETAILS", label: "Candidate Details", message: "Candidate Details are not complete" },
    ADDITIONAL_DETAILS: { key: "ADDITIONAL_DETAILS", label: "Additional Details", message: "Additional Details are not complete" },
    DOCUMENT_SUBMISSION: { key: "DOCUMENT_SUBMISSION", label: "Document Submission", message: "Document Submission is not verified" },
};

const DETAILS: CandidateDetails = {
    verification: { details: null, documents: null },
    candidate: {
        passportId: PASSPORT_ID, uniqueId: "0002", name: "SAMAN SILVA", nic: "901234567V", jobTypes: ["Driver"], surname: "SILVA", otherNames: "SAMAN",
        dateOfBirth: "1990-03-12", placeOfBirth: "COLOMBO", passportExpiryDate: "2030-05-11", passportIssueDate: "2020-05-12", nationality: null, sex: null,
        address: "1 Main Street", jobExperience: "5 years", whatsappNumber: "94770000002", contactNumber: null,
    },
    stages: CANDIDATE_STAGES.map((stage) => ({
        stage, completed: false, completedAt: null, notes: null, testAgentName: null, testId: null, jobDate: null, jobCode: null, clientName: null,
        jobSource: null, jobStatus: null, testResult: null, testDate: null, automatic: stage === "CANDIDATE_DETAILS" || stage === "DOCUMENT_SUBMISSION", missing: [],
    })),
    documents: { PASSPORT: null, NIC: null, SKILL_VIDEO: null, MEDICAL: null, POLICE_SLIP: null, POLICE_REPORT: null, SCAN: null, VISA_SUBMISSION: null },
    variantDocuments: { POLICE_REPORT: { byVariant: { SL_VERIFIED: null, ROMANIA: null, SL_NORMAL: null }, untyped: null } },
    jobAssignments: { current: null, history: [] },
    requiredDocuments: requiredDocuments(),
    documentSubmission: documentSubmissionOf(),
    visaSubmissionUpload: READY_GATE,
    permissions: PERMISSIONS,
};

const SLOTS: [string, string][] = [
    ["SL_NORMAL_POLICE_REPORT", "SL Normal Police Report"], ["SL_VERIFIED_POLICE_REPORT", "SL Verified Police Report"],
    ["ROMANIA_POLICE_REPORT", "Romania Police Report"], ["MEDICAL", "Medical"], ["SCAN", "Scan"],
];
const manifest = (): VisaSubmissionManifest => ({
    passportId: PASSPORT_ID,
    slots: SLOTS.map(([key, label], i) => ({
        order: i + 1, key, label, documentType: "MEDICAL", variant: null, status: "VERIFIED",
        document: { documentId: `doc-${key}`, mimeType: "application/pdf", size: 100, fileUrl: `${BASE}/visa-submission/files/doc-${key}` },
    })),
});

async function openVisa(role: string, routes: FetchRoutes = {}) {
    const backend = signedInBackend({
        "GET /auth/me": { status: 200, body: { user: userWithRole(role) } },
        [`GET ${BASE}`]: { status: 200, body: DETAILS },
        ...routes,
    });
    const answer = backend.fetchMock.getMockImplementation()!;
    const pdf = await PDFDocument.create();
    pdf.addPage([300, 400]);
    const valid = await pdf.save();
    backend.fetchMock.mockImplementation(async (input, init) => {
        const response = await answer(input, init);
        return /\/visa-submission\/files\/[^/?]+$/.test(new URL(String(input), "http://localhost").pathname)
            ? new Response(valid as BodyInit, { status: 200, headers: { "Content-Type": "application/pdf" } })
            : response;
    });
    const saved: string[] = [];
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:visa"), revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.download); });
    renderApp(`/candidates/${PASSPORT_ID}?stage=VISA_SUBMISSION`);
    expect(await screen.findByRole("heading", { name: "Visa submission" }, RENDER_STEP)).toBeInTheDocument();
    const row = screen.getByText("Visa submission document").closest("div.rounded-xl") as HTMLElement;
    return { ...backend, saved, row };
}

const pdfFile = () => new File(["%PDF-1.4 signed"], "signed.pdf", { type: "application/pdf" });

describe("Visa submission: the signed upload gate (prerequisites)", () => {
    const gated = (...keys: (keyof typeof PREREQUISITES)[]): CandidateDetails => ({
        ...DETAILS, visaSubmissionUpload: { ready: false, missing: keys.map((k) => PREREQUISITES[k]) },
    });

    test.each([
        ["CANDIDATE_DETAILS", "Candidate Details are not complete"],
        ["ADDITIONAL_DETAILS", "Additional Details are not complete"],
        ["DOCUMENT_SUBMISSION", "Document Submission is not verified"],
    ] as const)("%s missing: the signed upload is disabled and says why; Download stays available", async (key, text) => {
        const { row, calls } = await openVisa("ADMIN", { [`GET ${BASE}`]: { status: 200, body: gated(key) } });
        expect(within(row).getByRole("button", { name: "Upload" })).toBeDisabled();
        expect(screen.getByLabelText("Visa submission document file")).toBeDisabled();
        expect(within(row).getByText(`The signed document can't be uploaded yet: ${text}.`)).toBeInTheDocument();
        expect(within(row).getByRole("button", { name: "Download" })).toBeEnabled();
        expect(calls.filter((c) => c.path.includes("/documents/") || c.method === "PUT")).toEqual([]);
    });

    test("every missing prerequisite is listed, in the server's order", async () => {
        const { row } = await openVisa("TEAM_LEAD", { [`GET ${BASE}`]: { status: 200, body: gated("CANDIDATE_DETAILS", "ADDITIONAL_DETAILS", "DOCUMENT_SUBMISSION") } });
        expect(within(row).getByText("The signed document can't be uploaded yet: Candidate Details are not complete; Additional Details are not complete; Document Submission is not verified.")).toBeInTheDocument();
    });

    test("every prerequisite met: the upload is enabled, with no message", async () => {
        const { row } = await openVisa("ADMIN");
        expect(within(row).getByRole("button", { name: "Upload" })).toBeEnabled();
        expect(within(row).queryByText(/can't be uploaded yet/)).toBeNull();
    });

    test("a role without the visa permission gets the read-only reason, not the prerequisites, and no Download", async () => {
        const { row } = await openVisa("ANALYST", { [`GET ${BASE}`]: { status: 200, body: { ...gated("DOCUMENT_SUBMISSION"), permissions: { ...PERMISSIONS, visaSubmission: false } } } });
        expect(within(row).getByRole("button", { name: "Upload" })).toBeDisabled();
        expect(within(row).getByText("Only an Admin or Team Lead can upload or remove the visa submission document.")).toBeInTheDocument();
        expect(within(row).queryByText(/can't be uploaded yet/)).toBeNull();
        expect(within(row).queryByRole("button", { name: "Download" })).toBeNull();
    });

    test("409 VISA_PREREQUISITES_MISSING from the server (a stale page) is shown, one prerequisite per message", async () => {
        const missing = [PREREQUISITES.ADDITIONAL_DETAILS, PREREQUISITES.DOCUMENT_SUBMISSION];
        const { row, calls } = await openVisa("ADMIN", {
            [`POST ${BASE}/documents/upload-target`]: { status: 409, body: { code: "VISA_PREREQUISITES_MISSING", message: "The signed Visa Submission can't be uploaded yet.", missing } },
        });
        await userEvent.setup().upload(screen.getByLabelText("Visa submission document file"), pdfFile());
        expect(await within(row).findByRole("alert")).toHaveTextContent("The signed Visa Submission can't be uploaded yet: Additional Details are not complete; Document Submission is not verified.");
        expect(calls.some((c) => c.method === "PUT")).toBe(false);
    });

    test("409 VISA_PREREQUISITES_MISSING at finalize is shown too", async () => {
        const { row } = await openVisa("ADMIN", {
            [`POST ${BASE}/documents/upload-target`]: { status: 200, body: { uploadId: "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b", uploadUrl: "https://project.supabase.co/storage/v1/object/upload/sign/documents/x.pdf?token=t", maxFileSize: 1000 } },
            "PUT /storage/v1/object/upload/sign/documents/x.pdf": { status: 200, body: {} },
            [`POST ${BASE}/documents/finalize`]: { status: 409, body: { code: "VISA_PREREQUISITES_MISSING", message: "x", missing: [PREREQUISITES.CANDIDATE_DETAILS] } },
        });
        await userEvent.setup().upload(screen.getByLabelText("Visa submission document file"), pdfFile());
        expect(await within(row).findByRole("alert")).toHaveTextContent("The signed Visa Submission can't be uploaded yet: Candidate Details are not complete.");
    });

    test("409 VISA_PREREQUISITES_MISSING without a list falls back to the server's message", async () => {
        const { row } = await openVisa("ADMIN", {
            [`POST ${BASE}/documents/upload-target`]: { status: 409, body: { code: "VISA_PREREQUISITES_MISSING", message: "Complete the prerequisites first." } },
        });
        await userEvent.setup().upload(screen.getByLabelText("Visa submission document file"), pdfFile());
        expect(await within(row).findByRole("alert")).toHaveTextContent("Complete the prerequisites first.");
    });
});

describe("Visa submission: the unsigned copy saved to storage after Download", () => {
    const UNSIGNED_PATH = "/storage/v1/object/upload/sign/documents/visa/unsigned.pdf";
    const TARGET = `POST ${BASE}/visa-submission/unsigned/upload-target`;
    const FINALIZE = `POST ${BASE}/visa-submission/unsigned/finalize`;
    const PATH = "2026-11-29/JOB-2026-000123/Plan B/N0000002_Unsigned.pdf";
    const JOB = { jobId: "j1", jobCode: "JOB-2026-000123" };
    const routes = (extra: FetchRoutes = {}): FetchRoutes => ({
        [`GET ${BASE}/visa-submission/manifest`]: { status: 200, body: manifest() },
        [`POST ${BASE}/visa-submission/merged-download`]: { status: 201, body: { auditId: "a1", passportId: PASSPORT_ID, includedSlots: [], excludedSlots: [] } },
        [TARGET]: { status: 200, body: { skipped: false, uploadUrl: `https://project.supabase.co${UNSIGNED_PATH}?token=signed`, path: PATH, fileName: "N0000002_Unsigned.pdf", date: "2026-11-29", job: JOB, maxFileSize: 52428800 } },
        [`PUT ${UNSIGNED_PATH}`]: { status: 200, body: {} },
        [FINALIZE]: { status: 201, body: { saved: true, path: PATH, fileName: "N0000002_Unsigned.pdf", size: 1234, date: "2026-11-29", job: JOB } },
        ...extra,
    });
    const download = async (role: string, extra: FetchRoutes = {}, detailsBody: unknown = DETAILS) => {
        const opened = await openVisa(role, routes({ [`GET ${BASE}`]: { status: 200, body: detailsBody }, ...extra }));
        await userEvent.setup().click(within(opened.row).getByRole("button", { name: "Download" }));
        await vi.waitFor(() => expect(opened.saved).toHaveLength(1), RENDER_STEP);
        return opened;
    };
    const sequence = (calls: { method: string; path: string }[]) =>
        calls.filter((c) => c.path.includes("/unsigned/") || c.path.includes("/merged-download") || c.method === "PUT").map((c) => `${c.method} ${c.path.split("?")[0].replace(BASE, "")}`);
    const WARNING = /The file was downloaded, but the copy could not be saved to VISA SUBMISSION\./;

    test("success: downloaded first, then sent to storage directly (not through an API body), then finalized", async () => {
        const { calls, saved } = await download("TEAM_LEAD");
        expect(await screen.findByText("Saved to VISA SUBMISSION/2026-11-29/JOB-2026-000123/Plan B/", undefined, RENDER_STEP)).toBeInTheDocument();
        expect(saved).toEqual([`${PASSPORT_ID}_Visa_Submission_Unsigned.pdf`]);
        expect(sequence(calls)).toEqual([
            "POST /visa-submission/merged-download", "POST /visa-submission/unsigned/upload-target", `PUT ${UNSIGNED_PATH}`, "POST /visa-submission/unsigned/finalize",
        ]);
        const target = calls.find((c) => c.path.endsWith("/unsigned/upload-target"))!;
        expect(target.body).toMatchObject({ mimeType: "application/pdf", fileSize: expect.any(Number) });
        expect((target.body as { fileSize: number }).fileSize).toBeGreaterThan(0);
        const put = calls.find((c) => c.method === "PUT")!;
        expect(put.headers["Content-Type"]).toBe("application/pdf");
        expect(put.body).toBeInstanceOf(Blob);
        expect(calls.find((c) => c.path.endsWith("/unsigned/finalize"))!.body).toEqual({ path: PATH });
        expect(screen.queryByRole("alert")).toBeNull();
    });

    test("no active Job: skipped with a plain notice (not an error); nothing is uploaded; the download stands", async () => {
        const { calls, saved } = await download("ADMIN", { [TARGET]: { status: 200, body: { skipped: true, reason: "NO_ACTIVE_JOB", message: "The candidate has no active Job.", maxFileSize: 52428800 } } });
        expect(await screen.findByText(/no copy was saved to VISA SUBMISSION\. The candidate has no active Job\./, undefined, RENDER_STEP)).toBeInTheDocument();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(sequence(calls)).toEqual(["POST /visa-submission/merged-download", "POST /visa-submission/unsigned/upload-target"]);
        expect(saved).toHaveLength(1);
    });

    test("over 50 MB: skipped with the server's message; nothing is uploaded; the download stands", async () => {
        const { calls, saved } = await download("ADMIN", { [TARGET]: { status: 200, body: { skipped: true, reason: "TOO_LARGE", message: "The file is larger than 50 MB.", maxFileSize: 52428800 } } });
        expect(await screen.findByText(/no copy was saved to VISA SUBMISSION\. The file is larger than 50 MB\./, undefined, RENDER_STEP)).toBeInTheDocument();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(calls.some((c) => c.method === "PUT")).toBe(false);
        expect(saved).toHaveLength(1);
    });

    test("the storage upload fails: a non-blocking warning, no finalize, and the local download still happened", async () => {
        const { calls, saved } = await download("ADMIN", { [`PUT ${UNSIGNED_PATH}`]: { status: 500, body: {} } });
        expect(await screen.findByText(WARNING, undefined, RENDER_STEP)).toBeInTheDocument();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(calls.some((c) => c.path.endsWith("/unsigned/finalize"))).toBe(false);
        expect(saved).toEqual([`${PASSPORT_ID}_Visa_Submission_Unsigned.pdf`]);
        expect(screen.getByText(`Downloaded ${PASSPORT_ID}_Visa_Submission_Unsigned.pdf`)).toBeInTheDocument();
    });

    test("finalize fails: the same non-blocking warning, with the server's reason", async () => {
        const { saved } = await download("ADMIN", { [FINALIZE]: { status: 422, body: { code: "FILE_REJECTED", message: "The stored file is not a PDF." } } });
        expect(await screen.findByText(/The file was downloaded, but the copy could not be saved to VISA SUBMISSION\. The stored file is not a PDF\./, undefined, RENDER_STEP)).toBeInTheDocument();
        expect(saved).toHaveLength(1);
    });

    test("403 from the unsigned route: non-blocking; the local download is not broken", async () => {
        const { saved, calls } = await download("ADMIN", { [TARGET]: { status: 403, body: { message: "Insufficient permissions" } } });
        expect(await screen.findByText(/The file was downloaded, but the copy could not be saved to VISA SUBMISSION\. Insufficient permissions/, undefined, RENDER_STEP)).toBeInTheDocument();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(saved).toHaveLength(1);
        expect(calls.some((c) => c.method === "PUT")).toBe(false);
    });

    test("a network failure on the storage step is non-blocking too", async () => {
        const opened = await openVisa("ADMIN", routes());
        const inner = opened.fetchMock.getMockImplementation()!;
        opened.fetchMock.mockImplementation(async (input, init) => {
            if (init?.method === "PUT") throw new TypeError("network down");
            return inner(input, init);
        });
        await userEvent.setup().click(within(opened.row).getByRole("button", { name: "Download" }));
        await vi.waitFor(() => expect(opened.saved).toHaveLength(1), RENDER_STEP);
        expect(await screen.findByText(WARNING, undefined, RENDER_STEP)).toBeInTheDocument();
    });

    test("without the visaSubmission permission there is no Download, so nothing is attempted", async () => {
        const { calls, row } = await openVisa("ANALYST", routes({ [`GET ${BASE}`]: { status: 200, body: { ...DETAILS, permissions: { ...PERMISSIONS, visaSubmission: false } } } }));
        expect(within(row).queryByRole("button", { name: "Download" })).toBeNull();
        expect(calls.some((c) => c.path.includes("/unsigned/"))).toBe(false);
    });
});
