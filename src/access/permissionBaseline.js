// The code baseline (access-notification-audit.md sections 4.1, 4.4, 7.4): today's six roles as
// permissions and role attributes, exactly as the code behaves now, including the known
// inconsistencies of section 10 (reproduced, not fixed):
//   #1 REGISTRATION_DESK has no Need Attention access (comments say read only).
//   #2 TEAM_LEAD cannot edit an imported job's suffix (importJobGroups.js SUFFIX_EDITOR_ROLES).
//   #3 TEAM_LEAD and JOB_HANDLER may add a candidate to a job through the API (jobs.manage).
//
// Data only. In the running application only src/createApp.js (shadow mode) and src/routes/auth.js
// (/auth/me `permissions`) use src/access, through the resolver; nothing enforces permissions yet.

import { CANDIDATE_SCOPE, PERMISSION_KEYS } from "./permissionCatalog.js";

export const BASELINE_ROLES = Object.freeze(["OWNER", "ADMIN", "TEAM_LEAD", "ANALYST", "REGISTRATION_DESK", "JOB_HANDLER"]);

// Section 4.4: the narrower keys (view_registration, stage_details, upload_registration,
// see_allocated_to_staff/analysts, overview.view_full/view_own) are NOT held by ADMIN; it holds the
// broader key, which wins. OWNER holds every key (section 4.1) and is not listed.
const ADMIN = Object.freeze([
    "access.manage",
    "users.manage",
    "notifications.view_own",
    "overview.view_system",
    "documents.view",
    "legacy_clients.view",
    "reports.daily",
    "reports.daily_roles",
    "review.view",
    "review.act",
    "review.police_date",
    "temp_documents.delete",
    "candidates.list",
    "candidates.filter_allocation",
    "candidates.filter_job_relations",
    "candidates.register",
    "candidates.view",
    "candidates.edit_details",
    "candidates.stage_all",
    "candidates.verify_documents",
    "candidates.verify_details",
    "candidates.final_status",
    "candidates.see_allocated_to_all",
    "candidate_documents.upload",
    "candidate_documents.remove",
    "visa.submit",
    "visa.extract",
    "call_logs.view",
    "call_logs.create",
    "need_attention.view",
    "need_attention.complete",
    "need_attention.delete",
    "additional_details.view",
    "additional_details.edit",
    "form_submission.view",
    "form_submission.review",
    "form_share.manage",
    "work_allocation.manage",
    "jobs.view",
    "jobs.manage",
    "jobs.job_type_choices",
    "jobs.group_form_share",
    "jobs.edit_import_suffix",
    "job_types.manage",
    "agents.manage",
    "clients.manage",
    "audit_logs.view",
    "audit_logs.export",
    "sheet_sync.manage",
    "candidate_import.manage",
    "form_branding.manage",
]);

const TEAM_LEAD = Object.freeze([
    "notifications.view_own",
    "overview.view_full",
    "overview.view_own",
    "reports.daily",
    "candidates.list",
    "candidates.filter_allocation",
    "candidates.filter_job_relations",
    "candidates.register",
    "candidates.view",
    "candidates.edit_details",
    "candidates.stage_all",
    "candidates.verify_documents",
    "candidates.see_allocated_to_staff",
    "candidate_documents.upload",
    "candidate_documents.remove",
    "visa.submit",
    "visa.extract",
    "call_logs.view",
    "call_logs.create",
    "need_attention.view",
    "need_attention.complete",
    "additional_details.view",
    "additional_details.edit",
    "form_submission.view",
    "form_submission.review",
    "form_share.manage",
    "work_allocation.manage",
    "jobs.view",
    "jobs.manage",
    "jobs.job_type_choices",
    "agents.manage",
    "clients.manage",
]);

const ANALYST = Object.freeze([
    "notifications.view_own",
    "overview.view_own",
    "candidates.list",
    "candidates.view",
    "candidates.edit_details",
    "candidates.stage_all",
    "candidates.verify_documents",
    "candidates.see_allocated_to_analysts",
    "candidate_documents.upload",
    "candidate_documents.remove",
    "call_logs.view",
    "call_logs.create",
    "need_attention.view",
    "need_attention.complete",
    "additional_details.view",
    "additional_details.edit",
    "form_submission.view",
    "form_submission.review",
    "form_share.manage",
    "jobs.job_type_choices",
    "jobs.edit_import_suffix",
]);

const REGISTRATION_DESK = Object.freeze([
    "notifications.view_own",
    "candidates.register",
    "candidates.view_registration",
    "candidates.edit_details",
    "candidates.stage_details",
    "candidate_documents.upload_registration",
    "jobs.job_type_choices",
]);

const JOB_HANDLER = Object.freeze([
    "notifications.view_own",
    "candidates.list",
    "candidates.filter_job_relations",
    "candidates.view",
    "call_logs.view",
    "additional_details.view",
    "form_submission.view",
    "jobs.view",
    "jobs.manage",
    "jobs.job_type_choices",
    "jobs.edit_import_suffix",
    "agents.manage",
    "clients.manage",
]);

export const BASELINE_ROLE_PERMISSIONS = Object.freeze({
    OWNER: PERMISSION_KEYS,
    ADMIN,
    TEAM_LEAD,
    ANALYST,
    REGISTRATION_DESK,
    JOB_HANDLER,
});

// candidate_scope: candidateAccess.js. allocation_target: workAllocationService.js allocationTargetRoles
// and the Officers filter (candidateListFilters.js).
export const BASELINE_ROLE_ATTRIBUTES = Object.freeze({
    OWNER: Object.freeze({ candidateScope: CANDIDATE_SCOPE.ALL, allocationTarget: false }),
    ADMIN: Object.freeze({ candidateScope: CANDIDATE_SCOPE.ALL, allocationTarget: false }),
    TEAM_LEAD: Object.freeze({ candidateScope: CANDIDATE_SCOPE.ALL, allocationTarget: true }),
    ANALYST: Object.freeze({ candidateScope: CANDIDATE_SCOPE.ALLOCATED, allocationTarget: true }),
    REGISTRATION_DESK: Object.freeze({ candidateScope: CANDIDATE_SCOPE.ALL, allocationTarget: false }),
    JOB_HANDLER: Object.freeze({ candidateScope: CANDIDATE_SCOPE.ALL, allocationTarget: false }),
});

// Rules that stay fixed in code (section 4.4), recorded so the tests can hold the code to them:
// - A role change unallocates only when the NEW role is one of these (workAllocationService.js
//   UNALLOCATING_ROLES). ADMIN and OWNER have no allocation_target but do NOT unallocate.
export const BASELINE_UNALLOCATING_ROLES = Object.freeze(["REGISTRATION_DESK", "JOB_HANDLER"]);
// - Import rollback: the administrator who ran the import, or an OWNER (candidateImportRollback.js).
export const IMPORT_ROLLBACK_OVERRIDE_ROLE = "OWNER";

// The baseline permission set of `role`; empty for a retired or unknown role (fails closed).
export function baselinePermissions(role) {
    return new Set(Object.hasOwn(BASELINE_ROLE_PERMISSIONS, role) ? BASELINE_ROLE_PERMISSIONS[role] : []);
}

// The baseline attributes of `role`; null for a retired or unknown role (no candidates).
export const baselineAttributes = (role) => (Object.hasOwn(BASELINE_ROLE_ATTRIBUTES, role) ? BASELINE_ROLE_ATTRIBUTES[role] : null);
