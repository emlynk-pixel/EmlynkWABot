import { apiPostForFile, apiRequest, apiRequestBlob } from "./client";

// Admin dashboard API (src/routes/admin.js, /api/admin/*). Reads, plus the
// review actions and corrections (all audited on the server). Every call
// needs the signed-in admin's token.

export type DocumentType = "PASSPORT" | "POLICE_SLIP" | "POLICE_REPORT" | "MEDICAL" | "UNKNOWN";
export type VerificationStatus = "VERIFIED" | "REVIEW_REQUIRED";
export type RequirementStatus = "VERIFIED" | "REVIEW_REQUIRED" | "PENDING_REVIEW" | "MISSING";

export type ClientRef = { passportId: string; uniqueId: string; name: string | null };

// A file stored in a client folder (documents table).
export type DocumentItem = {
    documentId: string;
    documentType: string;
    processingStatus: string;
    verificationStatus: string;
    ocrConfidence: number | null;
    receivedDate: string;
    storedFilename: string;
    mimeType: string | null;
    fileSize: number | null;
    client: ClientRef | null;
};

// A received file waiting in pending/ for review (temporary_data).
export type PendingItem = {
    temporaryId: string;
    documentType: string;
    processingStatus: string;
    receivedDate: string;
    client: ClientRef | null;
};

// The role-scoped Overview tab (GET /api/admin/overview). The server decides the view from the
// signed-in user: ADMIN / OWNER "system"; TEAM_LEAD "mine" (default) or "full"; ANALYST "mine".
// `view` in the request is only a request (never sent for an Analyst, who gets 403 for "full").
export type OverviewView = "mine" | "full" | "system";

export type Overview = {
    businessDate: string;
    view: OverviewView;
    canChooseView: boolean;
    overview: {
        activeAllocated: number;
        jobAllocated: number;
        policeReportsYetToReceive: { total: number; byVariant: { ROMANIA: number; SL_VERIFIED: number } };
        agreementsYetToReceive: number;
        detailsNotCompleted: number;
        newlyAllocated: number;
        visaSubmissionCompleted: number;
    };
    daily: { formSubmissions: number; newlyAllocated: number; callsTaken: number };
};

export type CompletenessSummary = {
    total: number;
    complete: number;
    incomplete: number;
    withMissing: number; // clients with at least one required type not received
    missingDocuments: number; // required documents not received, over all clients
    missingByType: Record<string, number>;
};

export type DocumentListParams = {
    page?: number;
    pageSize?: number;
    documentType?: string;
    verificationStatus?: string;
    processingStatus?: string;
    passportId?: string;
    search?: string;
    receivedFrom?: string;
    receivedTo?: string;
    sort?: "receivedDate" | "ocrConfidence" | "documentType";
    order?: "asc" | "desc";
};

export type DocumentList = {
    items: DocumentItem[];
    pagination: { page: number; pageSize: number; total: number; totalPages: number };
    summary: { total: number; byVerificationStatus: Record<string, number> };
};

export type ClientDetails = {
    client: {
        passportId: string;
        uniqueId: string;
        name: string | null;
        firstName: string;
        otherName: string | null;
        dateOfBirth: string | null;
        placeOfBirth: string | null;
        passportExpiryDate: string | null;
        whatsappNumber: string | null;
        contactNumber: string | null;
        address: string | null;
        job: string | null;
        createdDate: string;
        updatedDate: string;
    };
    documents: DocumentItem[];
    pendingItems: PendingItem[];
    requiredDocuments: { documentType: string; status: RequirementStatus; storedCount: number; pendingCount: number }[];
    missingDocumentTypes: string[];
    complete: boolean;
    police: {
        latestSlip: { documentId: string; receivedDate: string; verificationStatus: string; policeSubmittedDate: string | null } | null;
        latestReport: { documentId: string; receivedDate: string; verificationStatus: string; policeSubmittedDate: string | null } | null;
        countdown: PoliceCountdown;
        // Police slip dates set or corrected by an admin (audit log), newest first.
        dateChanges: { auditId: string; documentId: string | null; adminName: string | null; previousDate: string | null; newDate: string | null; reason: string | null; createdDate: string }[];
    };
};

// ---------------------------------------------------------------- clients and missing documents

export type Completion = "COMPLETE" | "INCOMPLETE";
export type Requirement = { documentType: string; status: RequirementStatus; storedCount: number; pendingCount: number };

export type ClientListItem = {
    client: ClientRef & { whatsappNumber: string | null };
    completion: Completion;
    requirements: Requirement[];
    missingDocumentTypes: string[];
};

export type ClientList = {
    items: ClientListItem[];
    pagination: { page: number; pageSize: number; total: number; totalPages: number };
    summary: CompletenessSummary;
    requiredDocumentTypes: string[];
};

export type ClientListParams = { page?: number; pageSize?: number; search?: string; completion?: Completion; missingType?: string };
export type MissingDocumentsParams = { page?: number; pageSize?: number; search?: string; documentType?: string };

function queryString(params: object): string {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    }
    const suffix = query.toString();
    return suffix ? `?${suffix}` : "";
}

export function listClients(token: string, params: ClientListParams, signal?: AbortSignal): Promise<ClientList> {
    return apiRequest<ClientList>(`/api/admin/clients${queryString(params)}`, { token, signal });
}

export function listMissingDocuments(token: string, params: MissingDocumentsParams, signal?: AbortSignal): Promise<ClientList> {
    return apiRequest<ClientList>(`/api/admin/documents/missing${queryString(params)}`, { token, signal });
}

// ---------------------------------------------------------------- daily report

export type DailyReport = {
    businessDate: string;
    today: string;
    isToday: boolean;
    timeZone: string;
    range: { start: string; end: string };
    // What happened on the selected business day.
    daily: {
        totalReceived: number;
        successfullyProcessed: number;
        failed: number;
        stillProcessing: number;
        storedInClientFolder: number;
        heldForReview: number;
        duplicates: number;
        unclear: number;
        temporary: number;
        byType: Record<string, number>;
        byStatus: Record<string, number>;
        adminActions: Record<string, number>;
    };
    // The state now (not historical).
    current: { asOf: string; clients: CompletenessSummary; police: { dueSoon: number; dueToday: number; overdue: number; missingSlipDate: number; notUploaded: number } };
};

export function getDailyReport(token: string, date: string | undefined, signal?: AbortSignal): Promise<DailyReport> {
    return apiRequest<DailyReport>(`/api/admin/reports/daily${queryString({ date })}`, { token, signal });
}

// ---------------------------------------------------------------- Daily Report page
// Summary and Summary by Roles (src/services/dailyReportService.js). Daily
// figures come from timestamps of that Sri Lanka day; `current` is the state
// now (no history is kept of it).

export type PoliceStatusCounts = { dueSoon: number; dueToday: number; overdue: number; missingSlipDate: number; notUploaded: number };
export type DocumentTypeCount = { type: string; total: number; whatsapp: number; manual: number };
export type DailyCall = { callLogId: string; calledAt: string; passportId: string; candidateName: string | null; handledBy: string | null; role: string | null };
// registeredBy: null when the registration was not recorded with a staff
// member. documents: documents on record now.
export type RegisteredCandidate = {
    passportId: string; name: string | null; registeredAt: string; registeredBy: string | null; registeredByRole: string | null;
    documents: number; stagesComplete: number; stagesTotal: number;
};
export type CompletedCandidate = { passportId: string; name: string | null; completedAt: string; allStagesComplete: boolean };
export type IncompleteStage = { stage: string; count: number; reasons: { reason: string; count: number }[] };

export type DailySummary = {
    businessDate: string;
    today: string;
    isToday: boolean;
    timeZone: string;
    range: { start: string; end: string };
    summary: { candidatesRegistered: number; candidatesCompleted: number; visaCompleted: number; callsTaken: number; documentsSubmitted: number };
    documents: { total: number; whatsapp: number; manual: number; byType: DocumentTypeCount[] };
    whatsappProcessing: {
        received: number; successfullyProcessed: number; storedInCandidateFolder: number; heldForReview: number;
        duplicates: number; failed: number; stillProcessing: number; unclear: number; temporary: number;
    };
    adminActions: Record<string, number>;
    calls: { total: number; items: DailyCall[]; truncated: boolean };
    registeredCandidates: { total: number; items: RegisteredCandidate[]; truncated: boolean };
    completedCandidates: { total: number; items: CompletedCandidate[]; truncated: boolean };
    current: {
        asOf: string;
        incomplete: { asOf: string; totalCandidates: number; incompleteCandidates: number; completeCandidates: number; byStage: IncompleteStage[] };
        police: PoliceStatusCounts;
    };
};

export type IncompleteCandidates = {
    stage: string;
    asOf: string;
    items: { passportId: string; name: string | null; reasons: string[] }[];
    pagination: { page: number; pageSize: number; total: number; totalPages: number };
};

export type RoleActivity = { kind: "CALL" | "DOCUMENT_UPLOAD"; at: string; staff: string | null; passportId: string | null; candidateName: string | null; documentType: string | null; variant: string | null };
export type DailyRoleSummary = {
    businessDate: string;
    timeZone: string;
    range: { start: string; end: string };
    role: string;
    staffCount: number;
    callsTaken: number;
    documentsUploaded: number;
    documentsByType: { type: string; count: number }[];
    staff: { adminId: string; name: string; status: string; calls: number; documents: number }[];
    activity: RoleActivity[];
    activityTotal: number;
    truncated: boolean;
};

export function getDailySummary(token: string, date: string | undefined, signal?: AbortSignal): Promise<DailySummary> {
    return apiRequest<DailySummary>(`/api/admin/reports/daily/summary${queryString({ date })}`, { token, signal });
}

export function getIncompleteCandidates(token: string, stage: string, page: number, signal?: AbortSignal): Promise<IncompleteCandidates> {
    return apiRequest<IncompleteCandidates>(`/api/admin/reports/daily/incomplete${queryString({ stage, page: String(page) })}`, { token, signal });
}

export function getDailyRoleSummary(token: string, date: string | undefined, role: string, signal?: AbortSignal): Promise<DailyRoleSummary> {
    return apiRequest<DailyRoleSummary>(`/api/admin/reports/daily/roles${queryString({ date, role })}`, { token, signal });
}

// ---------------------------------------------------------------- police workflow
// Calculated by the backend every time; dates are "YYYY-MM-DD" (Sri Lanka).

export type PoliceStatus = "OVERDUE" | "DUE_TODAY" | "DUE_SOON" | "PENDING" | "DATE_MISSING" | "NOT_UPLOADED" | "COMPLETED";

export type PoliceCountdown = {
    status: PoliceStatus;
    submittedDate: string | null;
    dueDate: string | null;
    daysRemaining: number | null; // negative when overdue; null when completed or no date
    slip: { documentId: string; verificationStatus: string; receivedDate: string | null } | null;
    report: { documentId: string; receivedDate: string | null } | null;
    slipAwaitingReview: boolean;
};

export type PoliceListItem = PoliceCountdown & { client: ClientRef };

export type PoliceList = {
    businessDate: string;
    items: PoliceListItem[];
    pagination: { page: number; pageSize: number; total: number; totalPages: number };
    summary: { total: number; byStatus: Record<PoliceStatus, number> };
};

export type PoliceListParams = { page?: number; pageSize?: number; status?: PoliceStatus; search?: string };

export function getPoliceWorkflow(token: string, params: PoliceListParams, signal?: AbortSignal): Promise<PoliceList> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) query.set(key, String(value));
    }
    const suffix = query.toString();
    return apiRequest<PoliceList>(`/api/admin/police${suffix ? `?${suffix}` : ""}`, { token, signal });
}

export function getOverview(token: string, view: "mine" | "full" | undefined, signal?: AbortSignal): Promise<Overview> {
    return apiRequest<Overview>(`/api/admin/overview${queryString({ view })}`, { token, signal });
}

export function listDocuments(token: string, params: DocumentListParams, signal?: AbortSignal): Promise<DocumentList> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    }
    const suffix = query.toString();
    return apiRequest<DocumentList>(`/api/admin/documents${suffix ? `?${suffix}` : ""}`, { token, signal });
}

export function getClientDetails(token: string, passportId: string, signal?: AbortSignal): Promise<ClientDetails> {
    return apiRequest<ClientDetails>(`/api/admin/clients/${encodeURIComponent(passportId)}`, { token, signal });
}

// ---------------------------------------------------------------- review

// FAILED (H3): a submission whose processing failed; read-only.
export type ReviewKind = "PENDING" | "DOCUMENT" | "FAILED";
export type Failure = { code: string; stage: string | null };
export type ReviewCategory = "IDENTITY" | "QUALITY" | "CONFLICT" | "OTHER";

export type ReviewQueueItem = {
    reviewId: string;
    kind: ReviewKind;
    documentType: string;
    processingStatus: string;
    verificationStatus: string | null;
    reviewReason: string | null; // null: processed before reasons were recorded
    reviewCategory: ReviewCategory | null;
    confidence: number | null;
    receivedDate: string;
    client: ClientRef | null;
    failure?: Failure; // FAILED items only
};

export type ReviewQueueParams = {
    page?: number;
    pageSize?: number;
    kind?: "ALL" | ReviewKind;
    documentType?: string;
    reviewReason?: string;
    passportId?: string;
    order?: "asc" | "desc";
};

export type ReviewQueue = {
    items: ReviewQueueItem[];
    pagination: { page: number; pageSize: number; total: number; totalPages: number };
    summary: {
        total: number;
        pending: number;
        documents: number;
        byReason: Record<string, number>;
        byCategory: Record<ReviewCategory, number>;
        failed?: number; // H3: failed submissions, not part of `total`
    };
};

// The PII-free processing summary saved by the pipeline (all fields optional:
// it grows over time and older submissions have none).
export type ProcessingSummary = {
    stage?: string;
    error?: string | null;
    processingStatus?: string;
    documentType?: string | null;
    typeSource?: string | null;
    extractionMethod?: string | null;
    ocrThresholding?: string | string[] | null;
    ocrRotateAuto?: boolean | boolean[] | null;
    ocrUpscaled?: boolean | null;
    ocrRotation?: number | null; // clockwise turn applied to the OCR input (the file itself is unchanged)
    confidence?: { extraction: number; classification: number; document: number; band: string; measuredBand?: string; flags: string[] } | null;
    passport?: { status: string; missingFields: string[]; mrzLinesFound: number; mrzCompositeCheckValid?: boolean | null; passportIdBand: string | null } | null;
    policeDate?: { status: string; kind: string | null } | null;
    passportAcceptance?: { accepted: boolean; failedConditions: string[] } | null;
    identity?: { status: string; reviewRequired: boolean; provisional: boolean; notes: string[] } | null;
    storage?: { checksum: string | null; placement: string; verificationStatus: string | null; documentStored: boolean; pendingCopy: boolean } | null;
    reconciliation?: { matched: string[]; filled: string[]; conflicts: string[]; skipped: string[] } | null;
};

export type ReviewItem = {
    reviewId: string;
    kind: ReviewKind;
    reviewReason: string | null;
    reviewCategory: ReviewCategory | null;
    document: {
        documentId: string | null;
        temporaryId: string | null;
        documentType: string;
        processingStatus: string;
        verificationStatus: string | null;
        receivedDate: string;
        confidence: number | null;
        policeSubmittedDate: string | null; // stored police slips only
    };
    client: ClientRef | null;
    submission: { whatsappNumber: string; receivedDate: string } | null;
    processing: ProcessingSummary | null;
    // M4: for a waiting duplicate, the client's existing document it is an exact copy of.
    duplicateOf?: { documentId: string; documentType: string; verificationStatus: string; receivedDate: string | null } | null;
    // M4 Policy B: for a waiting file of a type already verified for this
    // client, the existing document a Replace action would supersede.
    existingVerified?: { documentId: string; documentType: string; storedFilename: string; verificationStatus: string; receivedDate: string | null } | null;
    file: { name: string; mimeType: string | null; size: number | null; location: "PENDING" | "CLIENT" | "TEMPORARY"; previewUrl: string | null };
    failure?: Failure | null; // H3: FAILED items only
    auditLog: AuditEntry[]; // newest first
    actions: ReviewActions | null;
};

// ---------------------------------------------------------------- review actions and corrections
// There is no reject. REMOVE_FROM_REVIEW is a manual admin decision that
// permanently deletes one waiting file and its record. The corrections
// (type, client, police slip date) keep the item where it is.
export type ReviewAction = "APPROVE" | "KEEP_PENDING" | "REMOVE_FROM_REVIEW" | "SET_DOCUMENT_TYPE" | "ASSIGN_CLIENT" | "SET_POLICE_DATE" | "RETRY_PROCESSING" | "REPLACE_VERIFIED" | "KEEP_AS_VERSION";

export type AuditEntry = {
    auditId: string;
    action: ReviewAction;
    adminId: string;
    adminName: string | null;
    reason: string | null;
    previousStatus: string;
    newStatus: string;
    policeSubmittedDate: string | null; // police slip approvals
    documentType: string | null; // kept for removed files
    previousValue: string | null; // corrections: value before; retry: the failure code; replace: the superseded document's ID
    newValue: string | null; // corrections: value after; replace: the new document's ID
    createdDate: string;
};

type ActionAvailability = { available: boolean; code: string | null; message: string | null };
// needsPoliceDate: a police slip without a stored submitted date is approved with one.
export type ReviewActions = {
    approve: ActionAvailability & { needsPoliceDate?: boolean };
    keepPending: ActionAvailability;
    remove?: ActionAvailability;
    setDocumentType?: ActionAvailability;
    assignClient?: ActionAvailability;
    retry?: ActionAvailability; // H3: failed submissions only
    replaceVerified?: ActionAvailability; // M4 Policy B: only when the client already has a verified document of this type
    keepAsVersion?: ActionAvailability; // M4 Policy B: same condition as replaceVerified
};

export type ApproveResult = {
    action: "APPROVE";
    reviewId: string;
    document: { documentId: string; storedFilename: string | null; verificationStatus: "VERIFIED"; location: "CLIENT"; policeSubmittedDate: string | null };
    pendingCopyRemoved: boolean | null;
    audit: AuditEntry;
};

export type KeepPendingResult = { action: "KEEP_PENDING"; reviewId: string; audit: AuditEntry };

export type RemoveResult = { action: "REMOVE_FROM_REVIEW"; reviewId: string; filesDeleted: boolean; audit: AuditEntry };
export type RetryResult = { action: "RETRY_PROCESSING"; reviewId: string; processingStatus: "TEMPORARY_STORED"; audit: AuditEntry };
export type ReplaceVerifiedResult = {
    action: "REPLACE_VERIFIED";
    reviewId: string;
    document: { documentId: string; storedFilename: string | null; verificationStatus: "VERIFIED"; location: "CLIENT"; policeSubmittedDate: string | null };
    replaced: { documentId: string; verificationStatus: "SUPERSEDED" };
    audit: AuditEntry;
};
export type KeepAsVersionResult = {
    action: "KEEP_AS_VERSION";
    reviewId: string;
    document: { documentId: string; storedFilename: string | null; verificationStatus: "REVIEW_REQUIRED"; location: "CLIENT" };
    audit: AuditEntry;
};
export type SetDocumentTypeResult = { action: "SET_DOCUMENT_TYPE"; reviewId: string; documentType: string; audit: AuditEntry };
export type AssignClientResult = { action: "ASSIGN_CLIENT"; reviewId: string; client: { passportId: string; uniqueId: string }; audit: AuditEntry };
export type SetPoliceDateResult = { action: "SET_POLICE_DATE"; documentId: string; policeSubmittedDate: string; audit: AuditEntry };

// Corrections of a waiting file; it stays pending and in the Review Queue.
export function setDocumentType(token: string, reviewId: string, documentType: string, reason: string): Promise<SetDocumentTypeResult> {
    return apiRequest<SetDocumentTypeResult>(`/api/admin/review/${encodeURIComponent(reviewId)}/document-type`, { method: "POST", token, body: { documentType, reason } });
}

export function assignClient(token: string, reviewId: string, passportId: string, reason: string): Promise<AssignClientResult> {
    return apiRequest<AssignClientResult>(`/api/admin/review/${encodeURIComponent(reviewId)}/assign-client`, { method: "POST", token, body: { passportId, reason } });
}

// Sets or corrects a stored police slip's submitted date.
export function setPoliceDate(token: string, documentId: string, policeSubmittedDate: string, reason: string): Promise<SetPoliceDateResult> {
    return apiRequest<SetPoliceDateResult>(`/api/admin/documents/${encodeURIComponent(documentId)}/police-date`, { method: "POST", token, body: { policeSubmittedDate, reason } });
}

export function getReviewQueue(token: string, params: ReviewQueueParams, signal?: AbortSignal): Promise<ReviewQueue> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    }
    const suffix = query.toString();
    return apiRequest<ReviewQueue>(`/api/admin/review${suffix ? `?${suffix}` : ""}`, { token, signal });
}

export function getReviewItem(token: string, reviewId: string, signal?: AbortSignal): Promise<ReviewItem> {
    return apiRequest<ReviewItem>(`/api/admin/review/${encodeURIComponent(reviewId)}`, { token, signal });
}

export function approveReviewItem(token: string, reviewId: string, options: { reason?: string; policeSubmittedDate?: string } = {}): Promise<ApproveResult> {
    const body: Record<string, string> = {};
    if (options.reason) body.reason = options.reason;
    if (options.policeSubmittedDate) body.policeSubmittedDate = options.policeSubmittedDate;
    return apiRequest<ApproveResult>(`/api/admin/review/${encodeURIComponent(reviewId)}/approve`, { method: "POST", token, body });
}

// Permanently deletes the waiting file and its record; the reason is required.
export function removeFromReview(token: string, reviewId: string, reason: string): Promise<RemoveResult> {
    return apiRequest<RemoveResult>(`/api/admin/review/${encodeURIComponent(reviewId)}/remove`, { method: "POST", token, body: { reason } });
}

// H3: a failed submission is processed again by the background worker.
export function retryProcessing(token: string, reviewId: string, reason: string | null): Promise<RetryResult> {
    return apiRequest<RetryResult>(`/api/admin/review/${encodeURIComponent(reviewId)}/retry`, { method: "POST", token, body: reason ? { reason } : {} });
}

// Manually delete a temporary document (e.g. failed processing items).
export function deleteTemporaryDocument(token: string, temporaryId: string): Promise<{ action: string; temporaryId: string; deleted: boolean }> {
    return apiRequest<{ action: string; temporaryId: string; deleted: boolean }>(`/api/admin/temporary-documents/${encodeURIComponent(temporaryId)}`, { method: "DELETE", token });
}

// M4 Policy B: replaces the named existing verified document with this
// waiting file; the existing document is kept, marked superseded.
export function replaceVerifiedDocument(token: string, reviewId: string, documentId: string, reason: string | null, policeSubmittedDate?: string): Promise<ReplaceVerifiedResult> {
    return apiRequest<ReplaceVerifiedResult>(`/api/admin/review/${encodeURIComponent(reviewId)}/replace-verified`, {
        method: "POST", token, body: { documentId, ...(reason ? { reason } : {}), ...(policeSubmittedDate ? { policeSubmittedDate } : {}) },
    });
}

// M4 Policy B: stores this waiting file as a second, review-required
// document; the existing verified document of this type is untouched.
export function keepDocumentAsVersion(token: string, reviewId: string, reason: string | null): Promise<KeepAsVersionResult> {
    return apiRequest<KeepAsVersionResult>(`/api/admin/review/${encodeURIComponent(reviewId)}/keep-as-version`, { method: "POST", token, body: reason ? { reason } : {} });
}

export function keepReviewItemPending(token: string, reviewId: string, reason: string): Promise<KeepPendingResult> {
    return apiRequest<KeepPendingResult>(`/api/admin/review/${encodeURIComponent(reviewId)}/keep-pending`, { method: "POST", token, body: { reason } });
}

// The file comes through the backend with the admin's token; the page shows
// it from a local blob: URL, so no storage URL or credential is exposed.
export function getReviewFile(token: string, previewUrl: string, signal?: AbortSignal): Promise<Blob> {
    return apiRequestBlob(previewUrl, { token, signal });
}

// ---------------------------------------------------------------- users (ADMIN only)
// Application users (public."user"). Invitations are Supabase Auth's: the
// backend asks Supabase to send the invite and links the account.

export type UserStatus = "INVITED" | "ACTIVE" | "INACTIVE";

export type UserSummary = {
    userId: string;
    name: string;
    email: string;
    role: string;
    status: UserStatus;
    createdDate: string;
    // When the latest invitation email was sent (null / absent: none, or an older server).
    invitedAt?: string | null;
};

export type RoleOption = {
    key: string;
    label: string;
    isSystem: boolean;
};

export type InviteUserPayload = { name: string; email: string; role: string };

// INVITED: Supabase sent an invitation. REACTIVATED: the person already had a
// Supabase account, which was linked / reactivated instead.
export type InviteUserResult = { user: UserSummary; outcome: "INVITED" | "REACTIVATED" };

export function listUsers(token: string, signal?: AbortSignal): Promise<{ users: UserSummary[]; roles?: RoleOption[] }> {
    return apiRequest<{ users: UserSummary[]; roles?: RoleOption[] }>("/api/admin/users", { token, signal });
}

export function inviteUser(token: string, data: InviteUserPayload): Promise<InviteUserResult> {
    return apiRequest<InviteUserResult>("/api/admin/users/invite", { method: "POST", token, body: data });
}

export function updateUserRole(token: string, userId: string, role: string): Promise<{ user: UserSummary }> {
    return apiRequest<{ user: UserSummary }>(`/api/admin/users/${encodeURIComponent(userId)}/role`, { method: "PUT", token, body: { role } });
}

// Also revokes a pending invitation: an inactive account can't use the app.
// Another user's name (OWNER / ADMIN; never the Owner's account: 403 OWNER_LOCKED).
export function updateUserName(token: string, userId: string, name: string): Promise<{ user: UserSummary }> {
    return apiRequest<{ user: UserSummary }>(`/api/admin/users/${encodeURIComponent(userId)}/name`, { method: "PUT", token, body: { name } });
}

export function deactivateUser(token: string, userId: string): Promise<{ user: UserSummary }> {
    return apiRequest<{ user: UserSummary }>(`/api/admin/users/${encodeURIComponent(userId)}/deactivate`, { method: "POST", token });
}

// ---------------------------------------------------------------- audit logs (ADMIN only, read-only)

export type AuditCategory = "CANDIDATE" | "JOB" | "AGENT" | "CLIENT" | "STAGE" | "DOCUMENT" | "REVIEW" | "USER" | "OTHER";
export type AuditChange = { field: string; from: string | boolean | null; to: string | boolean | null };

export type AuditLogItem = {
    auditId: string;
    createdDate: string;
    action: string;
    category: AuditCategory;
    actor: { userId: string; name: string | null; role: string | null };
    candidate: { passportId: string; uniqueId: string | null; name: string | null } | null;
    documentType: string | null;
    stage: string | null;
    previousStatus: string;
    newStatus: string;
    previousValue: string | null;
    newValue: string | null;
    changes: AuditChange[] | null;
    details: Record<string, unknown> | null;
    policeSubmittedDate: string | null;
    reason: string | null;
};

export type AuditLogParams = {
    page?: number;
    pageSize?: number;
    adminId?: string;
    passportId?: string;
    candidate?: string;
    action?: string;
    category?: AuditCategory;
    startDate?: string;
    endDate?: string;
    search?: string;
};

export type AuditLogList = {
    items: AuditLogItem[];
    pagination: { page: number; pageSize: number; total: number; totalPages: number };
    filters: {
        users: { userId: string; name: string; role: string; status: string }[];
        categories: { category: AuditCategory; actions: string[] }[];
        actions: string[];
    };
};

export function listAuditLogs(token: string, params: AuditLogParams, signal?: AbortSignal): Promise<AuditLogList> {
    return apiRequest<AuditLogList>(`/api/admin/audit-logs${queryString(params)}`, { token, signal });
}

export type AuditLogExportFormat = "xlsx" | "pdf";

// Downloads the report of the entries matching the filters (no page / pageSize).
// The filters go in the POST body, never the URL (a passport number is personal data).
export function exportAuditLogs(token: string, format: AuditLogExportFormat, filters: Omit<AuditLogParams, "page" | "pageSize">, signal?: AbortSignal): Promise<{ blob: Blob; filename: string | null }> {
    const body: Record<string, string> = { format };
    for (const [name, value] of Object.entries(filters)) {
        if (value !== undefined && value !== "") body[name] = String(value);
    }
    return apiPostForFile("/api/admin/audit-logs/export", body, { token, signal });
}
