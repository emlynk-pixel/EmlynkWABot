// Permission catalog (access-notification-audit.md sections 2a, 4.1, 4.4, 4.5).
//
// Data only. Used by the running application through src/access/permissionResolver.js, which the
// permission gate (src/access/permissionEnforcement.js: shadow, or enforce per route group) and
// src/routes/auth.js (/auth/me `permissions`) use. In an enforced group the gate decides by these
// keys and requireRole (middleware/requireRole.js) yields to it; elsewhere the role checks stay the
// enforcement. User and access management keep a fixed role check (requireFixedRole) in every mode.
// The parity tests (test/permissionParity*.test.js) prove that the baseline in permissionBaseline.js
// gives every built-in role exactly what the role checks give it.
//
// Keys are `module.action`. `grantable: false` keys are held only by the system roles that the
// baseline names and can never be granted, assigned or covered.

const entry = (module, label, { grantable = true } = {}) => Object.freeze({ module, label, grantable });

export const PERMISSIONS = Object.freeze({
    "access.manage": entry("access", "Manage roles, permissions and notifications", { grantable: false }),
    // The user-management hierarchy (OWNER vs ADMIN, no self-change, OWNER locked) stays fixed in code
    // (requireRole.js ASSIGNABLE_ROLES, userAccountService.js); this key only stands for the route tier.
    "users.manage": entry("users", "Manage user accounts (fixed hierarchy)", { grantable: false }),

    "notifications.view_own": entry("notifications", "Own in-app notifications: list, unread count, mark read"),

    "overview.view_system": entry("overview", "Overview: whole system"),
    "overview.view_full": entry("overview", "Overview: every allocated candidate (with the view picker)"),
    "overview.view_own": entry("overview", "Overview: own allocated candidates"),

    "documents.view": entry("documents", "Documents and missing documents"),
    "legacy_clients.view": entry("legacy_clients", "Legacy clients list and detail"),
    "reports.daily": entry("reports", "Daily report, summary and incomplete candidates"),
    "reports.daily_roles": entry("reports", "Daily report summary by roles"),
    "review.view": entry("review", "Review queue, review item, file and Police Workflow"),
    "review.act": entry("review", "Review actions and corrections"),
    "review.police_date": entry("review", "Enter or correct a police slip's submitted date"),
    "temp_documents.delete": entry("temp_documents", "Delete a temporary document"),

    "candidates.list": entry("candidates", "Candidates list, filter options and suggestions"),
    "candidates.filter_allocation": entry("candidates", "Filter candidates by allocation"),
    "candidates.filter_job_relations": entry("candidates", "Filter candidates by job client or agent"),
    "candidates.register": entry("candidates", "Register a candidate"),
    "candidates.view": entry("candidates", "Candidate page (full view)"),
    "candidates.view_registration": entry("candidates", "Candidate page (registration view only)"),
    "candidates.edit_details": entry("candidates", "Edit candidate details"),
    "candidates.stage_all": entry("candidates", "Update every stage"),
    "candidates.stage_details": entry("candidates", "Update the Candidate Details stage only"),
    "candidates.verify_documents": entry("candidates", "Verify documents"),
    "candidates.verify_details": entry("candidates", "Verify details"),
    "candidates.final_status": entry("candidates", "Set the final status"),
    "candidates.see_allocated_to_all": entry("candidates", "See Allocated To: holders of every role"),
    "candidates.see_allocated_to_staff": entry("candidates", "See Allocated To: Analysts and Team Leads"),
    "candidates.see_allocated_to_analysts": entry("candidates", "See Allocated To: Analysts"),

    "candidate_documents.upload": entry("candidate_documents", "Upload documents (every type except visa)"),
    "candidate_documents.upload_registration": entry("candidate_documents", "Upload registration documents only (passport, NIC, skill video)"),
    "candidate_documents.remove": entry("candidate_documents", "Remove a document"),

    "visa.submit": entry("visa", "Visa submission and the VISA_SUBMISSION document"),
    "visa.extract": entry("visa", "Visa submission extraction and storage"),

    "call_logs.view": entry("call_logs", "Read call logs"),
    "call_logs.create": entry("call_logs", "Add a call log, flag a follow-up"),
    "need_attention.view": entry("need_attention", "Need Attention list"),
    "need_attention.complete": entry("need_attention", "Complete a follow-up"),
    "need_attention.delete": entry("need_attention", "Delete a follow-up"),
    "additional_details.view": entry("additional_details", "Read additional details"),
    "additional_details.edit": entry("additional_details", "Edit additional details"),
    "form_submission.view": entry("form_submission", "Read the Candidate Form submission"),
    "form_submission.review": entry("form_submission", "Confirm or reject submitted fields"),
    "form_share.manage": entry("form_share", "Candidate Form link: status, create, revoke"),

    "work_allocation.manage": entry("work_allocation", "Work Allocation"),

    "jobs.view": entry("jobs", "Jobs list and detail"),
    "jobs.manage": entry("jobs", "Job options, create, edit, members, complete, cancel"),
    "jobs.job_type_choices": entry("jobs", "Job type choices"),
    "jobs.group_form_share": entry("jobs", "Job-group Candidate Form link"),
    "jobs.edit_import_suffix": entry("jobs", "Edit an imported job's last two digits"),
    "job_types.manage": entry("job_types", "Settings: Job Types"),
    "agents.manage": entry("agents", "Agents"),
    "clients.manage": entry("clients", "Client Management"),

    "audit_logs.view": entry("audit_logs", "Audit logs"),
    "audit_logs.export": entry("audit_logs", "Export audit logs"),
    "sheet_sync.manage": entry("sheet_sync", "Settings: Google Sheet Sync"),
    "candidate_import.manage": entry("candidate_import", "Bulk candidate import (rollback: importer or OWNER)"),
    "form_branding.manage": entry("form_branding", "Settings: Candidate Form branding"),
});

export const PERMISSION_KEYS = Object.freeze(Object.keys(PERMISSIONS));

export const isPermissionKey = (key) => Object.hasOwn(PERMISSIONS, key);

// Role attributes (section 4.4): not permissions, never changed by an override.
export const CANDIDATE_SCOPE = Object.freeze({ ALL: "all", ALLOCATED: "allocated" });

// Section 4.5. Used ONLY by the grant ceiling, never to compute effective access.
export const COVERAGE = Object.freeze({
    "candidates.view": Object.freeze(["candidates.view_registration"]),
    "candidates.stage_all": Object.freeze(["candidates.stage_details"]),
    "candidate_documents.upload": Object.freeze(["candidate_documents.upload_registration"]),
    "candidates.see_allocated_to_all": Object.freeze(["candidates.see_allocated_to_staff", "candidates.see_allocated_to_analysts"]),
    "candidates.see_allocated_to_staff": Object.freeze(["candidates.see_allocated_to_analysts"]),
    "overview.view_system": Object.freeze(["overview.view_full", "overview.view_own"]),
    "overview.view_full": Object.freeze(["overview.view_own"]),
});

// Every key `key` covers, itself included (transitive). A non-grantable key covers only itself and is
// never covered by another key.
export function coveredKeys(key) {
    const result = new Set();
    const visit = (current) => {
        if (result.has(current)) return;
        result.add(current);
        for (const narrower of COVERAGE[current] ?? []) {
            if (PERMISSIONS[narrower]?.grantable) visit(narrower);
        }
    };
    visit(key);
    return result;
}

// Whether a holder of `heldKeys` covers `key` (holds it, or holds a key that covers it).
export function covers(heldKeys, key) {
    for (const held of heldKeys) {
        if (coveredKeys(held).has(key)) return true;
    }
    return false;
}

// The grant ceiling for one key (section 4.1): a catalog key that is grantable and covered by what the
// actor holds. Who may edit whom (OWNER / ADMIN / self) is a separate rule, not decided here.
export const canGrant = (heldKeys, key) => isPermissionKey(key) && PERMISSIONS[key].grantable && covers(heldKeys, key);
