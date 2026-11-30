// Move the Visa Submission extraction from the day layout to the Job-folder layout
// (src/services/visaSubmissionFolderMigration.js):
//   VISA SUBMISSION/{date}/Plan B/{passportId}.pdf  ->  VISA SUBMISSION/{date}/{JobCode}/Plan B/{passportId}_Signed.pdf
//   VISA SUBMISSION/{date}/{JobCode}/Plan B/{passportId}.pdf  ->  .../Plan B/{passportId}_Signed.pdf   (renamed in the same pass;
//   *_Unsigned.pdf and *_Signed.pdf are never touched)
//   the day's Candidate_Details_/Extra_Details_{Client}.xlsx  ->  rebuilt per Job in VISA SUBMISSION/{date}/{JobCode}/
//
//   npm run visa:migrate-job-folders                 dry run (the default): prints the full plan, changes nothing
//   npm run visa:migrate-job-folders -- --apply      carries the plan out: copy, update records, rebuild Excel, delete old
//   ... --json                                       the plan (and result) as JSON instead of text
//
// The extraction records (visa_submission_extraction) are the mapping; an object no record points to is
// reported as unmapped and never touched. Old objects are deleted last, only once everything that depends on
// them has moved, so the old paths stay browsable until then. Running it again after a complete run finds
// nothing to do. Needs DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_BUCKET (server only).
// The plan names object paths, which contain passport numbers: keep the output to the operators.
// Run the dry run first, in each environment, and read it before --apply. Take a database backup first.

import "dotenv/config";
import { parseArgs } from "node:util";

import { applyVisaFolderMigration, planVisaFolderMigration } from "../src/services/visaSubmissionFolderMigration.js";
import { resolveBucket } from "../src/utils/resolveClients.js";

function databaseHost() {
    try {
        return new URL(process.env.DATABASE_URL).host;
    } catch {
        return "(DATABASE_URL not set or not a URL)";
    }
}

function printPlan(plan) {
    console.log(`Root: ${plan.root}`);
    console.log(`Dates with a folder: ${plan.dates.length}`);
    console.log(`Extraction records: ${plan.records} (already on the Job layout: ${plan.alreadyMigrated}; signed PDFs to rename to _Signed: ${plan.signedRenames})`);
    console.log(`\n1. Copies (${plan.copies.length})`);
    for (const c of plan.copies) console.log(`   ${c.from}\n     -> ${c.to}`);
    console.log(`\n2. Record updates, storage_path (${plan.rowUpdates.length})`);
    for (const u of plan.rowUpdates) console.log(`   ${u.id}: ${u.from} -> ${u.to}`);
    console.log(`\n3. Excel files rebuilt from the records (${plan.excel.length} Job folders)`);
    for (const g of plan.excel) console.log(`   ${g.folder} (Job ${g.jobCode}, ${g.candidateCount} candidates)\n     ${g.files.join("\n     ")}`);
    console.log(`\n4. Old objects deleted last (${plan.deletes.length})`);
    for (const key of plan.deletes) console.log(`   ${key}`);
    const { objects, records, missingSources } = plan.unmapped;
    console.log(`\nUnmapped (left as they are): ${objects.length} objects, ${records.length} records, ${missingSources.length} records whose file is missing`);
    for (const o of objects) console.log(`   object ${o.key} (${o.reason})`);
    for (const r of records) console.log(`   record ${r.id}: ${r.storagePath} (${r.reason})`);
    for (const r of missingSources) console.log(`   record ${r.id}: ${r.storagePath} (FILE_MISSING)`);
}

// The plan without the candidates' names and details (only the counts are printed).
const printable = (plan) => ({ ...plan, excel: plan.excel.map(({ candidates, ...rest }) => rest) });

async function main(prisma) {
    const { values } = parseArgs({
        options: {
            apply: { type: "boolean", default: false },
            "dry-run": { type: "boolean", default: false },
            json: { type: "boolean", default: false },
        },
        strict: true,
    });
    if (values.apply && values["dry-run"]) throw Object.assign(new Error("Use either --apply or --dry-run, not both."), { safe: true });
    const bucket = await resolveBucket();
    console.error(`Database: ${databaseHost()}  Mode: ${values.apply ? "APPLY" : "DRY RUN (nothing is changed)"}`);

    const plan = await planVisaFolderMigration({ db: prisma, bucket });
    if (values.json && !values.apply) {
        console.log(JSON.stringify({ mode: "dry-run", plan: printable(plan) }, null, 2));
        return;
    }
    if (!values.json) printPlan(plan);
    const nothing = !plan.copies.length && !plan.rowUpdates.length && !plan.excel.length && !plan.deletes.length;
    if (!values.apply) {
        console.log(nothing ? "\nDry run: nothing to migrate." : "\nDry run: nothing changed. Re-run with --apply to carry this plan out.");
        return;
    }
    if (nothing) {
        console.log(values.json ? JSON.stringify({ mode: "apply", plan: printable(plan), result: null }, null, 2) : "\nNothing to migrate.");
        return;
    }
    const result = await applyVisaFolderMigration({ db: prisma, bucket, plan, log: (line) => console.error(line) });
    if (values.json) {
        console.log(JSON.stringify({ mode: "apply", plan: printable(plan), result }, null, 2));
        return;
    }
    console.log(`\nDone: ${result.copied.length} copied (${result.copyFailed.length} failed), ${result.updated} records updated, `
        + `${result.excelWritten.length} Excel files written (${result.excelFailed.length} Job folders failed), `
        + `${result.deleted.length} old objects deleted (${result.deleteFailed.length} failed, ${result.keptBecauseOfFailures.length} kept because of a failure).`);
    if (result.copyFailed.length || result.excelFailed.length || result.deleteFailed.length) {
        console.log("Some items failed: fix the cause and run the script again (it continues where it stopped).");
        process.exitCode = 1;
    }
}

let exitCode = 0;
const { default: prisma } = await import("../src/config/prisma.js");
try {
    await main(prisma);
} catch (error) {
    // Validation messages are safe to show; anything else is reported by type only.
    const message = error?.safe || error?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? error.message : `Failed (${error?.name ?? "Error"}: ${error?.message ?? ""})`;
    console.error(`Migration stopped: ${message}`);
    exitCode = 1;
} finally {
    await prisma.$disconnect().catch(() => {});
}
process.exitCode = process.exitCode || exitCode;
