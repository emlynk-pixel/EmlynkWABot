// Route tier -> permission map (access-notification-audit.md section 4.2 step 2). Keyed by
// "METHOD /full/path" exactly as Express registers it. A value lists requirements that must ALL be
// met; an array inside it is "any of these keys". The parity test (test/permissionParity.test.js)
// builds the route x role matrix from the Express routers and fails on any route missing here, any
// entry with no route, and any role whose result differs from today's requireRole result.
//
// The rules decided inside a handler or a service (registration view, details stage only, RD document
// types, visa type, verification kind, police date, Overview view, Allocated To, filters, suffix scope)
// are in permissionRules.js. Data only. The permission gate (src/access/permissionEnforcement.js) uses
// it: in shadow mode to compare decisions, and in an enforced group to decide (requireRole then yields
// to the gate; user and access management also keep requireFixedRole, which never yields).

const A = "/api/admin";
const SHEET_SYNC = ["sheet_sync.manage"];
const IMPORT = ["sheet_sync.manage", "candidate_import.manage"];
const ACCESS_MANAGE = ["access.manage"];

const OVERVIEW_ANY = ["overview.view_system", "overview.view_full", "overview.view_own"];
const VIEW_ANY = ["candidates.view", "candidates.view_registration"];
const STAGE_ANY = ["candidates.stage_all", "candidates.stage_details"];
const UPLOAD_ANY = ["candidate_documents.upload", "candidate_documents.upload_registration"];
const VERIFY_ANY = ["candidates.verify_documents", "candidates.verify_details"];

export const ADMIN_ROUTE_PERMISSIONS = Object.freeze({
    [`GET ${A}/notifications`]: ["notifications.view_own"],
    [`GET ${A}/notifications/unread-count`]: ["notifications.view_own"],
    [`POST ${A}/notifications/:id/read`]: ["notifications.view_own"],

    [`GET ${A}/overview`]: [OVERVIEW_ANY],

    [`GET ${A}/documents/missing`]: ["documents.view"],
    [`GET ${A}/documents`]: ["documents.view"],
    [`GET ${A}/clients`]: ["legacy_clients.view"],
    [`GET ${A}/clients/:passportId`]: ["legacy_clients.view"],

    [`GET ${A}/reports/daily`]: ["reports.daily"],
    [`GET ${A}/reports/daily/summary`]: ["reports.daily"],
    [`GET ${A}/reports/daily/incomplete`]: ["reports.daily"],
    [`GET ${A}/reports/daily/roles`]: ["reports.daily_roles"],

    [`GET ${A}/review`]: ["review.view"],
    [`GET ${A}/police`]: ["review.view"],
    [`GET ${A}/review/:reviewId`]: ["review.view"],
    [`GET ${A}/review/:reviewId/file`]: ["review.view"],
    [`POST ${A}/review/:reviewId/approve`]: ["review.act"],
    [`POST ${A}/review/:reviewId/keep-pending`]: ["review.act"],
    [`POST ${A}/review/:reviewId/remove`]: ["review.act"],
    [`POST ${A}/review/:reviewId/retry`]: ["review.act"],
    [`POST ${A}/review/:reviewId/replace-verified`]: ["review.act"],
    [`POST ${A}/review/:reviewId/keep-as-version`]: ["review.act"],
    [`POST ${A}/review/:reviewId/document-type`]: ["review.act"],
    [`POST ${A}/review/:reviewId/assign-client`]: ["review.act"],
    [`DELETE ${A}/temporary-documents/:temporaryId`]: ["temp_documents.delete"],
    [`POST ${A}/documents/:documentId/police-date`]: ["review.police_date"],

    [`GET ${A}/candidates`]: ["candidates.list"],
    [`GET ${A}/candidate-filter-options`]: ["candidates.list"],
    [`GET ${A}/candidate-suggestions`]: ["candidates.list"],
    [`POST ${A}/candidates`]: ["candidates.register"],
    [`GET ${A}/candidates/:passportId`]: [VIEW_ANY],
    [`PUT ${A}/candidates/:passportId`]: ["candidates.edit_details"],
    [`PUT ${A}/candidates/:passportId/stages/:stage`]: [STAGE_ANY],
    [`POST ${A}/candidates/:passportId/verification`]: [VERIFY_ANY],
    [`POST ${A}/candidates/:passportId/final-status`]: ["candidates.final_status"],
    [`POST ${A}/candidates/:passportId/documents/upload-target`]: [UPLOAD_ANY],
    [`POST ${A}/candidates/:passportId/documents/finalize`]: [UPLOAD_ANY],
    [`POST ${A}/candidates/:passportId/documents/:documentId/remove`]: ["candidate_documents.remove"],

    [`GET ${A}/candidates/:passportId/visa-submission/manifest`]: ["visa.submit"],
    [`GET ${A}/candidates/:passportId/visa-submission/files/:documentId`]: ["visa.submit"],
    [`POST ${A}/candidates/:passportId/visa-submission/unsigned/upload-target`]: ["visa.submit"],
    [`POST ${A}/candidates/:passportId/visa-submission/unsigned/finalize`]: ["visa.submit"],
    [`POST ${A}/candidates/:passportId/visa-submission/merged-download`]: ["visa.submit"],
    [`GET ${A}/visa-submission/extraction/jobs`]: ["visa.extract"],
    [`GET ${A}/visa-submission/extraction/jobs/:jobId`]: ["visa.extract"],
    [`POST ${A}/visa-submission/extraction/jobs/:jobId/extract`]: ["visa.extract"],
    [`GET ${A}/visa-submission/storage`]: ["visa.extract"],
    [`GET ${A}/visa-submission/storage/file`]: ["visa.extract"],
    [`GET ${A}/visa-submission/storage/zip`]: ["visa.extract"],

    [`GET ${A}/candidates/:passportId/call-logs`]: ["call_logs.view"],
    [`POST ${A}/candidates/:passportId/call-logs`]: ["call_logs.create"],
    [`POST ${A}/candidates/:passportId/call-logs/:callLogId/follow-up`]: ["call_logs.create"],
    [`GET ${A}/follow-ups`]: ["need_attention.view"],
    [`POST ${A}/follow-ups/:followUpId/complete`]: ["need_attention.complete"],
    [`DELETE ${A}/follow-ups/:followUpId`]: ["need_attention.delete"],
    [`GET ${A}/candidates/:passportId/additional-details`]: ["additional_details.view"],
    [`PUT ${A}/candidates/:passportId/additional-details`]: ["additional_details.edit"],
    [`GET ${A}/candidates/:passportId/form-submission`]: ["form_submission.view"],
    [`POST ${A}/candidates/:passportId/form-submission/confirm-field`]: ["form_submission.review"],
    [`POST ${A}/candidates/:passportId/form-submission/reject-field`]: ["form_submission.review"],
    [`POST ${A}/candidates/:passportId/form-submission/confirm-all`]: ["form_submission.review"],
    [`POST ${A}/candidates/:passportId/form-submission/reject-all`]: ["form_submission.review"],
    [`GET ${A}/candidates/:passportId/form-share`]: ["form_share.manage"],
    [`POST ${A}/candidates/:passportId/form-share`]: ["form_share.manage"],
    [`POST ${A}/candidates/:passportId/form-share/revoke`]: ["form_share.manage"],

    [`GET ${A}/work-allocation/candidates`]: ["work_allocation.manage"],
    [`GET ${A}/work-allocation/analysts`]: ["work_allocation.manage"],
    [`POST ${A}/work-allocation/assign`]: ["work_allocation.manage"],
    [`POST ${A}/work-allocation/auto-allocate`]: ["work_allocation.manage"],
    [`POST ${A}/work-allocation/allocate`]: ["work_allocation.manage"],
    [`POST ${A}/work-allocation/unassign`]: ["work_allocation.manage"],

    [`GET ${A}/job-options`]: ["jobs.manage"],
    [`GET ${A}/job-candidate-options`]: ["jobs.manage"],
    [`GET ${A}/job-type-choices`]: ["jobs.job_type_choices"],
    [`GET ${A}/job-types`]: ["job_types.manage"],
    [`PATCH ${A}/job-types/:id`]: ["job_types.manage"],
    [`POST ${A}/job-types`]: ["job_types.manage"],
    [`GET ${A}/jobs`]: ["jobs.view"],
    [`POST ${A}/jobs`]: ["jobs.manage"],
    [`GET ${A}/jobs/:jobId`]: ["jobs.view"],
    [`PUT ${A}/jobs/:jobId`]: ["jobs.manage"],
    [`POST ${A}/jobs/:jobId/candidates`]: ["jobs.manage"],
    [`DELETE ${A}/jobs/:jobId/candidates/:passportId`]: ["jobs.manage"],
    [`GET ${A}/jobs/:jobId/form-share`]: ["jobs.group_form_share"],
    [`POST ${A}/jobs/:jobId/form-share`]: ["jobs.group_form_share"],
    [`POST ${A}/jobs/:jobId/form-share/revoke`]: ["jobs.group_form_share"],
    [`PATCH ${A}/jobs/:jobId/import-suffix`]: ["jobs.edit_import_suffix"],
    [`POST ${A}/jobs/:jobId/complete`]: ["jobs.manage"],
    [`POST ${A}/jobs/:jobId/cancel`]: ["jobs.manage"],

    [`GET ${A}/agents`]: ["agents.manage"],
    [`GET ${A}/agent-options`]: ["agents.manage"],
    [`POST ${A}/agents`]: ["agents.manage"],
    [`GET ${A}/agents/:agentId`]: ["agents.manage"],
    [`PATCH ${A}/agents/:agentId`]: ["agents.manage"],
    [`PATCH ${A}/agents/:agentId/status`]: ["agents.manage"],
    [`GET ${A}/client-management`]: ["clients.manage"],
    [`GET ${A}/client-options`]: ["clients.manage"],
    [`POST ${A}/client-management`]: ["clients.manage"],
    [`GET ${A}/client-management/:clientId`]: ["clients.manage"],
    [`PATCH ${A}/client-management/:clientId`]: ["clients.manage"],
    [`PATCH ${A}/client-management/:clientId/agent`]: ["clients.manage"],
    [`PATCH ${A}/client-management/:clientId/status`]: ["clients.manage"],

    [`GET ${A}/audit-logs`]: ["audit_logs.view"],
    [`POST ${A}/audit-logs/export`]: ["audit_logs.export"],

    [`POST ${A}/users/invite`]: ["users.manage"],
    [`GET ${A}/users`]: ["users.manage"],
    [`PUT ${A}/users/:userId/role`]: ["users.manage"],
    [`PUT ${A}/users/:userId/name`]: ["users.manage"],
    [`POST ${A}/users/:userId/deactivate`]: ["users.manage"],

    [`GET ${A}/settings/sheet-sync/status`]: SHEET_SYNC,
    [`POST ${A}/settings/sheet-sync/test`]: SHEET_SYNC,
    [`POST ${A}/settings/sheet-sync/run`]: SHEET_SYNC,
    [`PUT ${A}/settings/sheet-sync/destination`]: SHEET_SYNC,
    [`GET ${A}/settings/sheet-sync/runs/:runId`]: SHEET_SYNC,
    [`GET ${A}/settings/sheet-sync/import/source-columns`]: IMPORT,
    [`POST ${A}/settings/sheet-sync/import/preview`]: IMPORT,
    [`GET ${A}/settings/sheet-sync/import/active`]: IMPORT,
    [`GET ${A}/settings/sheet-sync/import/recovery`]: IMPORT,
    [`POST ${A}/settings/sheet-sync/import/:importId/heartbeat`]: IMPORT,
    [`POST ${A}/settings/sheet-sync/import/:importId/abort`]: IMPORT,
    [`POST ${A}/settings/sheet-sync/import/:importId/chunks/:index`]: IMPORT,
    [`PUT ${A}/settings/sheet-sync/import/:importId/job-groups`]: IMPORT,
    [`POST ${A}/settings/sheet-sync/import/:importId/finish`]: IMPORT,
    [`GET ${A}/settings/sheet-sync/import/:importId/rollback/preview`]: IMPORT,
    [`GET ${A}/settings/sheet-sync/import/:importId/rollback`]: IMPORT,
    [`POST ${A}/settings/sheet-sync/import/:importId/rollback`]: IMPORT,
    [`GET ${A}/settings/sheet-sync/import/:importId`]: IMPORT,

    [`GET ${A}/settings/form-branding`]: ["form_branding.manage"],
    [`PUT ${A}/settings/form-branding`]: ["form_branding.manage"],

    // Phase 6b: access management (routes/accessManagement.js), in the settings group.
    [`GET ${A}/settings/access`]: ACCESS_MANAGE,
    [`GET ${A}/settings/access/users/:userId`]: ACCESS_MANAGE,
    [`PATCH ${A}/settings/access/roles/:roleKey/permissions`]: ACCESS_MANAGE,
    [`PATCH ${A}/settings/access/users/:userId/overrides`]: ACCESS_MANAGE,
    [`POST ${A}/settings/access/users/:userId/overrides/reset`]: ACCESS_MANAGE,
    // Phase 9: notification recipients (same router and group).
    [`GET ${A}/settings/access/notifications`]: ACCESS_MANAGE,
    [`PATCH ${A}/settings/access/notifications/:typeKey/recipients`]: ACCESS_MANAGE,
    // Phase 8: custom roles (same router and group).
    [`POST ${A}/settings/access/roles`]: ACCESS_MANAGE,
    [`PATCH ${A}/settings/access/roles/:roleKey`]: ACCESS_MANAGE,
    [`DELETE ${A}/settings/access/roles/:roleKey`]: ACCESS_MANAGE,
    [`POST ${A}/settings/access/roles/:roleKey/delete`]: ACCESS_MANAGE,
});

// /auth routes. ACTIVE_USER: any ACTIVE user of a supported role (requireActiveUser), no permission.
// IDENTITY_ONLY: a Supabase identity only (the invitation flow), no application role at all.
export const ROUTE_ACCESS = Object.freeze({ ACTIVE_USER: "ACTIVE_USER", IDENTITY_ONLY: "IDENTITY_ONLY" });
export const AUTH_ROUTE_ACCESS = Object.freeze({
    "GET /auth/me": ROUTE_ACCESS.ACTIVE_USER,
    "PUT /auth/me/name": ROUTE_ACCESS.ACTIVE_USER,
    "GET /auth/invitation": ROUTE_ACCESS.IDENTITY_ONLY,
    "POST /auth/complete-invite": ROUTE_ACCESS.IDENTITY_ONLY,
});

// Whether `permissions` (a Set) meets a route's requirements.
export const meetsRequirements = (permissions, requirements) => requirements.every((requirement) => (Array.isArray(requirement) ? requirement.some((key) => permissions.has(key)) : permissions.has(requirement)));
