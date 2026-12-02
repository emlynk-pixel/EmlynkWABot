// The application roles and what the admin app shows each one. These
// mirror the backend tiers (src/routes/admin.js); the backend stays the
// authoritative check, this only hides what a role can't use.
export const ROLES = {
    // The system owner (one, set in the database only): every ADMIN permission, plus managing Admin accounts.
    OWNER: "OWNER",
    ADMIN: "ADMIN",
    // The Overview (their own view or the full one) and exactly seven areas (not every ADMIN permission):
    // Candidates (all of them), Need Attention, Work Allocation, Jobs, Agents, Clients and the standard
    // Daily Report. No ADMIN-only action within them.
    TEAM_LEAD: "TEAM_LEAD",
    // The Overview (their allocated candidates), Candidates (allocated only) and Need Attention.
    ANALYST: "ANALYST",
    // The candidate registration workflow (Add Candidate) only.
    REGISTRATION_DESK: "REGISTRATION_DESK",
    // Manages Jobs, Agents and Clients; reads Candidates (changes no candidate record).
    JOB_HANDLER: "JOB_HANDLER",
} as const;

export type Role = (typeof ROLES)[keyof typeof ROLES];

export const ALL_ROLES: readonly Role[] = [ROLES.OWNER, ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.ANALYST, ROLES.REGISTRATION_DESK, ROLES.JOB_HANDLER];

export const ROLE_LABELS: Record<Role, string> = {
    OWNER: "Owner",
    ADMIN: "Admin",
    TEAM_LEAD: "Team Lead",
    ANALYST: "Analyst",
    REGISTRATION_DESK: "Registration Desk",
    JOB_HANDLER: "Job Handler",
};

// Roles no longer supported (src/middleware/requireRole.js RETIRED_ROLES). Never offered in a role
// list; named only so history (audit entries) and an account not converted yet read clearly.
const RETIRED_ROLE_LABELS: Record<string, string> = {
    MANAGER: "Manager (retired)",
};

// The label for any stored role value: a supported role, a retired one, or the raw value.
export const roleLabel = (role: string): string => ROLE_LABELS[role as Role] ?? RETIRED_ROLE_LABELS[role] ?? role;
// A retired role (MANAGER): denied everything in the app, permissions or not.
const isRetiredRole = (role: string | null | undefined): boolean => typeof role === "string" && Object.prototype.hasOwnProperty.call(RETIRED_ROLE_LABELS, role);

// Documents, Missing Documents, Review Queue, Police Workflow and the Clients pages
// (src/routes/admin.js DASHBOARD_READERS): ADMIN.
export const DASHBOARD_ROLES: readonly Role[] = [ROLES.ADMIN];
// The Overview tab ("/", GET /api/admin/overview): ADMIN (the whole system), TEAM_LEAD (their own
// candidates, or the full view) and ANALYST (the candidates allocated to them). Not
// REGISTRATION_DESK or JOB_HANDLER.
// Any one of the three Overview keys (ADMIN holds the system one, TEAM_LEAD the full one, ANALYST their own).
export const OVERVIEW_KEYS: readonly string[] = ["overview.view_system", "overview.view_full", "overview.view_own"];
// Agents and Client Management carry the same role list; the same roles hold each of their keys.
export const MASTER_DATA_KEYS: readonly string[] = ["agents.manage", "clients.manage"];
export const OVERVIEW_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.ANALYST];
// The Daily Report (src/routes/admin.js REPORT_READERS): ADMIN and TEAM_LEAD.
export const REPORT_VIEW_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD];
export const REVIEW_ROLES: readonly Role[] = [ROLES.ADMIN];
// The Candidates area with its changes (details, stages, documents, call logs; src/routes/admin.js
// CANDIDATE_STAFF). Not REGISTRATION_DESK (registration only) and not JOB_HANDLER (read only).
export const CANDIDATE_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.ANALYST];
// Opening the Candidates list and a candidate's page (CANDIDATE_READERS): JOB_HANDLER read only.
export const CANDIDATE_VIEW_ROLES: readonly Role[] = [...CANDIDATE_ROLES, ROLES.JOB_HANDLER];
export const CANDIDATE_LIST_ROLES: readonly Role[] = CANDIDATE_VIEW_ROLES;
// Need Attention: seeing it, and flagging and completing (the Candidates area roles; not
// REGISTRATION_DESK, whose only page is Add Candidate).
export const FOLLOW_UP_VIEW_ROLES: readonly Role[] = CANDIDATE_ROLES;
export const FOLLOW_UP_ROLES: readonly Role[] = CANDIDATE_ROLES;
// The REGISTRATION_DESK's own "Add Candidate" sidebar entry, its only page (the roles with the
// Candidates list reach registration from there and from the header).
export const REGISTRATION_ENTRY_ROLES: readonly Role[] = [ROLES.REGISTRATION_DESK];
// Administrators (an OWNER too): user management, Settings, Audit Logs, police-date
// corrections, job types, verification, deleting
// follow-ups, the job-group form link and Summary by Roles. Never TEAM_LEAD.
export const ADMIN_ONLY: readonly Role[] = [ROLES.ADMIN];
// Work Allocation (src/routes/admin.js ALLOCATION_MANAGERS): ADMIN and TEAM_LEAD.
export const ALLOCATION_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD];
// Registering a new candidate. Not ANALYST: an Analyst works only on the
// candidates allocated to them, and a new candidate is unallocated.
export const REGISTRATION_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.REGISTRATION_DESK];

// `permissions`: the effective permission keys from GET /auth/me (Phase 5). Absent when the server could
// not determine them: every check then falls back to the role lists alone, exactly as before.
type WithRole = { role: string; permissions?: readonly string[] } | null | undefined;

// One of the six built-in roles (exact match: "admin", "MANAGER", "" and any custom role key are not).
export const isBuiltInRole = (role: string | null | undefined): boolean =>
    typeof role === "string" && (ALL_ROLES as readonly string[]).includes(role);

// Stacked with the role (the backend's gate is stacked beside requireRole, so a permission can only narrow
// what the role allows, never widen it): true when there are no keys to check, when the server sent no
// `permissions` (fallback to the role logic), or when the user holds at least one of the keys.
// Built-in roles only: its fallbacks are open, so it must never decide anything for a custom role
// (hasRole uses holdsAnyKey for those).
export const hasAnyPermission = (user: WithRole, keys?: readonly string[]): boolean =>
    !keys || keys.length === 0 || !user || user.permissions === undefined || keys.some((key) => user.permissions!.includes(key));

// Strict (fail closed): true only when the server sent `permissions` and the user holds at least one of a
// non-empty list of keys. No user, no permissions, no keys or no match: false.
export const holdsAnyKey = (user: WithRole, keys?: readonly string[]): boolean =>
    Boolean(user && Array.isArray(user.permissions) && keys && keys.length > 0 && keys.some((key) => user.permissions!.includes(key)));

// OWNER holds every ADMIN permission: a list that admits ADMIN admits OWNER too (the backend's
// requireRole.js hasRole), so the lists here name ADMIN only. TEAM_LEAD inherits nothing: it is
// in a list only where the list names it.
// `keys` (optional): permission keys any one of which the user must also hold (see hasAnyPermission).
// A custom role (any role that is not one of the six built-in ones, the retired MANAGER and unknown
// values included) is decided by its permission keys alone: the role list is ignored, and it passes
// only when it holds one of `keys` (holdsAnyKey). A check with no keys (a role-identity check such as
// isAdmin) is therefore always false for it.
export const hasRole = (user: WithRole, roles: readonly Role[], keys?: readonly string[]): boolean => {
    if (!user) return false;
    // A retired role (MANAGER) gets nothing, whatever permissions it carries.
    if (isRetiredRole(user.role)) return false;
    if (!isBuiltInRole(user.role)) return holdsAnyKey(user, keys);
    return Boolean(((roles as readonly string[]).includes(user.role) || (user.role === ROLES.OWNER && roles.includes(ROLES.ADMIN))) && hasAnyPermission(user, keys));
};

// Documents, review queue, clients, police workflow.
export const canViewDashboard = (user: WithRole) => hasRole(user, DASHBOARD_ROLES, ["documents.view"]);
// The Overview tab (its figures are scoped to the user by the server).
export const canViewOverview = (user: WithRole) => hasRole(user, OVERVIEW_ROLES, OVERVIEW_KEYS);
// A candidate's page and its changes: details, stages, candidate documents
// and call logs (not JOB_HANDLER, not REGISTRATION_DESK).
export const canManageCandidates = (user: WithRole) => hasRole(user, CANDIDATE_ROLES, ["candidates.stage_all"]);
// Opening a candidate's page (JOB_HANDLER: read only; a link to one is shown only to these roles).
export const canViewCandidates = (user: WithRole) => hasRole(user, CANDIDATE_VIEW_ROLES, ["candidates.view"]);
// The Candidates list.
export const canListCandidates = (user: WithRole) => hasRole(user, CANDIDATE_LIST_ROLES, ["candidates.list"]);
// Need Attention: opening it, and flagging / completing.
export const canViewFollowUps = (user: WithRole) => hasRole(user, FOLLOW_UP_VIEW_ROLES, ["need_attention.view"]);
export const canWorkFollowUps = (user: WithRole) => hasRole(user, FOLLOW_UP_ROLES, ["need_attention.complete"]);
// Review actions and corrections.
export const canReview = (user: WithRole) => hasRole(user, REVIEW_ROLES, ["review.act"]);
// Setting or correcting a police slip's submitted date: ADMIN only.
export const canCorrectPoliceDates = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["review.police_date"]);
// Deleting a Priority Follow-Up (flagging and completing: every Candidates role): ADMIN only.
export const canDeleteFollowUps = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["need_attention.delete"]);
// Verifying a candidate's documents (Document submission): ADMIN (an OWNER too), TEAM_LEAD and ANALYST
// (src/services/candidateVerificationService.js DOCUMENTS_VERIFIER_ROLES; an Analyst only on allocated candidates).
// The candidate's `permissions.verifyDocuments` from the server is what the page follows; this is the fallback.
export const DOCUMENTS_VERIFIER_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.ANALYST];
export const canVerifyDocuments = (user: WithRole) => hasRole(user, DOCUMENTS_VERIFIER_ROLES, ["candidates.verify_documents"]);
// Verifying a candidate's details (Candidate details): ADMIN only.
export const canVerifyCandidate = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["candidates.verify_details"]);
// Recording a candidate's final status (Departed, Visa Not Going, Cancelled, Rejected) on the candidate page: ADMIN only.
export const canSetFinalStatus = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["candidates.final_status"]);
// Work Allocation (the page and its API): ADMIN and TEAM_LEAD.
export const canManageAllocations = (user: WithRole) => hasRole(user, ALLOCATION_ROLES, ["work_allocation.manage"]);
// "My allocated" on the Candidates list: a Team Lead sees every candidate, and an ADMIN may allocate
// candidates to them; this narrows the list to their own (the Officer filter, analystId = themselves).
export const canFilterOwnAllocations = (user: WithRole) => hasRole(user, [ROLES.TEAM_LEAD]);
// The standard Daily Report (ADMIN, TEAM_LEAD), and its Summary by Roles view (ADMIN only).
export const canViewDailyReport = (user: WithRole) => hasRole(user, REPORT_VIEW_ROLES, ["reports.daily"]);
export const canViewRoleReport = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["reports.daily_roles"]);
// Jobs: ADMIN, TEAM_LEAD and JOB_HANDLER. No Jobs area for ANALYST or REGISTRATION_DESK.
export const JOB_VIEW_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.JOB_HANDLER];
export const JOB_MANAGE_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.JOB_HANDLER];
// Creating a job type (the New job dialog's "Add job type"): ADMIN only, not JOB_HANDLER.
export const canCreateJobTypes = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["job_types.manage"]);
export const canViewJobs = (user: WithRole) => hasRole(user, JOB_VIEW_ROLES, ["jobs.view"]);
// The last two digits of a Job created by the sheet upload (the server also limits an Analyst to a Job
// holding one of their candidates).
export const canEditImportJobSuffix = (user: WithRole) => hasRole(user, [ROLES.ADMIN, ROLES.JOB_HANDLER, ROLES.ANALYST], ["jobs.edit_import_suffix"]);
export const canManageJobs = (user: WithRole) => hasRole(user, JOB_MANAGE_ROLES, ["jobs.manage"]);
// Confirming / rejecting a candidate-submitted Candidate Form value into the candidate's record
// (src/routes/admin.js FORM_REVIEWERS): ADMIN, TEAM_LEAD and ANALYST (an Analyst only on the candidates
// allocated to them, which is all their candidate pages show). JOB_HANDLER sees the change but cannot apply it.
export const FORM_REVIEW_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.ANALYST];
export const canConfirmSubmittedChanges = (user: WithRole) => hasRole(user, FORM_REVIEW_ROLES, ["form_submission.review"]);
// The job-group Candidate Form link (Share Form > job group): ADMIN only.
export const canShareJobGroupForm = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["jobs.group_form_share"]);
// "Assign to Job" on the candidate's page: an ADMIN workflow (ADMIN only). Job managers (TEAM_LEAD and
// JOB_HANDLER) assign candidates from the Job's own page, which is the Jobs feature.
export const canAssignJobFromCandidatePage = (user: WithRole) => hasRole(user, ADMIN_ONLY);
// Agents and Client Management (the employer clients): ADMIN, TEAM_LEAD and JOB_HANDLER,
// for reading and writing. The other roles get no entry and the API answers 403.
export const MASTER_DATA_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.JOB_HANDLER];
export const canManageMasterData = (user: WithRole) => hasRole(user, MASTER_DATA_ROLES, MASTER_DATA_KEYS);
// Visa Submission (src/config/visaSubmission.js VISA_SUBMISSION_ROLES): downloading the merged unsigned
// submission file, and uploading / removing the signed VISA_SUBMISSION document. ADMIN (an OWNER too)
// and TEAM_LEAD; not ANALYST, REGISTRATION_DESK or JOB_HANDLER.
export const VISA_SUBMISSION_ROLES: readonly Role[] = [ROLES.ADMIN, ROLES.TEAM_LEAD];
export const canUseVisaSubmission = (user: WithRole) => hasRole(user, VISA_SUBMISSION_ROLES, ["visa.submit"]);
// Registering a new candidate.
export const canRegisterCandidates = (user: WithRole) => hasRole(user, REGISTRATION_ROLES, ["candidates.register"]);
// The Review Queue and Police Workflow pages (the review.view group in App.tsx).
export const canViewReview = (user: WithRole) => hasRole(user, DASHBOARD_ROLES, ["review.view"]);
// Agents, and Client Management, each on its own key (canManageMasterData admits either).
export const canManageAgents = (user: WithRole) => hasRole(user, MASTER_DATA_ROLES, ["agents.manage"]);
export const canManageClients = (user: WithRole) => hasRole(user, MASTER_DATA_ROLES, ["clients.manage"]);
// Audit Logs.
export const canViewAuditLogs = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["audit_logs.view"]);
// Settings opens for an administrator who holds the key of at least one of its tabs (re-exported by
// layout/navigation.ts, which lists the tabs).
export const SETTINGS_ENTRY_KEYS: readonly string[] = ["users.manage", "sheet_sync.manage", "job_types.manage", "form_branding.manage", "access.manage"];
export const canOpenSettings = (user: WithRole) => hasRole(user, ADMIN_ONLY, SETTINGS_ENTRY_KEYS);
// Settings > Google Sheet Sync: the status page and its actions (Test Connection, Sync Now, destination).
export const canManageSheetSync = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["sheet_sync.manage"]);
// The Visa Submission page (/visa-submission; the extraction side, visa.extract).
export const canOpenVisaSubmissionPage = (user: WithRole) => hasRole(user, VISA_SUBMISSION_ROLES, ["visa.extract"]);
// No page to land on (a custom role holding no page key): App.tsx shows its no-access state.
export const NO_HOME = "none";
// Where a signed-in role lands ("/"), and where a page it can't open sends it: the Overview for
// the Overview roles (null: ADMIN, TEAM_LEAD, ANALYST), otherwise its own first area.
// A custom role never falls back to /candidates: the Overview when it holds an Overview key, otherwise
// NO_HOME here; layout/navigation.ts homeFor resolves its first page (use that, not this, for custom roles).
export const landingPath = (user: WithRole): string | null =>
    user && !isBuiltInRole(user.role)
        ? (canViewOverview(user) ? null : NO_HOME)
        : canViewOverview(user) ? null : hasRole(user, [ROLES.JOB_HANDLER]) ? "/jobs" : hasRole(user, REGISTRATION_ENTRY_ROLES) ? "/candidates/new" : "/candidates";
// User management and Settings (an OWNER too).
export const isAdmin = (user: WithRole) => hasRole(user, ADMIN_ONLY);
export const isOwner = (user: WithRole) => user?.role === ROLES.OWNER;
// Upload in Settings > Google Sheet Sync (the bulk candidate import, src/routes/candidateImport.js):
// ADMIN only, like every Settings tab.
export const canImportCandidates = (user: WithRole) => hasRole(user, ADMIN_ONLY, ["candidate_import.manage"]);
// User management (src/middleware/requireRole.js ASSIGNABLE_ROLES): an OWNER changes every account
// and gives, or invites, every role but the Owner's; an ADMIN only the accounts and roles below
// ADMIN (never another Admin). Nobody gives the Owner role or changes an Owner account in the app:
// the Owner is set in the database only. TEAM_LEAD is below ADMIN and manages no account.
// The server enforces all of it.
const BELOW_ADMIN: readonly Role[] = [ROLES.TEAM_LEAD, ROLES.ANALYST, ROLES.REGISTRATION_DESK, ROLES.JOB_HANDLER];
const BELOW_OWNER: readonly Role[] = [ROLES.ADMIN, ...BELOW_ADMIN];
// The roles the user may give in Change Roles, and invite in Invite User.
export const assignableRoles = (user: WithRole): readonly Role[] => (isOwner(user) ? BELOW_OWNER : isAdmin(user) ? BELOW_ADMIN : []);
export const invitableRoles = assignableRoles;
export const canInviteUsers = isAdmin;

export type NamedRoleOption = { key: string; label: string; isSystem?: boolean };

export function resolveRoleLabel(role: string, roles?: readonly { key: string; label: string }[]): string {
    return roles?.find((r) => r.key === role)?.label || roleLabel(role);
}

// Assignable roles (built-in hierarchy plus any custom roles returned by GET /api/admin/users).
export function assignableRoleOptions(user: WithRole, roles?: readonly NamedRoleOption[]): NamedRoleOption[] {
    const builtIns = assignableRoles(user);
    if (!roles?.length) return builtIns.map((key) => ({ key, label: roleLabel(key), isSystem: true }));
    if (!isAdmin(user)) return [];
    const custom = roles.filter((r) => !r.isSystem && !(ALL_ROLES as readonly string[]).includes(r.key) && r.key !== "MANAGER");
    return [
        ...builtIns.map((key) => ({ key, label: resolveRoleLabel(key, roles), isSystem: true })),
        ...custom.map((r) => ({ key: r.key, label: r.label || r.key, isSystem: false })),
    ];
}

// Whether the user may change `target`'s NAME (only the name): their own always (the profile); another
// user's when they are an OWNER or ADMIN and the target is not the Owner (an ADMIN may rename another ADMIN).
// The server enforces it (userAccountService.js updateUserName).
export const canRenameUser = (user: (WithRole & { userId?: string }) | null | undefined, target: { userId: string; role: string }) =>
    Boolean(user && (user.userId === target.userId || (isAdmin(user) && target.role !== ROLES.OWNER)));
// Whether the user may change `target` (its role, its status, a re-invite): never their own
// account, never an Owner's. An account holding a retired role: an OWNER only. Custom roles sit below ADMIN.
export const canManageUser = (user: (WithRole & { userId?: string }) | null | undefined, target: { userId: string; role: string }, roles?: readonly NamedRoleOption[]) =>
    Boolean(
        user
        && user.userId !== target.userId
        && target.role !== ROLES.OWNER
        && (
            isOwner(user)
            || (assignableRoles(user) as readonly string[]).includes(target.role)
            || Boolean(isAdmin(user) && roles?.some((r) => r.key === target.role && !r.isSystem))
        )
    );
