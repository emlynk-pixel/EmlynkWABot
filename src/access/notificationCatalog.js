// Phase 9 (access-notification-audit.md sections 3, 3a, 4.3, 4.4, 7.1, 7.4): the in-app notification types, defined in
// code, with the CODE BASELINE of who receives each one today. The baseline is exactly what the producers pass
// (src/services/notificationEvents.js, notificationScanService.js, AUDIENCE in notificationRecipients.js);
// test/notificationRecipients.test.js proves it for every type and every role.
//
// Two kinds of recipients:
//   ROLES     the event is sent to every ACTIVE user holding one of `baselineRoles` (exact match; E1 and E2 also
//             leave out the acting user). Controllable types may have their recipient roles changed by an Owner or
//             Admin (routes/accessManagement.js); the change is stored in notification_type_setting (one row per
//             configured type) and notification_recipient_rule (ROLE / INCLUDE rows).
//   PERSONAL  the event names its recipient (the allocated Analyst, the changed user, each user of a role for a
//             reminder about their own account). The recipient comes from the event, never from a rule: not
//             controllable in Phase 9. `baselineRoles` lists the only roles such a recipient may hold
//             (requireRoles); B2 has none (the changed user whatever their new role).
//
// Fixed (not controllable): every PERSONAL type, and F1 / F2, the Owner-only alerts (they cannot be redirected).
// Mandatory (3a): the type cannot be switched off and its baseline roles cannot be removed; roles may be added.
//
// The type codes are written out here (not imported from notificationEvents.js, which imports notificationService.js,
// which imports the recipient rules: a cycle); the test checks they equal NOTIFICATION_TYPE.

const OWNER = "OWNER";
const ADMIN = "ADMIN";
const TEAM_LEAD = "TEAM_LEAD";
const ANALYST = "ANALYST";
const REGISTRATION_DESK = "REGISTRATION_DESK";
const JOB_HANDLER = "JOB_HANDLER";

const ROLE_ORDER = [OWNER, ADMIN, TEAM_LEAD, ANALYST, REGISTRATION_DESK, JOB_HANDLER];
const rank = (role) => (ROLE_ORDER.includes(role) ? ROLE_ORDER.indexOf(role) : ROLE_ORDER.length);

// Role keys, unique, in the order of the six roles (requireRole.js ALL_ROLES), any other key after them by name.
export const sortRoles = (roles) => [...new Set(roles)].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));

export const RECIPIENT_KIND = Object.freeze({ ROLES: "ROLES", PERSONAL: "PERSONAL" });

// Today's audiences (notificationRecipients.js AUDIENCE, notificationScanService.js TEAM_LEADS).
const ADMIN_TEAM = [OWNER, ADMIN, TEAM_LEAD];
const TEAM_LEADS = [TEAM_LEAD];
const JOB_HANDLERS = [JOB_HANDLER];
const OWNERS = [OWNER];
const SHEET_SYNC_STAFF = [ADMIN, TEAM_LEAD];

const type = (code, typeCode, module, label, audience, { kind = RECIPIENT_KIND.ROLES, roles, controllable = kind === RECIPIENT_KIND.ROLES, mandatory = false }) => Object.freeze({
    code, typeCode, module, label, audience, kind, controllable, mandatory, baselineRoles: Object.freeze([...roles]),
});
const personal = (roles, mandatory = false) => ({ kind: RECIPIENT_KIND.PERSONAL, roles, controllable: false, mandatory });

export const NOTIFICATION_TYPES = Object.freeze([
    type("A1", "A1_NEW_CANDIDATES_ALLOCATED", "allocation", "New candidates allocated", "The Analyst who received them", personal([ANALYST], true)),
    type("A2", "A2_PENDING_FOLLOW_UPS", "follow_ups", "Pending follow-ups (daily)", "Each Analyst, about their own candidates", personal([ANALYST])),
    type("A3", "A3_PASSWORD_CHANGE_REMINDER", "account", "Password change reminder (3 months)", "Each Analyst", personal([ANALYST], true)),
    type("A4", "A4_CANDIDATE_FORM_SUBMITTED", "candidate_form", "Candidate form submitted", "The Analyst the candidate is allocated to", personal([ANALYST])),
    type("A5", "A5_JOB_ASSIGNED", "jobs", "Job assigned", "The Analyst the candidate is allocated to", personal([ANALYST], true)),
    type("B1", "B1_MONTHLY_REGISTRATION_SUMMARY", "candidates", "Monthly registration summary", "Each Registration Desk user", personal([REGISTRATION_DESK])),
    type("B2", "B2_ROLE_UPDATED", "users", "Role updated", "The user whose role changed (Registration Desk involved)", personal([], true)),
    type("C1", "C1_NEW_JOB_ADDED", "jobs", "New job added", "Recipient roles", { roles: JOB_HANDLERS }),
    type("C2", "C2_MISSING_COUNTRY_INFORMATION", "master_data", "Missing country information", "Recipient roles", { roles: JOB_HANDLERS }),
    type("C3", "C3_PASSWORD_CHANGE_REMINDER", "account", "Password change reminder (2 months)", "Each Job Handler", personal([JOB_HANDLER], true)),
    type("D1", "D1_UNALLOCATED_CANDIDATES", "allocation", "Unallocated candidates (daily)", "Recipient roles", { roles: TEAM_LEADS }),
    type("D2", "D2_DAILY_REPORT_UPDATED", "reports", "Daily report updated", "Recipient roles", { roles: TEAM_LEADS }),
    type("D3", "D3_NEW_VACANCIES_AVAILABLE", "jobs", "New vacancies available", "Recipient roles", { roles: TEAM_LEADS }),
    type("D4", "D4_PASSWORD_CHANGE_REMINDER", "account", "Password change reminder (30 days)", "Each Team Lead", personal([TEAM_LEAD], true)),
    type("E1", "E1_CANDIDATE_CANCELLED", "candidates", "Candidate cancelled", "Recipient roles, except the user who cancelled", { roles: ADMIN_TEAM }),
    type("E2", "E2_CANDIDATE_NEED_ATTENTION", "follow_ups", "Candidate moved to Need Attention", "Recipient roles, except the user who flagged it", { roles: ADMIN_TEAM }),
    type("E3", "E3_NEW_CANDIDATES_ADDED", "candidates", "New candidates added (daily)", "Recipient roles", { roles: ADMIN_TEAM }),
    type("E4", "E4_MISSING_DOCUMENTS_OR_INFORMATION", "candidates", "Missing documents or information", "Recipient roles", { roles: ADMIN_TEAM }),
    type("E5", "E5_NEED_ATTENTION_FOLLOW_UPS_PENDING", "follow_ups", "Need Attention follow-ups pending", "Recipient roles", { roles: ADMIN_TEAM }),
    type("E6", "E6_JOBS_STUCK_IN_PROCESSING", "jobs", "Jobs stuck in processing", "Recipient roles", { roles: ADMIN_TEAM }),
    type("E7", "E7_DOCUMENTS_AWAITING_REVIEW", "review", "Documents awaiting review", "Recipient roles", { roles: ADMIN_TEAM }),
    type("E8", "E8_STAFF_INACTIVITY", "users", "Staff inactivity", "Recipient roles", { roles: ADMIN_TEAM }),
    type("E9", "E9_GOOGLE_SHEET_SYNC_FAILED", "sheet_sync", "Google Sheet sync failed", "Recipient roles", { roles: SHEET_SYNC_STAFF, mandatory: true }),
    type("E10", "E10_CANDIDATE_FORM_LINK_FAILED", "candidate_form", "Candidate form link failed", "Recipient roles", { roles: ADMIN_TEAM }),
    type("F1", "F1_GOOGLE_SHEET_SYNC_ERROR", "sheet_sync", "Google Sheet sync error (Owner alert)", "Owners only", { roles: OWNERS, controllable: false, mandatory: true }),
    type("F2", "F2_SYSTEM_ALERT", "system", "System alert (Owner alert)", "Owners only", { roles: OWNERS, controllable: false, mandatory: true }),
]);

export const NOTIFICATION_TYPE_CODES = Object.freeze(NOTIFICATION_TYPES.map((entry) => entry.typeCode));
const BY_TYPE_CODE = new Map(NOTIFICATION_TYPES.map((entry) => [entry.typeCode, entry]));

// The catalog entry of a stored type code (notification.type / notification_type_setting.type_code), or null.
export const notificationTypeOf = (typeCode) => (typeof typeCode === "string" && BY_TYPE_CODE.get(typeCode)) || null;

// The types whose recipient roles come from the rules (controllable ROLES types).
export const isRuleDrivenType = (typeCode) => notificationTypeOf(typeCode)?.controllable === true;
