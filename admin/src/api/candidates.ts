import { apiRequest, apiRequestBlob, uploadToSignedUrl } from "./client";
import type { CandidateJobAssignment } from "./jobs";
import type { AllocationStatus } from "./workAllocation";

// Admin > Candidates (src/routes/admin.js, /api/admin/candidates/*).
// Reads for every admin; changes need ANALYST or above (checked on the server).

export const CANDIDATE_STAGES = [
    "TEST_DETAILS",
    "JOB_DETAILS",
    "CANDIDATE_DETAILS",
    "DOCUMENT_SUBMISSION",
    "VISA_SUBMISSION",
    "VISA_APPROVAL",
] as const;
export type CandidateStageKey = (typeof CANDIDATE_STAGES)[number];

export const STAGE_LABELS: Record<CandidateStageKey, string> = {
    TEST_DETAILS: "Test details",
    JOB_DETAILS: "Job details",
    CANDIDATE_DETAILS: "Candidate details",
    DOCUMENT_SUBMISSION: "Document submission",
    VISA_SUBMISSION: "Visa submission",
    VISA_APPROVAL: "Visa approval",
};

// Stages retired with migration 20261109120000_candidate_status_cleanup: they are no longer
// stages, but the audit log keeps who completed them, so past entries still read properly.
const RETIRED_STAGE_LABELS: Record<string, string> = {
    IVS_INTERVIEW: "IVS interview",
    FINALIZING_JOB: "Finalizing the job",
};

// Any stage code a screen may meet (a current stage, a retired one in history) -> its label.
export const stageLabel = (stage: string): string => STAGE_LABELS[stage as CandidateStageKey] ?? RETIRED_STAGE_LABELS[stage] ?? stage;

export type CandidateDocumentType = "PASSPORT" | "NIC" | "SKILL_VIDEO" | "MEDICAL" | "POLICE_SLIP" | "POLICE_REPORT" | "SCAN" | "VISA_SUBMISSION";

export const POLICE_REPORT_VARIANTS = [
    { value: "SL_VERIFIED", label: "SL Verified" },
    { value: "ROMANIA", label: "Romania" },
    { value: "SL_NORMAL", label: "SL Normal" },
] as const;

export function variantLabel(variant: string | null): string | null {
    if (!variant) return null;
    return [...POLICE_REPORT_VARIANTS].find((v) => v.value === variant)?.label ?? variant;
}

export type StageProgress = { stage: CandidateStageKey; completed: boolean };
// automatic: completed by the record's data (Candidate details, Document
// submission), with what is still missing; otherwise completed by an admin.
export const TEST_RESULT_OPTIONS = [
    { value: "PASS", label: "Pass" },
    { value: "FAIL", label: "Fail" },
] as const;
export type TestResult = (typeof TEST_RESULT_OPTIONS)[number]["value"];

// testAgentName / testId / testResult / testDate (YYYY-MM-DD): recorded on Test details only, null elsewhere.
// jobDate (YYYY-MM-DD) is saved on Job details; jobCode and clientName there are READ from the candidate's
// current Job assignment (never saved on the stage), null when the candidate has no current Job.
export type StageState = StageProgress & {
    completedAt: string | null;
    notes: string | null;
    automatic: boolean;
    // How the stage completes: DATA (Candidate details), VERIFICATION (Document submission: Verify documents), MANUAL.
    completion?: "DATA" | "VERIFICATION" | "MANUAL";
    missing: string[];
    testAgentName: string | null;
    testId: string | null;
    testResult: TestResult | null;
    testDate: string | null;
    jobDate: string | null;
    jobCode: string | null;
    clientName: string | null;
    // CURRENT: the candidate's current Job; HISTORICAL: their latest earlier Job (none is current); null: no Job ever.
    jobSource: "CURRENT" | "HISTORICAL" | null;
    jobStatus: "PROCESSING" | "COMPLETED" | "CANCELLED" | "REMOVED" | null;
};

// The derived workflow status (src/services/candidateWorkflowStatus.js): computed on every read from the
// candidate data, never edited, never stored. VISA_NOT_GOING, CANCELLED and REJECTED are recorded final
// outcomes (the import's VISA STATUS, or an Admin's final status) and outrank everything.
export type WorkflowStatusCode =
    | "REGISTERED" | "STOPPED_WITH_TEST" | "TEST_PASSED" | "JOB_ASSIGNED" | "CANDIDATE_DETAILS_COLLECTED" | "FORM_SUBMITTED" | "CANDIDATE_DETAILS_VERIFIED" | "ADDITIONAL_DETAILS_COLLECTED" | "ADDITIONAL_DETAILS_VERIFIED"
    | "DETAILS_VERIFIED" | "DOCUMENTS_VERIFIED"
    | "VISA_DOCUMENT_READY" | "VISA_SUBMITTED" | "VISA_APPROVED" | "DEPARTED" | "VISA_NOT_GOING" | "CANCELLED" | "REJECTED";
// While the form progress is partial, `group` is the main status (Candidate Details Verified, or Documents
// Verified once the Document submission stage is complete) and `subStatus` the part reached (Form Submitted /
// Additional Details Collected); `code` stays the flat code the ?workflowStatus= filter uses.
export type WorkflowStatus = {
    code: WorkflowStatusCode;
    label: string;
    group?: { code: WorkflowStatusCode; label: string };
    subStatus?: { code: WorkflowStatusCode; label: string };
};

// A recorded final status (src/services/candidateFinalStatusService.js): Departed, or an outcome. ADMIN only.
export const FINAL_STATUS_OPTIONS = [
    { value: "DEPARTED", label: "Departed" },
    { value: "VISA_NOT_GOING", label: "Visa Not Going" },
    { value: "CANCELLED", label: "Cancelled" },
    { value: "REJECTED", label: "Rejected" },
] as const;
export type FinalStatusCode = (typeof FINAL_STATUS_OPTIONS)[number]["value"];
export type FinalStatus = { code: FinalStatusCode; at: string | null };

export type CandidateListItem = {
    passportId: string;
    uniqueId: string;
    name: string | null;
    nic: string | null;
    jobTypes: string[];
    workflowStatus: WorkflowStatus;
    stages: StageProgress[];
    // Candidate Form fields whose submitted value still waits for review (Confirm / Revoke); [] = none.
    // Absent from an older server.
    formConflicts?: string[];
};

export type CandidateList = {
    items: CandidateListItem[];
    // Server-side paging (100 a page). total and totalItems are the same count.
    pagination: { page: number; pageSize: number; total: number; totalPages: number; totalItems?: number; hasNextPage?: boolean; hasPreviousPage?: boolean };
    // The search and the advanced filters applied (candidateFilters.ts), echoed back.
    filters: { search: string | null } & Record<string, string | boolean | null>;
};

export type CandidateDocument = {
    documentId: string;
    originalFilename: string;
    verificationStatus: string;
    variant: string | null;
    receivedDate: string;
};

// active: every PROCESSING job the candidate is on (newest first; a candidate may hold several).
// current: active[0] (kept for screens that show one job). active may be absent from an older server.
export type JobAssignments = { current: CandidateJobAssignment | null; active?: CandidateJobAssignment[]; history: CandidateJobAssignment[] };
export const activeJobsOf = (assignments: JobAssignments): CandidateJobAssignment[] => assignments.active ?? (assignments.current ? [assignments.current] : []);
export type VerificationState = { at: string; by: string | null } | null;

export type CandidateDetails = {
    // Manual verification (Verify details / Verify documents); null = not verified.
    verification: { details: VerificationState; documents: VerificationState };
    // The same derived Status the lists show (absent from an older server), and the recorded final status (null: none).
    workflowStatus?: WorkflowStatus | null;
    finalStatus?: FinalStatus | null;
    // Who the candidate is allocated to, as far as the signed-in role may see (the server leaves out the
    // users it may not show); absent for roles that get no "Allocated To" at all.
    allocatedTo?: { adminId: string; name: string; role: string }[];
    candidate: {
        passportId: string;
        uniqueId: string;
        name: string | null;
        nic: string | null;
        jobTypes: string[];
        surname: string | null;
        otherNames: string;
        dateOfBirth: string | null;
        placeOfBirth: string | null;
        passportExpiryDate: string | null;
        passportIssueDate: string | null;
        nationality: string | null;
        sex: CandidateSex | null;
        address: string | null;
        jobExperience: string | null;
        whatsappNumber: string | null;
        contactNumber: string | null;
    };
    stages: StageState[];
    // From the Job relation (job_candidate): the PROCESSING job the candidate is on, and the rest.
    jobAssignments: JobAssignments;
    // The current document of each type (for a type with variants: the newest of any variant).
    documents: Record<CandidateDocumentType, CandidateDocument | null>;
    // Police reports and affidavits: the current document of each variant (a
    // candidate can have all of them), and one with no known variant, if any.
    variantDocuments: Record<VariantDocumentType, VariantDocuments>;
    // The five Document Submission requirements, in order: Medical, Police SL Normal / SL Verified / Romania, Scan.
    requiredDocuments: RequiredDocument[];
    // Document Submission is complete only when verified: ready = all five on record (Verify documents allowed).
    // Absent from an older server.
    documentSubmission?: DocumentSubmissionState;
    // The signed Visa submission upload gate (Candidate details, Additional details, Document submission verified).
    visaSubmissionUpload?: VisaSubmissionUploadState;
    // What this user may do on this candidate (a convenience for showing actions; the server checks every action).
    // Absent for REGISTRATION_DESK.
    permissions?: CandidatePermissions;
};

export type RequiredDocument = { key: string; label: string; documentType: CandidateDocumentType; variant: string | null; included: boolean };
export type DocumentSubmissionState = {
    ready: boolean;
    completed: boolean;
    missing: { key: string; label: string }[];
    verifiedAt: string | null;
    verifiedBy: string | null;
};
export type VisaPrerequisite = { key: string; label: string; message: string };
export type VisaSubmissionUploadState = { ready: boolean; missing: VisaPrerequisite[] };
export type CandidatePermissions = { verifyDocuments: boolean; verifyDetails: boolean; visaSubmission: boolean };

// The `missing` list of a 409 (VISA_PREREQUISITES_MISSING, DOCUMENTS_MISSING), kept by the API client in details.missing.
export function missingOf(error: { details?: Record<string, unknown> }): { key: string; label: string; message?: string }[] {
    const list = error.details?.missing;
    if (!Array.isArray(list)) return [];
    return list.filter((m): m is { key: string; label: string; message?: string } => typeof (m as { label?: unknown })?.label === "string" && typeof (m as { key?: unknown })?.key === "string");
}

export type VariantDocumentType = "POLICE_REPORT";
export type VariantDocuments = { byVariant: Record<string, CandidateDocument | null>; untyped: CandidateDocument | null };

const isVariantType = (type: CandidateDocumentType): type is VariantDocumentType => type === "POLICE_REPORT";

// Every current document of a type: one for most types; for a police report
// or an affidavit, each stored variant (in their usual order), then an untyped one.
export function storedDocuments(details: CandidateDetails, type: CandidateDocumentType): CandidateDocument[] {
    if (!isVariantType(type)) return details.documents[type] ? [details.documents[type]] : [];
    const stored = details.variantDocuments[type];
    const order = POLICE_REPORT_VARIANTS;
    return [...order.map((v) => stored.byVariant[v.value] ?? null), stored.untyped].filter((d): d is CandidateDocument => d !== null);
}

// As printed on passports: male, female, unspecified.
export const SEX_OPTIONS = [
    { value: "M", label: "Male" },
    { value: "F", label: "Female" },
    { value: "X", label: "Unspecified" },
] as const;
export type CandidateSex = (typeof SEX_OPTIONS)[number]["value"];

// What the Candidate Details form sends (registration adds passportId and
// comment). Everything after jobExperience is optional ("" = not given).
// A WhatsApp number already on record is kept by the server.
export type CandidateDetailsInput = {
    surname: string;
    otherNames: string;
    nic: string;
    address: string;
    jobTypes: string[];
    jobExperience: string;
    nationality: string;
    sex: CandidateSex | "";
    dateOfBirth: string;
    placeOfBirth: string;
    passportIssueDate: string;
    passportExpiryDate: string;
    whatsappNumber: string;
    contactNumber: string;
};
export type CandidateRegistration = CandidateDetailsInput & { passportId: string; comment: string };

// A file registration couldn't upload, reported on the candidate's page
// (navigation state) until that document is on record.
export type FailedUpload = { documentType: CandidateDocumentType; message: string };

// One supported document type (and variant), as the candidate has it NOW:
// uploaded when there is a current document (the candidate page's rule:
// newest VERIFIED, otherwise the newest waiting for review; SUPERSEDED never
// counts). Read-only.
export type DocumentStatusEntry = {
    documentType: CandidateDocumentType;
    variant: string | null;
    uploaded: boolean;
    verificationStatus: string | null;
    receivedDate: string | null;
};

export type FollowUpStatus = "OPEN" | "COMPLETED";

// calledAt: when the call took place; note: what the candidate said.
// outcome: ANSWERED, or NO_ANSWER (the candidate did not pick up; no note).
// followUp: the call's newest Priority Follow-Up (OPEN = needs attention).
// channel WHATSAPP: saved when the chat was opened; NOT_RECORDED until its
// result is given. mine: the signed-in user's own call.
export type CallOutcome = "ANSWERED" | "NO_ANSWER" | "NOT_RECORDED";
export type CallChannel = "PHONE" | "WHATSAPP";
export type CallLogEntry = {
    callLogId: string;
    note: string;
    outcome?: CallOutcome;
    channel?: CallChannel;
    mine?: boolean;
    calledAt: string;
    adminName: string | null;
    followUp?: { followUpId: string; status: FollowUpStatus; flaggedAt: string } | null;
};
// Something that happened to the candidate (Candidate History), from what is
// on record: documents, audited saves and stage completion dates. source
// (DOCUMENT_RECEIVED): STAFF (actorName uploaded it), WHATSAPP, or null when
// not known. fields (DETAILS_UPDATED): the changed fields' names, never values.
export type CandidateActivityKind =
    | "DOCUMENT_RECEIVED" | "DOCUMENT_VERIFIED" | "DOCUMENT_REMOVED"
    | "CANDIDATE_REGISTERED" | "DETAILS_UPDATED" | "ADDITIONAL_DETAILS_UPDATED"
    | "STAGE_COMPLETED" | "STAGE_REOPENED" | "STAGE_UPDATED"
    | "CANDIDATE_FORM_SUBMITTED";
export type CandidateActivity = {
    activityId: string;
    kind: CandidateActivityKind;
    occurredAt: string;
    actorName: string | null;
    source: "STAFF" | "WHATSAPP" | null;
    documentType: CandidateDocumentType | null;
    variant: string | null;
    stage: CandidateStageKey | null;
    fields: string[];
    // CANDIDATE_FORM_SUBMITTED only: the kind of share link it came through (null:
    // no longer on record) and, for a job link, the job's code.
    formLink?: "SINGLE" | "JOB_GROUP" | null;
    jobCode?: string | null;
};

// documentStatus: the candidate's documents now, not when a call was made.
// activity: newest first, the latest 100 (activityTruncated: there is more).
export type CallLogList = { items: CallLogEntry[]; documentStatus?: DocumentStatusEntry[]; activity?: CandidateActivity[]; activityTruncated?: boolean; whatsappLinkNumber?: string | null };

const base = (passportId: string) => `/api/admin/candidates/${encodeURIComponent(passportId)}`;

// available: only candidates not on any PROCESSING job (no longer used by the Job pages: a candidate may hold several jobs).
// filters: the advanced filters (candidateFilters.ts CandidateFilters), sent as they are.
export function listCandidates(token: string, params: { page: number; pageSize: number; search?: string; testResult?: "PASS"; available?: boolean; filters?: Partial<Record<string, string>> }, signal?: AbortSignal): Promise<CandidateList> {
    const query = new URLSearchParams({ page: String(params.page), pageSize: String(params.pageSize) });
    if (params.search) query.set("search", params.search);
    for (const [key, value] of Object.entries(params.filters ?? {})) if (value) query.set(key, value);
    if (params.testResult) query.set("testResult", params.testResult);
    if (params.available) query.set("available", "true");
    return apiRequest<CandidateList>(`/api/admin/candidates?${query.toString()}`, { token, signal });
}

// Search-box suggestions (GET /api/admin/candidate-suggestions): the list's own search and scope,
// a few candidates, best match first. allocation: Work Allocation's view.
export type CandidateSuggestion = { passportId: string; name: string | null; nic: string | null };
export const SUGGESTION_MIN_LENGTH = 2;
export function getCandidateSuggestions(token: string, q: string, options: { allocation?: AllocationStatus } = {}, signal?: AbortSignal): Promise<{ items: CandidateSuggestion[] }> {
    const query = new URLSearchParams({ q });
    if (options.allocation) query.set("allocation", options.allocation);
    return apiRequest<{ items: CandidateSuggestion[] }>(`/api/admin/candidate-suggestions?${query.toString()}`, { token, signal });
}

export function getCandidate(token: string, passportId: string, signal?: AbortSignal): Promise<CandidateDetails> {
    return apiRequest<CandidateDetails>(base(passportId), { token, signal });
}

export function createCandidate(token: string, body: CandidateRegistration): Promise<{ passportId: string; uniqueId: string }> {
    return apiRequest(`/api/admin/candidates`, { method: "POST", token, body });
}

export function updateCandidate(token: string, passportId: string, body: CandidateDetailsInput): Promise<CandidateDetails> {
    return apiRequest<CandidateDetails>(base(passportId), { method: "PUT", token, body });
}

// Explicit manual verification of a candidate's details (ADMIN, OWNER) or documents (ADMIN, OWNER, TEAM_LEAD,
// ANALYST on allocated candidates); audited. 409 DOCUMENTS_MISSING carries `missing` (see missingOf).
export function setCandidateVerification(token: string, passportId: string, kind: "DETAILS" | "DOCUMENTS", verified: boolean): Promise<CandidateDetails> {
    return apiRequest<CandidateDetails>(`${base(passportId)}/verification`, { method: "POST", token, body: { kind, verified } });
}

// Record (or clear, with null) the candidate's final status: Departed, Visa Not Going, Cancelled, Rejected (ADMIN only; audited).
export function setCandidateFinalStatus(token: string, passportId: string, status: FinalStatusCode | null): Promise<CandidateDetails> {
    return apiRequest<CandidateDetails>(`${base(passportId)}/final-status`, { method: "POST", token, body: { status } });
}

export function updateCandidateStage(
    token: string,
    passportId: string,
    stage: CandidateStageKey,
    body: { completed?: boolean; notes?: string | null; testAgentName?: string | null; testId?: string | null; testResult?: TestResult | null; testDate?: string | null; jobDate?: string | null },
): Promise<CandidateDetails> {
    return apiRequest<CandidateDetails>(`${base(passportId)}/stages/${stage}`, { method: "PUT", token, body });
}

// A VISA_SUBMISSION finalize also answers whether the upload completed the Visa submission stage
// (code / reason: why not, e.g. VISA_NEEDS_TEST_PASS). Absent for every other document type.
export type StageCompletion = { stage: CandidateStageKey; completed: boolean; code: string | null; reason: string | null };
export type UploadedCandidate = CandidateDetails & { stageCompletion?: StageCompletion };

// The file goes browser -> storage, never through the API: the API checks the
// description (type, variant, MIME type, size) and answers with a signed URL
// for one object; the file is PUT there; then the API checks the stored
// bytes and records the document.
export async function uploadCandidateDocument(token: string, passportId: string, documentType: CandidateDocumentType, file: File, variant?: string): Promise<UploadedCandidate> {
    const described = { type: documentType, ...(variant ? { variant } : {}), mimeType: file.type, fileName: file.name };
    const target = await apiRequest<{ uploadId: string; uploadUrl: string }>(`${base(passportId)}/documents/upload-target`, {
        method: "POST", token, body: { ...described, fileSize: file.size },
    });
    await uploadToSignedUrl(target.uploadUrl, file);
    return apiRequest<UploadedCandidate>(`${base(passportId)}/documents/finalize`, {
        method: "POST", token, body: { ...described, uploadId: target.uploadId },
    });
}

// ---------------------------------------------------------------- visa submission (roles.ts VISA_SUBMISSION_ROLES)

// The documents merged into the unsigned submission file, in merge order (the server's
// src/config/visaSubmission.js is the only list). document: set only when the slot is VERIFIED.
export type VisaSubmissionSlotStatus = "VERIFIED" | "UNVERIFIED" | "MISSING";
export type VisaSubmissionSlot = {
    order: number;
    key: string;
    label: string;
    documentType: CandidateDocumentType;
    variant: string | null;
    status: VisaSubmissionSlotStatus;
    document: { documentId: string; mimeType: string; size: number | null; fileUrl: string } | null;
};
export type VisaSubmissionManifest = { passportId: string; slots: VisaSubmissionSlot[] };

export function getVisaSubmissionManifest(token: string, passportId: string, signal?: AbortSignal): Promise<VisaSubmissionManifest> {
    return apiRequest<VisaSubmissionManifest>(`${base(passportId)}/visa-submission/manifest`, { token, signal });
}

// One slot's file, streamed from private storage through the API.
export function getVisaSubmissionFile(token: string, passportId: string, documentId: string, signal?: AbortSignal): Promise<Blob> {
    return apiRequestBlob(`${base(passportId)}/visa-submission/files/${encodeURIComponent(documentId)}`, { token, signal });
}

// The audit entry of a merged download (the merged file itself is never sent). 409 SLOT_NOT_VERIFIED:
// a slot changed since the manifest was read.
export function recordVisaSubmissionDownload(token: string, passportId: string, includedSlots: string[]): Promise<{ auditId: string; passportId: string; includedSlots: string[]; excludedSlots: string[] }> {
    return apiRequest(`${base(passportId)}/visa-submission/merged-download`, { method: "POST", token, body: { includedSlots } });
}

// The unsigned file's copy in storage (VISA SUBMISSION/{date}/{JobCode}/Plan B/{passportId}_Unsigned.pdf).
export type UnsignedSaveJob = { jobId: string; jobCode: string };
export type UnsignedUploadTarget =
    | { skipped: false; uploadUrl: string; path: string; fileName: string; date: string; job: UnsignedSaveJob; maxFileSize: number }
    | { skipped: true; reason: "NO_ACTIVE_JOB" | "TOO_LARGE" | string; message: string; maxFileSize: number };
export type UnsignedSaved = { saved: true; path: string; fileName: string; size: number; date: string; job: UnsignedSaveJob };
export type UnsignedSaveResult = { status: "SAVED"; saved: UnsignedSaved } | { status: "SKIPPED"; reason: string; message: string };

// The merged PDF goes browser -> storage (never through the API body): upload-target resolves the path,
// the PDF is PUT to the signed URL, finalize checks the stored object and audits it. A skip (no active
// Job, over the size limit) is an answer, not an error. Callers treat a thrown error as non-blocking.
export async function saveUnsignedVisaSubmission(token: string, passportId: string, bytes: Uint8Array): Promise<UnsignedSaveResult> {
    const blob = new Blob([bytes as BlobPart], { type: "application/pdf" });
    const target = await apiRequest<UnsignedUploadTarget>(`${base(passportId)}/visa-submission/unsigned/upload-target`, {
        method: "POST", token, body: { fileSize: blob.size, mimeType: "application/pdf" },
    });
    if (target.skipped) return { status: "SKIPPED", reason: target.reason, message: target.message };
    await uploadToSignedUrl(target.uploadUrl, blob);
    const saved = await apiRequest<UnsignedSaved>(`${base(passportId)}/visa-submission/unsigned/finalize`, { method: "POST", token, body: { path: target.path } });
    return { status: "SAVED", saved };
}

// Deletes the candidate's current document (record and file); the reason is
// required and kept in the audit log.
export function removeCandidateDocument(token: string, passportId: string, documentId: string, reason: string): Promise<CandidateDetails> {
    return apiRequest<CandidateDetails>(`${base(passportId)}/documents/${encodeURIComponent(documentId)}/remove`, { method: "POST", token, body: { reason } });
}

export function listCallLogs(token: string, passportId: string, signal?: AbortSignal): Promise<CallLogList> {
    return apiRequest(`${base(passportId)}/call-logs`, { token, signal });
}

// needsAttention: also mark the new call for follow-up, in the same request.
// outcome NO_ANSWER: record the attempt with no note.
export function addCallLog(token: string, passportId: string, call: { note?: string; calledAt: string; needsAttention?: true; outcome?: "NO_ANSWER" }): Promise<CallLogList> {
    return apiRequest(`${base(passportId)}/call-logs`, { method: "POST", token, body: call });
}

// Saves a WhatsApp call as the chat is opened. callLogId is made here, so a
// retry never creates a second one; calledAt is sent on a retry only.
export function startWhatsAppCall(token: string, passportId: string, call: { callLogId: string; calledAt?: string }): Promise<CallLogList> {
    return apiRequest(`${base(passportId)}/call-logs/whatsapp`, { method: "POST", token, body: call, keepalive: true });
}

export function recordWhatsAppResult(token: string, passportId: string, callLogId: string, result: { result: "ANSWERED" | "NO_ANSWER"; note?: string; needsAttention?: true }): Promise<CallLogList> {
    return apiRequest(`${base(passportId)}/call-logs/${encodeURIComponent(callLogId)}/whatsapp-result`, { method: "PATCH", token, body: result });
}

// Marks a call as needing attention (Priority Follow-Ups). The call log
// itself is not changed. 409 FOLLOW_UP_EXISTS: it already has an open one.
export function flagCallLog(token: string, passportId: string, callLogId: string): Promise<{ followUp: { followUpId: string; callLogId: string; status: FollowUpStatus; flaggedAt: string } }> {
    return apiRequest(`${base(passportId)}/call-logs/${encodeURIComponent(callLogId)}/follow-up`, { method: "POST", token });
}

// ---------------------------------------------------------------- additional details

// The same lists the server accepts (candidateAdditionalDetailsService.js).
export const TSHIRT_SIZES = ["XS", "S", "M", "L", "XL", "XXL"] as const;
export const PANT_SIZE_PRESETS = ["28", "30", "32", "34", "36", "38", "40", "42", "44", "46"] as const;
// European (EU) sizes only, as the Candidate Form asks for them.
export const SHOE_SIZE_PRESETS = ["38", "39", "40", "41", "42", "43", "44", "45", "46", "47", "48"] as const;
export const MARITAL_STATUS_OPTIONS = [
    { value: "SINGLE", label: "Single" },
    { value: "MARRIED", label: "Married" },
    { value: "DIVORCED", label: "Divorced" },
    { value: "WIDOWED", label: "Widowed" },
    { value: "SEPARATED", label: "Separated" },
] as const;
// The Candidate Form's choices (candidateFormDataService.js), stored as these codes.
export const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"] as const;
export const ENGLISH_LEVELS = ["NO KNOWLEDGE", "BASIC", "FAIR", "GOOD", "VERY GOOD", "FLUENT"] as const;
// Stored codes stay as they are; admins see these labels (display only, the API takes codes).
export const ENGLISH_LEVEL_LABELS: Record<string, string> = {
    "NO KNOWLEDGE": "NO KNOWLEDGE", BASIC: "ENGLISH 6", FAIR: "ENGLISH 7", GOOD: "ENGLISH 8", "VERY GOOD": "ENGLISH 9", FLUENT: "ENGLISH 10",
};
export function englishLevelLabel(code: string | null | undefined): string {
    const value = (code ?? "").trim();
    return value === "" ? "" : ENGLISH_LEVEL_LABELS[value] ?? value;
}

// Dates as YYYY-MM-DD; every field may be null (collected over time).
export type AdditionalDetails = {
    nameAsInPassport: string | null;
    permanentAddress: string | null;
    birthday: string | null;
    tshirtSize: string | null;
    pantSize: string | null;
    shoeSize: string | null;
    fatherAlive: boolean | null;
    fatherFullName: string | null;
    fatherBirthday: string | null;
    motherAlive: boolean | null;
    motherFullName: string | null;
    motherBirthday: string | null;
    maritalStatus: string | null;
    wifeFullName: string | null;
    wifeBirthday: string | null;
    child1Name: string | null;
    child2Name: string | null;
    child3Name: string | null;
    otherJobSkills: string | null;
} & Partial<CandidateFormAnswerDetails>;

// The Candidate Form's other answers, kept in the same row (a Confirm writes them; Admin edits them
// here too). Optional: a server from before they were on this form does not send them, and a save
// that leaves one out keeps its stored value. weightKg: kg as text ("70.5"); guardianPhone: "+94…".
export type CandidateFormAnswerDetails = {
    bloodGroup: string | null;
    height: string | null;
    weightKg: string | null;
    drivingLicence: boolean | null;
    canReadDrawings: boolean | null;
    teamLeadingSkills: boolean | null;
    otherLanguages: string | null;
    email: string | null;
    city: string | null;
    district: string | null;
    dsDivision: string | null;
    gnDivision: string | null;
    cityInRomania: string | null;
    englishKnowledge: string | null;
    otherJobCategory: string | null;
    otherJobSkills2: string | null;
    fatherPassportNumber: string | null;
    motherPassportNumber: string | null;
    spousePassportNumber: string | null;
    guardianName: string | null;
    guardianRelationship: string | null;
    guardianNic: string | null;
    guardianBirthday: string | null;
    guardianPhone: string | null;
    guardianAddress: string | null;
};

// details: null until saved. suggested: from the candidate's own record, to
// fill a new form (only stored when saved; the candidate is never changed).
export type AdditionalDetailsView = {
    passportId: string;
    details: AdditionalDetails | null;
    suggested: { nameAsInPassport: string | null; permanentAddress: string | null; birthday: string | null };
    updatedDate: string | null;
};

export function getAdditionalDetails(token: string, passportId: string, signal?: AbortSignal): Promise<AdditionalDetailsView> {
    return apiRequest<AdditionalDetailsView>(`${base(passportId)}/additional-details`, { token, signal });
}

// A full replacement: a field sent as null is cleared. expectedUpdatedDate:
// the updatedDate the form was loaded with (null: nothing saved yet); the
// server answers 409 if someone saved since, instead of overwriting them.
export function saveAdditionalDetails(token: string, passportId: string, body: AdditionalDetails, expectedUpdatedDate: string | null): Promise<AdditionalDetailsView> {
    return apiRequest<AdditionalDetailsView>(`${base(passportId)}/additional-details`, { method: "PUT", token, body: { ...body, expectedUpdatedDate } });
}

// Candidate Form share link (src/services/candidateFormShareService.js).
// state: LOCKED (no active link) | OPEN (an active link) | SUBMITTED.
export type FormShareState = "LOCKED" | "OPEN" | "SUBMITTED";
export type FormShareStatus = {
    passportId: string;
    state: FormShareState;
    submittedAt: string | null;
    link: { linkId: string; createdAt: string; createdByName: string | null; expiresAt: string; lockedUntil: string | null } | null;
};
// The URL carries the link secret: it is returned only here, once.
export type CreatedFormShareLink = { url: string; linkId: string; expiresAt: string; status: FormShareStatus };

export function getFormShareStatus(token: string, passportId: string, signal?: AbortSignal): Promise<FormShareStatus> {
    return apiRequest<FormShareStatus>(`${base(passportId)}/form-share`, { token, signal });
}

export function createFormShareLink(token: string, passportId: string): Promise<CreatedFormShareLink> {
    return apiRequest<CreatedFormShareLink>(`${base(passportId)}/form-share`, { method: "POST", token, body: {} });
}

export function revokeFormShareLink(token: string, passportId: string): Promise<FormShareStatus> {
    return apiRequest<FormShareStatus>(`${base(passportId)}/form-share/revoke`, { method: "POST", token, body: {} });
}

// What the candidate submitted through the Candidate Form, read only
// (src/services/candidateFormSubmissionService.js). Values are keyed by the form's
// own paths ("basic.fullName", "family.father.name", "guardian.nic", ...); dates
// are YYYY-MM-DD; an empty answer is null. `original` is what the form was
// prefilled with, `changed` the paths whose submitted value differs from it.
export type FormSubmissionState = "LOCKED" | "UNLOCKED" | "SUBMITTED";
export type FormSubmission = {
    passportId: string;
    formStatus: FormSubmissionState;
    submittedAt: string | null;
    submitted: Record<string, string | null> | null;
    original: Record<string, string | null> | null;
    changed: string[];
    // Fields the candidate answered "N/A" whose record value is empty (shown as "N/A", never written).
    notApplicable?: string[];
    // Differences from the record that can be confirmed one field at a time.
    pending: PendingChange[];
    // Staff decisions already taken on this submission (a field with one is no longer pending).
    reviews?: { field: string; status: "CONFIRMED" | "REJECTED" }[];
    // The record's value of every reviewable field, keyed like `pending` (null: not recorded; the
    // whole map is null when nothing was submitted).
    current?: Record<string, string | null> | null;
};

// A candidate-submitted value that differs from the record, for a field the record has a place for.
// current / submitted are in the form's representation (dates YYYY-MM-DD, sex MALE | FEMALE | OTHER).
export type PendingChange = { field: string; current: string | null; submitted: string | null };

export function getFormSubmission(token: string, passportId: string, signal?: AbortSignal): Promise<FormSubmission> {
    return apiRequest<FormSubmission>(`${base(passportId)}/form-submission`, { token, signal });
}

// Confirm ONE candidate-submitted field into the record (ADMIN only). The server reads the new
// value from the stored submission; these values only detect a stale screen. Returns the refreshed state.
export function confirmFormField(
    token: string,
    passportId: string,
    body: { field: string; expectedCurrentValue: string | null; expectedSubmittedValue: string | null },
): Promise<FormSubmission> {
    return apiRequest<FormSubmission>(`${base(passportId)}/form-submission/confirm-field`, { method: "POST", token, body });
}

// Reject ("Revoke") ONE candidate-submitted field: the record is left as it is and the proposal is marked
// rejected for good (ADMIN only). Same body as confirmFormField; returns the refreshed state.
export function rejectFormField(
    token: string,
    passportId: string,
    body: { field: string; expectedCurrentValue: string | null; expectedSubmittedValue: string | null },
): Promise<FormSubmission> {
    return apiRequest<FormSubmission>(`${base(passportId)}/form-submission/reject-field`, { method: "POST", token, body });
}

// Confirm All / Reject All (ADMIN only): every pending change at once, in one server transaction.
// `changes` is the pending list the Admin saw; the server refuses the whole request (409, nothing
// decided) when it is no longer exactly the pending set, or when one Confirm breaks a field rule.
export type ReviewAllBody = { changes: { field: string; expectedCurrentValue: string | null; expectedSubmittedValue: string | null }[] };

export function confirmAllFormFields(token: string, passportId: string, body: ReviewAllBody): Promise<FormSubmission> {
    return apiRequest<FormSubmission>(`${base(passportId)}/form-submission/confirm-all`, { method: "POST", token, body });
}

export function rejectAllFormFields(token: string, passportId: string, body: ReviewAllBody): Promise<FormSubmission> {
    return apiRequest<FormSubmission>(`${base(passportId)}/form-submission/reject-all`, { method: "POST", token, body });
}
