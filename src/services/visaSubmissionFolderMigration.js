// One-off move of the Visa Submission extraction from the day layout to the Job-folder layout
// (scripts/migrateVisaSubmissionToJobFolders.js runs it):
//   before  VISA SUBMISSION/{date}/Plan B/{passportId}.pdf                   and the day's Candidate_Details_/Extra_Details_{Client}.xlsx
//   after   VISA SUBMISSION/{date}/{JobCode}/Plan B/{passportId}_Signed.pdf  and VISA SUBMISSION/{date}/{JobCode}/{the two Excel files}
// The same pass also renames the signed PDFs already on the Job layout ({JobCode}/Plan B/{passportId}.pdf ->
// {passportId}_Signed.pdf; *_Unsigned.pdf and *_Signed.pdf are never renamed), in place: copy, record, delete last.
// The extraction records (visa_submission_extraction) say which Job each PDF was extracted for, so they are
// the mapping: a legacy object no record points to is reported as unmapped and never touched.
//
// planVisaFolderMigration reads only (storage lists, one database read) and returns the full plan.
// applyVisaFolderMigration carries it out, in this order, so the old paths stay browsable until the end:
//   1. copy every PDF to its new path (copyReplacing: Supabase's copy refuses an existing destination);
//   2. point each record's storage_path at the new path (only records whose copy succeeded);
//   3. rebuild each (date, Job) pair of Excel files from the database records, with the extraction's own
//      Excel functions (visaExtractionExcel.js: same names, same structure, rows in extraction order);
//   4. delete the old objects last: a PDF only when every record that pointed at it now points at a copy,
//      an old Excel file only when every record of its (date, Client) was moved and its Jobs' files rebuilt.
// Idempotent: a record already on the new layout is not planned again, a copy onto an existing destination
// replaces it with the same bytes, and a second run after a complete one finds nothing to do.
// No audit entry: audit_logs needs a signed-in user, which a script has not (the script prints the plan).

import { VISA_SUBMISSION_PLAN_FOLDER, VISA_SUBMISSION_ROOT } from "../config/visaSubmission.js";
import { isValidBusinessDate } from "../utils/businessDay.js";
import { safeErrorInfo } from "../utils/safeLog.js";
import { JOB_SELECT, jobSummaryView } from "./jobAssignmentReader.js";
import { upsertCandidateDetails, upsertExtraDetails, XLSX_CONTENT_TYPE } from "./visaExtractionExcel.js";
import {
    candidateDetailsFileName, clientFileNameOf, copyReplacing, extraDetailsFileName, extractionPdfPath, jobFolderNameOf, jobFolderPath,
    legacyPlanFolderPath, legacySignedPassportOf, listFolder, parseVisaObjectKey, planFolderPath, signedPdfFileName,
} from "./visaSubmissionStorage.js";

const LIST_MAX = 100_000;

const ADDITIONAL_DETAILS_SELECT = Object.freeze({
    tshirtSize: true, pantSize: true, shoeSize: true, englishKnowledge: true, canReadDrawings: true, teamLeadingSkills: true, otherLanguages: true,
});

const EXCEL_NAME = /^(Candidate_Details|Extra_Details)_(.+)\.xlsx$/;

async function listOrThrow(bucket, key) {
    const listed = await listFolder(bucket, key, { max: LIST_MAX });
    if (listed.error) throw Object.assign(new Error(`Storage listing failed: ${key}`), { cause: listed.error });
    return listed.entries;
}

// Every object of the legacy layout: Map(key -> { date, fileName }).
async function legacyObjects(bucket) {
    const objects = new Map();
    const dates = (await listOrThrow(bucket, VISA_SUBMISSION_ROOT)).filter((e) => e.type === "folder" && isValidBusinessDate(e.name)).map((e) => e.name);
    for (const date of dates) {
        const folder = legacyPlanFolderPath(date);
        const hasLegacyFolder = (await listOrThrow(bucket, `${VISA_SUBMISSION_ROOT}/${date}`)).some((e) => e.type === "folder" && e.name === VISA_SUBMISSION_PLAN_FOLDER);
        const entries = hasLegacyFolder ? await listOrThrow(bucket, folder) : [];
        for (const entry of entries) {
            if (entry.type === "file") objects.set(`${folder}/${entry.name}`, { date, fileName: entry.name });
            else objects.set(`${folder}/${entry.name}/`, { date, fileName: `${entry.name}/`, folder: true });
        }
    }
    return { dates, objects };
}

const byExtraction = (a, b) => a.extractedAt - b.extractedAt || (a.passportId < b.passportId ? -1 : a.passportId > b.passportId ? 1 : 0);

// The full plan; nothing is written. Objects in a target folder that already exist are listed per copy
// (`replaces`) so the operator sees what a copy would overwrite.
export async function planVisaFolderMigration({ db, bucket }) {
    const { dates, objects } = await legacyObjects(bucket);
    const rows = await db.visaSubmissionExtraction.findMany({
        select: {
            id: true, passportId: true, jobId: true, documentId: true, clientName: true, storagePath: true, extractedAt: true,
            job: { select: JOB_SELECT },
            candidate: { select: { passportId: true, firstName: true, otherName: true, additionalDetails: { select: ADDITIONAL_DETAILS_SELECT } } },
        },
        orderBy: [{ extractedAt: "asc" }, { id: "asc" }],
    });

    const rowUpdates = [];
    const unmappedRows = [];
    const missingSources = [];
    const copies = new Map();          // `${from}\n${to}` -> { from, to }
    const referencesOf = new Map();    // legacy key -> number of records pointing at it
    const groups = new Map();          // `${date}\n${jobId}` -> { date, job, rows: [] } (the Excel files to rebuild)
    const legacyClientGroups = new Map(); // `${date}\n${clientFileName}` -> { total, mapped }
    let alreadyMigrated = 0;
    let signedRenames = 0;
    const renameSources = new Set();   // Job-layout {passportId}.pdf keys found in storage and planned to be renamed
    const folderFiles = new Map();     // folder key -> Set of file names (listed once)
    const filesOf = async (folder) => {
        if (!folderFiles.has(folder)) folderFiles.set(folder, new Set((await listOrThrow(bucket, folder)).filter((e) => e.type === "file").map((e) => e.name)));
        return folderFiles.get(folder);
    };

    const groupOf = (date, job) => {
        const key = `${date}\n${job.id}`;
        if (!groups.has(key)) groups.set(key, { date, job, rows: [] });
        return groups.get(key);
    };

    for (const row of rows) {
        const parsed = parseVisaObjectKey(row.storagePath);
        if (!parsed) {
            unmappedRows.push({ id: row.id, storagePath: row.storagePath, reason: "UNKNOWN_LAYOUT" });
            continue;
        }
        if (parsed.layout === "JOB") {
            alreadyMigrated += 1;
            // Rebuilt with the moved ones when its (date, Job) has a legacy record too (below).
            groupOf(parsed.date, row.job).rows.push(row);
            // A signed PDF still named {passportId}.pdf: renamed in place to {passportId}_Signed.pdf.
            const passportId = parsed.area === "PLAN" ? legacySignedPassportOf(parsed.fileName) : null;
            if (passportId) {
                const folder = row.storagePath.slice(0, row.storagePath.lastIndexOf("/"));
                const to = `${folder}/${signedPdfFileName(passportId)}`;
                const files = await filesOf(folder);
                if (files.has(parsed.fileName)) {
                    copies.set(`${row.storagePath}
${to}`, { from: row.storagePath, to });
                    referencesOf.set(row.storagePath, (referencesOf.get(row.storagePath) ?? 0) + 1);
                    renameSources.add(row.storagePath);
                } else if (!files.has(signedPdfFileName(passportId))) {
                    missingSources.push({ id: row.id, storagePath: row.storagePath });
                    continue;
                }
                rowUpdates.push({ id: row.id, from: row.storagePath, to });
                signedRenames += 1;
            }
            continue;
        }
        const clientKey = `${parsed.date}\n${clientFileNameOf(row.clientName)}`;
        const client = legacyClientGroups.get(clientKey) ?? { total: 0, mapped: 0 };
        client.total += 1;
        legacyClientGroups.set(clientKey, client);

        const legacyFolder = planFolderPath(parsed.date, jobFolderNameOf(row.job.jobCode, row.job.id));
        const to = legacySignedPassportOf(parsed.fileName) ? extractionPdfPath(legacyFolder, legacySignedPassportOf(parsed.fileName)) : `${legacyFolder}/${parsed.fileName}`;
        if (!objects.has(row.storagePath)) {
            // Not in storage (removed by hand, or copied by an interrupted run that did not update the record):
            // the record is still moved when its new path exists; otherwise it is reported and left alone.
            const targetFolder = to.slice(0, to.lastIndexOf("/"));
            const present = (await listFolder(bucket, targetFolder, { max: LIST_MAX, search: to.split("/").at(-1) })).entries
                ?.some((e) => e.type === "file" && e.name === to.split("/").at(-1));
            if (!present) {
                missingSources.push({ id: row.id, storagePath: row.storagePath });
                continue;
            }
        } else {
            copies.set(`${row.storagePath}\n${to}`, { from: row.storagePath, to });
            referencesOf.set(row.storagePath, (referencesOf.get(row.storagePath) ?? 0) + 1);
        }
        rowUpdates.push({ id: row.id, from: row.storagePath, to });
        client.mapped += 1;
        const group = groupOf(parsed.date, row.job);
        group.rows.push(row);
        group.hasLegacy = true;
    }

    // Only the (date, Job) pairs that take a moved record are rebuilt; the others are left as they are.
    const excel = [...groups.values()].filter((g) => g.hasLegacy).map((g) => {
        const sorted = [...g.rows].sort(byExtraction);
        const clientName = sorted.at(-1).clientName;
        const clientFileName = clientFileNameOf(clientName);
        const folder = jobFolderPath(g.date, jobFolderNameOf(g.job.jobCode, g.job.id));
        return {
            date: g.date, jobId: g.job.id, jobCode: g.job.jobCode, clientName, primaryTrade: jobSummaryView(g.job).jobType?.name ?? "",
            folder,
            files: [`${folder}/${candidateDetailsFileName(clientFileName)}`, `${folder}/${extraDetailsFileName(clientFileName)}`],
            // One row per passport number (the Excel functions update a repeated one), in extraction order.
            candidates: sorted.map((r) => ({
                passportId: r.candidate?.passportId ?? r.passportId,
                firstName: r.candidate?.firstName ?? "",
                otherName: r.candidate?.otherName ?? null,
                additionalDetails: r.candidate?.additionalDetails ?? null,
            })),
        };
    });

    // Deletions (step 4). A PDF: every record that pointed at it is planned to move. An Excel file: its
    // (date, Client) has records and every one of them is planned to move.
    const deletes = [];
    const unmappedObjects = [];
    const recordsAt = new Map();
    for (const row of rows) recordsAt.set(row.storagePath, (recordsAt.get(row.storagePath) ?? 0) + 1);
    for (const [key, object] of objects) {
        if (object.folder) {
            unmappedObjects.push({ key, reason: "FOLDER" });
            continue;
        }
        const excelName = object.fileName.match(EXCEL_NAME);
        if (excelName) {
            const client = legacyClientGroups.get(`${object.date}\n${excelName[2]}`);
            if (client && client.total > 0 && client.mapped === client.total) deletes.push(key);
            else unmappedObjects.push({ key, reason: client ? "CLIENT_NOT_FULLY_MAPPED" : "NO_RECORD_FOR_CLIENT" });
            continue;
        }
        if (referencesOf.has(key) && referencesOf.get(key) === recordsAt.get(key)) deletes.push(key);
        else unmappedObjects.push({ key, reason: "NO_RECORD" });
    }

    // Job-layout renames: delete the old name once every record that pointed at it is planned to move.
    for (const key of renameSources) {
        if (referencesOf.get(key) === recordsAt.get(key)) deletes.push(key);
    }
    // Job-layout signed PDFs (old name) that no record points to: reported, never touched.
    const recordPaths = new Set(rows.map((r) => r.storagePath));
    for (const date of dates) {
        const dayEntries = await listOrThrow(bucket, `${VISA_SUBMISSION_ROOT}/${date}`);
        for (const job of dayEntries.filter((e) => e.type === "folder" && e.name !== VISA_SUBMISSION_PLAN_FOLDER)) {
            const folder = `${VISA_SUBMISSION_ROOT}/${date}/${job.name}/${VISA_SUBMISSION_PLAN_FOLDER}`;
            for (const name of await filesOf(folder)) {
                if (legacySignedPassportOf(name) && !recordPaths.has(`${folder}/${name}`)) unmappedObjects.push({ key: `${folder}/${name}`, reason: "NO_RECORD" });
            }
        }
    }

    return {
        root: VISA_SUBMISSION_ROOT,
        dates,
        records: rows.length,
        alreadyMigrated,
        signedRenames,
        copies: [...copies.values()],
        rowUpdates,
        excel: excel.map(({ candidates, ...rest }) => ({ ...rest, candidateCount: new Set(candidates.map((c) => c.passportId.toUpperCase())).size, candidates })),
        deletes,
        unmapped: { objects: unmappedObjects, records: unmappedRows, missingSources },
    };
}

// Carries out a plan (planVisaFolderMigration's result, made just before). Returns what was done and what
// failed; a failure of one item never deletes anything that depends on it.
export async function applyVisaFolderMigration({ db, bucket, plan, log = () => {} }) {
    const result = { copied: [], copyFailed: [], updated: 0, excelWritten: [], excelFailed: [], deleted: [], deleteFailed: [], keptBecauseOfFailures: [] };

    // 1. copies
    for (const { from, to } of plan.copies) {
        const outcome = await copyReplacing(bucket, from, to);
        if (outcome.ok) {
            result.copied.push({ from, to });
        } else {
            result.copyFailed.push({ from, to, error: safeErrorInfo(outcome.error).error });
            log(`copy failed: ${from} -> ${to}`);
        }
    }
    const copiedSet = new Set(result.copied.map((c) => `${c.from}\n${c.to}`));
    const copyPlanned = new Set(plan.copies.map((c) => `${c.from}\n${c.to}`));

    // 2. records: only those whose copy succeeded (or that needed no copy: the new path already existed).
    const updatable = plan.rowUpdates.filter((u) => !copyPlanned.has(`${u.from}\n${u.to}`) || copiedSet.has(`${u.from}\n${u.to}`));
    const notUpdated = plan.rowUpdates.filter((u) => !updatable.includes(u));
    for (const update of updatable) {
        // Only while it still points at the old path (another run may have moved it meanwhile).
        const { count } = await db.visaSubmissionExtraction.updateMany({ where: { id: update.id, storagePath: update.from }, data: { storagePath: update.to } });
        result.updated += count;
    }

    // 3. Excel, per (date, Job): a group with a record not moved is not rebuilt (its old files stay).
    const blockedJobs = new Set(notUpdated.map((u) => u.to.split("/").slice(0, 3).join("/")));
    const failedGroups = new Set();
    for (const group of plan.excel) {
        if (blockedJobs.has(group.folder)) {
            failedGroups.add(group.folder);
            result.excelFailed.push({ folder: group.folder, reason: "A record of this Job was not moved" });
            continue;
        }
        try {
            const details = await upsertCandidateDetails(null, group.candidates);
            const extra = await upsertExtraDetails(null, { clientName: group.clientName, primaryTrade: group.primaryTrade, candidates: group.candidates });
            for (const [path, buffer] of [[group.files[0], details], [group.files[1], extra]]) {
                const { error } = await bucket.upload(path, buffer, { contentType: XLSX_CONTENT_TYPE, upsert: true });
                if (error) throw Object.assign(new Error("upload failed"), { cause: error });
            }
            result.excelWritten.push(...group.files);
        } catch (error) {
            failedGroups.add(group.folder);
            result.excelFailed.push({ folder: group.folder, reason: safeErrorInfo(error).error });
            log(`excel failed: ${group.folder}`);
        }
    }

    // 4. deletions, last. Kept: a PDF any record of which was not moved; an old Excel file whose date has a
    // failed copy, record or rebuild (its rows may be needed again).
    const keptPdfs = new Set(notUpdated.map((u) => u.from));
    const troubledDates = new Set([...notUpdated.map((u) => parseVisaObjectKey(u.from)?.date), ...[...failedGroups].map((f) => f.split("/")[1])]);
    for (const key of plan.deletes) {
        const isExcel = EXCEL_NAME.test(key.split("/").at(-1));
        if ((isExcel && troubledDates.has(parseVisaObjectKey(key)?.date)) || (!isExcel && keptPdfs.has(key))) {
            result.keptBecauseOfFailures.push(key);
            continue;
        }
        const { error } = await bucket.remove([key]);
        if (error) result.deleteFailed.push({ key, error: safeErrorInfo(error).error });
        else result.deleted.push(key);
    }
    return result;
}
