// Break-glass restore of the access configuration (Phase 6a, src/access/accessConfigRestore.js).
//
//   node scripts/accessBreakGlass.js --owner-email <email> --to-baseline --reason "<text>"            dry run
//   node scripts/accessBreakGlass.js --owner-email <email> --revision <id> --reason "<text>" --apply  restore
//
// Without --apply: a dry run in a READ ONLY transaction (same checks, counts only, nothing written).
// With --apply: in one transaction the five configuration tables are replaced wholesale by the code baseline
// or by the snapshot of the given access_config_revision row (every user's overrides included), the OWNER's
// own overrides are removed, the before-state is recorded as a revision, the settings version goes up by 1
// and an ACCESS_CONFIG_RESTORE audit row is written with the OWNER as its admin. No public."user" row is
// ever written. Refused unless the email belongs to an existing ACTIVE OWNER.
//
// Run by hand only: no npm script, deploy hook or route runs it. Needs DATABASE_URL from the environment
// (server only). Prints ids and counts only; never the connection string, an email or other user data.

import "dotenv/config";
import { parseArgs } from "node:util";

import { AccessRestoreError, restoreAccessConfig } from "../src/access/accessConfigRestore.js";
import { AccessConfigWriteError } from "../src/access/accessConfigWriter.js";

class UsageError extends Error {}

function parse() {
    const { values } = parseArgs({
        options: {
            "owner-email": { type: "string" },
            "to-baseline": { type: "boolean", default: false },
            revision: { type: "string" },
            reason: { type: "string" },
            apply: { type: "boolean", default: false },
        },
        strict: true,
    });
    const email = values["owner-email"]?.trim();
    if (!email) throw new UsageError("--owner-email is required");
    if (values["to-baseline"] === Boolean(values.revision)) throw new UsageError("Give exactly one of --to-baseline or --revision <id>");
    if (values.revision && !/^\d{1,18}$/.test(values.revision.trim())) throw new UsageError("--revision must be a revision id (digits)");
    if (!values.reason?.trim()) throw new UsageError("--reason is required");
    return { email, source: values["to-baseline"] ? "baseline" : { revisionId: values.revision.trim() }, reason: values.reason.trim(), apply: values.apply };
}

const line = (counts) => `roles=${counts.roles} pairs=${counts.pairs} overrides=${counts.overrides} notificationTypes=${counts.notificationTypes} recipientRules=${counts.recipientRules}`;

let exitCode = 0;
let prisma = null;
try {
    const args = parse();
    ({ default: prisma } = await import("../src/config/prisma.js"));
    const owner = await prisma.user.findFirst({ where: { email: { equals: args.email, mode: "insensitive" } }, select: { adminId: true, role: true, status: true } });
    if (!owner || owner.role !== "OWNER" || owner.status !== "ACTIVE") throw new AccessRestoreError("OWNER_REQUIRED", "The email does not belong to an existing ACTIVE OWNER; nothing was written");
    const result = await restoreAccessConfig(prisma, { source: args.source, ownerAdminId: owner.adminId, reason: args.reason, apply: args.apply });
    console.log(`Owner: userId=${result.ownerAdminId}`);
    console.log(`Source: ${result.source}`);
    console.log(`Before: ${line(result.counts.before)}`);
    console.log(`After:  ${line(result.counts.after)} (owner overrides removed: ${result.counts.ownerOverridesRemoved})`);
    if (!result.apply) {
        console.log(`Dry run: nothing changed. --apply would move settings version ${result.versionBefore} -> ${result.versionAfter} (if anything differs).`);
    } else if (result.changed) {
        console.log(`Restored: settings version ${result.versionBefore} -> ${result.versionAfter}, before-state saved as revision ${result.revisionId}.`);
    } else {
        console.log(`Nothing to restore: the configuration already equals the source (settings version ${result.versionBefore}, nothing written).`);
    }
} catch (error) {
    const safe = error instanceof UsageError || error instanceof AccessRestoreError || error instanceof AccessConfigWriteError || error?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION";
    console.error(`Access configuration not restored: ${safe ? error.message : `Failed (${error?.name ?? "Error"}${error?.code ? ` ${error.code}` : ""})`}`);
    exitCode = 1;
} finally {
    await prisma?.$disconnect().catch(() => {});
}
process.exitCode = exitCode;
