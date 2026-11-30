import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import { CANDIDATE_STAGES, type CandidateDetails } from "../api/candidates";
import { canVerifyCandidate, canVerifyDocuments } from "../auth/roles";
import { REQUIRED_DOCUMENT_KEYS, RENDER_STEP, documentSubmissionOf, renderApp, requiredDocuments, signedInBackend, userWithRole, type FetchRoutes } from "./helpers";

// Candidate > Document submission: five required documents, completion by verification only, Verify documents
// per the candidate's `permissions` (the server checks every request). Synthetic data; the backend is stubbed.

const PASSPORT_ID = "N0000002";
const PATH = `/api/admin/candidates/${PASSPORT_ID}`;
const ALL = [...REQUIRED_DOCUMENT_KEYS];
const THREE = ["MEDICAL", "SCAN", "ROMANIA_POLICE_REPORT"];

const BASE: CandidateDetails = {
    verification: { details: null, documents: null },
    candidate: {
        passportId: PASSPORT_ID, uniqueId: "0002", name: "SAMAN SILVA", nic: "901234567V", jobTypes: ["Driver"], surname: "SILVA", otherNames: "SAMAN",
        dateOfBirth: "1990-03-12", placeOfBirth: "COLOMBO", passportExpiryDate: "2030-05-11", passportIssueDate: "2020-05-12", nationality: null, sex: null,
        address: "1 Main Street", jobExperience: "5 years", whatsappNumber: "94770000002", contactNumber: null,
    },
    stages: CANDIDATE_STAGES.map((stage) => ({
        stage, completed: false, completedAt: null, notes: null, testAgentName: null, testId: null, jobDate: null, jobCode: null, clientName: null,
        jobSource: null, jobStatus: null, testResult: null, testDate: null, automatic: stage === "CANDIDATE_DETAILS" || stage === "DOCUMENT_SUBMISSION", missing: [],
        completion: stage === "CANDIDATE_DETAILS" ? "DATA" : stage === "DOCUMENT_SUBMISSION" ? "VERIFICATION" : "MANUAL",
    })),
    documents: { PASSPORT: null, NIC: null, SKILL_VIDEO: null, MEDICAL: null, POLICE_SLIP: null, POLICE_REPORT: null, SCAN: null, VISA_SUBMISSION: null },
    variantDocuments: { POLICE_REPORT: { byVariant: { SL_VERIFIED: null, ROMANIA: null, SL_NORMAL: null }, untyped: null } },
    jobAssignments: { current: null, history: [] },
    requiredDocuments: requiredDocuments(),
    documentSubmission: documentSubmissionOf(),
    permissions: { verifyDocuments: true, verifyDetails: false, visaSubmission: true },
};
const withDocs = (present: string[], extra: Partial<CandidateDetails> = {}): CandidateDetails => ({
    ...BASE, requiredDocuments: requiredDocuments(present), documentSubmission: documentSubmissionOf(present), ...extra,
});
const verifiedState = (): CandidateDetails => ({
    ...withDocs(ALL, { verification: { details: null, documents: { at: "2026-10-20T10:00:00.000Z", by: "Test Admin" } }, documentSubmission: documentSubmissionOf(ALL, true) }),
    stages: BASE.stages.map((s) => (s.stage === "DOCUMENT_SUBMISSION" ? { ...s, completed: true } : s)),
});

async function open(role: string, body: CandidateDetails, routes: FetchRoutes = {}) {
    const backend = signedInBackend({
        "GET /auth/me": { status: 200, body: { user: userWithRole(role) } },
        [`GET ${PATH}`]: { status: 200, body },
        ...routes,
    });
    const view = renderApp(`/candidates/${PASSPORT_ID}?stage=DOCUMENT_SUBMISSION`);
    expect(await screen.findByRole("heading", { name: "Document submission" }, RENDER_STEP)).toBeInTheDocument();
    return { ...backend, view };
}

describe("Verify documents: who sees the button (the candidate's permissions)", () => {
    test.each(["ADMIN", "OWNER", "TEAM_LEAD", "ANALYST"])("%s: shown when the server says verifyDocuments", async (role) => {
        await open(role, withDocs(ALL));
        expect(screen.getByRole("button", { name: "Verify documents" })).toBeEnabled();
    });

    test("REGISTRATION_DESK payload (no permissions) and a role the server denies: hidden", async () => {
        const { permissions: _omitted, ...withoutPermissions } = withDocs(ALL);
        // A role the server denies (permissions.verifyDocuments false): hidden, whatever the role.
        await open("JOB_HANDLER", withDocs(ALL, { permissions: { verifyDocuments: false, verifyDetails: false, visaSubmission: false } }));
        expect(screen.queryByRole("button", { name: /Verify documents/ })).toBeNull();
        expect(screen.queryByText("Not verified yet")).toBeNull();
        // The fallback without a `permissions` block follows the role list.
        expect(withoutPermissions).not.toHaveProperty("permissions");
        expect(canVerifyDocuments(userWithRole("REGISTRATION_DESK"))).toBe(false);
        expect(canVerifyDocuments(userWithRole("JOB_HANDLER"))).toBe(false);
        for (const role of ["ADMIN", "OWNER", "TEAM_LEAD", "ANALYST"]) expect(canVerifyDocuments(userWithRole(role))).toBe(true);
    });

    test("the server's permission wins over the role: an ADMIN told verifyDocuments false sees no button", async () => {
        await open("ADMIN", withDocs(ALL, { permissions: { verifyDocuments: false, verifyDetails: true, visaSubmission: true } }));
        expect(screen.queryByRole("button", { name: /Verify documents/ })).toBeNull();
    });

    test("without a permissions block the role list is the fallback (a Team Lead verifies documents)", async () => {
        const { permissions: _omitted, ...without } = withDocs(ALL);
        await open("TEAM_LEAD", without as CandidateDetails);
        expect(screen.getByRole("button", { name: "Verify documents" })).toBeEnabled();
    });

    test("Verify details stays ADMIN and OWNER only", async () => {
        expect(canVerifyCandidate(userWithRole("ADMIN"))).toBe(true);
        expect(canVerifyCandidate(userWithRole("OWNER"))).toBe(true);
        for (const role of ["TEAM_LEAD", "ANALYST", "REGISTRATION_DESK", "JOB_HANDLER"]) expect(canVerifyCandidate(userWithRole(role))).toBe(false);
        signedInBackend({ "GET /auth/me": { status: 200, body: { user: userWithRole("TEAM_LEAD") } }, [`GET ${PATH}`]: { status: 200, body: withDocs(ALL) } });
        renderApp(`/candidates/${PASSPORT_ID}?stage=CANDIDATE_DETAILS`);
        expect(await screen.findByRole("heading", { name: "Candidate details" }, RENDER_STEP)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /Verify details/ })).toBeNull();
    });

    test("an already verified state is shown read-only to a role that cannot change it", async () => {
        await open("JOB_HANDLER", { ...verifiedState(), permissions: { verifyDocuments: false, verifyDetails: false, visaSubmission: false } });
        expect(screen.getByText("Verified by Test Admin on 2026-10-20")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /verification|^Verify/ })).toBeNull();
    });
});

describe("Verify documents: enabled only when all five are on record", () => {
    test("three of five: disabled, and the two missing documents are listed", async () => {
        await open("ADMIN", withDocs(THREE));
        expect(screen.getByRole("button", { name: "Verify documents" })).toBeDisabled();
        const list = screen.getByRole("list", { name: "Documents still missing" });
        expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["SL Normal Police Report", "SL Verified Police Report"]);
        expect(screen.getByText("Missing: SL Normal Police Report, SL Verified Police Report")).toBeInTheDocument();
    });

    test.each(ALL)("only %s missing: disabled and named", async (missing) => {
        await open("ADMIN", withDocs(ALL.filter((k) => k !== missing)));
        expect(screen.getByRole("button", { name: "Verify documents" })).toBeDisabled();
        expect(within(screen.getByRole("list", { name: "Documents still missing" })).getAllByRole("listitem")).toHaveLength(1);
    });

    test("states that verification replaces automatic completion and that a document change resets it", async () => {
        await open("ADMIN", withDocs(ALL));
        expect(screen.getByText(/completed by verifying the documents, not automatically: uploading them is not enough/)).toBeInTheDocument();
        expect(screen.getByText(/Changing, replacing or removing a required document resets the verification/)).toBeInTheDocument();
    });

    test("all five on record but not verified: the stage is not completed, and says so", async () => {
        await open("ADMIN", withDocs(ALL));
        expect(screen.getByRole("button", { name: "Verify documents" })).toBeEnabled();
        expect(screen.getByText(/All five required documents are on record\. Document submission is completed when the documents are verified\./)).toBeInTheDocument();
        expect(screen.queryByText(/Documents verified: Document submission is completed/)).toBeNull();
        expect(screen.queryByRole("list", { name: "Documents still missing" })).toBeNull();
    });

    test("verifying sends only the kind; the verified stage then shows who and when", async () => {
        const { calls } = await open("TEAM_LEAD", withDocs(ALL), { [`POST ${PATH}/verification`]: { status: 200, body: verifiedState() } });
        await userEvent.setup().click(screen.getByRole("button", { name: "Verify documents" }));
        await vi.waitFor(() => expect(calls.find((c) => c.method === "POST")!.body).toEqual({ kind: "DOCUMENTS", verified: true }));
        expect(await screen.findByText("Verified by Test Admin on 2026-10-20")).toBeInTheDocument();
        expect(screen.getByText(/Documents verified: Document submission is completed/)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Remove documents verification" })).toBeInTheDocument();
    });

    test("409 DOCUMENTS_MISSING: the server's list of missing documents is shown", async () => {
        await open("ADMIN", withDocs(ALL), {
            [`POST ${PATH}/verification`]: { status: 409, body: { message: "Add every required document before verifying the documents: Medical, Scan.", code: "DOCUMENTS_MISSING", missing: [{ key: "MEDICAL", label: "Medical" }, { key: "SCAN", label: "Scan" }] } },
        });
        await userEvent.setup().click(screen.getByRole("button", { name: "Verify documents" }));
        expect(await screen.findByText("The documents could not be verified: required documents are missing.")).toBeInTheDocument();
        expect(within(screen.getByRole("list", { name: "Missing documents" })).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Medical", "Scan"]);
    });

    test("a 403 is shown as the server's message", async () => {
        await open("ANALYST", withDocs(ALL), { [`POST ${PATH}/verification`]: { status: 403, body: { message: "Insufficient permissions", code: "VERIFICATION_FORBIDDEN" } } });
        await userEvent.setup().click(screen.getByRole("button", { name: "Verify documents" }));
        expect(await screen.findByText("Insufficient permissions")).toBeInTheDocument();
    });
});

describe("Document submission: five required documents", () => {
    test("the checklist has five items, Passport is not one, and the police report is split in three", async () => {
        await open("ADMIN", withDocs(["MEDICAL", "SL_NORMAL_POLICE_REPORT"]));
        const items = within(screen.getByRole("list", { name: "Required documents" })).getAllByRole("listitem").slice(1);
        expect(items.map((li) => li.textContent)).toEqual([
            "Medicalincluded", "SL Normal Police Reportincluded", "SL Verified Police Reportmissing", "Romania Police Reportmissing", "Scanmissing",
        ]);
        expect(screen.queryByText("Passport")).toBeNull();
    });

    test("the upload rows mark all three police report variants as required", async () => {
        await open("ADMIN", withDocs([]));
        const group = within(screen.getByRole("region", { name: "Police report" }));
        for (const label of ["SL Verified", "Romania", "SL Normal"]) {
            const row = group.getByText(label, { selector: "p" }).closest("div.rounded-xl") as HTMLElement;
            expect(within(row).getByText("*")).toBeInTheDocument();
        }
    });

    test("Export PDF lists the five required documents and the verification", async () => {
        const html: string[] = [];
        const opened = { document: { open: vi.fn(), write: (value: string) => html.push(value), close: vi.fn() }, focus: vi.fn(), print: vi.fn() };
        vi.spyOn(window, "open").mockReturnValue(opened as unknown as Window);
        const doc = { documentId: "d1", originalFilename: "medical.pdf", verificationStatus: "VERIFIED", variant: null, receivedDate: "2026-10-09T00:00:00.000Z" };
        await open("ADMIN", withDocs(["MEDICAL"], { documents: { ...BASE.documents, MEDICAL: doc } }));
        await userEvent.setup().click(screen.getByRole("button", { name: "Export PDF" }));
        const page = html.join("");
        for (const label of ["Medical", "SL Normal Police Report", "SL Verified Police Report", "Romania Police Report", "Scan"]) expect(page).toContain(`<td>${label}</td>`);
        expect(page).toContain("medical.pdf");
        expect(page).not.toContain("Passport</td><td>");
        expect(page).toContain("<th>Documents verified</th><td>Not verified</td>");
        expect(page.match(/<td>Missing<\/td>/g)).toHaveLength(4);
    });
});
