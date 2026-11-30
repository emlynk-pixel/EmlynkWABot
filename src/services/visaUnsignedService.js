// Visa Submission: the unsigned merged file, saved next to the signed ones. The browser merges the PDFs
// locally (unchanged, visaSubmissionService.js manifest + slot streams) and, besides downloading it, uploads
// the merged PDF straight to storage (never through this API) at
//   VISA SUBMISSION/{today, Asia/Colombo}/{JobCode of the candidate's active Job}/Plan B/{passportId}_Unsigned.pdf
// replacing a file of that name. Two small JSON requests, like the document uploads (candidateService.js
// "direct uploads"):
//   1. createUnsignedUploadTarget: the server resolves the active Job and the path (never the browser) and
//      answers a signed upload URL for exactly that object, allowed to overwrite (upsert). No active Job, or
//      a declared size above VISA_UNSIGNED_MAX_FILE_SIZE: nothing is issued, { skipped: true, reason, message }
//      (the download itself is not affected).
//   2. The browser PUTs the file to that URL.
//   3. finalizeUnsignedUpload: the server checks the stored object (it exists, is a PDF and within the limit;
//      an object that is not is removed) and writes one audit entry.
// Not gated by the signed upload's prerequisites. Roles: VISA_SUBMISSION_ROLES (the routes); candidate scope:
// the routes resolve the stored passport ID within the user's scope first.

import crypto from "node:crypto";

import { VISA_SUBMISSION_PLAN_FOLDER, VISA_SUBMISSION_ROOT, VISA_UNSIGNED_MAX_FILE_SIZE } from "../config/visaSubmission.js";
import { businessDateOf, isValidBusinessDate } from "../utils/businessDay.js";
import { CandidateError } from "./candidateService.js";
import { jobFolderNameOf, parseBrowsePath, planFolderPath, relativeToRoot, unsignedPdfFileName, unsignedPdfPath } from "./visaSubmissionStorage.js";

export const VISA_UNSIGNED_AUDIT_ACTION = "VISA_SUBMISSION_UNSIGNED_SAVED";
export const UNSIGNED_SKIP = Object.freeze({ NO_ACTIVE_JOB: "NO_ACTIVE_JOB", TOO_LARGE: "TOO_LARGE" });
const PDF = "application/pdf";
const MB = 1024 * 1024;

const SKIP_MESSAGES = Object.freeze({
    NO_ACTIVE_JOB: "The candidate has no active Job, so the unsigned file was not saved to VISA SUBMISSION.",
    TOO_LARGE: `The merged file is larger than ${VISA_UNSIGNED_MAX_FILE_SIZE / MB} MB, so it was not saved to VISA SUBMISSION.`,
});
const skipped = (reason) => ({ skipped: true, reason, message: SKIP_MESSAGES[reason], maxFileSize: VISA_UNSIGNED_MAX_FILE_SIZE });

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const mimeTypeFrom = (value) => (typeof value === "string" ? value.split(";")[0].trim().toLowerCase() : "");

// POST …/visa-submission/unsigned/upload-target: { fileSize: bytes (> 0), mimeType: "application/pdf" }.
export function parseUnsignedTargetBody(body) {
    if (!isObject(body)) return { errors: [{ field: "body", message: "must be a JSON object" }] };
    const errors = [];
    if (!Number.isSafeInteger(body.fileSize) || body.fileSize <= 0) errors.push({ field: "fileSize", message: "must be the file size in bytes" });
    if (mimeTypeFrom(body.mimeType) !== PDF) errors.push({ field: "mimeType", message: "must be application/pdf" });
    return errors.length ? { errors } : { values: { fileSize: body.fileSize } };
}

// POST …/visa-submission/unsigned/finalize: { path: the `path` the upload target answered }.
export function parseUnsignedFinalizeBody(body) {
    if (!isObject(body)) return { errors: [{ field: "body", message: "must be a JSON object" }] };
    if (typeof body.path !== "string" || !body.path) return { errors: [{ field: "path", message: "must be the path from upload-target" }] };
    return { values: { path: body.path } };
}

// The candidate's active Job: the newest active assignment (jobAssignmentReader.js `current`, same order).
async function activeJobOf(db, passportId) {
    const [row] = await db.jobCandidate.findMany({
        where: { passportId, isActive: true },
        select: { job: { select: { id: true, jobCode: true } } },
        orderBy: [{ assignedAt: "desc" }, { createdAt: "desc" }, { jobId: "desc" }],
        take: 1,
    });
    return row?.job ?? null;
}

// passportId: the stored ID (routes/admin.js storedCandidateId: the user's scope is already applied).
// { skipped: false, uploadUrl, path, fileName, date, job: { jobId, jobCode }, maxFileSize } or a skip.
export async function createUnsignedUploadTarget({ db, bucket, passportId, fileSize, now = new Date() }) {
    const job = await activeJobOf(db, passportId);
    if (!job) return skipped(UNSIGNED_SKIP.NO_ACTIVE_JOB);
    if (fileSize > VISA_UNSIGNED_MAX_FILE_SIZE) return skipped(UNSIGNED_SKIP.TOO_LARGE);
    // Resolved once, here: the path of today's folder of the Job (Asia/Colombo date).
    const date = businessDateOf(now);
    const key = unsignedPdfPath(planFolderPath(date, jobFolderNameOf(job.jobCode, job.id)), passportId);
    const { data, error } = await bucket.createSignedUploadUrl(key, { upsert: true });
    // The path contains the passport number, so it stays out of the message.
    if (error || !data?.signedUrl) throw new Error(`Signed upload URL not created: ${error?.message ?? "no URL returned"}`);
    return {
        skipped: false,
        uploadUrl: data.signedUrl,
        path: relativeToRoot(key),
        fileName: unsignedPdfFileName(passportId),
        date,
        job: { jobId: job.id, jobCode: job.jobCode },
        maxFileSize: VISA_UNSIGNED_MAX_FILE_SIZE,
    };
}

const invalidPath = () => new CandidateError(400, "INVALID_PATH", "Invalid path");

// The path must be {date}/{a folder of one of the candidate's Jobs}/Plan B/{passportId}_Unsigned.pdf: never
// another candidate's file, another name or another folder.
async function checkedUnsignedPath(db, passportId, path) {
    const { relative, key, segments } = parseBrowsePath(path);
    if (segments.length !== 4) throw invalidPath();
    const [date, jobFolder, plan, fileName] = segments;
    if (!isValidBusinessDate(date) || plan !== VISA_SUBMISSION_PLAN_FOLDER || fileName !== unsignedPdfFileName(passportId)) throw invalidPath();
    const assignments = await db.jobCandidate.findMany({ where: { passportId }, select: { job: { select: { id: true, jobCode: true } } } });
    const job = assignments.map((a) => a.job).find((j) => jobFolderNameOf(j.jobCode, j.id) === jobFolder);
    if (!job) throw invalidPath();
    return { relative, key, date, fileName, job };
}

export async function finalizeUnsignedUpload({ db, bucket, actor, passportId, path }) {
    const { relative, key, date, fileName, job } = await checkedUnsignedPath(db, passportId, path);
    const info = await bucket.info(key);
    if (info.error || !info.data) {
        const status = String(info.error?.statusCode ?? info.error?.status ?? "");
        if (status === "404" || status === "400" || /not.?found/i.test(info.error?.message ?? "")) {
            throw new CandidateError(404, "UPLOAD_NOT_FOUND", "The uploaded file was not found. Save it again.");
        }
        throw new Error(`Unsigned upload not readable: ${info.error?.message ?? "no details"}`);
    }
    const size = Number(info.data.size);
    const storedType = mimeTypeFrom(info.data.contentType ?? info.data.mimetype);
    const refusal = !(size > 0) ? "The file is empty."
        : size > VISA_UNSIGNED_MAX_FILE_SIZE ? `The file is larger than ${VISA_UNSIGNED_MAX_FILE_SIZE / MB} MB.`
            : storedType && storedType !== PDF ? "This file type is not accepted. Use PDF." : null;
    if (refusal) {
        await bucket.remove([key]).catch(() => {});
        throw new CandidateError(422, "FILE_REJECTED", refusal);
    }
    await db.auditLog.create({
        data: {
            auditId: crypto.randomUUID(),
            adminId: actor.adminId,
            action: VISA_UNSIGNED_AUDIT_ACTION,
            passportId,
            previousStatus: "NONE",
            newStatus: "SAVED",
            // The path below the root and the size only (never a storage URL).
            newValue: JSON.stringify({ root: VISA_SUBMISSION_ROOT, path: relative, size, jobId: job.id, jobCode: job.jobCode, date }),
        },
    });
    return { saved: true, path: relative, fileName, size, date, job: { jobId: job.id, jobCode: job.jobCode } };
}
