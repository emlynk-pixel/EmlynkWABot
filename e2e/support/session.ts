import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- settings

export function requiredEnv(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set. Copy e2e/.env.e2e.example to e2e/.env.e2e and fill it in (see e2e/README.md).`);
    return value;
}

// Same-origin API calls (the Vite dev server proxies /auth and /api to the backend), unless E2E_API_URL says otherwise.
export function apiOrigin(baseURL: string): string {
    return (process.env.E2E_API_URL || new URL(baseURL).origin).replace(/\/$/, "");
}

// ---------------------------------------------------------------- step screenshots

// Every step saves a full-page screenshot under e2e/artifacts/<run>/NN-<name>.png.
export class Shots {
    readonly dir: string;
    private n = 0;
    constructor(runTag: string) {
        this.dir = join(here, "..", "artifacts", `run-${runTag}`);
        mkdirSync(this.dir, { recursive: true });
    }
    async take(page: Page, name: string): Promise<string> {
        this.n += 1;
        const file = join(this.dir, `${String(this.n).padStart(2, "0")}-${name.replace(/[^a-z0-9-]+/gi, "-").toLowerCase()}.png`);
        await page.screenshot({ path: file, fullPage: true }).catch(() => {});
        await test.info().attach(name, { path: file, contentType: "image/png" }).catch(() => {});
        return file;
    }
}

// ---------------------------------------------------------------- the signed-in session's bearer token

// The admin app sends the Supabase access token as Authorization: Bearer on every API call
// (admin/src/api/client.ts). The latest one seen is kept, so API calls made by the test (counts,
// cleanup) use the same session, also after Supabase refreshes the token.
export class TokenTracker {
    token: string | null = null;
    attach(page: Page): void {
        page.context().on("request", (request) => {
            const auth = request.headers()["authorization"];
            if (auth?.startsWith("Bearer ")) this.token = auth.slice("Bearer ".length);
        });
    }
    headers(): Record<string, string> {
        if (!this.token) throw new Error("No API token was captured from the signed-in session.");
        return { Authorization: `Bearer ${this.token}`, Accept: "application/json" };
    }
}

export async function apiGet<T>(request: APIRequestContext, origin: string, tokens: TokenTracker, path: string): Promise<T> {
    const response = await request.get(`${origin}${path}`, { headers: tokens.headers() });
    if (!response.ok()) throw new Error(`GET ${path} -> ${response.status()} ${await response.text().catch(() => "")}`.slice(0, 500));
    return (await response.json()) as T;
}

export async function apiPost<T>(request: APIRequestContext, origin: string, tokens: TokenTracker, path: string, body: unknown): Promise<{ status: number; data: T }> {
    const response = await request.post(`${origin}${path}`, { headers: { ...tokens.headers(), "Content-Type": "application/json" }, data: body });
    const data = (await response.json().catch(() => ({}))) as T;
    return { status: response.status(), data };
}

// ---------------------------------------------------------------- login

export async function login(page: Page, email: string, password: string): Promise<void> {
    await page.goto("login");
    await expect(page.getByRole("heading", { name: "Sign in to EMOPS" })).toBeVisible();
    await page.getByLabel("Email").fill(email);
    // exact: the "Show password" toggle's name also contains "password".
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 60_000 });
}

// ---------------------------------------------------------------- import rollback (cleanup)

const IMPORT_BASE = "/api/admin/settings/sheet-sync/import";

type RollbackPreview = { status: string; canStart: boolean; blockedReason: string | null; keyAvailable: boolean; summary: { eligible: number; conflicts: number; total: number } };
type RollbackReport = { status: string; done: boolean; counts: { total: number; reverted: number; conflicts: number; skipped: number; remaining: number } };

// Rolls back ONE import by id through the app's own rollback API (the same calls ImportRollbackPanel.tsx makes):
// preview -> confirm with the previewed number -> continue until done. An import still committing is aborted
// first (its rows are kept, then rolled back). Returns a short log for the report.
export async function rollbackImportViaApi(request: APIRequestContext, origin: string, tokens: TokenTracker, importId: string): Promise<string[]> {
    const log: string[] = [];
    const id = encodeURIComponent(importId);
    let preview = await apiGet<RollbackPreview>(request, origin, tokens, `${IMPORT_BASE}/${id}/rollback/preview`);
    log.push(`preview: status=${preview.status} blocked=${preview.blockedReason} eligible=${preview.summary.eligible} conflicts=${preview.summary.conflicts}`);
    if (preview.blockedReason === "IMPORT_STILL_COMMITTING") {
        const abort = await apiPost(request, origin, tokens, `${IMPORT_BASE}/${id}/abort`, {});
        log.push(`abort -> ${abort.status}`);
        preview = await apiGet<RollbackPreview>(request, origin, tokens, `${IMPORT_BASE}/${id}/rollback/preview`);
        log.push(`preview after abort: status=${preview.status} blocked=${preview.blockedReason} eligible=${preview.summary.eligible}`);
    }
    if (preview.blockedReason === "ALREADY_ROLLED_BACK" || preview.blockedReason === "NOTHING_TO_ROLL_BACK") return log;
    const resuming = preview.status === "ROLLING_BACK";
    if (!resuming && (!preview.canStart || preview.summary.eligible === 0)) {
        log.push("nothing that can be rolled back");
        return log;
    }
    let run = await apiPost<RollbackReport>(request, origin, tokens, `${IMPORT_BASE}/${id}/rollback`, { confirm: true, expectedEligible: resuming ? null : preview.summary.eligible });
    for (let i = 0; i < 100 && run.status < 300 && !run.data.done; i++) {
        run = await apiPost<RollbackReport>(request, origin, tokens, `${IMPORT_BASE}/${id}/rollback`, { confirm: true, expectedEligible: null });
    }
    log.push(`rollback -> HTTP ${run.status} status=${run.data.status} done=${run.data.done} reverted=${run.data.counts?.reverted} conflicts=${run.data.counts?.conflicts}`);
    return log;
}
