// Must load before the app: supabase.js reads env vars at import time.
import "dotenv/config";
import { assertValidEnv } from "./config/env.js";
import { assertValidRuntime } from "./config/runtime.js";

// Fail fast on an unsupported Node version, a missing generated Prisma
// client, or a missing or malformed setting. The message names the
// variables only, never their values.
try {
    assertValidRuntime();
    assertValidEnv();
} catch (error) {
    console.error(error.message);
    process.exit(1);
}

// Imported after the check: some modules read env vars when loaded.
const { createApp, establishPermissionRuntime, logPermissionMode } = await import("./createApp.js");

const { startSubmissionWorker } = await import("./services/submissionQueue.js");
const { createShutdown } = await import("./shutdown.js");
const { default: prisma } = await import("./config/prisma.js");

const { createSystemAlertReporter } = await import("./services/notificationEvents.js");

// The permission runtime, before the app is built: PERMISSIONS_ENFORCE read once and the access state read
// once (at most 5 s); with access changes saved (settings version > 0) a mode that would serve legacy
// answers is refused (src/access/permissionEnforcement.js, Phase 6a).
await establishPermissionRuntime();

// A 500 tells the Owner (System Alert, once a business day per issue).
const app = createApp({ onServerError: createSystemAlertReporter({ getDb: () => prisma }) });
// One line: the permission mode (off | shadow | enforce, the enforced groups, the preflight status).
logPermissionMode();

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});

// Background processing of WhatsApp submissions (M1). It also resumes
// submissions left unfinished by a previous run.
const worker = startSubmissionWorker();

// Stop taking new work, let running work finish within a deadline below
// Docker's grace period, disconnect Prisma, exit (see shutdown.js).
const shutdown = createShutdown({ server, worker, db: prisma });
for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => shutdown(signal));
}
