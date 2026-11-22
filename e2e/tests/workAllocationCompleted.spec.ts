import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { join } from "node:path";
import { buildTestSheet, writeTestSheet, type ExpectedView, type TestSheet } from "../support/testSheet";
import { apiGet, apiOrigin, login, requiredEnv, rollbackImportViaApi, Shots, TokenTracker } from "../support/session";

// Work Allocation "Completed" tab + bulk import OFFICER_NOT_FOUND warning, end to end, against the
// LOCAL app (backend + admin dev server, using the database in the root .env). See e2e/README.md.
//
// The flow is one story, so the tests share ONE browser context and run in order (serial):
//   1. login
//   2. Work Allocation: tabs, counts, each tab loads
//   3. Settings > Google Sheet Sync > Upload: preview (Officers not found), confirm, result
//      (this tab keeps the result dialog open, so the import can be rolled back from the UI at the end)
//   4. Work Allocation (a second tab, same session): each test candidate is in the right view; counts moved
//   5. existing features: Analyst dropdown, search box
//   6. rollback of THIS run's import (UI), candidates gone
// afterAll: if the import was committed and not rolled back by step 6, it is rolled back through the
// app's rollback API with the same session. Only the import id returned by THIS run's preview is touched.

type View = "Unallocated" | "Allocated" | "Completed";
const VIEW_LABEL: Record<ExpectedView, View> = { UNALLOCATED: "Unallocated", ALLOCATED: "Allocated", COMPLETED: "Completed" };
const VIEWS: View[] = ["Unallocated", "Allocated", "Completed"];
const STATUS_PARAM: Record<View, string> = { Unallocated: "UNALLOCATED", Allocated: "ALLOCATED", Completed: "COMPLETED" };

type Counts = { unallocated: number; completed: number | null };

const state: {
    context: BrowserContext | null;
    importPage: Page | null;
    workPage: Page | null;
    tokens: TokenTracker;
    shots: Shots | null;
    sheet: TestSheet | null;
    sheetPath: string | null;
    origin: string;
    userFirstName: string | null;
    before: Counts | null;
    importId: string | null;
    committed: boolean;
    rolledBack: boolean;
    failed: boolean;
} = {
    context: null, importPage: null, workPage: null, tokens: new TokenTracker(), shots: null, sheet: null, sheetPath: null,
    origin: "", userFirstName: null, before: null, importId: null, committed: false, rolledBack: false, failed: false,
};

const shot = (page: Page, name: string) => state.shots!.take(page, name);

// ---------------------------------------------------------------- Work Allocation helpers

const viewGroup = (page: Page) => page.getByRole("group", { name: "View" });
// The view buttons' names are their label plus an optional count ("Unallocated 12", "Completed 3").
const viewButton = (page: Page, view: View) => viewGroup(page).getByRole("button", { name: new RegExp(`^${view}(?![A-Za-z])`) });
const allocationTable = (page: Page) => page.getByRole("table", { name: "Candidates to allocate" });
const searchInput = (page: Page) => page.getByRole("combobox", { name: "Search candidates" });

const numberIn = (text: string): number | null => {
    const match = text.replace(/,/g, "").match(/(\d+)\s*$/);
    return match ? Number(match[1]) : null;
};

// The list has finished loading: the table or an empty state (never the loading spinner).
async function waitForList(page: Page): Promise<"table" | "empty"> {
    const table = allocationTable(page);
    const empty = page.getByText(/^(No candidates|All candidates are currently allocated|There are no candidates on this page)/);
    await expect(table.or(empty).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("status").filter({ hasText: /Loading (candidates|page)…/ })).toHaveCount(0, { timeout: 60_000 });
    return (await table.isVisible()) ? "table" : "empty";
}

// The admin app keeps its sign-in per browser tab (session storage), so the second tab signs in itself.
async function workTab(): Promise<Page> {
    if (!state.workPage) {
        state.workPage = await state.context!.newPage();
        await login(state.workPage, requiredEnv("E2E_EMAIL"), requiredEnv("E2E_PASSWORD"));
    }
    return state.workPage;
}

async function openWorkAllocation(page: Page): Promise<void> {
    await page.goto("work-allocation");
    await expect(page.getByRole("heading", { name: "Work Allocation", level: 1 })).toBeVisible();
    await waitForList(page);
}

async function openView(page: Page, view: View): Promise<"table" | "empty"> {
    await viewButton(page, view).click();
    await expect(viewButton(page, view)).toHaveAttribute("aria-pressed", "true");
    return waitForList(page);
}

// The counts on the view buttons (the Unallocated one always; Completed when the server sends it).
async function readCounts(page: Page): Promise<Counts> {
    await expect(viewButton(page, "Unallocated")).toHaveText(/\d\s*$/, { timeout: 60_000 });
    const unallocated = numberIn(await viewButton(page, "Unallocated").innerText());
    const completedText = await viewButton(page, "Completed").innerText();
    return { unallocated: unallocated ?? NaN, completed: numberIn(completedText) };
}

async function search(page: Page, text: string): Promise<"table" | "empty"> {
    const box = searchInput(page);
    await box.fill(text);
    // Wait for THIS search's list response: otherwise the previous search's result (or empty state)
    // can still be on screen when the list is read.
    const listed = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/work-allocation/candidates") && url.searchParams.get("search") === text && response.status() === 200;
    });
    // Enter submits the search (with no suggestion highlighted it just closes the list). Not Escape:
    // on a type="search" input with the list not open yet, Chromium clears the text.
    await box.press("Enter");
    await listed;
    await expect(page).toHaveURL(new RegExp(`[?&]search=${encodeURIComponent(text).replace(/%20/g, "(\\+|%20)")}`));
    return waitForList(page);
}

const rowFor = (page: Page, passport: string): Locator => allocationTable(page).getByRole("row").filter({ has: page.getByRole("link", { name: passport, exact: true }) });

// ---------------------------------------------------------------- setup / cleanup

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }: { browser: Browser }, testInfo) => {
    const baseURL = String(testInfo.project.use.baseURL);
    state.origin = apiOrigin(baseURL);
    state.context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 1000 }, acceptDownloads: false });
    await state.context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    state.importPage = await state.context.newPage();
    state.tokens.attach(state.importPage);
    state.shots = new Shots(String(Math.floor(Date.now() / 1000)));
});

test.afterEach(async ({}, testInfo) => {
    if (testInfo.status !== testInfo.expectedStatus) state.failed = true;
});

test.afterAll(async () => {
    const page = state.workPage ?? state.importPage;
    const log: string[] = [];
    try {
        // Only THIS run's import, and only if something was committed and the UI rollback did not finish.
        if (state.importId && state.committed && !state.rolledBack && page) {
            log.push(`cleanup: rolling back import ${state.importId} through the API`);
            log.push(...(await rollbackImportViaApi(page.request, state.origin, state.tokens, state.importId)));
        } else if (state.importId && !state.committed) {
            log.push(`cleanup: import ${state.importId} was only previewed; nothing was written`);
        }
        // The run's candidates must be gone, whichever way the rollback ran.
        if (state.importId && state.committed && state.sheet && page) {
            for (const view of VIEWS) {
                const list = await apiGet<{ pagination: { total: number } }>(page.request, state.origin, state.tokens,
                    `/api/admin/work-allocation/candidates?status=${STATUS_PARAM[view]}&page=1&search=${encodeURIComponent(`Run${state.sheet.runTag}`)}`);
                log.push(`after cleanup: ${view} has ${list.pagination.total} candidates of this run`);
                expect.soft(list.pagination.total, `${view}: test candidates left after the rollback`).toBe(0);
            }
        }
    } catch (error) {
        log.push(`cleanup FAILED: ${error instanceof Error ? error.message : String(error)}`);
        // eslint-disable-next-line no-console
        console.error(log.join("\n"));
        throw error;
    } finally {
        // eslint-disable-next-line no-console
        if (log.length) console.log(log.join("\n"));
        if (state.context) {
            await state.context.tracing.stop(state.failed && state.shots ? { path: join(state.shots.dir, "trace.zip") } : undefined).catch(() => {});
            await state.context.close().catch(() => {});
        }
    }
});

// ---------------------------------------------------------------- 1. login

test("1. login", async () => {
    const page = state.importPage!;
    const me = page.waitForResponse((r) => new URL(r.url()).pathname === "/auth/me" && r.request().method() === "GET" && r.ok(), { timeout: 60_000 });
    await page.goto("login");
    await shot(page, "login-page");
    await login(page, requiredEnv("E2E_EMAIL"), requiredEnv("E2E_PASSWORD"));
    const { user } = (await (await me).json()) as { user: { name?: string; role?: string } };
    state.userFirstName = user?.name?.trim().split(/\s+/)[0] || null;
    expect(["ADMIN", "OWNER"], "the E2E user must be an ADMIN (Settings > Google Sheet Sync > Upload is ADMIN only)").toContain(user?.role);
    await shot(page, "signed-in");
});

// ---------------------------------------------------------------- 2. Work Allocation before the import

test("2. Work Allocation: tabs, counts, each tab loads", async () => {
    const page = state.importPage!;
    await openWorkAllocation(page);
    const names = (await viewGroup(page).getByRole("button").allInnerTexts()).map((t) => t.replace(/[\d,\s]+$/, "").trim());
    expect(names).toEqual(["Unallocated", "Allocated", "Completed"]);
    state.before = await readCounts(page);
    expect(state.before.unallocated).not.toBeNaN();
    expect(state.before.completed, "the Completed tab shows a count").not.toBeNull();
    await shot(page, "work-allocation-before");
    for (const view of VIEWS) {
        const loaded = await openView(page, view);
        await shot(page, `before-tab-${view}-${loaded}`);
    }
});

// ---------------------------------------------------------------- 3. the import

test("3. import: preview shows Officers not found, confirm, result", async () => {
    const page = state.importPage!;

    // A Job Role that exists (an unknown one would create a new job type): E2E_JOB_ROLE, else the first active one.
    let jobRole = process.env.E2E_JOB_ROLE || "";
    if (!jobRole) {
        const types = await apiGet<{ items: { name: string; isActive: boolean }[] }>(page.request, state.origin, state.tokens, "/api/admin/job-types");
        jobRole = types.items.find((t) => t.isActive)?.name ?? "";
    }
    expect(jobRole, "no active job type to use as JOB ROLE (set E2E_JOB_ROLE)").not.toBe("");

    const selfOfficer = process.env.E2E_SELF_OFFICER === "1" ? state.userFirstName : null;
    state.sheet = buildTestSheet({ selfOfficer });
    state.sheetPath = join(state.shots!.dir, state.sheet.fileName);
    await writeTestSheet(state.sheet, jobRole, state.sheetPath);
    const sheet = state.sheet;
    const total = sheet.rows.length;
    test.info().annotations.push({ type: "run", description: `runTag=${sheet.runTag} file=${sheet.fileName} jobRole=${jobRole} rows=${total}` });

    await page.goto("settings/sheet-sync");
    await page.getByRole("button", { name: "Upload", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Upload: import candidates" });
    await expect(dialog).toBeVisible();
    await shot(page, "upload-dialog");

    const previewResponse = page.waitForResponse((r) => r.url().includes("/api/admin/settings/sheet-sync/import/preview") && r.request().method() === "POST", { timeout: 120_000 });
    await dialog.getByLabel("Candidate sheet (.xlsx)").setInputFiles(state.sheetPath);
    const response = await previewResponse;
    const preview = (await response.json()) as {
        importId?: string; code?: string; message?: string;
        summary?: { totalRows: number; new: number; existing: number; invalid: number; duplicates: number; conflicts: number; unknownJobRoles: number };
        unmatchedOfficers?: { name: string; rows: number }[];
    };
    await shot(page, "preview");
    expect(response.ok(), `preview refused: ${response.status()} ${preview.code ?? ""} ${preview.message ?? ""}`).toBe(true);
    state.importId = preview.importId ?? null;
    test.info().annotations.push({ type: "importId", description: String(state.importId) });
    expect(state.importId).toBeTruthy();

    // Safety: this run must only ever CREATE its own throwaway candidates. Anything else (an existing
    // passport, a conflict, an invalid row, a new job type) and the import is cancelled, nothing written.
    const s = preview.summary!;
    const safe = s.totalRows === total && s.new === total && s.existing === 0 && s.invalid === 0 && s.duplicates === 0 && s.conflicts === 0 && s.unknownJobRoles === 0;
    if (!safe) {
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        throw new Error(`Preview is not a clean ${total}-new-candidate import, cancelled without importing: ${JSON.stringify(s)}`);
    }

    // The warning: the unmatched officer, with its row count (rows e and f).
    const unmatchedRows = sheet.rows.filter((r) => r.officer === sheet.unmatchedOfficer).length;
    expect(preview.unmatchedOfficers ?? []).toContainEqual({ name: sheet.unmatchedOfficer, rows: unmatchedRows });
    const warning = dialog.getByRole("note", { name: "Officers not found" });
    await expect(warning).toBeVisible();
    await expect(warning).toContainText("will be imported Unallocated");
    await expect(warning.getByRole("listitem").filter({ hasText: `Officer "${sheet.unmatchedOfficer}" (${unmatchedRows} rows)` })).toBeVisible();
    // The final statuses the sheet asks for (soft: wording of the automatic actions list).
    const actions = dialog.getByRole("list", { name: "Automatic actions" });
    await expect.soft(actions).toContainText('VISA STATUS "Cancelled" → Cancelled (1 candidate)');
    await expect.soft(actions).toContainText('VISA STATUS "Departed" → Departed (2 candidates)');
    await expect.soft(actions).toContainText('VISA STATUS "Reject" → Rejected (1 candidate)');
    await warning.scrollIntoViewIfNeeded();
    await shot(page, "preview-officers-not-found");

    // Confirm.
    const finish = page.waitForResponse((r) => /\/import\/[^/]+\/finish$/.test(new URL(r.url()).pathname) && r.request().method() === "POST", { timeout: 300_000 });
    state.committed = true; // from here on, cleanup must roll back
    await dialog.getByRole("button", { name: /^Confirm import \(/ }).click();
    await shot(page, "committing");
    const finished = (await (await finish).json()) as { importId: string; status: string; counts?: { created?: number } };
    expect(finished.importId).toBe(state.importId);
    await expect(dialog.getByRole("status").filter({ hasText: /^Import completed/ })).toBeVisible({ timeout: 120_000 });
    expect(finished.status).toBe("COMPLETED");
    expect.soft(finished.counts?.created).toBe(total);

    // The result repeats the warning, in the past tense.
    const done = dialog.getByRole("note", { name: "Officers not found" });
    await expect(done).toBeVisible();
    await expect(done).toContainText("were imported Unallocated");
    await expect(done.getByRole("listitem").filter({ hasText: `Officer "${sheet.unmatchedOfficer}" (${unmatchedRows} rows)` })).toBeVisible();
    await shot(page, "import-result");
    // The dialog stays open on this tab: step 6 rolls back from its "Roll back this import…" button.
});

// ---------------------------------------------------------------- 4. placement

test("4. Work Allocation: each test candidate is in the right view; counts moved", async () => {
    test.skip(!state.committed, "the import did not run");
    const sheet = state.sheet!;
    const page = await workTab();
    await openWorkAllocation(page);

    const after = await readCounts(page);
    await shot(page, "work-allocation-after");
    const completedRows = sheet.rows.filter((r) => r.expected === "COMPLETED").length; // a, b, c, f
    const unallocatedRows = sheet.rows.filter((r) => r.expected === "UNALLOCATED").length; // d, e
    // Soft: on a shared database somebody else may change candidates during the run.
    expect.soft(after.completed! - state.before!.completed!, "Completed count increase").toBe(completedRows);
    expect.soft(after.unallocated - state.before!.unallocated, "Unallocated count increase").toBe(unallocatedRows);
    test.info().annotations.push({ type: "counts", description: `before=${JSON.stringify(state.before)} after=${JSON.stringify(after)}` });

    for (const view of VIEWS) {
        await openView(page, view);
        for (const row of sheet.rows) {
            const found = await search(page, row.passport);
            const expected = VIEW_LABEL[row.expected] === view;
            if (expected) {
                expect(found, `row ${row.key} (${row.label}) should be in ${view}`).toBe("table");
                await expect(rowFor(page, row.passport)).toHaveCount(1);
                if (view === "Unallocated") await expect(rowFor(page, row.passport)).toContainText("Unallocated");
                if (view === "Allocated" && state.userFirstName) await expect(rowFor(page, row.passport)).toContainText(state.userFirstName);
            } else {
                expect(found, `row ${row.key} (${row.label}) should NOT be in ${view}`).toBe("empty");
                await expect(page.getByText("No candidates match this search.")).toBeVisible();
            }
            await shot(page, `${view}-${row.key}-${expected ? "present" : "absent"}`);
        }
    }
});

// ---------------------------------------------------------------- 5. existing features

test("5. existing features: Analyst dropdown, search box", async () => {
    const page = await workTab();
    await openWorkAllocation(page);
    await expect(page.getByRole("combobox", { name: "Analyst", exact: true }), "no Analyst dropdown on Unallocated").toHaveCount(0);
    for (const view of ["Allocated", "Completed"] as const) {
        await openView(page, view);
        const analyst = page.getByRole("combobox", { name: "Analyst", exact: true });
        await expect(analyst).toBeVisible();
        await expect(analyst.getByRole("option", { name: "All Analysts" })).toHaveCount(1);
        await shot(page, `${view}-analyst-dropdown`);
        // Choosing an Analyst narrows the view (URL ?analyst=), and All Analysts clears it.
        const values = await analyst.locator("option:not([disabled])").evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
        if (values.length) {
            await analyst.selectOption(values[0]);
            await expect(page).toHaveURL(/[?&]analyst=/);
            await waitForList(page);
            await shot(page, `${view}-analyst-selected`);
            await page.getByRole("combobox", { name: "Analyst", exact: true }).selectOption("");
            await expect(page).not.toHaveURL(/[?&]analyst=/);
            await waitForList(page);
        }
    }
    // The search box: the run tag finds this run's Completed candidates; a nonsense term finds nothing.
    if (state.sheet && state.committed) {
        await openView(page, "Completed");
        await search(page, `Run${state.sheet.runTag}`);
        const expectedRows = state.sheet.rows.filter((r) => r.expected === "COMPLETED").length;
        await expect(allocationTable(page).getByRole("row").filter({ hasText: `Run${state.sheet.runTag}` })).toHaveCount(expectedRows);
        await shot(page, "search-run-tag-completed");
    }
    await search(page, `zzz-no-such-candidate-${Date.now()}`);
    await expect(page.getByText("No candidates match this search.")).toBeVisible();
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(page).not.toHaveURL(/[?&]search=/);
    await waitForList(page);
    await shot(page, "search-cleared");
});

// ---------------------------------------------------------------- 6. rollback (UI)

test("6. rollback of this run's import, candidates gone", async () => {
    test.skip(!state.committed, "nothing was imported");
    const page = state.importPage!;
    await page.bringToFront();
    const dialog = page.getByRole("dialog");
    // The result dialog of THIS import is still open on this tab (step 3).
    await dialog.getByRole("button", { name: "Roll back this import…" }).click();
    await expect(dialog.getByRole("heading", { name: "Roll back an import" })).toBeVisible();
    await expect(dialog.getByText(/Review what rolling back this import would do\./)).toBeVisible({ timeout: 60_000 });
    await shot(page, "rollback-preview");
    await dialog.getByRole("checkbox", { name: /^I understand that/ }).check();
    await dialog.getByRole("button", { name: /^Roll back [\d,]+ changes?$/ }).click();
    await expect(dialog.getByRole("status").filter({ hasText: /^The import was rolled back/ })).toBeVisible({ timeout: 300_000 });
    state.rolledBack = true;
    await shot(page, "rollback-report");
    await expect.soft(dialog.getByRole("status").filter({ hasText: "The import was rolled back." }), "every change reversed (none kept)").toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();

    // The run's candidates are gone from every view (the API check in afterAll repeats this).
    const work = await workTab();
    await work.bringToFront();
    await openWorkAllocation(work);
    for (const view of VIEWS) {
        await openView(work, view);
        expect(await search(work, `Run${state.sheet!.runTag}`), `${view}: no candidate of this run after the rollback`).toBe("empty");
        await shot(work, `after-rollback-${view}`);
    }
});
