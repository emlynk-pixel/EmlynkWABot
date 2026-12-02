import { Navigate, Outlet, Route, Routes, useLocation } from "react-router";
import { useAuth } from "./auth/AuthProvider";
import {
    ADMIN_ONLY, ALLOCATION_ROLES, CANDIDATE_LIST_ROLES, CANDIDATE_VIEW_ROLES, DASHBOARD_ROLES, FOLLOW_UP_VIEW_ROLES, JOB_VIEW_ROLES, MASTER_DATA_ROLES,
    NO_HOME, REGISTRATION_ROLES, REPORT_VIEW_ROLES, VISA_SUBMISSION_ROLES, hasRole, isBuiltInRole, type Role,
} from "./auth/roles";
import { SETTINGS_ENTRY_KEYS, homeFor } from "./layout/navigation";
import { RequireAuth } from "./auth/RequireAuth";
import { AdminLayout } from "./layout/AdminLayout";
import { CandidateDeploymentPage } from "./pages/CandidateDeploymentPage";
import { CandidateRegistrationPage } from "./pages/CandidateRegistrationPage";
import { CandidatesPage } from "./pages/CandidatesPage";
import { ClientDetailsPage } from "./pages/ClientDetailsPage";
import { AgentDetailsPage } from "./pages/AgentDetailsPage";
import { AgentsPage } from "./pages/AgentsPage";
import { ClientManagementDetailsPage } from "./pages/ClientManagementDetailsPage";
import { ClientManagementPage } from "./pages/ClientManagementPage";
import { ClientsPage } from "./pages/ClientsPage";
import { DailyReportPage } from "./pages/DailyReportPage";
import { DocumentsPage } from "./pages/DocumentsPage";
import { ForgotPasswordPage } from "./pages/ForgotPasswordPage";
import { JobDetailsPage } from "./pages/JobDetailsPage";
import { JobsPage } from "./pages/JobsPage";
import { InvitationsPage } from "./pages/InvitationsPage";
import { AdminRolesPage } from "./pages/AdminRolesPage";
import { AuditLogsPage } from "./pages/AuditLogsPage";
import { LoginPage } from "./pages/LoginPage";
import { MissingDocumentsPage } from "./pages/MissingDocumentsPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { OverviewPage } from "./pages/OverviewPage";
import { PoliceWorkflowPage } from "./pages/PoliceWorkflowPage";
import { PriorityFollowUpsPage } from "./pages/PriorityFollowUpsPage";
import { ResetPasswordPage } from "./pages/ResetPasswordPage";
import { ReviewDetailPage } from "./pages/ReviewDetailPage";
import { ReviewQueuePage } from "./pages/ReviewQueuePage";
import { SettingsIndex, SettingsPage, SettingsTab, SheetSyncSettings } from "./pages/SettingsPage";
import { AccessManagementSettings } from "./pages/AccessManagementSettings";
import { FormBrandingSettings } from "./pages/FormBrandingSettings";
import { JobTypesSettings } from "./pages/JobTypesSettings";
import { SetupPasswordPage } from "./pages/SetupPasswordPage";
import { VisaSubmissionPage } from "./pages/VisaSubmissionPage";
import { WorkAllocationPage } from "./pages/WorkAllocationPage";

// The landing page: the Overview (ADMIN, TEAM_LEAD, ANALYST), or for a role without
// Overview access (which the API would otherwise refuse) its own first area
// (layout/navigation.ts homeFor): Jobs for JOB_HANDLER, Add Candidate for REGISTRATION_DESK, and for a
// custom role the first page its permissions open. A user with no page at all (a custom role without
// permissions, a retired role) gets the no-access state: no page is rendered and nothing is requested.
function HomePage() {
    const { user } = useAuth();
    const to = homeFor(user);
    if (to === NO_HOME) return <NoAccess permissionsKnown={Array.isArray(user?.permissions)} />;
    return to !== "/" ? <Navigate to={to} replace /> : <OverviewPage />;
}

function NoAccess({ permissionsKnown }: { permissionsKnown: boolean }) {
    return (
        <div className="mx-auto max-w-4xl p-6">
            <div role="alert" className="rounded-lg border border-critical-border bg-critical-bg p-6 text-center text-critical">
                <h1 className="text-headline-sm font-semibold">Access Restricted</h1>
                <p className="mt-1 text-body-sm text-ink-muted">
                    {permissionsKnown
                        ? "Your role has no pages assigned. Contact an administrator."
                        : "Your access could not be determined, so no pages are available. Sign in again, or contact an administrator."}
                </p>
            </div>
        </div>
    );
}

// Every page opens only to the listed roles (the same lists as the sidebar,
// layout/navigation.ts). Anyone else (a URL typed in, a bookmark, the page they were
// on before signing in) is taken to their own home page instead: no warning, and
// nothing of the page is rendered or requested (the API refuses them either way). An
// allow-list: a role not named, a new one included, is refused by default. A role with
// no page at all (an unsupported one) sees "Access Restricted" on its home page.
function AllowRoles({ roles, permissions }: { roles: readonly Role[]; permissions?: readonly string[] }) {
    const { user } = useAuth();
    const { pathname } = useLocation();
    if (hasRole(user, roles, permissions)) return <Outlet />;
    const target = homeFor(user);
    // No page at all: "/" (HomePage, unguarded) shows the no-access state, so this never loops.
    const home = target === NO_HOME ? "/" : target;
    if (pathname !== home) return <Navigate to={home} replace />;
    return (
        <div className="mx-auto max-w-4xl p-6">
            <div role="alert" className="rounded-lg border border-critical-border bg-critical-bg p-6 text-center text-critical">
                <h1 className="text-headline-sm font-semibold">Access Restricted</h1>
                <p className="mt-1 text-body-sm text-ink-muted">Your role cannot open this page.</p>
            </div>
        </div>
    );
}

// Settings > Google Sheet Sync. A built-in role opens it exactly as before (Settings' own guard only); a
// custom role must also hold sheet_sync.manage, or it sees nothing of the tab and nothing is requested.
function SheetSyncRoute() {
    const { user } = useAuth();
    if (isBuiltInRole(user?.role)) return <SheetSyncSettings />;
    return <SettingsTab roles={ADMIN_ONLY} permissions={["sheet_sync.manage"]}><SheetSyncSettings /></SettingsTab>;
}

// Routes are relative to the /admin base (see main.tsx). Overview,
// Documents, Review Queue, Review Detail, Client Details, Police Workflow,
// Clients, Missing Documents and Daily Report.
export function AppRoutes() {
    return (
        <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route path="/setup-password" element={<SetupPasswordPage />} />
            <Route
                element={
                    <RequireAuth>
                        <AdminLayout />
                    </RequireAuth>
                }
            >
                <Route index element={<HomePage />} />
                {/* Each group opens to the listed roles AND, when GET /auth/me sent permissions, to a user who holds the
                    group's key (the same rule as the sidebar; roles.ts hasRole). */}
                <Route element={<AllowRoles roles={DASHBOARD_ROLES} permissions={["documents.view"]} />}>
                    <Route path="documents" element={<DocumentsPage />} />
                    <Route path="missing-documents" element={<MissingDocumentsPage />} />
                </Route>
                <Route element={<AllowRoles roles={DASHBOARD_ROLES} permissions={["review.view"]} />}>
                    <Route path="review" element={<ReviewQueuePage />} />
                    <Route path="review/:id" element={<ReviewDetailPage />} />
                    <Route path="police" element={<PoliceWorkflowPage />} />
                </Route>
                {/* No longer in the sidebar (Candidates replaces it); kept for links
                    from other pages and the client-details breadcrumb. */}
                <Route element={<AllowRoles roles={DASHBOARD_ROLES} permissions={["legacy_clients.view"]} />}>
                    <Route path="clients" element={<ClientsPage />} />
                    <Route path="clients/:passportId" element={<ClientDetailsPage />} />
                </Route>
                <Route element={<AllowRoles roles={REPORT_VIEW_ROLES} permissions={["reports.daily"]} />}>
                    <Route path="reports/daily" element={<DailyReportPage />} />
                </Route>
                <Route element={<AllowRoles roles={CANDIDATE_LIST_ROLES} permissions={["candidates.list"]} />}>
                    <Route path="candidates" element={<CandidatesPage />} />
                </Route>
                <Route element={<AllowRoles roles={REGISTRATION_ROLES} permissions={["candidates.register"]} />}>
                    <Route path="candidates/new" element={<CandidateRegistrationPage />} />
                </Route>
                {/* JOB_HANDLER opens it read only (canManageCandidates decides every change); not REGISTRATION_DESK. */}
                <Route element={<AllowRoles roles={CANDIDATE_VIEW_ROLES} permissions={["candidates.view"]} />}>
                    <Route path="candidates/:passportId" element={<CandidateDeploymentPage />} />
                </Route>
                <Route element={<AllowRoles roles={FOLLOW_UP_VIEW_ROLES} permissions={["need_attention.view"]} />}>
                    <Route path="follow-ups" element={<PriorityFollowUpsPage />} />
                </Route>
                {/* These pages also check their own roles (the same lists), as a second line. */}
                <Route element={<AllowRoles roles={JOB_VIEW_ROLES} permissions={["jobs.view"]} />}>
                    <Route path="jobs" element={<JobsPage />} />
                    <Route path="jobs/:jobId" element={<JobDetailsPage />} />
                </Route>
                <Route element={<AllowRoles roles={VISA_SUBMISSION_ROLES} permissions={["visa.extract"]} />}>
                    <Route path="visa-submission" element={<VisaSubmissionPage />} />
                </Route>
                <Route element={<AllowRoles roles={MASTER_DATA_ROLES} permissions={["agents.manage"]} />}>
                    <Route path="agents" element={<AgentsPage />} />
                    <Route path="agents/:agentId" element={<AgentDetailsPage />} />
                </Route>
                <Route element={<AllowRoles roles={MASTER_DATA_ROLES} permissions={["clients.manage"]} />}>
                    <Route path="client-management" element={<ClientManagementPage />} />
                    <Route path="client-management/:clientId" element={<ClientManagementDetailsPage />} />
                </Route>
                <Route element={<AllowRoles roles={ALLOCATION_ROLES} permissions={["work_allocation.manage"]} />}>
                    <Route path="work-allocation" element={<WorkAllocationPage />} />
                </Route>
                <Route element={<AllowRoles roles={ADMIN_ONLY} permissions={["audit_logs.view"]} />}>
                    <Route path="audit-logs" element={<AuditLogsPage />} />
                </Route>
                <Route element={<AllowRoles roles={ADMIN_ONLY} permissions={SETTINGS_ENTRY_KEYS} />}>
                    {/* Invite User and Change Roles are Settings tabs; the old URLs
                        (bookmarks, links) open the matching tab (ADMIN only, like Settings). */}
                    <Route path="invitations" element={<Navigate to="/settings/invite" replace />} />
                    <Route path="roles" element={<Navigate to="/settings/roles" replace />} />
                    <Route path="settings" element={<SettingsPage />}>
                    {/* Settings opens the first tab the user may open (layout/navigation.ts SETTINGS_TABS). */}
                    <Route index element={<SettingsIndex />} />
                    <Route path="roles" element={<SettingsTab roles={ADMIN_ONLY} permissions={["users.manage"]}><AdminRolesPage embedded /></SettingsTab>} />
                    <Route path="invite" element={<SettingsTab roles={ADMIN_ONLY} permissions={["users.manage"]}><InvitationsPage embedded /></SettingsTab>} />
                    <Route path="sheet-sync" element={<SheetSyncRoute />} />
                    <Route path="job-types" element={<SettingsTab roles={ADMIN_ONLY} permissions={["job_types.manage"]}><JobTypesSettings /></SettingsTab>} />
                    <Route path="candidate-form" element={<SettingsTab roles={ADMIN_ONLY} permissions={["form_branding.manage"]}><FormBrandingSettings /></SettingsTab>} />
                    <Route path="access" element={<SettingsTab roles={ADMIN_ONLY} permissions={["access.manage"]}><AccessManagementSettings /></SettingsTab>} />
                    </Route>
                </Route>
                <Route path="*" element={<NotFoundPage />} />
            </Route>
        </Routes>
    );
}
