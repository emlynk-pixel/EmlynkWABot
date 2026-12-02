import { getFormBranding, parseBrandingBody, updateFormBranding } from "../services/candidateFormBrandingService.js";
import express from "express";
import { pipeline } from "node:stream/promises";

import { createRequireActiveUser } from "../middleware/requireActiveUser.js";
import { ALL_ROLES, hasRole, isValidRole, requireRole, ROLES } from "../middleware/requireRole.js";
import { createApiRateLimiter } from "../middleware/apiRateLimiter.js";
import { defaultPermissionGate } from "../middleware/permissionGateRegistry.js";
import {
    listDocuments,
    getClientDetails,
    parseDocumentListQuery,
    isValidPassportIdParam,
} from "../services/adminDashboardService.js";
import { getOverview, parseOverviewQuery, resolveOverviewView } from "../services/overviewService.js";
import {
    listReviewQueue,
    getReviewFile,
    parseReviewQueueQuery,
    parseReviewId,
    getReviewItemPassportId,
} from "../services/adminReviewService.js";
import {
    approveReviewItem,
    getReviewItemWithActions,
    keepReviewItemPending,
    removeFromReview,
    retryFailedSubmission,
    replaceVerifiedDocument,
    keepDocumentAsVersion,
    parseReviewActionBody,
    parseReplaceVerifiedBody,
    ReviewActionError,
} from "../services/adminReviewActionService.js";
import { listPoliceWorkflow, parsePoliceListQuery } from "../services/adminPoliceService.js";
import {
    listClients,
    listMissingDocuments,
    parseClientListQuery,
    parseMissingDocumentsQuery,
} from "../services/adminClientService.js";
import {
    assignClient,
    isValidDocumentIdParam,
    parseAssignClientBody,
    parsePoliceDateBody,
    parseSetDocumentTypeBody,
    setDocumentType,
    setPoliceSubmittedDate,
} from "../services/adminCorrectionService.js";
import { getDailyReport, parseDailyReportQuery } from "../services/adminReportService.js";
import { getDailyRoleSummary, getDailySummary, getIncompleteCandidates, parseIncompleteQuery, validateRoleQuery } from "../services/dailyReportService.js";
import {
    MAX_AUDIT_EXPORT_ROWS,
    NO_AUDIT_EXPORT_MATCHES_MESSAGE,
    auditExportTooLargeMessage,
    auditLogExportItems,
    listAuditLogs,
    parseAuditLogExportBody,
    parseAuditLogQuery,
    prepareAuditLogExport,
} from "../services/auditLogService.js";
import { AUDIT_EXPORT_CONTENT_TYPES, loadAuditLogExportWriter } from "../services/auditLogExportWriters.js";
import { businessDateOf } from "../utils/businessDay.js";
import { safeErrorInfo } from "../utils/safeLog.js";
import { getAdditionalDetails, parseAdditionalDetailsBody, saveAdditionalDetails } from "../services/candidateAdditionalDetailsService.js";
import {
    completeFollowUp,
    deleteFollowUp,
    flagCallLog,
    isValidCallLogIdParam,
    isValidFollowUpIdParam,
    listFollowUps,
    parseFollowUpListQuery,
} from "../services/callLogFollowUpService.js";
import { accessiblePassportIds, canAccessCandidate, candidateScope, isCandidateScoped, resolveUserCandidateScope } from "../services/candidateAccess.js";
import { withAllocatedTo } from "../services/candidateAllocationVisibility.js";
import { filterAccess, listCandidateFilterOptions } from "../services/candidateListFilters.js";
import {
    assignCandidates,
    autoAllocateCandidates,
    listAllocationAnalysts,
    listAllocationCandidates,
    parseAllocationListQuery,
    parseAssignBody,
    parseAutoAllocateBody,
    parseUnassignBody,
    unassignCandidates,
} from "../services/workAllocationService.js";
import {
    addCandidateToJob,
    cancelJob,
    completeJob,
    createJob,
    createJobType,
    listJobTypes,
    parseJobTypeUpdate,
    updateJobType,
    getJob,
    isValidJobIdParam,
    listJobCandidateOptions,
    listJobOptions,
    listJobs,
    parseAddCandidateBody,
    parseCancelBody,
    parseCreateJobBody,
    parseJobListQuery,
    parseReferenceBody,
    parseUpdateJobBody,
    removeCandidateFromJob,
    updateJob,
} from "../services/jobService.js";
import { getFormSubmission, pendingConflictsByCandidate } from "../services/candidateFormSubmissionService.js";
import { activeJobTypeNames, NO_PREFERRED_JOB_TYPE, resolveCandidateJobTypes } from "../services/jobTypeCatalog.js";
import { CONFIRMABLE_FIELDS, confirmAllFormFields, confirmFormField, isConfirmableField, rejectAllFormFields, rejectFormField } from "../services/candidateFormFieldConfirmService.js";
import { createJobGroupShareLink, getJobGroupShareStatus, revokeJobGroupShareLink } from "../services/candidateFormJobGroupService.js";
import { createFormShareLink, getFormShareStatus, revokeFormShareLink } from "../services/candidateFormShareService.js";
import { countUnread, listNotifications, markNotificationRead, NotificationError, parseNotificationListQuery } from "../services/notificationService.js";
import { isFormLinkSystemError, notifyFormLinkFailed } from "../services/notificationEvents.js";
import { parseCandidateFormOrigin } from "../config/candidateForm.js";
import {
    createAgent,
    getAgent,
    isValidUuid,
    listAgentOptions,
    listAgents,
    parseCreateAgentBody,
    parseListQuery,
    parseStatusBody,
    parseUpdateAgentBody,
    setAgentStatus,
    updateAgent,
} from "../services/agentService.js";
import {
    changeClientAgent,
    createClient,
    getClient,
    listClientOptions,
    listClients as listEmployerClients,
    parseChangeAgentBody,
    parseCreateClientBody,
    parseUpdateClientBody,
    setClientStatus,
    updateClient,
} from "../services/clientService.js";
import { DOCUMENTS_VERIFIER_ROLES, mayVerify, parseVerificationBody, setCandidateVerification } from "../services/candidateVerificationService.js";
import { parseFinalStatusBody, setCandidateFinalStatus } from "../services/candidateFinalStatusService.js";
import { SUFFIX_EDITOR_ROLES, updateImportJobSuffix } from "../services/importJobGroups.js";
import { createUsersRouter } from "./users.js";
import { createSheetSyncSettingsRouter } from "./sheetSyncSettings.js";
import { createAccessManagementRouter } from "./accessManagement.js";
import { resolveDb, resolveBucket } from "../utils/resolveClients.js";
import { deleteTemporaryDocument } from "../services/temporaryDataService.js";
import {
    addCallLog,
    CandidateError,
    createCandidate,
    createUploadTarget,
    finalizeUpload,
    getCandidate,
    resolveCandidatePassportId,
    isCandidateStage,
    isValidCandidateIdParam,
    listCallLogs,
    listCandidates,
    listCandidateSuggestions,
    parseSuggestionQuery,
    removeCandidateDocument,
    parseCallLogBody,
    formatJobTypes,
    parseCandidateBody,
    parseJobTypes,
    parseCandidateListQuery,
    parseFinalizeUploadBody,
    parseRemoveDocumentBody,
    parseStageBody,
    parseUploadTargetBody,
    updateCandidateDetails,
    updateStage,
    registrationView,
    REGISTRATION_DOCUMENT_TYPES,
} from "../services/candidateService.js";
import { VISA_SUBMISSION_DOCUMENT_TYPE, VISA_SUBMISSION_ROLES } from "../config/visaSubmission.js";
import { getVisaSubmissionFile, getVisaSubmissionManifest, parseMergedDownloadBody, recordMergedDownload } from "../services/visaSubmissionService.js";
import { extractBatch, getExtractionPreview, listExtractionJobs, parseExtractBody } from "../services/visaExtractionService.js";
import { createUnsignedUploadTarget, finalizeUnsignedUpload, parseUnsignedFinalizeBody, parseUnsignedTargetBody } from "../services/visaUnsignedService.js";
import {
    attachmentDisposition, browseFolder, openStoredFile, planFolderZip, recordStorageDownload, streamFolderZip,
    VISA_FILE_DOWNLOAD_AUDIT_ACTION, VISA_ZIP_DOWNLOAD_AUDIT_ACTION,
} from "../services/visaSubmissionStorage.js";


// Quotes and non-ASCII characters are replaced so the header can't be broken.
function contentDisposition(fileName) {
    const safe = String(fileName ?? "document").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "document";
    return `inline; filename="${safe}"`;
}

// Phase 12 RBAC: role shorthand constants for this router.
// ANALYST: only the candidates allocated to them: their workflow (the candidate's page and its
// changes), Need Attention and their own Overview figures. No dashboard, documents, review queue,
// police workflow, reports or jobs.
// ADMIN: full access, including user management, Settings, Work Allocation,
// verification, police-date corrections and confirming Candidate Form values
// (an OWNER holds every ADMIN permission: requireRole.js hasRole).
// REGISTRATION_DESK: the registration workflow only (REGISTRATION_WORKFLOW):
// the passport-ID lookup, registering, saving an existing candidate's
// registration details (with the Candidate Details note) and uploading the
// registration documents (passport, NIC, skill video). No Need Attention,
// Candidates list, candidate page, other stages, call logs or anything else.
// Work Allocation: an ANALYST only sees and changes the candidates allocated
// to them (services/candidateAccess.js), on every candidate route and in the
// lists that name candidates; ADMIN, TEAM_LEAD and REGISTRATION_DESK see all.
// JOB_HANDLER: Jobs, Agents and Clients (manage), Candidates (read only: the
// list, the candidate's page and what it reads; CANDIDATE_READERS); nothing
// else. Every candidate WRITE route keeps its own tier, which JOB_HANDLER is not in.
// TEAM_LEAD: exactly seven areas, nothing inferred from them: the Candidates
// area for every candidate (the CANDIDATE_STAFF / CANDIDATE_READERS /
// REGISTRATION_STAFF routes), Need Attention (list, flag, complete), Work
// Allocation, Jobs (JOB_READERS / JOB_MANAGERS), Agents and Clients
// (MASTER_DATA_STAFF) and the standard Daily Report (REPORT_READERS); plus the
// role-scoped Overview (OVERVIEW_READERS, as an ANALYST also has), and Verify documents
// (DOCUMENTS_VERIFIER_ROLES, which an allocated ANALYST also has). It is in no
// ADMINS_ONLY route: verify details, follow-up
// delete, the job-group form link, Summary by Roles, Job Types, police-date
// corrections, Settings, users and Audit Logs stay ADMIN only; and it is not in the
// dashboard or review tiers. Candidate Form confirm / reject is FORM_REVIEWERS (ADMIN,
// TEAM_LEAD, ANALYST), each within its candidate scope.
const { ADMIN, TEAM_LEAD, ANALYST, REGISTRATION_DESK, JOB_HANDLER } = ROLES;
// The set of roles allowed for each endpoint tier.
const DASHBOARD_READERS = [ADMIN];                                      // documents, review, police
// The Overview: each role sees its own figures (overviewService.js decides the view from req.user).
const OVERVIEW_READERS = [ADMIN, TEAM_LEAD, ANALYST];
const REPORT_READERS = [ADMIN, TEAM_LEAD];                              // the Daily Report
const CANDIDATE_STAFF = [ADMIN, TEAM_LEAD, ANALYST];                    // the Candidates area and Need Attention
const REVIEWERS = [ADMIN];                                              // review actions
const ADMINS_ONLY = [ADMIN];                                            // administrators only
// Candidate Form Confirm / Reject (and Confirm All / Reject All): the Candidates-area roles, each within
// its candidate scope (an Analyst only for candidates allocated to them: storedCandidateId, 404 otherwise).
const FORM_REVIEWERS = [ADMIN, TEAM_LEAD, ANALYST];
// A 256 KB logo as base64 in JSON, with the title and colours.
const FORM_BRANDING_BODY_LIMIT = "512kb";
const ALLOCATION_MANAGERS = [ADMIN, TEAM_LEAD];                         // Work Allocation
const REGISTRATION_STAFF = [ADMIN, TEAM_LEAD, REGISTRATION_DESK];       // registering a new candidate
const CANDIDATE_READERS = [...CANDIDATE_STAFF, JOB_HANDLER];            // candidate READS only (GET)
// The registration workflow (Add Candidate): the Candidates area roles, plus REGISTRATION_DESK
// for exactly what the form does (registrationOnly below).
const REGISTRATION_WORKFLOW = [...CANDIDATE_STAFF, REGISTRATION_DESK];
const JOB_READERS = [ADMIN, TEAM_LEAD, JOB_HANDLER];                    // job lists and details
const JOB_MANAGERS = [ADMIN, TEAM_LEAD, JOB_HANDLER];                   // job writes (create, edit, members, close)
const MASTER_DATA_STAFF = [ADMIN, TEAM_LEAD, JOB_HANDLER];              // Agents and Client Management
// (an ANALYST works only on candidates allocated to them, and a new
// candidate is unallocated, so registration is not an Analyst action)
// Visa Submission (the merged file, the unsigned save, and the VISA_SUBMISSION document's upload and
// removal): VISA_SUBMISSION_ROLES, config/visaSubmission.js (ADMIN, TEAM_LEAD; an OWNER through hasRole).
// Verify documents (Document Submission's completion): DOCUMENTS_VERIFIER_ROLES (ADMIN, OWNER, TEAM_LEAD,
// and an ANALYST for their allocated candidates; candidateVerificationService.js). Verify details: ADMIN.

// Admin dashboard API, mounted at /api/admin (Phase 10). Read-only except
// the review actions (approve, keep pending, remove from review) and the
// corrections (document type, client, police slip date); every change is
// audited. There is no reject action and no route that changes or deletes
// an audit entry, and nothing removes a pending item automatically.
// Every route needs a valid Supabase session of an ACTIVE application user. Responses hold client
// data, so browsers and proxies must not cache them.
// Phase 12: RBAC is enforced per-endpoint via requireRole.
// Errors: { message } or { message, errors: [{ field, message }] }; review
// action conflicts also carry a machine-readable { code }.
export function createAdminRouter({
    db,
    bucket,
    verifyAccessToken,
    authAdmin,
    requireAdmin = createRequireActiveUser({ db, verifyAccessToken }),
    // Phase 4 permission gate (src/access/permissionEnforcement.js), stacked with every requireRole below:
    // null unless PERMISSIONS_ENFORCE=enforce with valid groups (tests may pass their own).
    permissionGate = defaultPermissionGate(),
    apiLimiter = createApiRateLimiter(),
    // Where Candidate Form share links point (the public form's own origin;
    // never taken from a request header). Unset: no link can be created.
    candidateFormOrigin = process.env.CANDIDATE_FORM_ORIGIN,
    // The audit log export file writers (tests replace it).
    loadExportWriter = loadAuditLogExportWriter,
} = {}) {
    const router = express.Router();
    const formOrigin = parseCandidateFormOrigin(candidateFormOrigin);

    router.use(apiLimiter);

    router.use((req, res, next) => {
        res.set("Cache-Control", "no-store");
        next();
    });
    router.use(requireAdmin);
    router.use(async (req, res, next) => {
        if (req.user && req.user.candidateScope === undefined && !isValidRole(req.user.role)) {
            req.user = await resolveUserCandidateScope(await resolveDb(db), req.user);
        }
        return next();
    });
    // After the ACTIVE user is loaded, before every route's requireRole: can only refuse (403/503), never admit.
    if (permissionGate) router.use(permissionGate);
    // Phase 4d, stacked and deny-only: the permission rules the gate leaves on res.locals for a route of an ENFORCED
    // group (absent otherwise: nothing changes). Each use below runs after its legacy check passed and answers
    // that check's own error; res.locals.denySource is internal and never sent.
    const permissionRules = (res) => res.locals?.permissionRules ?? null;
    const handlerDenied = (res, send) => {
        res.locals.denySource = "handler";
        return send(res);
    };
    // Phase 4e: list filters AND-ed with the permission side (a refused filter gets the legacy 400).
    const narrowedFilterAccess = (res, legacy) => permissionRules(res)?.narrowFilterAccess(legacy) ?? legacy;

    // ---------------------------------------------------------------- notifications (every role)
    // The signed-in user's own in-app notifications (notificationService.js). Always scoped to
    // req.user.adminId: no request names a recipient, and another user's notification is 404.
    const NOTIFICATION_READERS = ALL_ROLES;
    const notificationAction = async (res, run) => {
        try {
            return await run();
        } catch (error) {
            if (error instanceof NotificationError) {
                return res.status(error.status).json({ message: error.message, code: error.code, ...(error.status === 400 ? { errors: [{ field: "cursor", message: "must be the nextCursor of the previous page" }] } : {}) });
            }
            throw error;
        }
    };

    router.get("/notifications", requireRole(NOTIFICATION_READERS), async (req, res) => {
        const parsed = parseNotificationListQuery(req.query);
        if (parsed.errors) return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        const client = await resolveDb(db);
        return notificationAction(res, async () => res.json(await listNotifications({ db: client, recipientId: req.user.adminId, params: parsed.params })));
    });

    router.get("/notifications/unread-count", requireRole(NOTIFICATION_READERS), async (req, res) => {
        const client = await resolveDb(db);
        return res.json({ unreadCount: await countUnread({ db: client, recipientId: req.user.adminId }) });
    });

    router.post("/notifications/:id/read", requireRole(NOTIFICATION_READERS), async (req, res) => {
        const client = await resolveDb(db);
        return notificationAction(res, async () => res.json(await markNotificationRead({ db: client, recipientId: req.user.adminId, id: req.params.id })));
    });

    // ---------------------------------------------------------------- read-only (VIEWER and above)

    // ?view=mine|full. The view served is decided from req.user, never from the request:
    // ADMIN / OWNER always the whole system, TEAM_LEAD mine (default) or full, ANALYST mine only.
    router.get("/overview", requireRole(OVERVIEW_READERS), async (req, res) => {
        const parsed = parseOverviewQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const resolved = resolveOverviewView(req.user, parsed.params.view);
        if (resolved.forbidden) {
            return res.status(403).json({ message: "Forbidden" });
        }
        // Phase 4e: the lower of both views; refused (as legacy) if the permission side refuses. Enforced group only.
        const narrowed = permissionRules(res)?.narrowOverview(resolved, parsed.params.view) ?? resolved;
        if (narrowed.forbidden) return handlerDenied(res, (r) => r.status(403).json({ message: "Forbidden" }));
        const client = await resolveDb(db);
        return res.json(await getOverview({ db: client, ...narrowed, adminId: req.user.adminId ?? null }));
    });

    // Incomplete clients and their missing required documents. Registered
    // before /documents so "missing" is never read as a parameter.
    router.get("/documents/missing", requireRole(DASHBOARD_READERS), async (req, res) => {
        const parsed = parseMissingDocumentsQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await listMissingDocuments({ db: client, params: parsed.params, scope: candidateScope(req.user) }));
    });

    router.get("/documents", requireRole(DASHBOARD_READERS), async (req, res) => {
        const parsed = parseDocumentListQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await listDocuments({ db: client, params: parsed.params, scope: candidateScope(req.user) }));
    });

    // Clients directory: search, complete/incomplete, missing type.
    router.get("/clients", requireRole(DASHBOARD_READERS), async (req, res) => {
        const parsed = parseClientListQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await listClients({ db: client, params: parsed.params, scope: candidateScope(req.user) }));
    });

    // Daily report for one business day (Sri Lanka), default today.
    router.get("/reports/daily", requireRole(REPORT_READERS), async (req, res) => {
        const parsed = parseDailyReportQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await getDailyReport({ db: client, date: parsed.params.date, scope: candidateScope(req.user) }));
    });

    // Daily Report page (dailyReportService.js). Summary: the same roles as
    // the daily report. Summary by Roles: ADMIN only.
    router.get("/reports/daily/summary", requireRole(REPORT_READERS), async (req, res) => {
        const parsed = parseDailyReportQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await getDailySummary({ db: client, date: parsed.params.date, scope: candidateScope(req.user) }));
    });

    router.get("/reports/daily/incomplete", requireRole(REPORT_READERS), async (req, res) => {
        const parsed = parseIncompleteQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await getIncompleteCandidates({ db: client, ...parsed.params, scope: candidateScope(req.user) }));
    });

    router.get("/reports/daily/roles", requireRole(ADMINS_ONLY), async (req, res) => {
        const client = await resolveDb(db);
        const date = parseDailyReportQuery(req.query);
        const role = await validateRoleQuery(client, req.query);
        if (role.unavailable) {
            res.set("Retry-After", "5");
            res.set("Cache-Control", "no-store");
            return res.status(503).json({ message: "Access temporarily unavailable. Please retry.", code: "ACCESS_UNAVAILABLE" });
        }
        const errors = [...(date.errors ?? []), ...(role.errors ?? [])];
        if (errors.length) {
            return res.status(400).json({ message: "Invalid query parameters", errors });
        }
        return res.json(await getDailyRoleSummary({ db: client, date: date.params.date, role: role.params.role }));
    });

    router.get("/clients/:passportId", requireRole(DASHBOARD_READERS), async (req, res) => {
        const { passportId } = req.params;
        if (!isValidPassportIdParam(passportId)) {
            return res.status(400).json({
                message: "Invalid passport ID",
                errors: [{ field: "passportId", message: "must be letters and digits (at most 20)" }],
            });
        }
        const client = await resolveDb(db);
        // A candidate outside the user's scope is "not found", like a missing one.
        if (!(await canAccessCandidate(client, req.user, passportId))) {
            return res.status(404).json({ message: "Client not found" });
        }
        const details = await getClientDetails({ db: client, passportId });
        if (!details) {
            return res.status(404).json({ message: "Client not found" });
        }
        return res.json(details);
    });

    router.get("/review", requireRole(DASHBOARD_READERS), async (req, res) => {
        const parsed = parseReviewQueueQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await listReviewQueue({ db: client, params: parsed.params, scope: candidateScope(req.user) }));
    });

    // Police Workflow: every client's 21-day status, calculated (read-only).
    router.get("/police", requireRole(DASHBOARD_READERS), async (req, res) => {
        const parsed = parsePoliceListQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await listPoliceWorkflow({ db: client, params: parsed.params, allowedPassportIds: await accessiblePassportIds(client, req.user) }));
    });

    const invalidReviewId = (res) => res.status(400).json({
        message: "Invalid review ID",
        errors: [{ field: "reviewId", message: "must be pending-<id>, document-<id> or failed-<id>" }],
    });

    // Every route naming a review item (detail, file, every action): an item
    // linked to a candidate outside the user's scope reads as not found, before
    // anything is shown or changed. A waiting file not linked to any candidate
    // yet stays open to every Analyst (that is the review work).
    router.param("reviewId", async (req, res, next, reviewId) => {
        // Only a candidate-scoped user the review tier admits needs the lookup; the route's own role
        // check answers everyone else (an ANALYST: 403, before anything about the item is looked up).
        if (!isCandidateScoped(req.user) || !hasRole(req.user.role, DASHBOARD_READERS)) return next();
        try {
            const client = await resolveDb(db);
            const passportId = await getReviewItemPassportId({ db: client, reviewId });
            if (passportId && !(await canAccessCandidate(client, req.user, passportId))) {
                return res.status(404).json({ message: "Review item not found" });
            }
            return next();
        } catch (error) {
            return next(error);
        }
    });

    router.get("/review/:reviewId", requireRole(DASHBOARD_READERS), async (req, res) => {
        if (!parseReviewId(req.params.reviewId)) return invalidReviewId(res);
        const client = await resolveDb(db);
        const item = await getReviewItemWithActions({ db: client, reviewId: req.params.reviewId });
        if (!item) return res.status(404).json({ message: "Review item not found" });
        return res.json(item);
    });

    // The item's file, streamed from private storage for the in-page preview.
    // The storage path comes from the database record, never the request, and
    // no storage URL or credential reaches the browser. The response is
    // sandboxed so a file opened directly can't run anything.
    router.get("/review/:reviewId/file", requireRole(DASHBOARD_READERS), async (req, res) => {
        if (!parseReviewId(req.params.reviewId)) return invalidReviewId(res);
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        const file = await getReviewFile({ db: client, bucket: storage, reviewId: req.params.reviewId });
        if (!file) return res.status(404).json({ message: "Review item not found" });
        if (file.unavailable) return res.status(502).json({ message: "The file could not be loaded from storage" });

        res.set({
            "Content-Type": file.mimeType,
            "Content-Length": String(file.buffer.length),
            "Content-Disposition": contentDisposition(file.fileName),
            "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
            "Cross-Origin-Resource-Policy": "same-origin",
        });
        return res.send(file.buffer);
    });

    // ---------------------------------------------------------------- review actions (ADMIN)

    // Review actions. The acting user is the authenticated one (req.user), never the body.
    // `parse` validates the body and returns the action's arguments or { errors }.
    const runAction = async (res, parsed, needsBucket, run) => {
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const [client, storage] = await Promise.all([resolveDb(db), needsBucket ? resolveBucket(bucket) : null]);
        try {
            return res.json(await run({ client, storage }));
        } catch (error) {
            if (error instanceof ReviewActionError) {
                return res.status(error.status).json({ message: error.message, code: error.code });
            }
            throw error;
        }
    };
    // Entering a police slip's submitted date is ADMIN only, like correcting it (POST
    // /documents/:id/police-date). Another role approves a slip whose date OCR read: the stored
    // date is used and no date is sent; a request that sends one is refused before anything runs.
    const sendsPoliceDate = (body) => Boolean(body) && body.policeSubmittedDate !== undefined && body.policeSubmittedDate !== null && body.policeSubmittedDate !== "";
    const POLICE_DATE_ADMIN_ONLY = Object.freeze({ message: "Only an Administrator can enter a police slip's submitted date.", code: "POLICE_DATE_ADMIN_ONLY" });
    const reviewAction = (action, { reasonRequired, needsBucket, acceptsPoliceDate = false, policeDateAdminOnly = acceptsPoliceDate, parse }) => async (req, res) => {
        if (!parseReviewId(req.params.reviewId)) return invalidReviewId(res);
        if (policeDateAdminOnly && sendsPoliceDate(req.body) && !hasRole(req.user.role, ADMINS_ONLY)) return res.status(403).json(POLICE_DATE_ADMIN_ONLY);
        if (policeDateAdminOnly && sendsPoliceDate(req.body) && permissionRules(res)?.mayEnterPoliceDate() === false) return handlerDenied(res, (r) => r.status(403).json(POLICE_DATE_ADMIN_ONLY));
        const parsed = parse ? parse(req.body) : parseReviewActionBody(req.body, { reasonRequired, acceptsPoliceDate });
        return runAction(res, parsed, needsBucket, ({ client, storage }) => {
            const { errors, ...values } = parsed;
            return action({ ...values, db: client, bucket: storage, admin: req.user, reviewId: req.params.reviewId });
        });
    };

    // PENDING: pending/ -> client folder, VERIFIED. DOCUMENT: REVIEW_REQUIRED -> VERIFIED.
    // A police slip is approved with its submitted date: confirmed if OCR read it (every review
    // role), or entered (ADMIN only: POLICE_DATE_ADMIN_ONLY).
    router.post("/review/:reviewId/approve", requireRole(REVIEWERS), reviewAction(approveReviewItem, { reasonRequired: false, needsBucket: true, acceptsPoliceDate: true }));
    // Stays pending and in the queue; the reason is required.
    router.post("/review/:reviewId/keep-pending", requireRole(REVIEWERS), reviewAction(keepReviewItemPending, { reasonRequired: true, needsBucket: false }));
    // Permanently deletes one waiting file and its record after an admin's
    // inspection; the reason is required. Only files in pending/.
    router.post("/review/:reviewId/remove", requireRole(REVIEWERS), reviewAction(removeFromReview, { reasonRequired: true, needsBucket: true }));
    // H3: a failed submission (failed-<id>) is processed again by the
    // background worker; the reason is optional. Audited.
    router.post("/review/:reviewId/retry", requireRole(REVIEWERS), reviewAction(retryFailedSubmission, { reasonRequired: false, needsBucket: true }));

    // M4 Policy B: a waiting file of a type the client already has VERIFIED
    // (pending-<id> only). Replace names the existing document explicitly
    // (documentId in the body) and supersedes it; Keep as Version stores the
    // new file as a second, REVIEW_REQUIRED document. Both are audited and
    // never remove or overwrite the existing VERIFIED document.
    router.post("/review/:reviewId/replace-verified", requireRole(REVIEWERS), reviewAction(replaceVerifiedDocument, { needsBucket: true, policeDateAdminOnly: true, parse: parseReplaceVerifiedBody }));
    router.post("/review/:reviewId/keep-as-version", requireRole(REVIEWERS), reviewAction(keepDocumentAsVersion, { reasonRequired: false, needsBucket: true }));

    // Corrections of a waiting file; it stays pending and in the queue.
    router.post("/review/:reviewId/document-type", requireRole(REVIEWERS), reviewAction(setDocumentType, { needsBucket: false, parse: parseSetDocumentTypeBody }));
    // A candidate-scoped user may only link a file to a candidate in their scope (defensive: the
    // review tier is ADMIN today); any other passport ID gets the same answer as one that does not exist.
    const assignClientInScope = async ({ db: client, admin, passportId, ...rest }) => {
        if (passportId && !(await canAccessCandidate(client, admin, passportId))) {
            throw new ReviewActionError(409, "CLIENT_NOT_FOUND", "No client has this passport ID. Choose an existing client; nothing was changed.");
        }
        return assignClient({ db: client, admin, passportId, ...rest });
    };
    router.post("/review/:reviewId/assign-client", requireRole(REVIEWERS), reviewAction(assignClientInScope, { needsBucket: false, parse: parseAssignClientBody }));

    // ---------------------------------------------------------------- temporary documents deletion (REVIEWERS)
    
    // Manually delete a temporary document (e.g. from the Review Queue or Missing Documents).
    router.delete("/temporary-documents/:temporaryId", requireRole(REVIEWERS), async (req, res) => {
        const { temporaryId } = req.params;
        if (!temporaryId || typeof temporaryId !== "string" || !/^[0-9a-fA-F-]+$/.test(temporaryId)) {
            return res.status(400).json({ message: "Invalid temporary document ID" });
        }
        
        try {
            // A waiting file linked to a candidate outside the user's scope reads as not found.
            if (isCandidateScoped(req.user)) {
                const client = await resolveDb(db);
                const linked = await getReviewItemPassportId({ db: client, reviewId: `pending-${temporaryId}` });
                if (linked && !(await canAccessCandidate(client, req.user, linked))) {
                    return res.status(404).json({ message: "Temporary document not found." });
                }
            }
            await deleteTemporaryDocument(temporaryId, req.user, { db, bucket });
            return res.status(200).json({ action: "DELETE_TEMPORARY_DOCUMENT", temporaryId, deleted: true });
        } catch (error) {
            if (error.message === "Temporary document not found.") {
                return res.status(404).json({ message: "Temporary document not found." });
            }
            console.error("Failed to delete temporary document", { temporaryId, error });
            return res.status(500).json({ message: "An unexpected error occurred." });
        }
    });

    // ---------------------------------------------------------------- corrections (ADMIN only)

    // Sets or corrects a stored police slip's submitted date (audited).
    // This modifies a stored document (not just a pending item) so it is
    // reserved for ADMIN, like entering a date when approving (POLICE_DATE_ADMIN_ONLY).
    router.post("/documents/:documentId/police-date", requireRole(ADMINS_ONLY), async (req, res) => {
        if (!isValidDocumentIdParam(req.params.documentId)) {
            return res.status(400).json({ message: "Invalid document ID", errors: [{ field: "documentId", message: "must be a document ID" }] });
        }
        const parsed = parsePoliceDateBody(req.body);
        return runAction(res, parsed, false, ({ client }) => setPoliceSubmittedDate({
            db: client, admin: req.user, documentId: req.params.documentId, reason: parsed.reason, policeSubmittedDate: parsed.policeSubmittedDate,
        }));
    });

    // ---------------------------------------------------------------- candidates (Admin > Candidates)
    // Reads for every active admin; registration, details, stages, uploads
    // and call notes for ANALYST and above. Audited where documents change.

    const invalidCandidateId = (res) => res.status(400).json({
        message: "Invalid passport ID",
        errors: [{ field: "passportId", message: "must be letters and digits (at most 20)" }],
    });
    // Runs a candidate action; CandidateError becomes { message, code } with its status.
    const candidateAction = async (res, run) => {
        try {
            return await run();
        } catch (error) {
            if (error instanceof CandidateError) {
                return res.status(error.status).json({
                    message: error.message, code: error.code,
                    ...(error.passportId ? { passportId: error.passportId } : {}),
                    ...(Array.isArray(error.errors) ? { errors: error.errors } : {}),
                    // What is missing (409 VISA_PREREQUISITES_MISSING, 409 DOCUMENTS_MISSING).
                    ...(Array.isArray(error.missing) ? { missing: error.missing } : {}),
                });
            }
            throw error;
        }
    };
    // The stored passport ID for the one in the URL, resolved like the GET
    // below (exact, else the single case-insensitive match; never a guess
    // between two rows). Every candidate action runs on the stored ID.
    // Only within the user's candidates (candidateAccess.js): for an Analyst,
    // a candidate that is not allocated to them is 404, exactly like one that
    // does not exist, before anything about it is read or changed.
    const storedCandidateId = async (client, requested, user) => {
        const passportId = await resolveCandidatePassportId({ db: client, passportId: requested, scope: candidateScope(user) });
        if (!passportId) throw new CandidateError(404, "NOT_FOUND", "Candidate not found");
        return passportId;
    };

    // REGISTRATION_DESK on a REGISTRATION_WORKFLOW route: only what the Add Candidate form does,
    // the Candidate Details stage (its note) and the registration documents.
    const REGISTRATION_STAGE = "CANDIDATE_DETAILS";
    const REGISTRATION_DOCUMENTS = REGISTRATION_DOCUMENT_TYPES;
    const registrationOnly = (req) => hasRole(req.user.role, [REGISTRATION_DESK]);
    // A candidate as the user may see it: REGISTRATION_DESK gets the registration view only. Everyone else
    // also gets `permissions`: what this user may do on it (for the page to show or hide actions; every
    // action is checked again on its own route).
    const permissionsFor = (req) => ({
        verifyDocuments: mayVerify(req.user, "DOCUMENTS"),
        verifyDetails: mayVerify(req.user, "DETAILS"),
        visaSubmission: hasRole(req.user.role, VISA_SUBMISSION_ROLES),
    });
    const candidateFor = (req, details) => {
        if (!details) return details;
        return registrationOnly(req) ? registrationView(details) : { ...details, permissions: permissionsFor(req) };
    };
    // Every response that carries the candidate page's details: candidateFor (with `permissions`), plus "Allocated
    // To" for the roles that may see it, limited to the allocated users that role may see (candidateAllocationVisibility.js).
    // Phase 4e, narrowest of both (only for a route of an ENFORCED group; otherwise exactly the legacy value): the
    // registration view if either side says so, the flags only where both agree, "Allocated To" only where both show it.
    const narrowedCandidateFor = (req, details) => {
        const legacy = candidateFor(req, details);
        const rules = permissionRules(req.res);
        if (!rules || !legacy || registrationOnly(req)) return legacy;
        if (rules.servesRegistrationView()) return registrationView(details);
        return { ...legacy, permissions: rules.narrowPageFlags(legacy.permissions) };
    };
    const narrowedAllocatedTo = (req, view) => permissionRules(req.res)?.narrowAllocatedTo(view) ?? view;
    // The registration view served because of the permission side carries no "Allocated To" (the legacy
    // registration view never does).
    const registrationViewByPermission = (req) => !registrationOnly(req) && permissionRules(req.res)?.servesRegistrationView() === true;
    const candidateView = async (req, client, details) => {
        const view = narrowedCandidateFor(req, details);
        if (view && registrationViewByPermission(req)) return view;
        return narrowedAllocatedTo(req, await withAllocatedTo({ db: client, viewerRole: req.user.role, passportId: details?.candidate?.passportId, details: view }));
    };
    const forbidden = (res) => res.status(403).json({ message: "Insufficient permissions" });
    // The VISA_SUBMISSION document is uploaded and removed by VISA_SUBMISSION_ROLES only (removal:
    // removeCandidateDocument checks the stored record); every other type keeps its route's tier.
    const mayManageDocumentType = (req, documentType) => documentType !== VISA_SUBMISSION_DOCUMENT_TYPE || hasRole(req.user.role, VISA_SUBMISSION_ROLES);
    const visaSubmissionForbidden = (res) => res.status(403).json({ message: "Insufficient permissions", code: "VISA_SUBMISSION_FORBIDDEN" });
    // Creating a Candidate Form link: a system problem (the form not configured, an unexpected
    // error; never a refusal such as 409 FORM_SUBMITTED) also notifies the Admins and Team Leads
    // (E10, at most once an hour). The error is answered exactly as before.
    const reportingFormLinkFailure = async (client, create) => {
        try {
            return await create();
        } catch (error) {
            if (isFormLinkSystemError(error)) await notifyFormLinkFailed(client);
            throw error;
        }
    };

    // The advanced filters (candidateListFilters.js) only ever narrow the user's own candidates: the
    // scope is AND-ed with them in the database. A filter the role may not use is refused (400).
    router.get("/candidates", requireRole(CANDIDATE_READERS), async (req, res) => {
        const parsed = parseCandidateListQuery(req.query, { filterAccess: narrowedFilterAccess(res, filterAccess(req.user)) });
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return candidateAction(res, async () => {
            const list = await listCandidates({ db: client, params: parsed.params, scope: candidateScope(req.user) });
            // formConflicts: the Candidate Form fields still waiting for review ([] = none), for the list's
            // "!" indicator. Same rule as the candidate page's pending changes; derived, never stored.
            const conflicts = await pendingConflictsByCandidate(client, list.items.map((item) => item.passportId));
            return res.json({ ...list, items: list.items.map((item) => ({ ...item, formConflicts: conflicts.get(item.passportId) ?? [] })) });
        });
    });

    // The choices of the advanced filters' dropdowns, limited to the filters the role may use.
    router.get("/candidate-filter-options", requireRole(CANDIDATE_READERS), async (req, res) => {
        const client = await resolveDb(db);
        const options = await listCandidateFilterOptions({ db: client, user: req.user });
        return res.json(permissionRules(res)?.narrowFilterOptions(options) ?? options);
    });

    // Search-box suggestions: the list's own roles, search and scope (never a wider set), at most a
    // few rows with only the name, passport number and NIC the list already shows. allocation
    // (Work Allocation's view) only for the roles that may filter by it.
    router.get("/candidate-suggestions", requireRole(CANDIDATE_READERS), async (req, res) => {
        const parsed = parseSuggestionQuery(req.query, { filterAccess: narrowedFilterAccess(res, filterAccess(req.user)) });
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await listCandidateSuggestions({ db: client, params: parsed.params, scope: candidateScope(req.user) }));
    });

    // The job type preferences must come from the active list (Settings > Job Types) or be
    // "No Preferred Type"; a value the candidate already has (`current`) is kept as it is
    // (jobTypeCatalog.js). Returns the values to save, or answers 400 and returns null.
    const resolveJobTypes = async (res, client, values, current = []) => {
        const resolved = await resolveCandidateJobTypes({ db: client, requested: parseJobTypes(values.job), current });
        if (resolved.errors) {
            res.status(400).json({ message: "Invalid request body", errors: resolved.errors });
            return null;
        }
        return { ...values, job: formatJobTypes(resolved.jobTypes) };
    };

    router.post("/candidates", requireRole(REGISTRATION_STAFF), async (req, res) => {
        const parsed = parseCandidateBody(req.body, { creating: true });
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        const values = await resolveJobTypes(res, client, parsed.values);
        if (!values) return undefined;
        return candidateAction(res, async () => res.status(201).json(await createCandidate({ db: client, values, actor: req.user })));
    });

    router.get("/candidates/:passportId", requireRole([...CANDIDATE_READERS, REGISTRATION_DESK]), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const client = await resolveDb(db);
        // Also the registration lookup: the response carries the stored passport ID.
        const passportId = await resolveCandidatePassportId({ db: client, passportId: req.params.passportId, scope: candidateScope(req.user) });
        const candidate = passportId && await getCandidate({ db: client, passportId });
        if (!candidate) return res.status(404).json({ message: "Candidate not found" });
        return res.json(await candidateView(req, client, candidate));
    });

    router.put("/candidates/:passportId", requireRole(REGISTRATION_WORKFLOW), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseCandidateBody(req.body, { creating: false });
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return candidateAction(res, async () => {
            const passportId = await storedCandidateId(client, req.params.passportId, req.user);
            const stored = await client.candidate.findUnique({ where: { passportId }, select: { job: true } });
            const values = await resolveJobTypes(res, client, parsed.values, parseJobTypes(stored?.job));
            if (!values) return undefined;
            return res.json(await candidateView(req, client, await updateCandidateDetails({ db: client, actor: req.user, passportId, values })));
        });
    });

    router.put("/candidates/:passportId/stages/:stage", requireRole(REGISTRATION_WORKFLOW), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        if (!isCandidateStage(req.params.stage)) return res.status(404).json({ message: "Stage not found" });
        if (registrationOnly(req) && req.params.stage !== REGISTRATION_STAGE) return forbidden(res);
        if (permissionRules(res)?.mayUpdateStage(req.params.stage) === false) return handlerDenied(res, forbidden);
        const parsed = parseStageBody(req.body, req.params.stage);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await candidateView(req, client, await updateStage({
            db: client, passportId: await storedCandidateId(client, req.params.passportId, req.user), stage: req.params.stage, values: parsed.values, actor: req.user,
        }))));
    });

    // Manual verification of a candidate's details or documents (candidateVerificationService.js), explicit
    // and audited. DOCUMENTS (verify / remove): DOCUMENTS_VERIFIER_ROLES, an ANALYST only for an allocated
    // candidate (storedCandidateId: 404 otherwise); it is the only way Document Submission completes.
    // DETAILS: ADMIN only, as before. The service checks role and scope again.
    router.post("/candidates/:passportId/verification", requireRole(DOCUMENTS_VERIFIER_ROLES), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseVerificationBody(req.body);
        if (parsed.errors) return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        if (!mayVerify(req.user, parsed.values.kind)) return forbidden(res);
        if (permissionRules(res)?.mayVerify(parsed.values.kind) === false) return handlerDenied(res, forbidden);
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await candidateView(req, client, await setCandidateVerification({
            db: client, actor: req.user, passportId: await storedCandidateId(client, req.params.passportId, req.user), ...parsed.values,
        }))));
    });

    // A candidate's final status (candidateFinalStatusService.js): Departed, Visa Not Going,
    // Cancelled or Rejected, or none. ADMIN only, explicit, audited. The derived Status reads it.
    router.post("/candidates/:passportId/final-status", requireRole(ADMINS_ONLY), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseFinalStatusBody(req.body);
        if (parsed.errors) return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await candidateView(req, client, await setCandidateFinalStatus({
            db: client, actor: req.user, passportId: await storedCandidateId(client, req.params.passportId, req.user), ...parsed.values,
        }))));
    });

    // Document uploads: the browser sends the file straight to storage, never
    // to this API (candidateService.js, "direct uploads"). Both requests are
    // small JSON bodies (express.json in createApp.js); no route here parses
    // a file body.
    router.post("/candidates/:passportId/documents/upload-target", requireRole(REGISTRATION_WORKFLOW), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseUploadTargetBody(req.body);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        if (registrationOnly(req) && !REGISTRATION_DOCUMENTS.includes(parsed.values.documentType)) return forbidden(res);
        if (!mayManageDocumentType(req, parsed.values.documentType)) return visaSubmissionForbidden(res);
        const permissionUpload = permissionRules(res)?.documentUploadFor(parsed.values.documentType);
        if (permissionUpload === "forbidden") return handlerDenied(res, forbidden);
        if (permissionUpload === "visa_forbidden") return handlerDenied(res, visaSubmissionForbidden);
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        return candidateAction(res, async () => res.json(await createUploadTarget({
            db: client,
            bucket: storage,
            passportId: await storedCandidateId(client, req.params.passportId, req.user),
            documentType: parsed.values.documentType,
            mimeType: parsed.values.mimeType,
            fileSize: parsed.values.fileSize,
        })));
    });

    router.post("/candidates/:passportId/documents/finalize", requireRole(REGISTRATION_WORKFLOW), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseFinalizeUploadBody(req.body);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        if (registrationOnly(req) && !REGISTRATION_DOCUMENTS.includes(parsed.values.documentType)) return forbidden(res);
        if (!mayManageDocumentType(req, parsed.values.documentType)) return visaSubmissionForbidden(res);
        const permissionUpload = permissionRules(res)?.documentUploadFor(parsed.values.documentType);
        if (permissionUpload === "forbidden") return handlerDenied(res, forbidden);
        if (permissionUpload === "visa_forbidden") return handlerDenied(res, visaSubmissionForbidden);
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        // A VISA_SUBMISSION upload also answers stageCompletion (candidateService.js storeCandidateDocument).
        return candidateAction(res, async () => res.json(await candidateView(req, client, await finalizeUpload({
            db: client,
            bucket: storage,
            admin: req.user,
            passportId: await storedCandidateId(client, req.params.passportId, req.user),
            ...parsed.values,
        }))));
    });

    // Removes the candidate's current document of a type: record and file,
    // with a required reason, audited (like Remove from Review).
    router.post("/candidates/:passportId/documents/:documentId/remove", requireRole(CANDIDATE_STAFF), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        if (!isValidDocumentIdParam(req.params.documentId)) {
            return res.status(400).json({ message: "Invalid document ID", errors: [{ field: "documentId", message: "must be a document ID" }] });
        }
        const parsed = parseRemoveDocumentBody(req.body);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        return candidateAction(res, async () => res.json(await candidateView(req, client, await removeCandidateDocument({
            db: client,
            bucket: storage,
            admin: req.user,
            passportId: await storedCandidateId(client, req.params.passportId, req.user),
            documentId: req.params.documentId,
            reason: parsed.values.reason,
            // Phase 4d: stacked on the stored-type check (VISA_SUBMISSION needs visa.submit), enforced group only.
            permissionRemoval: permissionRules(res) ? (documentType) => permissionRules(res).documentRemoveFor(documentType) : null,
        }))));
    });

    // ---------------------------------------------------------------- visa submission (VISA_SUBMISSION_ROLES)
    // The merged submission file is built in the browser (visaSubmissionService.js): the server
    // never merges, so these answers stay small JSON or one document at a time.

    router.get("/candidates/:passportId/visa-submission/manifest", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await getVisaSubmissionManifest({
            db: client, passportId: await storedCandidateId(client, req.params.passportId, req.user),
        })));
    });

    // One slot document, streamed from private storage like the review file (same headers): the
    // storage path comes from the record, never the request, and no storage URL reaches the browser.
    // Streamed, not buffered: a Vercel function response is capped at about 4.5 MB.
    router.get("/candidates/:passportId/visa-submission/files/:documentId", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        if (!isValidDocumentIdParam(req.params.documentId)) {
            return res.status(400).json({ message: "Invalid document ID", errors: [{ field: "documentId", message: "must be a document ID" }] });
        }
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        return candidateAction(res, async () => {
            const passportId = await storedCandidateId(client, req.params.passportId, req.user);
            const file = await getVisaSubmissionFile({ db: client, bucket: storage, passportId, documentId: req.params.documentId });
            if (!file) return res.status(404).json({ message: "Document not found", code: "DOCUMENT_NOT_FOUND" });
            if (file.unavailable) return res.status(502).json({ message: "The file could not be loaded from storage" });

            res.set({
                "Content-Type": file.mimeType,
                "Content-Disposition": contentDisposition(file.fileName),
                "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
                "Cross-Origin-Resource-Policy": "same-origin",
                ...(file.size ? { "Content-Length": String(file.size) } : {}),
            });
            if (file.buffer) return res.send(file.buffer);
            try {
                await pipeline(file.stream, res);
            } catch (error) {
                // Headers are already sent: the connection is closed so the browser sees a failed download.
                console.warn("Visa submission file: stream ended early", { documentId: req.params.documentId, ...safeErrorInfo(error) });
                res.destroy();
            }
            return undefined;
        });
    });

    // The unsigned merged file (visaUnsignedService.js): the browser uploads it straight to storage, to
    // VISA SUBMISSION/{today}/{JobCode of the active Job}/Plan B/{passportId}_Unsigned.pdf (overwritten).
    // upload-target resolves the Job and the path; 200 { skipped: true, reason, message } when there is no
    // active Job or the declared size is above the limit. finalize checks the stored object and audits it.
    // Not gated by the signed upload's prerequisites.
    router.post("/candidates/:passportId/visa-submission/unsigned/upload-target", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseUnsignedTargetBody(req.body);
        if (parsed.errors) return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        return candidateAction(res, async () => res.json(await createUnsignedUploadTarget({
            db: client, bucket: storage, passportId: await storedCandidateId(client, req.params.passportId, req.user), fileSize: parsed.values.fileSize,
        })));
    });

    router.post("/candidates/:passportId/visa-submission/unsigned/finalize", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseUnsignedFinalizeBody(req.body);
        if (parsed.errors) return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        return candidateAction(res, async () => res.status(201).json(await finalizeUnsignedUpload({
            db: client, bucket: storage, actor: req.user, passportId: await storedCandidateId(client, req.params.passportId, req.user), path: parsed.values.path,
        })));
    });

    // Called when the user confirms the merged download: one audit entry, the slots included and excluded.
    router.post("/candidates/:passportId/visa-submission/merged-download", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseMergedDownloadBody(req.body);
        if (parsed.errors) return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.status(201).json(await recordMergedDownload({
            db: client, actor: req.user, passportId: await storedCandidateId(client, req.params.passportId, req.user), ...parsed.values,
        })));
    });

    // ---------------------------------------------------------------- visa submission extraction (VISA_SUBMISSION_ROLES)
    // Phase 2 (visaExtractionService.js, visaSubmissionStorage.js): a Job's signed submissions copied into
    // VISA SUBMISSION/{date}/{JobCode}/Plan B/ with the Job's Excel files in VISA SUBMISSION/{date}/{JobCode}/,
    // and a read-only browser of VISA SUBMISSION/ (no other part of the bucket, no signed URLs). The browser
    // lists and serves every file below the root, the unsigned {passportId}_Unsigned.pdf files included.
    const extractionJobParam = (req, res) => {
        if (isValidJobIdParam(req.params.jobId)) return true;
        res.status(404).json({ message: "Job not found", code: "JOB_NOT_FOUND" });
        return false;
    };
    // A query value given twice is an array: refused like any other invalid path.
    const singleQuery = (value) => (Array.isArray(value) ? [] : value);

    router.get("/visa-submission/extraction/jobs", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        const client = await resolveDb(db);
        return res.json(await listExtractionJobs({ db: client }));
    });

    router.get("/visa-submission/extraction/jobs/:jobId", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        if (!extractionJobParam(req, res)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await getExtractionPreview({ db: client, jobId: req.params.jobId.toLowerCase() })));
    });

    router.post("/visa-submission/extraction/jobs/:jobId/extract", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        if (!extractionJobParam(req, res)) return undefined;
        const parsed = parseExtractBody(req.body);
        if (parsed.errors) return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        return candidateAction(res, async () => res.json(await extractBatch({
            db: client, bucket: storage, actor: req.user, jobId: req.params.jobId.toLowerCase(), passportIds: parsed.values.passportIds,
        })));
    });

    // ?path= below VISA SUBMISSION/ ("" or absent: the root).
    router.get("/visa-submission/storage", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        const storage = await resolveBucket(bucket);
        return candidateAction(res, async () => res.json(await browseFolder({ bucket: storage, path: singleQuery(req.query.path) })));
    });

    // One file, streamed (never a signed URL), as an attachment and sandboxed like the review file.
    router.get("/visa-submission/storage/file", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        return candidateAction(res, async () => {
            const file = await openStoredFile({ bucket: storage, path: singleQuery(req.query.path) });
            await recordStorageDownload({ db: client, actor: req.user, action: VISA_FILE_DOWNLOAD_AUDIT_ACTION, details: { path: file.relative, size: file.size } });
            res.set({
                "Content-Type": file.mimeType,
                "Content-Disposition": attachmentDisposition(file.fileName),
                "Content-Security-Policy": "default-src 'none'; sandbox",
                "Cross-Origin-Resource-Policy": "same-origin",
                "X-Content-Type-Options": "nosniff",
                ...(file.size ? { "Content-Length": String(file.size) } : {}),
            });
            if (file.buffer) return res.send(file.buffer);
            try {
                await pipeline(file.stream, res);
            } catch (error) {
                console.warn("Visa submission storage file: stream ended early", safeErrorInfo(error));
                res.destroy();
            }
            return undefined;
        });
    });

    // A folder as one ZIP, streamed. Its size is checked first: 413 ZIP_TOO_LARGE (JSON) before any byte.
    router.get("/visa-submission/storage/zip", requireRole(VISA_SUBMISSION_ROLES), async (req, res) => {
        const [client, storage] = await Promise.all([resolveDb(db), resolveBucket(bucket)]);
        return candidateAction(res, async () => {
            const plan = await planFolderZip({ bucket: storage, path: singleQuery(req.query.path) });
            await recordStorageDownload({ db: client, actor: req.user, action: VISA_ZIP_DOWNLOAD_AUDIT_ACTION, details: { path: plan.relative, files: plan.files.length, bytes: plan.totalBytes } });
            res.set({
                "Content-Type": "application/zip",
                "Content-Disposition": attachmentDisposition(plan.zipName),
                "Cross-Origin-Resource-Policy": "same-origin",
                "X-Content-Type-Options": "nosniff",
            });
            try {
                await streamFolderZip({ bucket: storage, plan, out: res });
            } catch {
                // Started: the ZIP can only be cut off (the download fails, never a silently partial file).
                res.destroy();
            }
            return undefined;
        });
    });

    router.get("/candidates/:passportId/call-logs", requireRole(CANDIDATE_READERS), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await listCallLogs({ db: client, passportId: await storedCandidateId(client, req.params.passportId, req.user) })));
    });

    router.post("/candidates/:passportId/call-logs", requireRole(CANDIDATE_STAFF), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseCallLogBody(req.body);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.status(201).json(await addCallLog({
            db: client, admin: req.user, passportId: await storedCandidateId(client, req.params.passportId, req.user), values: parsed.values,
        })));
    });

    // Priority Follow-Ups (callLogFollowUpService.js), shown as Need Attention.
    // List: the Candidates-area roles and REGISTRATION_DESK (read only). Flag and
    // complete: the Candidates-area roles (ADMIN, TEAM_LEAD, ANALYST; not
    // REGISTRATION_DESK or JOB_HANDLER). Delete: ADMIN only, and it removes the
    // follow-up row only — never the call log, the candidate or a document.
    const invalidId = (res, field) => res.status(400).json({ message: `Invalid ${field}`, errors: [{ field, message: "must be an ID" }] });

    router.post("/candidates/:passportId/call-logs/:callLogId/follow-up", requireRole(CANDIDATE_STAFF), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        if (!isValidCallLogIdParam(req.params.callLogId)) return invalidId(res, "callLogId");
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.status(201).json(await flagCallLog({
            db: client, actor: req.user, passportId: await storedCandidateId(client, req.params.passportId, req.user), callLogId: req.params.callLogId,
        })));
    });

    router.get("/follow-ups", requireRole(CANDIDATE_STAFF), async (req, res) => {
        const parsed = parseFollowUpListQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await listFollowUps({ db: client, params: parsed.params, scope: candidateScope(req.user) }));
    });

    router.post("/follow-ups/:followUpId/complete", requireRole(CANDIDATE_STAFF), async (req, res) => {
        if (!isValidFollowUpIdParam(req.params.followUpId)) return invalidId(res, "followUpId");
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await completeFollowUp({ db: client, actor: req.user, followUpId: req.params.followUpId, scope: candidateScope(req.user) })));
    });

    router.delete("/follow-ups/:followUpId", requireRole(ADMINS_ONLY), async (req, res) => {
        if (!isValidFollowUpIdParam(req.params.followUpId)) return invalidId(res, "followUpId");
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await deleteFollowUp({ db: client, actor: req.user, followUpId: req.params.followUpId })));
    });

    // Additional details (candidateAdditionalDetailsService.js): always the
    // existing candidate of the passport ID in the URL; never creates one.
    router.get("/candidates/:passportId/additional-details", requireRole(CANDIDATE_READERS), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await getAdditionalDetails({
            db: client, passportId: await storedCandidateId(client, req.params.passportId, req.user),
        })));
    });

    router.put("/candidates/:passportId/additional-details", requireRole(CANDIDATE_STAFF), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const parsed = parseAdditionalDetailsBody(req.body);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await saveAdditionalDetails({
            db: client, actor: req.user, passportId: await storedCandidateId(client, req.params.passportId, req.user),
            values: parsed.values, expectedUpdatedDate: parsed.expectedUpdatedDate,
        })));
    });

    // ---------------------------------------------------------------- Candidate Form share link
    // (candidateFormShareService.js). The Candidates-area roles, within their
    // candidate scope (an Analyst only for candidates allocated to them):
    // status, create (returns the link ONCE; replaces any earlier link;
    // unlocks the form) and revoke (locks the form again). Audited, without
    // the link secret.
    // What the candidate submitted through the Candidate Form, read-only, from
    // candidate_form_response (with the original prefill for comparison). Admin
    // API only; within the user's candidate scope like every candidate route.
    router.get("/candidates/:passportId/form-submission", requireRole(CANDIDATE_READERS), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await getFormSubmission({
            db: client, passportId: await storedCandidateId(client, req.params.passportId, req.user),
        })));
    });

    // Confirm ONE candidate-submitted field into the record (FORM_REVIEWERS, within the user's scope). The body
    // names an allowlisted field key and the values the Admin saw (to detect a stale
    // screen); the new value is read from candidate_form_response on the server.
    for (const [action, review] of [["confirm-field", confirmFormField], ["reject-field", rejectFormField]]) {
        router.post(`/candidates/:passportId/form-submission/${action}`, requireRole(FORM_REVIEWERS), async (req, res) => {
            if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
            const body = req.body;
            const allowed = new Set(["field", "expectedCurrentValue", "expectedSubmittedValue"]);
            const textOrNull = (value) => value === null || value === undefined || typeof value === "string";
            if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !allowed.has(key))
                || typeof body.field !== "string" || !textOrNull(body.expectedCurrentValue) || !textOrNull(body.expectedSubmittedValue)) {
                return res.status(400).json({ message: "Invalid request body", errors: [{ field: "body", message: "must be { field, expectedCurrentValue, expectedSubmittedValue }" }] });
            }
            const client = await resolveDb(db);
            return candidateAction(res, async () => {
                const passportId = await storedCandidateId(client, req.params.passportId, req.user);
                await review({ db: client, actor: req.user, passportId, field: body.field, expectedCurrentValue: body.expectedCurrentValue ?? null, expectedSubmittedValue: body.expectedSubmittedValue ?? null });
                return res.json(await getFormSubmission({ db: client, passportId }));
            });
        });
    }

    // Confirm All / Reject All: every pending candidate-submitted change at once, in one transaction
    // (FORM_REVIEWERS, like the per-field actions). The body lists the changes the user saw; the server
    // refuses the whole request unless they are exactly the pending set (candidateFormFieldConfirmService.js).
    for (const [action, review] of [["confirm-all", confirmAllFormFields], ["reject-all", rejectAllFormFields]]) {
        router.post(`/candidates/:passportId/form-submission/${action}`, requireRole(FORM_REVIEWERS), async (req, res) => {
            if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
            const body = req.body;
            const allowed = new Set(["field", "expectedCurrentValue", "expectedSubmittedValue"]);
            const textOrNull = (value) => value === null || value === undefined || typeof value === "string";
            const validChange = (change) => change && typeof change === "object" && !Array.isArray(change) && Object.keys(change).every((key) => allowed.has(key))
                && isConfirmableField(change.field) && textOrNull(change.expectedCurrentValue) && textOrNull(change.expectedSubmittedValue);
            if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "changes")
                || !Array.isArray(body.changes) || !body.changes.length || body.changes.length > Object.keys(CONFIRMABLE_FIELDS).length || !body.changes.every(validChange)) {
                return res.status(400).json({ message: "Invalid request body", errors: [{ field: "changes", message: "must be a list of { field, expectedCurrentValue, expectedSubmittedValue }" }] });
            }
            const client = await resolveDb(db);
            return candidateAction(res, async () => {
                const passportId = await storedCandidateId(client, req.params.passportId, req.user);
                await review({ db: client, actor: req.user, passportId, changes: body.changes });
                return res.json(await getFormSubmission({ db: client, passportId }));
            });
        });
    }

    router.get("/candidates/:passportId/form-share", requireRole(CANDIDATE_STAFF), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await getFormShareStatus({
            db: client, passportId: await storedCandidateId(client, req.params.passportId, req.user),
        })));
    });

    router.post("/candidates/:passportId/form-share", requireRole(CANDIDATE_STAFF), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const client = await resolveDb(db);
        return candidateAction(res, async () => {
            const passportId = await storedCandidateId(client, req.params.passportId, req.user);
            return res.status(201).json(await reportingFormLinkFailure(client, () => createFormShareLink({ db: client, actor: req.user, formOrigin, passportId })));
        });
    });

    router.post("/candidates/:passportId/form-share/revoke", requireRole(CANDIDATE_STAFF), async (req, res) => {
        if (!isValidCandidateIdParam(req.params.passportId)) return invalidCandidateId(res);
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await revokeFormShareLink({
            db: client, actor: req.user, passportId: await storedCandidateId(client, req.params.passportId, req.user),
        })));
    });

    // ---------------------------------------------------------------- Work Allocation (ADMIN and TEAM_LEAD)
    // Which Analyst each candidate is assigned to (workAllocationService.js).
    // Every change is one transaction (all or nothing) and audited.

    router.get("/work-allocation/candidates", requireRole(ALLOCATION_MANAGERS), async (req, res) => {
        const parsed = parseAllocationListQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await listAllocationCandidates({ db: client, params: parsed.params, scope: candidateScope(req.user) })));
    });

    router.get("/work-allocation/analysts", requireRole(ALLOCATION_MANAGERS), async (req, res) => {
        const client = await resolveDb(db);
        // Active Analysts and Team Leads, whoever asks (workAllocationService.js).
        return res.json(await listAllocationAnalysts({ db: client }));
    });

    router.post("/work-allocation/assign", requireRole(ALLOCATION_MANAGERS), async (req, res) => {
        const parsed = parseAssignBody(req.body);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await assignCandidates({ db: client, actor: req.user, ...parsed.values })));
    });

    const handleAutoAllocate = async (req, res) => {
        const parsed = parseAutoAllocateBody(req.body);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await autoAllocateCandidates({ db: client, actor: req.user, ...parsed.values })));
    };

    router.post("/work-allocation/auto-allocate", requireRole(ALLOCATION_MANAGERS), handleAutoAllocate);
    router.post("/work-allocation/allocate", requireRole(ALLOCATION_MANAGERS), handleAutoAllocate);

    router.post("/work-allocation/unassign", requireRole(ALLOCATION_MANAGERS), async (req, res) => {
        const parsed = parseUnassignBody(req.body);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await unassignCandidates({ db: client, actor: req.user, ...parsed.values })));
    });

    // ---------------------------------------------------------------- Jobs (jobService.js)
    // ADMIN, TEAM_LEAD and JOB_HANDLER manage jobs; ANALYST and REGISTRATION_DESK have no
    // access (the service still scopes a candidate-scoped user, defensively). Creating a job type and the job-group Candidate
    // Form link stay ADMIN only. Membership rules (one PROCESSING job per
    // candidate) and the Client/Agent rules are enforced in the service and by the database.
    const jobParam = (req, res) => {
        if (isValidJobIdParam(req.params.jobId)) return true;
        res.status(404).json({ message: "Job not found", code: "JOB_NOT_FOUND" });
        return false;
    };
    const jobBody = (res, parsed) => {
        if (!parsed.errors) return true;
        res.status(400).json({ message: "Invalid request body", errors: parsed.errors });
        return false;
    };

    router.get("/job-options", requireRole(JOB_MANAGERS), async (req, res) => {
        const client = await resolveDb(db);
        return res.json(await listJobOptions({ db: client }));
    });
    // The job candidate picker (New job, Add candidates): only the candidates a job
    // may take (test PASS), with only what the picker shows. The JOB_HANDLER's one
    // way to list candidates; it has no Candidates route.
    router.get("/job-candidate-options", requireRole(JOB_MANAGERS), async (req, res) => {
        const parsed = parseCandidateListQuery(req.query);
        if (parsed.errors) return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        const client = await resolveDb(db);
        return res.json(await listJobCandidateOptions({ db: client, params: parsed.params }));
    });
    // Candidate job type choices for the Candidates area (registration, Candidate
    // Details) and Work Allocation: the ACTIVE names and the "No Preferred Type"
    // system option. Read-only.
    router.get("/job-type-choices", requireRole([...CANDIDATE_READERS, REGISTRATION_DESK]), async (req, res) => {
        const client = await resolveDb(db);
        return res.json({ jobTypes: await activeJobTypeNames(client), noPreference: NO_PREFERRED_JOB_TYPE });
    });
    // Settings > Job Types: ADMIN only, like every Settings tab. Creating one is ADMIN only
    // too (POST below: the New Job dialog adds a type inline; not JOB_HANDLER).
    router.get("/job-types", requireRole(ADMINS_ONLY), async (req, res) => {
        const client = await resolveDb(db);
        return res.json({ ...(await listJobTypes({ db: client })), noPreference: NO_PREFERRED_JOB_TYPE });
    });
    router.patch("/job-types/:id", requireRole(ADMINS_ONLY), async (req, res) => {
        const parsed = parseJobTypeUpdate(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await updateJobType({ db: client, actor: req.user, id: req.params.id, values: parsed.values })));
    });
    router.post("/job-types", requireRole(ADMINS_ONLY), async (req, res) => {
        const parsed = parseReferenceBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.status(201).json(await createJobType({ db: client, actor: req.user, values: parsed.values })));
    });

    router.get("/jobs", requireRole(JOB_READERS), async (req, res) => {
        const parsed = parseJobListQuery(req.query);
        if (parsed.errors) return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        const client = await resolveDb(db);
        return res.json(await listJobs({ db: client, params: parsed.params, user: req.user }));
    });

    router.post("/jobs", requireRole(JOB_MANAGERS), async (req, res) => {
        const parsed = parseCreateJobBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.status(201).json(await createJob({ db: client, actor: req.user, values: parsed.values })));
    });

    router.get("/jobs/:jobId", requireRole(JOB_READERS), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await getJob({ db: client, jobId: req.params.jobId.toLowerCase(), user: req.user })));
    });

    router.put("/jobs/:jobId", requireRole(JOB_MANAGERS), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        const parsed = parseUpdateJobBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await updateJob({ db: client, actor: req.user, jobId: req.params.jobId.toLowerCase(), values: parsed.values })));
    });

    router.post("/jobs/:jobId/candidates", requireRole(JOB_MANAGERS), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        const parsed = parseAddCandidateBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.status(201).json(await addCandidateToJob({ db: client, actor: req.user, jobId: req.params.jobId.toLowerCase(), ...parsed.values })));
    });

    router.delete("/jobs/:jobId/candidates/:passportId", requireRole(JOB_MANAGERS), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        if (!isValidCandidateIdParam(req.params.passportId)) return res.status(404).json({ message: "Candidate not found", code: "CANDIDATE_NOT_FOUND" });
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await removeCandidateFromJob({ db: client, actor: req.user, jobId: req.params.jobId.toLowerCase(), passportId: req.params.passportId })));
    });

    // Candidate Form job-group link (candidateFormJobGroupService.js): ADMIN
    // only. Bound to the immutable job id; works only while the job is
    // PROCESSING; one active link per job; the URL is returned once.
    router.get("/jobs/:jobId/form-share", requireRole(ADMINS_ONLY), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await getJobGroupShareStatus({ db: client, jobId: req.params.jobId.toLowerCase() })));
    });
    router.post("/jobs/:jobId/form-share", requireRole(ADMINS_ONLY), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.status(201).json(await reportingFormLinkFailure(client, () => createJobGroupShareLink({ db: client, actor: req.user, jobId: req.params.jobId.toLowerCase(), formOrigin }))));
    });
    router.post("/jobs/:jobId/form-share/revoke", requireRole(ADMINS_ONLY), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await revokeJobGroupShareLink({ db: client, actor: req.user, jobId: req.params.jobId.toLowerCase() })));
    });

    // The last two digits of a Job created by the sheet upload (JOB-YYYY-MMDDNN; importJobGroups.js).
    // ADMIN (and OWNER), JOB_HANDLER and ANALYST (an Analyst: a Job holding one of their candidates).
    router.patch("/jobs/:jobId/import-suffix", requireRole(SUFFIX_EDITOR_ROLES), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        return candidateAction(res, async () => res.json(await updateImportJobSuffix({ db: await resolveDb(db), actor: req.user, jobId: req.params.jobId, suffix: req.body?.suffix })));
    });

    router.post("/jobs/:jobId/complete", requireRole(JOB_MANAGERS), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await completeJob({ db: client, actor: req.user, jobId: req.params.jobId.toLowerCase() })));
    });

    router.post("/jobs/:jobId/cancel", requireRole(JOB_MANAGERS), async (req, res) => {
        if (!jobParam(req, res)) return undefined;
        const parsed = parseCancelBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await cancelJob({ db: client, actor: req.user, jobId: req.params.jobId.toLowerCase(), reason: parsed.values.reason })));
    });

    // ---------------------------------------------------------------- Agents and Clients (agentService.js, clientService.js)
    // ADMIN, TEAM_LEAD and JOB_HANDLER (every method); no delete route exists: Agents and
    // Clients are made ACTIVE / INACTIVE, never removed. The employer Client lives
    // under /client-management because /clients is the legacy candidate-documents area.
    const entityParam = (name, notFound) => (req, res) => {
        if (isValidUuid(req.params[name])) return true;
        res.status(404).json(notFound);
        return false;
    };
    const agentParam = entityParam("agentId", { message: "Agent not found", code: "AGENT_NOT_FOUND" });
    const clientParam = entityParam("clientId", { message: "Client not found", code: "CLIENT_NOT_FOUND" });
    const queryErrors = (res, parsed) => {
        if (!parsed.errors) return false;
        res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        return true;
    };

    router.get("/agents", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        const parsed = parseListQuery(req.query);
        if (queryErrors(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return res.json(await listAgents({ db: client, params: parsed.params }));
    });
    router.get("/agent-options", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        const client = await resolveDb(db);
        return res.json(await listAgentOptions({ db: client }));
    });
    router.post("/agents", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        const parsed = parseCreateAgentBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.status(201).json(await createAgent({ db: client, actor: req.user, values: parsed.values })));
    });
    router.get("/agents/:agentId", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        if (!agentParam(req, res)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await getAgent({ db: client, agentId: req.params.agentId.toLowerCase() })));
    });
    router.patch("/agents/:agentId", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        if (!agentParam(req, res)) return undefined;
        const parsed = parseUpdateAgentBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await updateAgent({ db: client, actor: req.user, agentId: req.params.agentId.toLowerCase(), values: parsed.values })));
    });
    router.patch("/agents/:agentId/status", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        if (!agentParam(req, res)) return undefined;
        const parsed = parseStatusBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await setAgentStatus({ db: client, actor: req.user, agentId: req.params.agentId.toLowerCase(), status: parsed.values.status })));
    });

    router.get("/client-management", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        const parsed = parseListQuery(req.query, { idFilter: "agentId" });
        if (queryErrors(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return res.json(await listEmployerClients({ db: client, params: parsed.params }));
    });
    // Every client (all statuses, unpaged) for the Agent form's client selector.
    router.get("/client-options", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        const client = await resolveDb(db);
        return res.json(await listClientOptions({ db: client }));
    });
    router.post("/client-management", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        const parsed = parseCreateClientBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.status(201).json(await createClient({ db: client, actor: req.user, values: parsed.values })));
    });
    router.get("/client-management/:clientId", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        if (!clientParam(req, res)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await getClient({ db: client, clientId: req.params.clientId.toLowerCase() })));
    });
    router.patch("/client-management/:clientId", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        if (!clientParam(req, res)) return undefined;
        const parsed = parseUpdateClientBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await updateClient({ db: client, actor: req.user, clientId: req.params.clientId.toLowerCase(), values: parsed.values })));
    });
    router.patch("/client-management/:clientId/agent", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        if (!clientParam(req, res)) return undefined;
        const parsed = parseChangeAgentBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await changeClientAgent({ db: client, actor: req.user, clientId: req.params.clientId.toLowerCase(), agentId: parsed.values.agentId })));
    });
    router.patch("/client-management/:clientId/status", requireRole(MASTER_DATA_STAFF), async (req, res) => {
        if (!clientParam(req, res)) return undefined;
        const parsed = parseStatusBody(req.body);
        if (!jobBody(res, parsed)) return undefined;
        const client = await resolveDb(db);
        return candidateAction(res, async () => res.json(await setClientStatus({ db: client, actor: req.user, clientId: req.params.clientId.toLowerCase(), status: parsed.values.status })));
    });

    // ---------------------------------------------------------------- audit logs (ADMIN only, read-only)
    // There is deliberately no route that changes, deletes or clears an entry.
    router.get("/audit-logs", requireRole(ADMINS_ONLY), async (req, res) => {
        const parsed = parseAuditLogQuery(req.query);
        if (parsed.errors) {
            return res.status(400).json({ message: "Invalid query parameters", errors: parsed.errors });
        }
        const client = await resolveDb(db);
        return res.json(await listAuditLogs({ db: client, params: parsed.params }));
    });

    // Every entry matching the list filters (JSON body, no pagination) as an
    // Excel workbook or a PDF, streamed. 400 invalid filters, 404 none match,
    // 413 more than MAX_AUDIT_EXPORT_ROWS match; each with a user-facing
    // `message` that never repeats a submitted value.
    router.post("/audit-logs/export", requireRole(ADMINS_ONLY), async (req, res) => {
        const parsed = parseAuditLogExportBody(req.body);
        if (parsed.errors) {
            return res.status(400).json({ error: "INVALID_EXPORT_REQUEST", message: parsed.message, errors: parsed.errors });
        }
        const client = await resolveDb(db);
        const asOf = new Date();
        const { where, total } = await prepareAuditLogExport({ db: client, params: parsed.params, asOf });
        if (total === 0) {
            return res.status(404).json({ error: "NO_MATCHING_RECORDS", message: NO_AUDIT_EXPORT_MATCHES_MESSAGE });
        }
        if (total > MAX_AUDIT_EXPORT_ROWS) {
            return res.status(413).json({ error: "EXPORT_TOO_LARGE", message: auditExportTooLargeMessage(total), total, limit: MAX_AUDIT_EXPORT_ROWS });
        }
        const write = await loadExportWriter(parsed.format);
        res.status(200);
        res.setHeader("Content-Type", AUDIT_EXPORT_CONTENT_TYPES[parsed.format]);
        res.setHeader("Content-Disposition", `attachment; filename="audit-log-${businessDateOf(asOf)}.${parsed.format}"`);
        res.setHeader("Cache-Control", "no-store");
        try {
            await write({ items: auditLogExportItems({ db: client, where }), out: res, total, generatedAt: asOf });
        } catch (error) {
            if (!res.headersSent) {
                for (const name of ["Content-Type", "Content-Disposition"]) res.removeHeader(name);
                throw error;
            }
            // The file has started: it can only be cut off (the download fails).
            console.error("Audit log export failed while streaming:", { format: parsed.format, ...safeErrorInfo(error) });
            res.destroy();
        }
        return undefined;
    });

    // ---------------------------------------------------------------- users (ADMIN only)
    router.use("/users", createUsersRouter({ db, authAdmin }));

    // ---------------------------------------------------------------- settings: Google Sheet Sync (ADMIN only)
    // Reads PostgreSQL and records run requests; never calls Google. routes/sheetSyncSettings.js
    // checks the role again (and routes/candidateImport.js for Upload).
    router.use("/settings/sheet-sync", requireRole(ADMINS_ONLY), createSheetSyncSettingsRouter({ db }));

    // ---------------------------------------------------------------- settings: access management (OWNER / ADMIN)
    // Phase 6b, no UI: read the access configuration, edit role permissions and user overrides. The role tier
    // runs first; the write flag and the hierarchy rules are in routes/accessManagement.js.
    router.use("/settings/access", requireRole(ADMINS_ONLY), createAccessManagementRouter({ db }));

    // Settings > Candidate Form: the public form's title, logo and colours. ADMIN only.
    // Parses its own body, after the role check, because a save can carry a logo (createApp.js).
    router.get("/settings/form-branding", requireRole(ADMINS_ONLY), async (req, res) => res.json(await getFormBranding({ db: await resolveDb(db) })));
    router.put("/settings/form-branding", requireRole(ADMINS_ONLY), express.json({ limit: FORM_BRANDING_BODY_LIMIT }), async (req, res) => {
        const parsed = parseBrandingBody(req.body);
        if (parsed.errors) return res.status(400).json({ message: "Please check the highlighted fields.", errors: parsed.errors });
        return res.json(await updateFormBranding({ db: await resolveDb(db), actor: req.user, values: parsed.values }));
    });

    // Anything else under /api/admin (only reached by an authenticated admin).
    router.use((req, res) => res.status(404).json({ message: "Not found" }));

    return router;
}
