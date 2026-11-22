import { defineConfig, devices } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// End-to-end tests for the admin dashboard, run against a LOCALLY started app
// (backend `npm start` on :3000 + admin `npm run admin:dev` on :5173). See README.md.
//
// Settings come from the environment, or from e2e/.env.e2e (KEY=VALUE lines; never committed).
// A variable already set in the environment wins over the file.

const here = dirname(fileURLToPath(import.meta.url));

function loadEnvFile(path: string): void {
    if (!existsSync(path)) return;
    for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim();
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
        if (process.env[key] === undefined) process.env[key] = value;
    }
}
loadEnvFile(join(here, ".env.e2e"));

// The admin app is served under /admin/ (admin/vite.config.ts `base`, BrowserRouter basename).
// The trailing slash matters: page.goto("login") resolves to /admin/login.
const baseURL = (process.env.E2E_BASE_URL || "http://localhost:5173/admin/").replace(/\/?$/, "/");

export default defineConfig({
    testDir: "./tests",
    outputDir: "./test-results",
    // The flow is stateful (one import, then its rollback): one worker, in file order, no retries
    // (a retry would upload a second sheet).
    fullyParallel: false,
    workers: 1,
    retries: 0,
    forbidOnly: true,
    timeout: 10 * 60_000,
    expect: { timeout: 30_000 },
    reporter: [["list"], ["html", { outputFolder: "./playwright-report", open: "never" }]],
    use: {
        baseURL,
        headless: true,
        viewport: { width: 1440, height: 1000 },
        actionTimeout: 30_000,
        navigationTimeout: 60_000,
        // Explicit per-step screenshots go to e2e/artifacts/<run>/ (support/steps.ts); these are
        // Playwright's own end-of-test screenshot. The trace is recorded by the spec itself on its
        // shared browser context (saved only on failure), so Playwright's own tracing stays off.
        screenshot: "on",
        trace: "off",
        video: "off",
    },
    projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 1000 } } }],
});
