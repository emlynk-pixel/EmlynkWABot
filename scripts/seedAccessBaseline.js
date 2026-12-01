// Insert the access baseline (six system roles, every role/permission pair, the settings version)
// into the tables of migration 20261201120000_access_management_tables (src/access/accessBaselineSeed.js).
//
//   node scripts/seedAccessBaseline.js            dry run: read-only, prints counts, changes nothing
//   node scripts/seedAccessBaseline.js --apply    insert the missing rows (ON CONFLICT DO NOTHING)
//
// Insert-only: never updates, deletes or truncates, so a row changed later (a pair set to
// granted = false, a role label, the settings version) is never overwritten; running it again
// changes nothing. Notification tables are not seeded. Never run by migrate, start, build or deploy.
//
// Needs DATABASE_URL from the environment (server only). Prints the database host and name and
// counts only; never the connection string, credentials or user data.

import "dotenv/config";
import { parseArgs } from "node:util";

import { AccessSeedError, seedAccessBaseline } from "../src/access/accessBaselineSeed.js";

function databaseTarget() {
    try {
        const url = new URL(process.env.DATABASE_URL);
        return `${url.hostname}:${url.port || "5432"}/${url.pathname.replace(/^\//, "")}`;
    } catch {
        return "(DATABASE_URL not set or not a URL)";
    }
}

function printReport(result) {
    const { baseline, before } = result;
    console.log(`Baseline: ${baseline.roles} roles, ${baseline.keys} keys, ${baseline.pairs} pairs, settings version ${baseline.version}`);
    const state = result.after ?? before;
    console.log(result.apply ? "After:" : "Current (dry run):");
    for (const [role, counts] of Object.entries(state.byRole)) {
        const was = before.byRole[role];
        const toInsert = result.apply ? result.inserted.pairsInsertedByRole[role] : was.pairsMissing;
        console.log(
            `  ${role.padEnd(18)} pairs=${counts.baselinePairs} granted=${counts.baselineGranted} denied=${counts.baselinePairs - counts.baselineGranted}`
            + ` | present=${counts.pairsPresent} ${result.apply ? "inserted" : "toInsert"}=${toInsert} differentFromBaseline=${counts.pairsDifferent}`
            + ` | roleRow=${counts.roleRowPresent ? "present" : "missing"}${counts.roleRowDifferent ? " (differs, kept)" : ""}`
        );
    }
    console.log(`  rows outside the baseline (kept): roles=${state.otherRoles} pairs=${state.otherPairs}`);
    console.log(`  access_settings_version: ${state.versionRowPresent ? state.version : "missing"}`);
    if (result.apply) {
        console.log(`Inserted: roles=${result.inserted.rolesInserted.length} pairs=${result.inserted.pairsInserted} versionRow=${result.inserted.versionInserted ? 1 : 0}`);
    } else {
        const roles = Object.values(before.byRole).filter((counts) => !counts.roleRowPresent).length;
        const pairs = Object.values(before.byRole).reduce((sum, counts) => sum + counts.pairsMissing, 0);
        console.log(`Dry run: nothing changed. --apply would insert roles=${roles} pairs=${pairs} versionRow=${before.versionRowPresent ? 0 : 1}`);
    }
}

let exitCode = 0;
let prisma = null;
try {
    const { values } = parseArgs({ options: { apply: { type: "boolean", default: false } }, strict: true });
    console.log(`Database: ${databaseTarget()}`);
    ({ default: prisma } = await import("../src/config/prisma.js"));
    printReport(await seedAccessBaseline(prisma, { apply: values.apply }));
} catch (error) {
    // Seed messages are safe to show; anything else is reported by type and code only.
    const message = error instanceof AccessSeedError || error?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
        ? error.message
        : `Failed (${error?.name ?? "Error"}${error?.code ? ` ${error.code}` : ""})`;
    console.error(`Access baseline not seeded: ${message}`);
    exitCode = 1;
} finally {
    await prisma?.$disconnect().catch(() => {});
}
process.exitCode = exitCode;
