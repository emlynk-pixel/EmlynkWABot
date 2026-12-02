import type { IconName } from "../components/Icon";
import {
    ADMIN_ONLY, CANDIDATE_LIST_ROLES, OVERVIEW_KEYS, DASHBOARD_ROLES, FOLLOW_UP_VIEW_ROLES, OVERVIEW_ROLES, JOB_VIEW_ROLES, MASTER_DATA_ROLES, NO_HOME, REGISTRATION_ENTRY_ROLES,
    REPORT_VIEW_ROLES, ALLOCATION_ROLES, SETTINGS_ENTRY_KEYS, VISA_SUBMISSION_ROLES, canViewOverview, hasRole, isBuiltInRole, landingPath, type Role,
} from "../auth/roles";

// Sidebar entries, plus Missing Documents
// and Daily Report (Phase 10 scope, same design language), Audit Logs
// (ADMIN only, read-only), and Settings (ADMIN only) last. Settings holds
// Configurations, Change Roles, Invite User and Google Sheet Sync as tabs
// (SettingsPage.tsx); new system settings become tabs or sections there,
// never new sidebar entries.
// `roles`: who sees the entry, the same tiers the backend enforces
// (src/routes/admin.js); the backend remains the authoritative check. The
// route guards (App.tsx) open each section's pages to exactly these roles.
// `group`: the sidebar section; everything else is Workspace.
// `permissions` (Phase 5): the keys any one of which the user must also hold when GET /auth/me sent
// permissions (auth/roles.ts hasRole); without them only `roles` decides, as before.
export type NavItem = { to: string; label: string; icon: IconName; end?: boolean; roles: readonly Role[]; permissions: readonly string[]; group?: "Configuration" };

// Settings opens for an administrator who holds the key of at least one of its tabs (defined in
// auth/roles.ts so roles.ts needs nothing from here).
export { SETTINGS_ENTRY_KEYS };

export const NAV_ITEMS: NavItem[] = [
    // ADMIN, TEAM_LEAD and ANALYST (the server scopes the figures to the user).
    { to: "/", label: "Overview", icon: "dashboard", end: true, roles: OVERVIEW_ROLES, permissions: OVERVIEW_KEYS },
    // The Candidates list: ADMIN, TEAM_LEAD, ANALYST (their own candidates) and JOB_HANDLER (read only).
    { to: "/candidates", label: "Candidates", icon: "group", roles: CANDIDATE_LIST_ROLES, permissions: ["candidates.list"] },
    // The Registration Desk's only page: the registration workflow.
    { to: "/candidates/new", label: "Add Candidate", icon: "person_add", roles: REGISTRATION_ENTRY_ROLES, permissions: ["candidates.register"] },
    // Call logs marked as needing attention (ADMIN, TEAM_LEAD, ANALYST).
    { to: "/follow-ups", label: "Need Attention", icon: "flag", roles: FOLLOW_UP_VIEW_ROLES, permissions: ["need_attention.view"] },
    // Assigning candidates to Analysts (ADMIN and TEAM_LEAD).
    { to: "/work-allocation", label: "Work Allocation", icon: "assignment_ind", roles: ALLOCATION_ROLES, permissions: ["work_allocation.manage"] },
    // Jobs and the candidates assigned to them (ADMIN, TEAM_LEAD and JOB_HANDLER).
    { to: "/jobs", label: "Jobs", icon: "work", roles: JOB_VIEW_ROLES, permissions: ["jobs.view"] },
    // A Job's signed visa submissions extracted to storage, and the VISA SUBMISSION/ folder browser (ADMIN and TEAM_LEAD).
    { to: "/visa-submission", label: "Visa Submission", icon: "visa_submission", roles: VISA_SUBMISSION_ROLES, permissions: ["visa.extract"] },
    // The recruiting partners and the employer clients they manage (ADMIN, TEAM_LEAD, JOB_HANDLER). The
    // technical route is /client-management: /clients is the candidate-documents area.
    { to: "/agents", label: "Agents", icon: "support_agent", roles: MASTER_DATA_ROLES, permissions: ["agents.manage"] },
    { to: "/client-management", label: "Client Management", icon: "apartment", roles: MASTER_DATA_ROLES, permissions: ["clients.manage"] },
    { to: "/documents", label: "Documents", icon: "description", roles: DASHBOARD_ROLES, permissions: ["documents.view"] },
    { to: "/missing-documents", label: "Missing Documents", icon: "assignment_late", roles: DASHBOARD_ROLES, permissions: ["documents.view"] },
    { to: "/review", label: "Review Queue", icon: "fact_check", roles: DASHBOARD_ROLES, permissions: ["review.view"] },
    { to: "/police", label: "Police Workflow", icon: "local_police", roles: DASHBOARD_ROLES, permissions: ["review.view"] },
    // ADMIN and TEAM_LEAD.
    { to: "/reports/daily", label: "Daily Report", icon: "summarize", roles: REPORT_VIEW_ROLES, permissions: ["reports.daily"] },
    { to: "/audit-logs", label: "Audit Logs", icon: "history", roles: ADMIN_ONLY, permissions: ["audit_logs.view"], group: "Configuration" },
    { to: "/settings", label: "Settings", icon: "settings", roles: ADMIN_ONLY, permissions: SETTINGS_ENTRY_KEYS, group: "Configuration" },
];

// Where a signed-in user lands ("/" is the Overview), and where a page they can't open sends them.
// A built-in role: exactly roles.ts landingPath (the Overview, otherwise its own first area). A custom
// role: the Overview when it holds an Overview key, otherwise the first sidebar entry it may open, or
// NO_HOME ("none") when it may open none (App.tsx then shows its no-access state).
type HomeUser = { role: string; permissions?: readonly string[] } | null | undefined;
export function homeFor(user: HomeUser): string {
    if (!user || isBuiltInRole(user.role)) return landingPath(user) ?? "/";
    if (canViewOverview(user)) return "/";
    return NAV_ITEMS.find((item) => hasRole(user, item.roles, item.permissions))?.to ?? NO_HOME;
}

// Settings' tabs, one URL each (SettingsPage.tsx); the breadcrumb names them too.
// `roles`: who sees and opens the tab (the backend enforces the same per API route).
export const SETTINGS_TABS: readonly { to: string; label: string; roles: readonly Role[]; permissions: readonly string[] }[] = [
    { to: "/settings/roles", label: "Change Roles", roles: ADMIN_ONLY, permissions: ["users.manage"] },
    { to: "/settings/invite", label: "Invite User", roles: ADMIN_ONLY, permissions: ["users.manage"] },
    { to: "/settings/sheet-sync", label: "Google Sheet Sync", roles: ADMIN_ONLY, permissions: ["sheet_sync.manage"] },
    { to: "/settings/job-types", label: "Job Types", roles: ADMIN_ONLY, permissions: ["job_types.manage"] },
    { to: "/settings/candidate-form", label: "Candidate Form", roles: ADMIN_ONLY, permissions: ["form_branding.manage"] },
    // Roles and user access (Phase 7; Notifications follow in Phase 10). access.manage is held only by OWNER and ADMIN.
    { to: "/settings/access", label: "Access & Notifications", roles: ADMIN_ONLY, permissions: ["access.manage"] },
];
