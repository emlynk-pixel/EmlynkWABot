// Custom roles (any role that is not one of the six built-in ones): the admin app decides menus, routes,
// breadcrumbs, Settings and notification targets by the GET /auth/me permissions alone, failing closed.
// The six built-in roles keep exactly today's behaviour (role list AND permissions; role-only fallback).
// Synthetic users only.
import { describe, expect, test } from "vitest";
import * as roles from "../auth/roles";
import { ALL_ROLES, NO_HOME, hasRole, holdsAnyKey, isBuiltInRole, landingPath } from "../auth/roles";
import { breadcrumbTrail } from "../components/Breadcrumbs";
import { NAV_ITEMS, SETTINGS_ENTRY_KEYS, SETTINGS_TABS, homeFor } from "../layout/navigation";
import { notificationTarget } from "../notifications/targets";
import type { AdminNotification } from "../api/notifications";
// The backend's code baseline (the same data permissionsFrontend.test.ts uses).
// @ts-expect-error plain JavaScript module outside the admin project
import { baselinePermissions } from "../../../src/access/permissionBaseline.js";

const baseline = (role: string): string[] => [...(baselinePermissions(role) as Set<string>)].sort();
const user = (role: string, permissions?: readonly string[]) => ({ role, ...(permissions ? { permissions } : {}) });
const navLabels = (u: { role: string; permissions?: readonly string[] }) => NAV_ITEMS.filter((item) => hasRole(u, item.roles, item.permissions)).map((item) => item.label);
const tabLabels = (u: { role: string; permissions?: readonly string[] }) => SETTINGS_TABS.filter((tab) => hasRole(u, tab.roles, tab.permissions)).map((tab) => tab.label);
// Every grantable key (the OWNER baseline holds them all).
const EVERY_KEY = baseline("OWNER");

// Every exported user-only predicate (as permissionsFrontend.test.ts collects them).
const PREDICATES = Object.entries(roles).filter(([name, fn]) => /^(can|is)[A-Z]/.test(name) && typeof fn === "function" && (fn as (...a: unknown[]) => unknown).length === 1 && name !== "isBuiltInRole") as [string, (u: unknown) => boolean][];
const truePredicates = (u: unknown) => PREDICATES.filter(([, fn]) => fn(u)).map(([name]) => name).sort();

// Role-identity checks that name no permission key: never true for a custom role.
const ROLE_IDENTITY = ["isAdmin", "isOwner", "canFilterOwnAllocations", "canAssignJobFromCandidatePage", "canInviteUsers"] as const;

const notification = (type: string): AdminNotification => ({ id: "n-1", type, title: "t", message: "m", createdAt: "2026-12-01T00:00:00.000Z", readAt: null } as unknown as AdminNotification);

describe("isBuiltInRole", () => {
    test("true for exactly the six built-in roles", () => {
        for (const role of ["OWNER", "ADMIN", "TEAM_LEAD", "ANALYST", "REGISTRATION_DESK", "JOB_HANDLER"]) expect(isBuiltInRole(role), role).toBe(true);
        expect([...ALL_ROLES].sort()).toEqual(["ADMIN", "ANALYST", "JOB_HANDLER", "OWNER", "REGISTRATION_DESK", "TEAM_LEAD"]);
    });

    test("false for custom, case variants, retired, empty and missing roles", () => {
        for (const role of ["SUPERVISOR", "admin", "Admin", "MANAGER", "VIEWER", "", " ADMIN"]) expect(isBuiltInRole(role), JSON.stringify(role)).toBe(false);
        expect(isBuiltInRole(undefined)).toBe(false);
        expect(isBuiltInRole(null)).toBe(false);
    });
});

describe("holdsAnyKey: strict, fails closed", () => {
    test("needs permissions from the server, a non-empty key list and a match", () => {
        expect(holdsAnyKey(user("X", ["a"]), ["a", "b"])).toBe(true);
        expect(holdsAnyKey(user("X", ["a"]), ["b"])).toBe(false);
        expect(holdsAnyKey(user("X"), ["a"])).toBe(false);
        expect(holdsAnyKey(user("X", []), ["a"])).toBe(false);
        expect(holdsAnyKey(user("X", ["a"]), [])).toBe(false);
        expect(holdsAnyKey(user("X", ["a"]), undefined)).toBe(false);
        expect(holdsAnyKey(null, ["a"])).toBe(false);
        expect(holdsAnyKey(undefined, ["a"])).toBe(false);
    });
});

describe("hasRole for a custom role: permissions only", () => {
    test("a role list match never admits it; only a held key does", () => {
        // A custom role named like nothing in the lists, and one whose name is a case variant of ADMIN.
        for (const role of ["SUPERVISOR", "admin"]) {
            expect(hasRole(user(role, ["documents.view"]), roles.DASHBOARD_ROLES, ["documents.view"]), role).toBe(true);
            expect(hasRole(user(role, ["documents.view"]), roles.DASHBOARD_ROLES, ["review.view"]), role).toBe(false);
            expect(hasRole(user(role, EVERY_KEY), roles.ADMIN_ONLY), role).toBe(false);
            expect(hasRole(user(role, EVERY_KEY), roles.ADMIN_ONLY, []), role).toBe(false);
            expect(hasRole(user(role), roles.DASHBOARD_ROLES, ["documents.view"]), role).toBe(false);
            expect(hasRole(user(role, []), roles.DASHBOARD_ROLES, ["documents.view"]), role).toBe(false);
        }
        // The role list is ignored: a key admits it even where the list names no role it could be.
        expect(hasRole(user("SUPERVISOR", ["jobs.view"]), [], ["jobs.view"])).toBe(true);
    });

    test("no user: false", () => {
        expect(hasRole(null, roles.ADMIN_ONLY, ["documents.view"])).toBe(false);
        expect(hasRole(undefined, roles.ADMIN_ONLY)).toBe(false);
    });
});

describe("custom role VISA_DESK (visa.extract, visa.submit)", () => {
    const desk = user("VISA_DESK", ["visa.extract", "visa.submit"]);

    test("sees exactly the Visa Submission entry, no Settings tab, and lands there", () => {
        expect(navLabels(desk)).toEqual(["Visa Submission"]);
        expect(tabLabels(desk)).toEqual([]);
        expect(hasRole(desk, roles.ADMIN_ONLY, SETTINGS_ENTRY_KEYS)).toBe(false);
        expect(homeFor(desk)).toBe("/visa-submission");
        // landingPath never falls back to /candidates for a custom role.
        expect(landingPath(desk)).toBe(NO_HOME);
    });

    test("only the visa predicates are true", () => {
        expect(truePredicates(desk)).toEqual(["canOpenVisaSubmissionPage", "canUseVisaSubmission"]);
    });

    test("breadcrumbs link only the sections it may open", () => {
        expect(breadcrumbTrail("/candidates/N1", "X", desk)).toEqual([{ label: "Admin", to: "/" }, { label: "Candidates" }, { label: "X" }]);
        expect(breadcrumbTrail("/visa-submission", null, desk)).toEqual([{ label: "Admin", to: "/" }, { label: "Visa Submission" }]);
    });

    test("notifications for pages it cannot open are denied", () => {
        for (const type of ["E9_GOOGLE_SHEET_SYNC_FAILED", "C2_MISSING_COUNTRY_INFORMATION", "E7_DOCUMENTS_AWAITING_REVIEW", "D2_DAILY_REPORT_UPDATED", "E3_NEW_CANDIDATES_ADDED"]) {
            expect(notificationTarget(notification(type), desk), type).toEqual({ kind: "denied" });
        }
    });
});

describe("custom role without permissions: nothing", () => {
    test.each([["field absent", undefined], ["empty list", []]] as const)("%s", (_label, permissions) => {
        const u = user("SUPERVISOR", permissions);
        expect(navLabels(u)).toEqual([]);
        expect(tabLabels(u)).toEqual([]);
        expect(truePredicates(u)).toEqual([]);
        expect(homeFor(u)).toBe(NO_HOME);
        expect(landingPath(u)).toBe(NO_HOME);
    });
});

describe("custom role holding every grantable key", () => {
    const all = user("SUPERVISOR", EVERY_KEY);

    test("sees every keyed entry and tab, but never passes a role-identity check", () => {
        expect(navLabels(all)).toEqual(NAV_ITEMS.map((item) => item.label));
        expect(tabLabels(all)).toEqual(SETTINGS_TABS.map((tab) => tab.label));
        for (const name of ROLE_IDENTITY) expect(roles[name](all), name).toBe(false);
        expect(roles.assignableRoles(all)).toEqual([]);
        expect(roles.canRenameUser({ ...all, userId: "me" }, { userId: "other", role: "ANALYST" })).toBe(false);
        expect(roles.canManageUser({ ...all, userId: "me" }, { userId: "other", role: "ANALYST" })).toBe(false);
        expect(roles.assignableRoleOptions(all, [{ key: "ANALYST", label: "Analyst", isSystem: true }, { key: "SUPERVISOR", label: "Supervisor", isSystem: false }])).toEqual([]);
        expect(homeFor(all)).toBe("/");
    });
});

describe("retired MANAGER: nothing, even with every key", () => {
    test.each([["every key", EVERY_KEY], ["no field", undefined], ["empty", []]] as const)("%s", (_label, permissions) => {
        const manager = user("MANAGER", permissions);
        expect(navLabels(manager)).toEqual([]);
        expect(tabLabels(manager)).toEqual([]);
        expect(truePredicates(manager)).toEqual([]);
        expect(homeFor(manager)).toBe(NO_HOME);
        expect(notificationTarget(notification("E3_NEW_CANDIDATES_ADDED"), manager)).toEqual({ kind: "denied" });
    });
});

describe("custom role with only job_types.manage", () => {
    const u = user("JOB_TYPE_EDITOR", ["job_types.manage"]);
    test("sees Settings with only the Job Types tab and lands on Settings", () => {
        expect(navLabels(u)).toEqual(["Settings"]);
        expect(tabLabels(u)).toEqual(["Job Types"]);
        expect(roles.canOpenSettings(u)).toBe(true);
        expect(roles.canManageSheetSync(u)).toBe(false);
        expect(roles.isAdmin(u)).toBe(false);
        expect(homeFor(u)).toBe("/settings");
    });
});

describe("custom role with only overview.view_own", () => {
    test("sees and lands on the Overview", () => {
        const u = user("OVERSEER", ["overview.view_own"]);
        expect(navLabels(u)).toEqual(["Overview"]);
        expect(homeFor(u)).toBe("/");
        expect(landingPath(u)).toBeNull();
    });
});

describe("custom role holding both candidates.list and candidates.register", () => {
    test("sees both entries", () => {
        expect(navLabels(user("INTAKE", ["candidates.list", "candidates.register"]))).toEqual(["Candidates", "Add Candidate"]);
        expect(homeFor(user("INTAKE", ["candidates.list", "candidates.register"]))).toBe("/candidates");
    });
});

describe("custom role notification targets use the page's own key", () => {
    test("agents.manage opens Agents; review.view opens Review; sheet_sync.manage opens Sheet Sync", () => {
        expect(notificationTarget(notification("C2_MISSING_COUNTRY_INFORMATION"), user("X", ["agents.manage"]))).toEqual({ kind: "open", to: "/agents", record: false });
        expect(notificationTarget(notification("C2_MISSING_COUNTRY_INFORMATION"), user("X", ["clients.manage"]))).toEqual({ kind: "denied" });
        expect(notificationTarget(notification("E7_DOCUMENTS_AWAITING_REVIEW"), user("X", ["review.view"]))).toEqual({ kind: "open", to: "/review", record: false });
        expect(notificationTarget(notification("E7_DOCUMENTS_AWAITING_REVIEW"), user("X", ["documents.view"]))).toEqual({ kind: "denied" });
        expect(notificationTarget(notification("E9_GOOGLE_SHEET_SYNC_FAILED"), user("X", ["sheet_sync.manage"]))).toEqual({ kind: "open", to: "/settings/sheet-sync", record: false });
    });
});

describe("built-in roles: unchanged", () => {
    const ALL_ADMIN = ["Overview", "Candidates", "Need Attention", "Work Allocation", "Jobs", "Visa Submission", "Agents", "Client Management", "Documents", "Missing Documents", "Review Queue", "Police Workflow", "Daily Report", "Audit Logs", "Settings"];
    const EXPECTED: Record<string, { nav: string[]; landing: string | null; home: string }> = {
        OWNER: { nav: ALL_ADMIN, landing: null, home: "/" },
        ADMIN: { nav: ALL_ADMIN, landing: null, home: "/" },
        TEAM_LEAD: { nav: ["Overview", "Candidates", "Need Attention", "Work Allocation", "Jobs", "Visa Submission", "Agents", "Client Management", "Daily Report"], landing: null, home: "/" },
        ANALYST: { nav: ["Overview", "Candidates", "Need Attention"], landing: null, home: "/" },
        REGISTRATION_DESK: { nav: ["Add Candidate"], landing: "/candidates/new", home: "/candidates/new" },
        JOB_HANDLER: { nav: ["Candidates", "Jobs", "Agents", "Client Management"], landing: "/jobs", home: "/jobs" },
    };

    test.each(ALL_ROLES)("%s: nav, landing and home with baseline permissions and with none", (role) => {
        for (const u of [user(role, baseline(role)), user(role)]) {
            expect(navLabels(u)).toEqual(EXPECTED[role].nav);
            expect(landingPath(u)).toBe(EXPECTED[role].landing);
            expect(homeFor(u)).toBe(EXPECTED[role].home);
        }
    });

    test.each(ALL_ROLES)("%s: new predicates match the checks they replace (baseline and role-only)", (role) => {
        for (const u of [user(role, baseline(role)), user(role)]) {
            expect(roles.canViewReview(u)).toBe(roles.canViewDashboard(u));
            expect(roles.canManageAgents(u)).toBe(roles.canManageMasterData(u));
            expect(roles.canManageClients(u)).toBe(roles.canManageMasterData(u));
            expect(roles.canViewAuditLogs(u)).toBe(roles.isAdmin(u));
            expect(roles.canOpenSettings(u)).toBe(roles.isAdmin(u));
            expect(roles.canManageSheetSync(u)).toBe(roles.isAdmin(u));
            expect(roles.canOpenVisaSubmissionPage(u)).toBe(roles.canUseVisaSubmission(u));
        }
    });

    test("built-in roles still decide by role list AND permissions (a key never widens)", () => {
        expect(hasRole(user("ANALYST", EVERY_KEY), roles.ADMIN_ONLY, ["audit_logs.view"])).toBe(false);
        expect(hasRole(user("ADMIN", baseline("ADMIN").filter((k) => k !== "audit_logs.view")), roles.ADMIN_ONLY, ["audit_logs.view"])).toBe(false);
        // Role-only fallback when permissions are absent.
        expect(hasRole(user("ADMIN"), roles.ADMIN_ONLY, ["audit_logs.view"])).toBe(true);
        expect(roles.isAdmin(user("OWNER", []))).toBe(true);
    });
});
