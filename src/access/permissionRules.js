// The rules that are not a plain route allow/deny (access-notification-audit.md section 4.4), as
// pure functions of a permission set (and role attributes). "Highest key held wins"; coverage
// (permissionCatalog.js COVERAGE) is never used here. The parity tests hold each one to the code
// it describes, for every role. In the running application it backs shadow mode (src/createApp.js ->
// permissionShadow.js, compared after the response), the stacked in-handler gate rules (Phase 4d) and the
// narrowest-of-both value rules (Phase 4e), both bound by permissionEnforcement.js bindPermissionRules and
// applied only for a route of an ENFORCED group; deny-only, never wider than the legacy check.

import { CANDIDATE_SCOPE } from "./permissionCatalog.js";

// candidateService.js REGISTRATION_DOCUMENT_TYPES, config/visaSubmission.js, admin.js REGISTRATION_STAGE.
export const REGISTRATION_DOCUMENT_TYPES = Object.freeze(["PASSPORT", "NIC", "SKILL_VIDEO"]);
export const VISA_DOCUMENT_TYPE = "VISA_SUBMISSION";
export const REGISTRATION_STAGE = "CANDIDATE_DETAILS";

// GET /candidates/:passportId: "full" (with `permissions`), "registration" (registrationView) or null (403).
export function candidateViewFor(permissions) {
    if (permissions.has("candidates.view")) return "full";
    if (permissions.has("candidates.view_registration")) return "registration";
    return null;
}

// PUT /candidates/:passportId/stages/:stage.
export const mayUpdateStage = (permissions, stage) => permissions.has("candidates.stage_all") || (permissions.has("candidates.stage_details") && stage === REGISTRATION_STAGE);

// upload-target and finalize: "allowed", "forbidden" (403, the route tier or the registration-type
// limit) or "visa_forbidden" (403 VISA_SUBMISSION_FORBIDDEN), in the order the route checks them.
export function documentUploadFor(permissions, documentType) {
    const full = permissions.has("candidate_documents.upload");
    if (!full && !permissions.has("candidate_documents.upload_registration")) return "forbidden";
    if (!full && !REGISTRATION_DOCUMENT_TYPES.includes(documentType)) return "forbidden";
    if (documentType === VISA_DOCUMENT_TYPE && !permissions.has("visa.submit")) return "visa_forbidden";
    return "allowed";
}

// Removing a stored document: the route tier, then the stored record's type (candidateService.js).
export function documentRemoveFor(permissions, documentType) {
    if (!permissions.has("candidate_documents.remove")) return "forbidden";
    if (documentType === VISA_DOCUMENT_TYPE && !permissions.has("visa.submit")) return "visa_forbidden";
    return "allowed";
}

// POST /candidates/:passportId/verification { kind }.
export const mayVerify = (permissions, kind) => (kind === "DOCUMENTS" ? permissions.has("candidates.verify_documents") : kind === "DETAILS" ? permissions.has("candidates.verify_details") : false);

// A review action that sends a police slip's submitted date (admin.js POLICE_DATE_ADMIN_ONLY).
export const mayEnterPoliceDate = (permissions) => permissions.has("review.police_date");

// GET /overview?view= (overviewService.js resolveOverviewView): { view, canChooseView } or { forbidden }.
export function overviewViewFor(permissions, requested = null) {
    if (permissions.has("overview.view_system")) return { view: "system", canChooseView: false };
    // Highest key wins: any view_full holder gets TEAM_LEAD's view (mine by default, full on request).
    if (permissions.has("overview.view_full")) return { view: requested === "full" ? "full" : "mine", canChooseView: true };
    if (permissions.has("overview.view_own")) return requested === "full" ? { forbidden: true } : { view: "mine", canChooseView: false };
    return { forbidden: true };
}

// "Allocated To" (candidateAllocationVisibility.js): null = holders of every role, a role list, or
// undefined = no field at all.
export function allocatedToRolesFor(permissions) {
    if (permissions.has("candidates.see_allocated_to_all")) return null;
    if (permissions.has("candidates.see_allocated_to_staff")) return ["ANALYST", "TEAM_LEAD"];
    if (permissions.has("candidates.see_allocated_to_analysts")) return ["ANALYST"];
    return undefined;
}

// candidateListFilters.js filterAccess.
export const filterAccessFor = (permissions) => ({
    allocation: permissions.has("candidates.filter_allocation"),
    jobRelations: permissions.has("candidates.filter_job_relations"),
});

// The candidate-page `permissions` flags (admin.js permissionsFor).
export const candidatePagePermissionsFor = (permissions) => ({
    verifyDocuments: permissions.has("candidates.verify_documents"),
    verifyDetails: permissions.has("candidates.verify_details"),
    visaSubmission: permissions.has("visa.submit"),
});

// candidateAccess.js: "all", "allocated" or "none" (unknown role: attributes null).
export const candidateScopeFor = (attributes) => attributes?.candidateScope ?? "none";
export const isScoped = (attributes) => candidateScopeFor(attributes) !== CANDIDATE_SCOPE.ALL;
