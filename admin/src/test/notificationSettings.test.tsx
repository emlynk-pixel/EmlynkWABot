import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";
import { ACCESS_UNAVAILABLE_MESSAGE } from "../api/client";
import { ADMIN, RENDER_STEP, renderApp, signedInBackend, type FetchRoutes } from "./helpers";

// Phase 10: Settings > Access & Notifications > Notifications (recipient control). Security rules and recipient
// control only: fixed / personal types read-only, mandatory baselines locked, the OWNER role never editable, own
// role and ADMIN-by-non-OWNER disabled, review before save (the PATCH equals the staged change with
// expectedVersion and reason), the "switched off" warning, read-only when writes are off, VERSION_CONFLICT, and
// the calm 503. Synthetic data only.

const A = "/api/admin/settings/access";
const VERSION = 11;
const ROLES = [
    { key: "OWNER", label: "Owner" },
    { key: "ADMIN", label: "Admin" },
    { key: "TEAM_LEAD", label: "Team Lead" },
    { key: "ANALYST", label: "Analyst" },
    { key: "JOB_HANDLER", label: "Job Handler" },
];
const type = (code: string, module: string, label: string, baselineRoles: string[], extra: Record<string, unknown> = {}) => ({
    typeCode: `${code}_X`, code, module, label, audience: "Recipient roles", recipientKind: "ROLES", controllable: true, mandatory: false, configured: false,
    baselineRoles, currentRoles: baselineRoles, ...extra,
});
const TYPES = [
    type("C1", "jobs", "New job added", ["JOB_HANDLER"]),
    type("D1", "allocation", "Unallocated candidates", ["TEAM_LEAD"]),
    type("E9", "sheet_sync", "Sheet sync failed", ["ADMIN", "TEAM_LEAD"], { mandatory: true }),
    type("E1", "candidates", "Candidate cancelled", ["OWNER", "ADMIN", "TEAM_LEAD"], { currentRoles: ["OWNER", "TEAM_LEAD"], configured: true }),
    type("F1", "sheet_sync", "Sheet sync error", ["OWNER"], { controllable: false, mandatory: true, audience: "Owners only" }),
    type("A1", "allocation", "New candidates allocated", ["ANALYST"], { recipientKind: "PERSONAL", controllable: false, mandatory: true, audience: "The Analyst who received them" }),
];
const settings = (writes = { enabled: true, reason: null as string | null }) => ({ types: TYPES, roles: ROLES, settingsVersion: VERSION, writes });

function backend(extra: FetchRoutes = {}, { role = "ADMIN", writes = { enabled: true, reason: null as string | null } } = {}) {
    return signedInBackend({
        "GET /auth/me": { status: 200, body: { user: { ...ADMIN, role }, permissions: ["access.manage"] } },
        [`GET ${A}/notifications`]: { status: 200, body: settings(writes) },
        ...extra,
    });
}

const box = (type: string, role: string) => screen.getByRole("checkbox", { name: `${type}: ${role}` });
const writes = <T extends { method: string }>(calls: T[]) => calls.filter((c) => c.method !== "GET");

async function openNotifications() {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Notifications" }, RENDER_STEP));
    await screen.findByRole("group", { name: "Recipients of New job added" }, RENDER_STEP);
    return user;
}

describe("Notifications: read-only and locked rules", () => {
    test("fixed (Owner alert) and personal types are read-only with an explanation, no checkboxes", async () => {
        const { calls } = backend();
        renderApp("/settings/access");
        await openNotifications();
        expect(screen.queryByRole("group", { name: "Recipients of Sheet sync error" })).toBeNull();
        expect(screen.queryByRole("group", { name: "Recipients of New candidates allocated" })).toBeNull();
        expect(screen.queryByRole("checkbox", { name: /Sheet sync error/ })).toBeNull();
        expect(screen.queryByRole("checkbox", { name: /New candidates allocated/ })).toBeNull();
        expect(screen.getByText(/Fixed: Owner alert/)).toBeInTheDocument();
        expect(screen.getByText(/Fixed: sent to the person it is about/)).toBeInTheDocument();
        expect(writes(calls)).toEqual([]);
    });

    test("mandatory baseline roles are locked on; other roles stay editable; the OWNER role is never editable", async () => {
        backend({}, { role: "OWNER" });
        renderApp("/settings/access");
        await openNotifications();
        for (const role of ["Admin", "Team Lead"]) {
            expect(box("Sheet sync failed", role)).toBeChecked();
            expect(box("Sheet sync failed", role)).toBeDisabled();
        }
        expect(box("Sheet sync failed", "Job Handler")).toBeEnabled();
        for (const label of ["New job added", "Unallocated candidates", "Sheet sync failed", "Candidate cancelled"]) expect(box(label, "Owner")).toBeDisabled();
        // An OWNER may change the ADMIN role's notifications (not mandatory ones).
        expect(box("New job added", "Admin")).toBeEnabled();
    });

    test("an ADMIN cannot change their own role or the ADMIN role; the OWNER role stays locked", async () => {
        backend();
        renderApp("/settings/access");
        await openNotifications();
        expect(box("New job added", "Admin")).toBeDisabled();
        expect(box("New job added", "Owner")).toBeDisabled();
        expect(box("New job added", "Team Lead")).toBeEnabled();
        expect(screen.getAllByText(/Admin: Owner only/).length).toBeGreaterThan(0);
    });

    test("an OWNER cannot change their own role", async () => {
        backend({}, { role: "OWNER" });
        renderApp("/settings/access");
        await openNotifications();
        expect(box("Candidate cancelled", "Owner")).toBeDisabled();
        expect(box("Candidate cancelled", "Owner")).toBeChecked();
    });

    test("a changed type is marked 'Changed from default' with the default shown", async () => {
        backend();
        renderApp("/settings/access");
        await openNotifications();
        expect(screen.getAllByText("Changed from default")).toHaveLength(1);
        expect(screen.getByText("Default: Owner, Admin, Team Lead")).toBeInTheDocument();
    });

    test("read-only when writes are off: banner with the reason and every checkbox disabled", async () => {
        const { calls } = backend({}, { writes: { enabled: false, reason: "ACCESS_WRITES_NOT_ENFORCED" } });
        renderApp("/settings/access");
        await openNotifications();
        expect(screen.getByText("Read-only.")).toBeInTheDocument();
        expect(screen.getByText(/needs permission enforcement/)).toBeInTheDocument();
        for (const cb of screen.getAllByRole("checkbox")) expect(cb).toBeDisabled();
        expect(writes(calls)).toEqual([]);
    });
});

describe("Notifications: review before save", () => {
    test("the review lists exactly the staged change and the PATCH equals it with expectedVersion and reason", async () => {
        const { calls } = backend({ [`PATCH ${A}/notifications/C1_X/recipients`]: { status: 200, body: { changed: true, settingsVersion: VERSION + 1 } } });
        renderApp("/settings/access");
        const user = await openNotifications();

        await user.click(box("New job added", "Team Lead"));
        expect(screen.getAllByText("Changed from default")).toHaveLength(2);
        // One type at a time: the others are locked while this one is staged.
        expect(box("Unallocated candidates", "Analyst")).toBeDisabled();
        await user.click(screen.getByRole("button", { name: "Review changes" }));
        const dialog = await screen.findByRole("dialog", { name: "Review notification changes" });
        const rows = within(within(dialog).getByRole("list", { name: "Changes to save" })).getAllByRole("listitem");
        expect(rows.map((r) => r.textContent)).toEqual(["Team Lead TEAM_LEADDoes not receive → Receives"]);
        expect(within(dialog).queryByText(/switched off/)).toBeNull();
        await user.type(within(dialog).getByRole("textbox"), "Team leads handle jobs too");
        await user.click(within(dialog).getByRole("button", { name: "Save changes" }));

        expect(await screen.findByText("New job added: recipients saved.")).toBeInTheDocument();
        expect(writes(calls).map((c) => [c.method, c.path, c.body])).toEqual([
            ["PATCH", `${A}/notifications/C1_X/recipients`, { expectedVersion: VERSION, roles: ["TEAM_LEAD", "JOB_HANDLER"], reason: "Team leads handle jobs too" }],
        ]);
    });

    test("leaving a non-mandatory type with no recipients warns that it will be switched off", async () => {
        const { calls } = backend({ [`PATCH ${A}/notifications/D1_X/recipients`]: { status: 200, body: { changed: true, settingsVersion: VERSION + 1 } } });
        renderApp("/settings/access");
        const user = await openNotifications();
        await user.click(box("Unallocated candidates", "Team Lead"));
        await user.click(screen.getByRole("button", { name: "Review changes" }));
        const dialog = await screen.findByRole("dialog", { name: "Review notification changes" });
        expect(within(dialog).getByText(/switched off/)).toBeInTheDocument();
        expect(within(within(dialog).getByRole("list", { name: "Changes to save" })).getAllByRole("listitem").map((r) => r.textContent)).toEqual(["Team Lead TEAM_LEADReceives → Does not receive"]);
        await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
        await screen.findByText("Unallocated candidates: recipients saved.");
        expect(writes(calls).map((c) => c.body)).toEqual([{ expectedVersion: VERSION, roles: [] }]);
    });

    test("VERSION_CONFLICT asks to reload; Reload discards the staged change and reads again", async () => {
        const { calls } = backend({ [`PATCH ${A}/notifications/C1_X/recipients`]: { status: 409, body: { message: "stale", code: "VERSION_CONFLICT" } } });
        renderApp("/settings/access");
        const user = await openNotifications();
        await user.click(box("New job added", "Team Lead"));
        await user.click(screen.getByRole("button", { name: "Review changes" }));
        const dialog = await screen.findByRole("dialog", { name: "Review notification changes" });
        await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
        expect(await within(dialog).findByRole("alert")).toHaveTextContent(/changed by someone else/);
        expect(within(dialog).queryByRole("button", { name: "Save changes" })).toBeNull();
        const reads = calls.filter((c) => c.method === "GET" && c.path === `${A}/notifications`).length;
        await user.click(within(dialog).getByRole("button", { name: "Reload" }));
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(box("New job added", "Team Lead")).not.toBeChecked();
        expect(calls.filter((c) => c.method === "GET" && c.path === `${A}/notifications`).length).toBeGreaterThan(reads);
    });

    test("a mandatory-recipient refusal from the server is shown by its code", async () => {
        backend({ [`PATCH ${A}/notifications/C1_X/recipients`]: { status: 409, body: { message: "x", code: "MANDATORY_RECIPIENT" } } });
        renderApp("/settings/access");
        const user = await openNotifications();
        await user.click(box("New job added", "Team Lead"));
        await user.click(screen.getByRole("button", { name: "Review changes" }));
        const dialog = await screen.findByRole("dialog", { name: "Review notification changes" });
        await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
        expect(await within(dialog).findByRole("alert")).toHaveTextContent(/mandatory/);
    });
});

describe("Notifications: unavailable", () => {
    test("503 ACCESS_UNAVAILABLE shows the calm message and no editing", { timeout: 20_000 }, async () => {
        backend({ [`GET ${A}/notifications`]: { status: 503, body: { message: "Access temporarily unavailable. Please retry.", code: "ACCESS_UNAVAILABLE" }, headers: { "Retry-After": "1" } } });
        renderApp("/settings/access");
        const user = userEvent.setup();
        await user.click(await screen.findByRole("tab", { name: "Notifications" }, RENDER_STEP));
        expect(await screen.findByText(ACCESS_UNAVAILABLE_MESSAGE, {}, { timeout: 12_000 })).toBeInTheDocument();
        expect(screen.queryByRole("checkbox")).toBeNull();
        expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
    });
});
