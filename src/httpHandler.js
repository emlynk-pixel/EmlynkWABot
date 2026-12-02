// HTTP-only entry point (Phase 12, Step 5A): the Express app as a request
// handler, for a serverless platform (Vercel) that calls it per request.
//
// Importing this module builds the same app as src/app.js (createApp.js:
// same routes, middleware and security headers) and nothing else. It does
// not listen on a port, does not start the background submission worker
// and registers no signal handlers: a serverless function doesn't keep a
// process alive between requests, so a polling worker could never run there.
// Submissions recorded by the webhook wait in PostgreSQL for a worker
// running as a long-lived process (src/app.js; later its own Cloud Run
// service).
//
// src/app.js stays the entry point for a normal Node process (local
// development, Docker, Cloud Run): it adds app.listen(), the worker and the
// graceful shutdown around the same app.
//
// Same startup checks as src/app.js, but a failure throws instead of calling
// process.exit(), so the platform reports it for the function. The message
// names the variables only, never their values.
import "dotenv/config";
import { assertValidEnv } from "./config/env.js";
import { assertValidRuntime } from "./config/runtime.js";

assertValidRuntime();
assertValidEnv();

// Imported after the check: some modules read env vars when loaded.
const { createApp, establishPermissionRuntime, logPermissionMode } = await import("./createApp.js");
const { createSystemAlertReporter } = await import("./services/notificationEvents.js");

// The permission runtime, before the app is built (once per cold start): PERMISSIONS_ENFORCE read once and the
// access state read once (at most 5 s); with access changes saved (settings version > 0) a mode that would
// serve legacy answers is refused (src/access/permissionEnforcement.js, Phase 6a). This loads the database
// client at startup.
await establishPermissionRuntime();

// A 500 tells the Owner (System Alert, once a business day per issue); the database client is
// loaded only when that happens.
const app = createApp({ onServerError: createSystemAlertReporter({ getDb: async () => (await import("./config/prisma.js")).default }) });
// One line per cold start: the permission mode. The enforcement preflight (enforce mode only) starts when
// the app is built and re-runs lazily on requests; it leaves no timer or open handle behind.
logPermissionMode();

export default app;
