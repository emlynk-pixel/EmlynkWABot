// Custom roles in the running app: the sidebar, the landing page, the route guards and Settings follow the
// GET /auth/me permissions alone; a custom role with no page key gets a clear no-access state with no
// redirect loop. Built-in roles are unchanged (TEAM_LEAD keeps the Overview picker). Synthetic users and
// data; the backend is a stub.
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { ADMIN, RENDER_STEP, renderApp, signedInBackend, type FetchRoutes } from "./helpers";

const VISA_API = "/api/admin/visa-submission";
const navLinks = () => within(screen.getByRole("navigation", { name: "Main navigation" })).queryAllByRole("link").map((link) => link.textContent);

function asCustom(role: string, permissions: readonly string[] | undefined, routes: FetchRoutes = {}) {
    return signedInBackend({
        "GET /auth/me": { status: 200, body: { user: { ...ADMIN, role }, ...(permissions ? { permissions } : {}) } },
        "GET /api/admin/notifications/unread-count": { status: 200, body: { unreadCount: 0 } },
        [`GET ${VISA_API}/extraction/jobs`]: { status: 200, body: { jobs: [] } },
        [`GET ${VISA_API}/storage`]: { status: 200, body: { root: "VISA SUBMISSION", path: "", entries: [], truncated: false } },
        "GET /api/admin/job-types": { status: 200, body: { items: [], noPreference: { code: "NO_PREFERENCE", label: "No Preferred Type" } } },
        ...routes,
    });
}
// Requests other than the session's own profile and the user's own notification bell.
const pageRequests = (calls: { path: string }[]) => calls.filter((c) => c.path !== "/auth/me" && !c.path.startsWith("/api/admin/notifications")).map((c) => c.path);

describe("custom role VISA_DESK (visa.extract, visa.submit)", () => {
    const PERMS = ["visa.extract", "visa.submit"];

    test("\"/\" lands on Visa Submission; the sidebar shows only that entry", { timeout: 20_000 }, async () => {
        const { calls } = asCustom("VISA_DESK", PERMS);
        renderApp("/");
        expect(await screen.findByRole("heading", { name: "Visa Submission", level: 1 }, RENDER_STEP)).toBeInTheDocument();
        expect(navLinks()).toEqual(["Visa Submission"]);
        expect(screen.queryByText("Access Restricted")).toBeNull();
        expect(calls.some((c) => /^\/api\/admin\/(candidates|overview)/.test(c.path))).toBe(false);
    });

    test.each(["/candidates", "/settings", "/audit-logs", "/settings/sheet-sync", "/jobs", "/review"])("%s redirects to Visa Submission with no request for its data", { timeout: 20_000 }, async (path) => {
        const { calls } = asCustom("VISA_DESK", PERMS);
        renderApp(path);
        expect(await screen.findByRole("heading", { name: "Visa Submission", level: 1 }, RENDER_STEP)).toBeInTheDocument();
        expect(screen.queryByText("Access Restricted")).toBeNull();
        expect(pageRequests(calls).every((p) => p.startsWith(VISA_API))).toBe(true);
    });
});

describe("custom role without permissions", () => {
    test.each([["field absent", undefined], ["empty list", []]] as const)("%s: the no-access state, no sidebar links, no loop, no page requests", { timeout: 30_000 }, async (_label, permissions) => {
        for (const path of ["/", "/candidates", "/settings", "/visa-submission"]) {
            const { calls } = asCustom("SUPERVISOR", permissions);
            const view = renderApp(path);
            expect(await screen.findByRole("heading", { name: "Access Restricted", level: 1 }, RENDER_STEP)).toBeInTheDocument();
            expect(navLinks()).toEqual([]);
            // Settles (a redirect loop would throw or keep re-rendering).
            await waitFor(() => expect(screen.getByRole("heading", { name: "Access Restricted", level: 1 })).toBeInTheDocument());
            expect(screen.getByText(permissions ? "Your role has no pages assigned. Contact an administrator." : /Your access could not be determined/)).toBeInTheDocument();
            expect(pageRequests(calls), path).toEqual([]);
            view.unmount();
        }
    });
});

describe("retired MANAGER holding every key", () => {
    test("gets the no-access state", { timeout: 20_000 }, async () => {
        const { calls } = asCustom("MANAGER", ["overview.view_system", "candidates.list", "visa.extract", "users.manage", "audit_logs.view"]);
        renderApp("/candidates");
        expect(await screen.findByRole("heading", { name: "Access Restricted", level: 1 }, RENDER_STEP)).toBeInTheDocument();
        expect(navLinks()).toEqual([]);
        expect(pageRequests(calls)).toEqual([]);
    });
});

describe("custom role with only job_types.manage", () => {
    test("sees Settings with only the Job Types tab", { timeout: 20_000 }, async () => {
        const { calls } = asCustom("JOB_TYPE_EDITOR", ["job_types.manage"]);
        renderApp("/");
        expect(await screen.findByRole("heading", { name: "Settings", level: 1 }, RENDER_STEP)).toBeInTheDocument();
        expect(navLinks()).toEqual(["Settings"]);
        const tabs = within(screen.getByRole("navigation", { name: "Settings sections" })).getAllByRole("link").map((l) => l.textContent);
        expect(tabs).toEqual(["Job Types"]);
        await waitFor(() => expect(calls.some((c) => c.path.startsWith("/api/admin/job-types"))).toBe(true), RENDER_STEP);
        expect(calls.some((c) => /^\/api\/admin\/(users|settings\/sheet-sync|overview|candidates)/.test(c.path))).toBe(false);
    });

    test("the Google Sheet Sync tab by URL: Access Restricted, nothing requested", { timeout: 20_000 }, async () => {
        const { calls } = asCustom("JOB_TYPE_EDITOR", ["job_types.manage"]);
        renderApp("/settings/sheet-sync");
        expect(await screen.findByText("Access Restricted", {}, RENDER_STEP)).toBeInTheDocument();
        expect(calls.some((c) => c.path.startsWith("/api/admin/settings/sheet-sync"))).toBe(false);
    });
});

describe("custom role with overview keys", () => {
    test("overview.view_own lands on the Overview and asks for no view", { timeout: 20_000 }, async () => {
        const { calls } = asCustom("OVERSEER", ["overview.view_own"]);
        renderApp("/");
        expect(await screen.findByRole("heading", { name: "Overview", level: 1 }, RENDER_STEP)).toBeInTheDocument();
        expect(navLinks()).toEqual(["Overview"]);
        await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/overview")).toBe(true), RENDER_STEP);
        expect(calls.some((c) => c.path.startsWith("/api/admin/overview?view="))).toBe(false);
    });

    test("overview.view_full asks for its own view first (the picker)", { timeout: 20_000 }, async () => {
        const { calls } = asCustom("OVERSEER", ["overview.view_full"]);
        renderApp("/");
        expect(await screen.findByRole("heading", { name: "Overview", level: 1 }, RENDER_STEP)).toBeInTheDocument();
        await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/overview?view=mine")).toBe(true), RENDER_STEP);
    });
});

describe("built-in roles unchanged in the app", () => {
    test("TEAM_LEAD still asks for its own view (the Overview picker)", { timeout: 20_000 }, async () => {
        const { calls } = signedInBackend({ "GET /auth/me": { status: 200, body: { user: { ...ADMIN, role: "TEAM_LEAD" } } }, "GET /api/admin/notifications/unread-count": { status: 200, body: { unreadCount: 0 } } });
        renderApp("/");
        expect(await screen.findByRole("heading", { name: "Overview", level: 1 }, RENDER_STEP)).toBeInTheDocument();
        await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/overview?view=mine")).toBe(true), RENDER_STEP);
    });

    test("JOB_HANDLER on a page it can't open lands on Jobs", { timeout: 20_000 }, async () => {
        signedInBackend({
            "GET /auth/me": { status: 200, body: { user: { ...ADMIN, role: "JOB_HANDLER" } } },
            "GET /api/admin/notifications/unread-count": { status: 200, body: { unreadCount: 0 } },
            "GET /api/admin/jobs": { status: 200, body: { items: [], pagination: { page: 1, pageSize: 25, total: 0, totalPages: 1 } } },
        });
        renderApp("/audit-logs");
        expect(await screen.findByRole("heading", { name: "Jobs", level: 1 }, RENDER_STEP)).toBeInTheDocument();
        expect(navLinks()).toEqual(["Candidates", "Jobs", "Agents", "Client Management"]);
    });
});
