import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, vi } from "vitest";
import type { ClientDetails, DocumentItem, DocumentList, Overview } from "../api/admin";
import { AppRoutes } from "../App";
import { AuthProvider } from "../auth/AuthProvider";
import { fakeAuth } from "./fakeSupabase";

export { fakeAuth };

// Synthetic users, tokens, clients and documents only.
// ADMIN: the application profile GET /auth/me returns for the session.
export const ADMIN = { userId: "admin-1", email: "admin@example.invalid", name: "Test Admin", role: "ADMIN", status: "ACTIVE" };

// Access tokens of test sessions (Supabase-style JWT shape; never checked).
export const SESSION_TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJzZXNzaW9uIn0.c2Vzc2lvbg";
let tokenCounter = 0;
export const newToken = () => `eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJuZXcifQ.t${++tokenCounter}`;

// The profile a role would get from GET /auth/me.
export const userWithRole = (role: string) => ({ ...ADMIN, role });

type Route = { status: number; body?: unknown; headers?: Record<string, string> };
type RouteHandler = Route | ((url: URL) => Route | Promise<Route>);
// Keys are "METHOD /path" (the path without the query string).
export type FetchRoutes = Record<string, RouteHandler>;

// Stub for the backend; records every request.
export function stubBackend(routes: FetchRoutes) {
    const calls: { method: string; path: string; url: URL; headers: Record<string, string>; body: unknown }[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(String(input), "http://localhost");
        const method = init.method ?? "GET";
        calls.push({ method, path: url.pathname + url.search, url, headers: (init.headers ?? {}) as Record<string, string>, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body ?? undefined });
        const route = routes[`${method} ${url.pathname}`];
        const { status, body, headers } = typeof route === "function" ? await route(url) : route ?? { status: 404, body: { message: "Not found" } };
        return new Response(JSON.stringify(body ?? {}), { status, headers: { "Content-Type": "application/json", ...headers } });
    });
    vi.stubGlobal("fetch", fetchMock);
    return { calls, fetchMock };
}

// A wait budget for ONE render step in a test that holds a request open and
// then releases it. The default 1 s is shared by a whole chain of steps
// (session restore, GET /auth/me, shell, page fetch, page render) and
// leaves almost no margin when 14 jsdom workers compete for 8 CPUs: the same
// steps take ~100 ms on an idle machine. A missing element still fails, only
// after this budget instead of 1 s. Used only where a test waits on a step
// that follows a held request.
export const RENDER_STEP = { timeout: 5000 } as const;

// Renders the app and waits until the Supabase session is restored and the
// console shell is up. Loading-state tests call this first, so "auth is
// ready" and "the page shows its loading state" are separate steps with
// their own waits instead of one chain racing a single 1 s budget.
export async function renderAppSignedIn(path: string) {
    const result = renderApp(path);
    await screen.findByTestId("admin-name", {}, RENDER_STEP);
    return result;
}

// The heading of the home page each role lands on (roles.ts landingPath). A page a role can't open
// takes it there (App.tsx AllowRoles) instead of showing a warning.
export const HOME_HEADING: Record<string, string> = {
    OWNER: "Overview", ADMIN: "Overview", TEAM_LEAD: "Overview", ANALYST: "Overview", JOB_HANDLER: "Jobs", REGISTRATION_DESK: "Add candidate",
};

// The role was taken to its own home page: no "Access Restricted" warning.
export async function expectRedirectedHome(role: string) {
    expect(await screen.findByRole("heading", { name: HOME_HEADING[role], level: 1 }, RENDER_STEP)).toBeInTheDocument();
    expect(screen.queryByText("Access Restricted")).toBeNull();
}

export function renderApp(initialPath = "/") {
    return render(
        <MemoryRouter initialEntries={[initialPath]}>
            <AuthProvider>
                <AppRoutes />
            </AuthProvider>
        </MemoryRouter>
    );
}

// The candidate job type choices (Settings > Job Types, active) + No Preferred Type.
export const JOB_TYPE_CHOICES = { jobTypes: ["Caregiver", "Driver", "Welder"], noPreference: { code: "NO_PREFERENCE", label: "No Preferred Type" } };

// Signed-in session: a Supabase session already in storage (as after a page
// reload) + GET /auth/me, plus any other routes.
export function signedInBackend(routes: FetchRoutes = {}) {
    fakeAuth.setSession(SESSION_TOKEN, ADMIN.email);
    return stubBackend({
        "GET /auth/me": { status: 200, body: { user: ADMIN } },
        "GET /api/admin/overview": { status: 200, body: OVERVIEW },
        "GET /api/admin/job-type-choices": { status: 200, body: JOB_TYPE_CHOICES },
        ...routes,
    });
}

// The five Document Submission requirements of a candidate (candidateService.js DOCUMENT_SUBMISSION_REQUIREMENTS);
// `present`: the keys on record.
export const REQUIRED_DOCUMENT_KEYS = ["MEDICAL", "SL_NORMAL_POLICE_REPORT", "SL_VERIFIED_POLICE_REPORT", "ROMANIA_POLICE_REPORT", "SCAN"] as const;
const REQUIRED_DOCUMENT_ROWS: Record<(typeof REQUIRED_DOCUMENT_KEYS)[number], { label: string; documentType: "MEDICAL" | "POLICE_REPORT" | "SCAN"; variant: string | null }> = {
    MEDICAL: { label: "Medical", documentType: "MEDICAL", variant: null },
    SL_NORMAL_POLICE_REPORT: { label: "SL Normal Police Report", documentType: "POLICE_REPORT", variant: "SL_NORMAL" },
    SL_VERIFIED_POLICE_REPORT: { label: "SL Verified Police Report", documentType: "POLICE_REPORT", variant: "SL_VERIFIED" },
    ROMANIA_POLICE_REPORT: { label: "Romania Police Report", documentType: "POLICE_REPORT", variant: "ROMANIA" },
    SCAN: { label: "Scan", documentType: "SCAN", variant: null },
};
export function requiredDocuments(present: readonly string[] = []) {
    return REQUIRED_DOCUMENT_KEYS.map((key) => ({ key, ...REQUIRED_DOCUMENT_ROWS[key], included: present.includes(key) }));
}
// The matching candidate.documentSubmission (ready: all five on record; completed: verified).
export function documentSubmissionOf(present: readonly string[] = [], verified = false) {
    return {
        ready: present.length === REQUIRED_DOCUMENT_KEYS.length,
        completed: verified,
        missing: REQUIRED_DOCUMENT_KEYS.filter((key) => !present.includes(key)).map((key) => ({ key, label: REQUIRED_DOCUMENT_ROWS[key].label })),
        verifiedAt: verified ? "2026-10-20T10:00:00.000Z" : null,
        verifiedBy: verified ? "Test Admin" : null,
    };
}

export const CLIENT_REF = { passportId: "N1234567", uniqueId: "0001", name: "KAMAL NIMAL PERERA" };

export const makeDocument = (overrides: Partial<DocumentItem> = {}): DocumentItem => ({
    documentId: "3f2b8c1e-0000-4000-8000-000000000001",
    documentType: "PASSPORT",
    processingStatus: "STORED",
    verificationStatus: "VERIFIED",
    ocrConfidence: 97.5,
    receivedDate: "2026-09-24T07:05:03.000Z",
    storedFilename: "passport.pdf",
    mimeType: "application/pdf",
    fileSize: 123456,
    client: CLIENT_REF,
    ...overrides,
});

// GET /api/admin/overview for an ADMIN (the "system" view).
export const OVERVIEW: Overview = {
    businessDate: "2026-09-25",
    view: "system",
    canChooseView: false,
    overview: {
        activeAllocated: 1428,
        jobAllocated: 312,
        policeReportsYetToReceive: { total: 57, byVariant: { ROMANIA: 21, SL_VERIFIED: 36 } },
        agreementsYetToReceive: 44,
        detailsNotCompleted: 91,
        newlyAllocated: 13,
        visaSubmissionCompleted: 208,
    },
    daily: { formSubmissions: 27, newlyAllocated: 9, callsTaken: 64 },
};

export function documentList(items: DocumentItem[], { page = 1, pageSize = 25, total = items.length } = {}): DocumentList {
    return {
        items,
        pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
        summary: { total, byVerificationStatus: { VERIFIED: total - 1, REVIEW_REQUIRED: 1 } },
    };
}

export const CLIENT_DETAILS: ClientDetails = {
    client: {
        passportId: "N1234567", uniqueId: "0001", name: "KAMAL NIMAL PERERA", firstName: "KAMAL NIMAL", otherName: "PERERA",
        dateOfBirth: "1990-03-12T00:00:00.000Z", placeOfBirth: "COLOMBO", passportExpiryDate: "2030-05-11T00:00:00.000Z",
        whatsappNumber: "0770000000", contactNumber: null, address: null, job: null,
        createdDate: "2026-09-20T00:00:00.000Z", updatedDate: "2026-09-24T00:00:00.000Z",
    },
    documents: [
        makeDocument({ documentId: "aaaa0000-0000-4000-8000-000000000001", documentType: "PASSPORT", verificationStatus: "REVIEW_REQUIRED" }),
        makeDocument({ documentId: "bbbb0000-0000-4000-8000-000000000002", documentType: "POLICE_REPORT", verificationStatus: "VERIFIED" }),
    ],
    pendingItems: [{ temporaryId: "tmp-9", documentType: "UNKNOWN", processingStatus: "UNDEFINED", receivedDate: "2026-09-25T01:00:00.000Z", client: null }],
    requiredDocuments: [
        { documentType: "PASSPORT", status: "REVIEW_REQUIRED", storedCount: 1, pendingCount: 0 },
        { documentType: "POLICE_REPORT", status: "VERIFIED", storedCount: 1, pendingCount: 0 },
        { documentType: "MEDICAL", status: "MISSING", storedCount: 0, pendingCount: 0 },
    ],
    missingDocumentTypes: ["MEDICAL"],
    complete: false,
    police: {
        latestSlip: null,
        latestReport: { documentId: "bbbb0000-0000-4000-8000-000000000002", receivedDate: "2026-09-24T07:05:03.000Z", verificationStatus: "VERIFIED", policeSubmittedDate: null },
        countdown: {
            status: "COMPLETED", submittedDate: null, dueDate: null, daysRemaining: null, slip: null,
            report: { documentId: "bbbb0000-0000-4000-8000-000000000002", receivedDate: "2026-09-24T07:05:03.000Z" }, slipAwaitingReview: false,
        },
        dateChanges: [],
    },
};
