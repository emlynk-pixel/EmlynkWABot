// Preload for running EXISTING suites with the Phase 4 permission gate ON for all 14 groups:
//   NODE_OPTIONS="--import=<file URL of this file>" node --test test/adminRbacAuth.test.js ...
// It registers (src/middleware/permissionGateRegistry.js) a permission runtime in enforce mode for every
// group, backed by its own in-memory PGlite with the Phase 2 migration and the baseline seed (plus one
// ACTIVE OWNER so the preflight passes). Every createAdminRouter() built without an explicit
// permissionGate then gets this gate, stacked before the existing requireRole checks. The suites' own
// databases and fakes are untouched. No real database, no .env.
//
// At exit it prints the gate's counters and fails the process if the gate ever answered 503 or erred.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";

import { migrationNames } from "./pgliteDatabase.js";
import { seedAccessBaseline } from "../../src/access/accessBaselineSeed.js";
import { createPermissionRuntime } from "../../src/access/permissionEnforcement.js";
import { ROUTE_GROUP_IDS } from "../../src/access/routeGroups.js";
import { setPermissionRuntimeProvider } from "../../src/middleware/permissionGateRegistry.js";

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "prisma", "migrations");

// The raw-query surface the resolver, the preflight and the seed use, directly on PGlite (no socket).
const adapt = (pg) => ({
    $queryRawUnsafe: async (sql, ...params) => (await pg.query(sql, params)).rows,
    $executeRawUnsafe: async (sql, ...params) => (await pg.query(sql, params)).affectedRows ?? 0,
    $transaction: (fn) => pg.transaction((tx) => fn(adapt(tx))),
});

const pg = await PGlite.create();
await pg.exec(`SET TIME ZONE 'UTC'; CREATE ROLE anon; CREATE ROLE authenticated; CREATE TABLE "_prisma_migrations" ("id" VARCHAR(36) PRIMARY KEY);`);
for (const name of migrationNames()) await pg.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, name, "migration.sql"), "utf8"));
const db = adapt(pg);
await seedAccessBaseline(db, { apply: true });
await pg.query(`INSERT INTO "user" ("admin_id","auth_user_id","name","email","role","status","created_date","updated_date") VALUES ('gate-owner','00000000-0000-4000-8000-0000000000ff','Owner','gate-owner@example.invalid','OWNER','ACTIVE',now(),now())`);

const quiet = { warn() {}, info() {} };
const runtime = createPermissionRuntime({
    env: { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ROUTE_GROUP_IDS.join(",") },
    db,
    logger: quiet,
    startPreflight: false,
    notify: async () => ({ created: 0 }),
});
const preflight = await runtime.preflight.run();
if (preflight.status !== "passed") throw new Error(`gate harness: preflight ${preflight.status} (${preflight.check})`);
setPermissionRuntimeProvider(() => runtime, { replace: true });

const sum = (counts) => Object.values(counts).reduce((total, n) => total + n, 0);
process.on("exit", () => {
    const { gate } = runtime.statsSnapshot();
    const file = path.basename(process.argv[1] ?? "");
    const unavailable = sum(gate.unavailable503);
    if (sum(gate.checked) || unavailable || gate.errors) {
        process.stderr.write(`[gate on] ${file}: checked=${sum(gate.checked)} denied=${sum(gate.denied)} 503=${unavailable} errors=${gate.errors}\n`);
    }
    if (unavailable || gate.errors) process.exitCode = 1;
});
