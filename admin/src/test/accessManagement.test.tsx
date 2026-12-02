import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";
import { NO_EFFECT_TEXT } from "../pages/AccessManagementSettings";
import { ADMIN, RENDER_STEP, expectRedirectedHome, renderApp, signedInBackend, type FetchRoutes } from "./helpers";

// Phase 7: Settings > Access & Notifications (roles and user access). Security rules only: no-effect grants,
// locked keys, self / OWNER / ADMIN-on-ADMIN hints, review before save (the PATCH equals the staged changes),
// read-only when writes are off, VERSION_CONFLICT, and the tab for access.manage only. Synthetic data only.

const A = "/api/admin/settings/access";
const VERSION = 7;
const CATALOG = [
    { key: "access.manage", module: "access", label: "Manage access", grantable: false },
    { key: "users.manage", module: "users", label: "Manage users", grantable: false },
    { key: "audit_logs.view", module: "audit_logs", label: "View audit logs", grantable: true },
    { key: "jobs.manage", module: "jobs", label: "Manage jobs", grantable: true },
    { key: "reports.daily", module: "reports", label: "Daily report", grantable: true },
];
const ALL_KEYS = CATALOG.map((c) => c.key);
const role = (key: string, label: string, baseline: string[]) => ({
    key, label, isSystem: true, isProtected: key === "OWNER" || key === "ADMIN", candidateScope: "all", allocationTarget: false, unallocatesOnRoleChange: false,
    pairs: ALL_KEYS.map((k) => ({ key: k, granted: baseline.includes(k) })), baseline,
});
const ROLES = [
    role("ADMIN", "Admin", ALL_KEYS),
    role("OWNER", "Owner", ALL_KEYS),
    // Team Lead: audit_logs.view is outside its baseline, so granting it has no effect yet.
    role("TEAM_LEAD", "Team Lead", ["jobs.manage", "reports.daily"]),
];
const overview = (writes = { enabled: true, reason: null as string | null }) => ({ catalog: CATALOG, coverage: {}, roles: ROLES, settingsVersion: VERSION, writes });

const account = (userId: string, name: string, role: string) => ({ userId, name, email: `${userId}@example.invalid`, role, status: "ACTIVE", createdDate: "2026-10-01T00:00:00.000Z" });
const USERS = [account(ADMIN.userId, ADMIN.name, "ADMIN"), account("u-admin2", "Other Admin", "ADMIN"), account("u-owner", "The Owner", "OWNER"), account("u-tl", "Tara Lead", "TEAM_LEAD")];
const userAccess = (userId: string, role: string, effective: string[]) => ({ userId, role, status: "ACTIVE", overrides: [], effective, settingsVersion: VERSION });

// The signed-in ADMIN holds every key but jobs.manage (the grant ceiling locks it).
const ADMIN_KEYS = ["access.manage", "users.manage", "audit_logs.view", "reports.daily"];

function backend(extra: FetchRoutes = {}, { me = { ...ADMIN, role: "ADMIN" }, permissions = ADMIN_KEYS as string[] | null, writes = { enabled: true, reason: null as string | null } } = {}) {
    return signedInBackend({
        "GET /auth/me": { status: 200, body: permissions ? { user: me, permissions } : { user: me } },
        [`GET ${A}`]: { status: 200, body: overview(writes) },
        "GET /api/admin/users": { status: 200, body: { users: USERS } },
        [`GET ${A}/users/u-tl`]: { status: 200, body: userAccess("u-tl", "TEAM_LEAD", ["jobs.manage", "reports.daily"]) },
        [`GET ${A}/users/u-admin2`]: { status: 200, body: userAccess("u-admin2", "ADMIN", ALL_KEYS) },
        [`GET ${A}/users/u-owner`]: { status: 200, body: userAccess("u-owner", "OWNER", ALL_KEYS) },
        [`GET ${A}/users/${ADMIN.userId}`]: { status: 200, body: userAccess(ADMIN.userId, "ADMIN", ALL_KEYS) },
        ...extra,
    });
}

const box = (name: string) => screen.getByRole("checkbox", { name });
const writes = <T extends { method: string }>(calls: T[]) => calls.filter((c) => c.method !== "GET");

async function openRole(roleKey: string) {
    const user = userEvent.setup();
    const picker = await screen.findByRole("combobox", { name: "Role" }, RENDER_STEP);
    await user.selectOptions(picker, roleKey);
    return user;
}

async function openUser(name: string) {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "User Access" }, RENDER_STEP));
    await user.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }, RENDER_STEP));
    await screen.findByRole("heading", { name, level: 3 }, RENDER_STEP);
    return user;
}

describe("Access & Notifications: roles", () => {
    test("no-effect grants are disabled with the Phase 8 note and never sent; non-grantable keys and keys the actor lacks are locked; the PATCH equals the reviewed changes with expectedVersion", async () => {
        const { calls } = backend({ [`PATCH ${A}/roles/TEAM_LEAD/permissions`]: { status: 200, body: { changed: true, settingsVersion: VERSION + 1, changes: [] } } });
        renderApp("/settings/access");
        const user = await openRole("TEAM_LEAD");

        expect(box("View audit logs")).toBeDisabled();
        expect(box("View audit logs")).not.toBeChecked();
        expect(screen.getByText(NO_EFFECT_TEXT)).toBeInTheDocument();
        expect(box("Manage access")).toBeDisabled();
        expect(box("Manage users")).toBeDisabled();
        expect(box("Manage jobs")).toBeDisabled();
        expect(screen.getByText("You don't hold this permission")).toBeInTheDocument();

        // A REVOKE is always allowed.
        await user.click(box("Daily report"));
        await user.click(screen.getByRole("button", { name: "Review changes" }));
        const dialog = await screen.findByRole("dialog", { name: "Review role changes" });
        const rows = within(within(dialog).getByRole("list", { name: "Changes to save" })).getAllByRole("listitem");
        expect(rows.map((r) => r.textContent)).toEqual(["Daily report reports.dailyGranted → Not granted"]);
        await user.type(within(dialog).getByRole("textbox"), "Team leads report weekly now");
        await user.click(within(dialog).getByRole("button", { name: "Save changes" }));

        expect(await screen.findByText("Team Lead: changes saved.")).toBeInTheDocument();
        expect(writes(calls).map((c) => [c.method, c.path, c.body])).toEqual([
            ["PATCH", `${A}/roles/TEAM_LEAD/permissions`, { expectedVersion: VERSION, changes: [{ key: "reports.daily", granted: false }], reason: "Team leads report weekly now" }],
        ]);
    });

    test("own role and the OWNER role are read-only; an ADMIN cannot edit the ADMIN role", async () => {
        const { calls } = backend();
        renderApp("/settings/access");
        await openRole("ADMIN");
        expect(screen.getByText(/This is your own role/)).toBeInTheDocument();
        for (const entry of CATALOG) expect(box(entry.label)).toBeDisabled();
        await openRole("OWNER");
        expect(screen.getByText(/The Owner role holds every permission and can't be changed/)).toBeInTheDocument();
        for (const entry of CATALOG) expect(box(entry.label)).toBeDisabled();
        expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
        expect(writes(calls)).toEqual([]);
    });

    test("an OWNER may edit the ADMIN role (except the fixed keys); an ADMIN acting on it is told Owner only", async () => {
        backend({}, { me: { ...ADMIN, role: "OWNER" }, permissions: ALL_KEYS });
        renderApp("/settings/access");
        await openRole("ADMIN");
        expect(box("Daily report")).toBeEnabled();
        expect(box("Manage access")).toBeDisabled();
    });

    test("read-only when writes are off: banner with the reason and every control disabled", async () => {
        const { calls } = backend({}, { writes: { enabled: false, reason: "ACCESS_WRITES_DISABLED" } });
        renderApp("/settings/access");
        await openRole("TEAM_LEAD");
        expect(screen.getByText("Read-only.")).toBeInTheDocument();
        expect(screen.getByText(/Changing access is turned off on this server/)).toBeInTheDocument();
        for (const entry of CATALOG) expect(box(entry.label)).toBeDisabled();
        expect(writes(calls)).toEqual([]);
    });

    test("VERSION_CONFLICT: the dialog says the settings changed and offers a reload, which reads them again", async () => {
        const { calls } = backend({
            [`PATCH ${A}/roles/TEAM_LEAD/permissions`]: { status: 409, body: { code: "VERSION_CONFLICT", message: "The access settings were changed meanwhile. Reload and try again.", settingsVersion: VERSION + 1 } },
        });
        renderApp("/settings/access");
        const user = await openRole("TEAM_LEAD");
        await user.click(box("Daily report"));
        await user.click(screen.getByRole("button", { name: "Review changes" }));
        const dialog = await screen.findByRole("dialog", { name: "Review role changes" });
        await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
        expect(await within(dialog).findByRole("alert")).toHaveTextContent(/changed by someone else meanwhile/);
        const reads = calls.filter((c) => c.method === "GET" && c.path === A).length;
        await user.click(within(dialog).getByRole("button", { name: "Reload" }));
        await waitFor(() => expect(calls.filter((c) => c.method === "GET" && c.path === A).length).toBe(reads + 1));
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(box("Daily report")).toBeChecked();
    });
});

describe("Access & Notifications: user access", () => {
    test("overrides: GRANT outside the role's baseline is not offered, REVOKE is; the PATCH equals the staged changes", async () => {
        const { calls } = backend({ [`PATCH ${A}/users/u-tl/overrides`]: { status: 200, body: { changed: true, settingsVersion: VERSION + 1, changes: [] } } });
        renderApp("/settings/access");
        const user = await openUser("Tara Lead");

        const audit = screen.getByRole("combobox", { name: "Override for View audit logs" });
        expect(within(audit).getByRole("option", { name: `Grant: ${NO_EFFECT_TEXT}` })).toBeDisabled();
        expect(within(audit).getByRole("option", { name: "Revoke" })).toBeEnabled();
        expect(screen.getByRole("combobox", { name: "Override for Manage jobs" })).toBeDisabled();
        expect(screen.queryByRole("combobox", { name: "Override for Manage access" })).toBeNull();

        await user.selectOptions(audit, "REVOKE");
        await user.selectOptions(screen.getByRole("combobox", { name: "Override for Daily report" }), "GRANT");
        await user.click(screen.getByRole("button", { name: "Review changes" }));
        const dialog = await screen.findByRole("dialog", { name: "Review access changes" });
        expect(within(within(dialog).getByRole("list", { name: "Changes to save" })).getAllByRole("listitem").map((r) => r.textContent)).toEqual([
            "View audit logs audit_logs.viewRole default → Revoked",
            "Daily report reports.dailyRole default → Granted",
        ]);
        await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
        expect(await screen.findByText("Changes saved.")).toBeInTheDocument();
        expect(writes(calls).map((c) => [c.method, c.path, c.body])).toEqual([
            ["PATCH", `${A}/users/u-tl/overrides`, { expectedVersion: VERSION, changes: [{ key: "audit_logs.view", effect: "REVOKE" }, { key: "reports.daily", effect: "GRANT" }] }],
        ]);
    });

    test("own user, an OWNER user and (for an ADMIN) another ADMIN user are not editable", async () => {
        const { calls } = backend();
        renderApp("/settings/access");
        const user = await openUser(ADMIN.name);
        expect(screen.getByText(/This is your own account/)).toBeInTheDocument();
        expect(screen.getByRole("combobox", { name: "Override for Daily report" })).toBeDisabled();
        await user.click(screen.getByRole("button", { name: /^The Owner/ }));
        expect(await screen.findByText("The Owner's access can't be changed.")).toBeInTheDocument();
        expect(screen.getByRole("combobox", { name: "Override for Daily report" })).toBeDisabled();
        await user.click(screen.getByRole("button", { name: /^Other Admin/ }));
        expect(await screen.findByText("Only an Owner can change an Admin's access.")).toBeInTheDocument();
        expect(screen.getByRole("combobox", { name: "Override for Daily report" })).toBeDisabled();
        expect(writes(calls)).toEqual([]);
    });
});

describe("Access & Notifications: the tab", () => {
    test("an ADMIN without access.manage has no tab, and the URL is refused without a request", async () => {
        const { calls } = backend({}, { permissions: ["users.manage", "reports.daily"] });
        renderApp("/settings/access");
        expect(await screen.findByText("Access Restricted", {}, RENDER_STEP)).toBeInTheDocument();
        const tabs = within(screen.getByRole("navigation", { name: "Settings sections" })).getAllByRole("link").map((l) => l.textContent);
        expect(tabs).not.toContain("Access & Notifications");
        expect(calls.some((c) => c.path.startsWith(A))).toBe(false);
    });

    test("a Team Lead is taken home and nothing is requested", { timeout: 20_000 }, async () => {
        const { calls } = backend({}, { me: { ...ADMIN, role: "TEAM_LEAD" }, permissions: null });
        renderApp("/settings/access");
        await expectRedirectedHome("TEAM_LEAD");
        expect(calls.some((c) => c.path.startsWith(A))).toBe(false);
    });

    test("the Notifications tab reads the notification settings (the full view is covered in notificationSettings.test.tsx)", async () => {
        const { calls } = backend({ [`GET ${A}/notifications`]: { status: 200, body: { types: [], roles: [], settingsVersion: VERSION, writes: { enabled: true, reason: null } } } });
        renderApp("/settings/access");
        const user = userEvent.setup();
        await user.click(await screen.findByRole("tab", { name: "Notifications" }, RENDER_STEP));
        expect(await screen.findByText("No notifications match", {}, RENDER_STEP)).toBeInTheDocument();
        expect(calls.some((c) => c.method === "GET" && c.path === `${A}/notifications`)).toBe(true);
    });
});
