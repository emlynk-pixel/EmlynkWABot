import express from "express";
import helmet from "helmet";
import authRoutes from "./routes/auth.js";
import whatsappRoutes from "./routes/whatsapp.js";
import { createAdminRouter } from "./routes/admin.js";
import { createErrorHandler } from "./middleware/errorHandler.js";
import { trustProxyHops } from "./config/env.js";
import { createAdminFrontendRouter, DEFAULT_ADMIN_DIST_DIR } from "./adminFrontend.js";
import { createPublicCandidateDetailsRouter, PUBLIC_CANDIDATE_DETAILS_PATH } from "./routes/publicCandidateDetails.js";
import { createTaskRouter } from "./routes/tasks.js";
import { establishProcessPermissionRuntime, formatModeLine, formatWritesLine, getProcessPermissionRuntime } from "./access/permissionEnforcement.js";
import { defaultPermissionRuntime, setPermissionRuntimeProvider } from "./middleware/permissionGateRegistry.js";

// Permissions (src/access/permissionEnforcement.js): one runtime per process, built on first use from
// PERMISSIONS_ENFORCE and PERMISSIONS_ENFORCE_GROUPS (read once). Registered here so routes/admin.js gets its
// gate (enforce mode only) without importing src/access; a test may register its own runtime first.
setPermissionRuntimeProvider(getProcessPermissionRuntime);
// Phase 6a startup guard: the process entries (src/app.js, src/httpHandler.js) await this BEFORE createApp(),
// so the runtime above is built from the access state read once at startup (a settings version > 0 refuses a
// mode that would serve legacy answers). Code that never calls it keeps the Phase 4 runtime.
export const establishPermissionRuntime = (options) => establishProcessPermissionRuntime(options);
// The shadow middleware (shadow or enforce mode), or null (off: nothing mounted, no per-request work).
export const createDefaultPermissionShadow = () => defaultPermissionRuntime()?.shadow ?? null;
// The startup line (src/app.js, src/httpHandler.js), e.g. `Permission mode: off (PERMISSIONS_ENFORCE=null)`.
// It names PERMISSIONS_ENFORCE's mode and the enforced group ids only, never another environment value.
// Phase 6b: the access-management writes state follows on its own line (ACCESS_MGMT_WRITES_ENABLED, never its value).
export function logPermissionMode(logger = console) {
    const runtime = defaultPermissionRuntime();
    if (runtime) logger.info(formatModeLine(runtime));
    if (runtime?.writesFlag) logger.info(formatWritesLine(runtime));
}

// Candidate documents are uploaded from the admin's browser straight to
// Supabase Storage, to a signed URL the API issues, so the admin page may
// connect there. A constant, not SUPABASE_URL: vercel.json serves the same
// CSP for the static admin pages and can't read the environment (a custom
// Supabase domain would have to be added in both places).
export const STORAGE_CONNECT_SRC = "https://*.supabase.co";

// Settings -> Google Sheet Sync -> Update Sheet (routes/candidateImport.js).
export const CANDIDATE_IMPORT_API_PATH = "/api/admin/settings/sheet-sync/import/";
// Settings -> Candidate Form: a save can carry a logo (routes/admin.js).
export const FORM_BRANDING_API_PATH = "/api/admin/settings/form-branding";

// Builds the Express app without starting a server, so tests can use it.
// Environment variables must already be loaded (src/app.js does that first).
// Options exist for tests: another admin build folder, fake-DB routers, and
// the /admin rate limiter (its default counts in PostgreSQL), and the public
// Candidate Extra Details router.
// onServerError: told about every 500 (the Owner's System Alert); the process entries
// (app.js, httpHandler.js) pass createSystemAlertReporter, the tests leave it unset.
// permissionShadow: the shadow-mode middleware or null (tests pass their own; the default reads
// PERMISSIONS_ENFORCE). It only observes: the admin router's role checks keep deciding.
export function createApp({ adminDistDir = DEFAULT_ADMIN_DIST_DIR, authRouter = authRoutes, adminApiRouter = createAdminRouter(), adminFrontendLimiter, publicCandidateRouter = createPublicCandidateDetailsRouter(), taskRouter = createTaskRouter(), onServerError = null, permissionShadow = createDefaultPermissionShadow() } = {}) {
    const app = express();

    // Don't advertise the framework (SEC-015).
    app.disable("x-powered-by");

    // Unset: no proxy is trusted. See config/env.js.
    const hops = trustProxyHops();
    if (hops !== null) {
        app.set("trust proxy", hops);
    }

    // Standard security headers (nosniff, frame denial, HSTS, a strict CSP
    // for anything rendered). The API only returns JSON and plain text.
    // blob: is allowed for images and frames only: the admin Review Detail
    // shows a document it fetched with the admin's token as a local blob: URL
    // (no storage URL or credential in the page). Scripts stay 'self' only.
    // worker-src: the Upload dialog's xlsx reader unzips in a Web Worker started from a blob: URL; without
    // this the browser blocks it and the dialog hangs. Same value as vercel.json (vercelConfig.test.js);
    // it is last, as helmet appends custom directives in this order.
    // connect-src: see STORAGE_CONNECT_SRC.
    app.use(helmet({
        contentSecurityPolicy: {
            directives: {
                "img-src": ["'self'", "data:", "blob:"],
                "frame-src": ["'self'", "blob:"],
                "connect-src": ["'self'", STORAGE_CONNECT_SRC],
                "worker-src": ["'self'", "blob:"],
            },
        },
    }));

    // Candidate Extra Details public form (candidate-form/, its own Vercel
    // project). Mounted before the global JSON parser so its own 16 KB limit
    // and CORS apply, and kept apart from /auth and /api/admin: a candidate
    // token is never a staff credential (routes/publicCandidateDetails.js).
    app.use(PUBLIC_CANDIDATE_DETAILS_PATH, publicCandidateRouter);

    const jsonBody = express.json({
        // Keep the raw bytes for WhatsApp signature verification.
        verify: (req, res, buffer) => {
            req.rawBody = buffer;
        },
    });
    // The bulk candidate import and the form branding parse their own, larger bodies, and only
    // once the admin router has authenticated the request; every other path keeps this parser
    // and its default limit.
    app.use((req, res, next) => (req.path.startsWith(CANDIDATE_IMPORT_API_PATH) || req.path === FORM_BRANDING_API_PATH ? next() : jsonBody(req, res, next)));

    app.use("/auth", authRouter);
    app.use("/whatsapp", whatsappRoutes);

    // Scheduled tasks (Cloud Scheduler, OIDC): the automatic recovery of interrupted imports (routes/tasks.js).
    // Disabled (404) unless its scheduler audience and invoker are configured.
    app.use("/api/tasks", taskRouter);

    // Admin dashboard API (a Supabase session of an ACTIVE application user required).
    // Shadow mode only (permissionShadow first): observes each response after it is sent; changes nothing.
    app.use("/api/admin", ...(permissionShadow ? [permissionShadow] : []), adminApiRouter);

    // Admin dashboard (built React app from admin/), same origin as /auth.
    app.use("/admin", createAdminFrontendRouter({ distDir: adminDistDir, ...(adminFrontendLimiter ? { apiLimiter: adminFrontendLimiter } : {}) }));

    app.get("/health", (req, res) => {
        res.json({
            status: "OK",
            message: "Emlynk backend is running..!"
        });
    });

    // Must be registered last: after the body parser and every route.
    app.use(createErrorHandler({ onServerError }));

    return app;
}
