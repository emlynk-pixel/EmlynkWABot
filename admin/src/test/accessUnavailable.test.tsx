// Phase 4b: the backend permission gate's temporary 503 ACCESS_UNAVAILABLE (with Retry-After).
// A read retries by itself (bounded), a write never does, and nothing signs the user out.
// Synthetic users, tokens and records only; the backend is stubbed.
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";
import type { AgentList, AgentListItem } from "../api/agents";
import {
    ACCESS_RETRYING_MESSAGE, ACCESS_UNAVAILABLE_MESSAGE, accessRetryDelaySeconds, ApiError, apiRequest, parseRetryAfter,
} from "../api/client";
import { ADMIN, RENDER_STEP, fakeAuth, renderApp, signedInBackend, type FetchRoutes } from "./helpers";

const AGENT_ID = "00000000-0000-4000-8000-0000000000a1";
const agent: AgentListItem = {
    agentId: AGENT_ID, name: "Nimal Perera", countryCode: "LK", status: "ACTIVE", contactNumber: "94771234567", whatsappNumber: null,
    email: null, address: null, notes: null, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
    activeClients: 2, processingJobs: 3, completedJobs: 4, cancelledJobs: 1,
};
const AGENTS: AgentList = { items: [agent], pagination: { page: 1, pageSize: 25, total: 1, totalPages: 1 }, filters: { search: null, country: null, status: null }, countries: ["LK"] };

// Retry-After 1 keeps the real-timer waits short (the clamp's minimum).
const UNAVAILABLE = { status: 503, body: { message: "Access temporarily unavailable. Please retry.", code: "ACCESS_UNAVAILABLE" }, headers: { "Retry-After": "1" } };
const WAIT = { timeout: 8000 } as const;
const agentGets = (calls: { method: string; path: string }[]) => calls.filter((c) => c.method === "GET" && c.path.startsWith("/api/admin/agents?"));
const signOutCalls = () => fakeAuth.calls.filter((c) => c.method === "signOut");

function backend(routes: FetchRoutes) {
    return signedInBackend({
        "GET /auth/me": { status: 200, body: { user: { ...ADMIN, role: "ADMIN" } } },
        "GET /api/admin/agent-options": { status: 200, body: { agents: [] } },
        "GET /api/admin/client-options": { status: 200, body: { clients: [] } },
        ...routes,
    });
}

describe("Retry-After parsing", () => {
    test("integer seconds, missing, invalid and HTTP-date values", () => {
        expect(parseRetryAfter("5")).toBe(5);
        expect(parseRetryAfter(" 12 ")).toBe(12);
        expect(parseRetryAfter("0")).toBe(0);
        expect(parseRetryAfter(null)).toBeUndefined();
        expect(parseRetryAfter(undefined)).toBeUndefined();
        expect(parseRetryAfter("")).toBeUndefined();
        expect(parseRetryAfter("abc")).toBeUndefined();
        expect(parseRetryAfter("-1")).toBeUndefined();
        expect(parseRetryAfter("1.5")).toBeUndefined();
        expect(parseRetryAfter("Wed, 32 Foo 2026 99:00:00 GMT")).toBeUndefined();
        const now = Date.parse("2026-12-01T10:00:00Z");
        expect(parseRetryAfter("Tue, 01 Dec 2026 10:00:10 GMT", now)).toBe(10);
        expect(parseRetryAfter("Tue, 01 Dec 2026 09:00:00 GMT", now)).toBe(0);
    });

    test("the retry delay falls back to 5 s and is clamped to 1-30 s", () => {
        expect(accessRetryDelaySeconds(undefined)).toBe(5);
        expect(accessRetryDelaySeconds(7)).toBe(7);
        expect(accessRetryDelaySeconds(0)).toBe(1);
        expect(accessRetryDelaySeconds(3600)).toBe(30);
    });

    test("ApiError carries status, code, Retry-After and the calm message; other 503s are unchanged", async () => {
        signedInBackend({
            "GET /api/x": UNAVAILABLE,
            "GET /api/y": { status: 503, body: { message: "Service unavailable" }, headers: { "Retry-After": "5" } },
        });
        const access = await apiRequest("/api/x").catch((e: unknown) => e as ApiError);
        expect(access).toBeInstanceOf(ApiError);
        expect(access).toMatchObject({ status: 503, code: "ACCESS_UNAVAILABLE", retryAfterSeconds: 1, message: ACCESS_UNAVAILABLE_MESSAGE, isAccessUnavailable: true });
        const other = await apiRequest("/api/y").catch((e: unknown) => e as ApiError);
        expect(other).toMatchObject({ status: 503, code: undefined, retryAfterSeconds: 5, message: "Something went wrong. Please try again.", isAccessUnavailable: false });
    });
});

describe("a read answered 503 ACCESS_UNAVAILABLE", () => {
    test("shows the retrying message, retries after Retry-After and then shows the data, without signing out", async () => {
        let failures = 1;
        const { calls } = backend({ "GET /api/admin/agents": () => (failures-- > 0 ? UNAVAILABLE : { status: 200, body: AGENTS }) });
        renderApp("/agents");
        const status = await screen.findByText(ACCESS_RETRYING_MESSAGE, {}, RENDER_STEP);
        expect(status.closest("[role=status]")).not.toBeNull();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(await screen.findByRole("table", { name: "Agents" }, WAIT)).toBeInTheDocument();
        expect(agentGets(calls)).toHaveLength(2);
        expect(screen.getByTestId("admin-name")).toBeInTheDocument();
        expect(signOutCalls()).toHaveLength(0);
        expect(calls.filter((c) => c.path === "/auth/me")).toHaveLength(1);
    });

    test("after the bounded retries it shows the message with a manual Try again, which loads again", { timeout: 20000 }, async () => {
        let failing = true;
        const { calls } = backend({ "GET /api/admin/agents": () => (failing ? UNAVAILABLE : { status: 200, body: AGENTS }) });
        renderApp("/agents");
        const user = userEvent.setup();
        const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 12000 });
        expect(screen.getByText(ACCESS_UNAVAILABLE_MESSAGE)).toBeInTheDocument();
        expect(agentGets(calls)).toHaveLength(4); // the first read + 3 automatic retries
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(agentGets(calls)).toHaveLength(4); // no more automatic retries
        expect(signOutCalls()).toHaveLength(0);
        expect(screen.queryByRole("heading", { name: "Sign in to EMOPS" })).toBeNull();
        failing = false;
        await user.click(retry);
        expect(await screen.findByRole("table", { name: "Agents" }, WAIT)).toBeInTheDocument();
        expect(agentGets(calls)).toHaveLength(5);
    });

    test("a 401 still signs out", async () => {
        backend({ "GET /api/admin/agents": { status: 401, body: { message: "Unauthorized" } } });
        renderApp("/agents");
        expect(await screen.findByRole("heading", { name: "Sign in to EMOPS" }, WAIT)).toBeInTheDocument();
    });

    test("a 403 is unchanged: the server's message, no retry, no sign-out", async () => {
        const { calls } = backend({ "GET /api/admin/agents": { status: 403, body: { message: "Forbidden" } } });
        renderApp("/agents");
        expect(await screen.findByRole("alert", {}, RENDER_STEP)).toHaveTextContent("Forbidden");
        await new Promise((resolve) => setTimeout(resolve, 1200));
        expect(agentGets(calls)).toHaveLength(1);
        expect(screen.getByTestId("admin-name")).toBeInTheDocument();
    });
});

describe("a write answered 503 ACCESS_UNAVAILABLE", () => {
    test("shows the access message in the dialog and is never repeated automatically", async () => {
        const { calls } = backend({
            "GET /api/admin/agents": { status: 200, body: AGENTS },
            [`PATCH /api/admin/agents/${AGENT_ID}/status`]: UNAVAILABLE,
        });
        renderApp("/agents");
        const user = userEvent.setup();
        await user.click(await screen.findByRole("button", { name: "Make inactive Nimal Perera" }, RENDER_STEP));
        const dialog = await screen.findByRole("dialog", { name: "Make agent inactive" });
        await user.click(within(dialog).getByRole("button", { name: "Make inactive" }));
        expect(await within(dialog).findByRole("alert")).toHaveTextContent(ACCESS_UNAVAILABLE_MESSAGE);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
        expect(screen.getByRole("dialog", { name: "Make agent inactive" })).toBeInTheDocument();
        expect(screen.getByTestId("admin-name")).toBeInTheDocument();
        expect(signOutCalls()).toHaveLength(0);
    });
});

describe("session and notifications", () => {
    test("a 503 ACCESS_UNAVAILABLE on the start-up profile load is retried, not a sign-out", async () => {
        let failures = 1;
        backend({ "GET /auth/me": () => (failures-- > 0 ? UNAVAILABLE : { status: 200, body: { user: ADMIN } }) });
        renderApp("/");
        expect(await screen.findByTestId("admin-name", {}, WAIT)).toBeInTheDocument();
        expect(signOutCalls()).toHaveLength(0);
    });

    test("the bell's poll skips a 503 quietly; its list shows the calm message", async () => {
        const { calls } = backend({
            "GET /api/admin/notifications/unread-count": UNAVAILABLE,
            "GET /api/admin/notifications": UNAVAILABLE,
        });
        renderApp("/");
        await screen.findByTestId("admin-name", {}, RENDER_STEP);
        await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/notifications/unread-count")).toBe(true));
        expect(screen.queryByRole("alert")).toBeNull();
        expect(signOutCalls()).toHaveLength(0);
        const user = userEvent.setup();
        await user.click(screen.getByRole("button", { name: "Notifications" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(ACCESS_UNAVAILABLE_MESSAGE);
        expect(screen.getByTestId("admin-name")).toBeInTheDocument();
    });
});
