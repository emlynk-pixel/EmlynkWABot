// Phase 5: menus, routes and buttons read GET /auth/me `permissions`, stacked with today's role lists.
//  - With the baseline permissions every role gets exactly what the role logic alone gives it (parity).
//  - Without `permissions` (the server could not determine them) the role logic decides alone (fallback).
//  - A permission only ever narrows: a key the role does not allow opens nothing.
import { describe, expect, test } from "vitest";
import * as roles from "../auth/roles";
import { ALL_ROLES, hasAnyPermission, hasRole } from "../auth/roles";
import { NAV_ITEMS, SETTINGS_ENTRY_KEYS, SETTINGS_TABS } from "../layout/navigation";
import { fetchCurrentUser } from "../api/auth";
// The backend's code baseline (the same data the parity tests hold to today's behaviour).
// @ts-expect-error plain JavaScript module outside the admin project
import { baselinePermissions } from "../../../src/access/permissionBaseline.js";

const baseline = (role: string): string[] => [...(baselinePermissions(role) as Set<string>)].sort();
const user = (role: string, permissions?: readonly string[]) => ({ role, ...(permissions ? { permissions } : {}) });

// Every exported predicate that takes only the user.
const PREDICATES = Object.entries(roles).filter(([name, fn]) => /^(can|is)[A-Z]/.test(name) && typeof fn === "function" && (fn as (...a: unknown[]) => unknown).length === 1 && name !== "isOwner") as [string, (u: unknown) => boolean][];

describe("permissions in the admin app (Phase 5)", () => {
    test("the role predicates are found", () => {
        expect(PREDICATES.length).toBeGreaterThan(20);
    });

    test.each(ALL_ROLES)("%s: baseline permissions give exactly what the role logic gives", (role) => {
        const withKeys = user(role, baseline(role));
        const roleOnly = user(role);
        for (const [name, predicate] of PREDICATES) expect(predicate(withKeys), name).toBe(predicate(roleOnly));
        for (const item of NAV_ITEMS) expect(hasRole(withKeys, item.roles, item.permissions), item.to).toBe(hasRole(roleOnly, item.roles));
        for (const tab of SETTINGS_TABS) expect(hasRole(withKeys, tab.roles, tab.permissions), tab.to).toBe(hasRole(roleOnly, tab.roles));
        // Settings opens for an administrator holding a key of at least one tab.
        expect(hasRole(withKeys, roles.ADMIN_ONLY, SETTINGS_ENTRY_KEYS)).toBe(hasRole(roleOnly, roles.ADMIN_ONLY));
    });

    test("Phase 7: baseline permissions give the Access & Notifications tab to ADMIN and OWNER and nobody else", () => {
        const tab = SETTINGS_TABS.find((t) => t.to === "/settings/access");
        expect(tab?.permissions).toEqual(["access.manage"]);
        const holders = ALL_ROLES.filter((role) => hasRole(user(role, baseline(role)), tab!.roles, tab!.permissions));
        expect(holders).toEqual(["OWNER", "ADMIN"]);
        // Without access.manage an ADMIN loses the tab (the server refuses the API on the tier anyway).
        expect(hasRole(user("ADMIN", baseline("ADMIN").filter((key) => key !== "access.manage")), tab!.roles, tab!.permissions)).toBe(false);
    });

    test("every nav entry and settings tab names permission keys (none is left to the role alone)", () => {
        for (const item of NAV_ITEMS) expect(item.permissions.length, item.to).toBeGreaterThan(0);
        for (const tab of SETTINGS_TABS) expect(tab.permissions.length, tab.to).toBeGreaterThan(0);
    });

    test("without permissions the role logic decides alone (fallback)", () => {
        expect(hasRole(user("ANALYST"), roles.CANDIDATE_LIST_ROLES, ["candidates.list"])).toBe(true);
        expect(hasRole(user("ANALYST"), roles.ALLOCATION_ROLES, ["work_allocation.manage"])).toBe(false);
        expect(hasAnyPermission(user("ANALYST"), ["anything"])).toBe(true);
        expect(hasAnyPermission(null, ["anything"])).toBe(true);
        expect(hasAnyPermission(user("ANALYST", []), ["anything"])).toBe(false);
    });

    test("a revoked key hides only what it covers", () => {
        const analyst = baseline("ANALYST").filter((key) => key !== "candidates.list");
        const u = user("ANALYST", analyst);
        expect(roles.canListCandidates(u)).toBe(false);
        expect(roles.canViewCandidates(u)).toBe(true);
        expect(NAV_ITEMS.find((item) => item.to === "/candidates")).toBeDefined();
        expect(hasRole(u, roles.CANDIDATE_LIST_ROLES, ["candidates.list"])).toBe(false);
        // Visa verification keeps working when only the details key goes.
        const admin = user("ADMIN", baseline("ADMIN").filter((key) => key !== "candidates.verify_details"));
        expect(roles.canVerifyCandidate(admin)).toBe(false);
        expect(roles.canVerifyDocuments(admin)).toBe(true);
    });

    test("a permission never opens what the role does not allow", () => {
        const everything = baseline("OWNER");
        for (const role of ["ANALYST", "REGISTRATION_DESK", "JOB_HANDLER", "TEAM_LEAD"]) {
            const wide = user(role, everything);
            const narrow = user(role);
            for (const item of NAV_ITEMS) expect(hasRole(wide, item.roles, item.permissions), `${role} ${item.to}`).toBe(hasRole(narrow, item.roles));
            expect(roles.canViewDashboard(wide), role).toBe(false);
            expect(roles.isAdmin(wide), role).toBe(false);
        }
    });

    test("OWNER keeps every ADMIN entry", () => {
        const owner = user("OWNER", baseline("OWNER"));
        for (const item of NAV_ITEMS) {
            // "Add Candidate" is the Registration Desk's own entry (REGISTRATION_ENTRY_ROLES): not an ADMIN one.
            const expected = item.roles.includes("ADMIN" as never) || item.roles.some((r) => r === "OWNER");
            expect(hasRole(owner, item.roles, item.permissions), item.to).toBe(expected);
        }
    });

    test("an unknown or retired role gets nothing", () => {
        const retired = user("MANAGER", []);
        for (const item of NAV_ITEMS) expect(hasRole(retired, item.roles, item.permissions), item.to).toBe(false);
    });
});

describe("GET /auth/me parsing", () => {
    const profile = { userId: "u1", email: "a@example.invalid", name: "A", role: "ANALYST", status: "ACTIVE" };
    const respond = (body: unknown) => {
        globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
    };

    test("keeps the permission keys on the user", async () => {
        respond({ user: profile, permissions: ["candidates.list", "candidates.view"] });
        expect(await fetchCurrentUser("t")).toEqual({ ...profile, permissions: ["candidates.list", "candidates.view"] });
    });

    test("leaves the field off when the server sent none, or something that is not a list", async () => {
        respond({ user: profile });
        expect((await fetchCurrentUser("t")).permissions).toBeUndefined();
        respond({ user: profile, permissions: "all" });
        expect((await fetchCurrentUser("t")).permissions).toBeUndefined();
    });
});
