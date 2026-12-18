// Candidate deployment (Admin > Candidates).
//
// A candidate is a row in `users` (passport_id is the identity, as
// everywhere else); registration creates that row, it never makes a second
// record for the same person (passport ID and NIC are both unique).
//
// The deployment process has six stages. They are independent: any stage can
// be opened, edited and completed at any time, in any order. CANDIDATE_DETAILS
// is completed by its data (the required details and a passport);
// DOCUMENT_SUBMISSION by a manual verification once its five required documents
// are on record (candidate_verification.documents_verified_at,
// candidateVerificationService.js); the others by an admin, stored in
// candidate_stages.
//
// Documents uploaded here go into the same clients/{passport_id}/{type}/
// folders and `documents` rows as documents received on WhatsApp. An upload
// becomes the candidate's current (VERIFIED) document of its type; a previous
// VERIFIED one of that type is kept as SUPERSEDED (the existing replacement
// rule, clientDocumentService.js). Police reports and affidavits are kept per
// variant: each variant has its own current document, so a candidate can have
// all of them. Each upload is written to the audit log.
// The file itself goes from the admin's browser straight to storage, never
// through this API (see "direct uploads" below).

import crypto from "node:crypto";
import { AUTO_COMPLETE_STAGES, isAutoStageComplete } from "./stageCompletion.js";

import { validateDocumentFile, ALLOWED_MIME_TYPES, MAX_FILE_SIZE } from "../utils/fileValidation.js";
import { sha256Hex } from "../utils/fileChecksum.js";
import { clientName } from "../utils/clientName.js";
import { CANDIDATE_PASSPORT_MESSAGE, parseCandidatePassportNumber } from "../utils/passportId.js";
import { canonicalPhoneNumber, isSamePhoneNumber, phoneKey, samePhoneKey } from "../utils/phoneNumber.js";
import { clientFolderPath, extensionForMimeType, standardFileName } from "../utils/storageNaming.js";
import { MAX_NAME_ATTEMPTS, removeObject } from "./permanentStorageService.js";
import { DOCUMENT_PROCESSING_STATUS_STORED, VERIFICATION_STATUS } from "./clientDocumentService.js";
import { clientSearchWhere } from "./adminClientService.js";
import { findUsersByWhatsappNumber } from "./userLookupService.js";
import { isValidCallLogIdParam, openFollowUp } from "./callLogFollowUpService.js";
import { notifyNeedAttention } from "./notificationEvents.js";
import { candidateJobAssignments, displayJob } from "./jobAssignmentReader.js";
import { deriveCandidateWorkflowStatus } from "./candidateWorkflowStatus.js";
import { ADDITIONAL_DETAILS_COMPLETION_SELECT, additionalDetailsComplete, additionalDetailsStarted } from "./additionalDetailsCompletion.js";
import { candidateFilterWhere, derivedFilterMatch, needsDerivedFilter, parseCandidateFilters, queryValue, WORK_ALLOCATION_VIEWS, workAllocationViewWhere } from "./candidateListFilters.js";
import { andWhere } from "./candidateAccess.js";
import { normalizeSearchText, searchTokens } from "../utils/searchText.js";
import { setAuditActor } from "./auditActor.js";
import { formatTestId } from "./testId.js";
import { hasRole } from "../middleware/requireRole.js";
import { VISA_SUBMISSION_DOCUMENT_TYPE, VISA_SUBMISSION_MAX_FILE_SIZE, VISA_SUBMISSION_ROLES } from "../config/visaSubmission.js";

// ---------------------------------------------------------------- definitions

// In display order. The only stages: the database refuses any other value
// (candidate_stages_stage_check, migration 20261109120000_candidate_status_cleanup,
// which also removed the retired IVS interview and Finalizing the job stages).
export const CANDIDATE_STAGES = Object.freeze([
    "TEST_DETAILS",
    // Job Details: the candidate's current Job and its Client, read from the Job
    // assignment (job_candidate), plus a saved date, note and completion.
    "JOB_DETAILS",
    "CANDIDATE_DETAILS",
    "DOCUMENT_SUBMISSION",
    // Completed by an admin, like VISA_APPROVAL (notes + completion). Status Visa Submitted.
    "VISA_SUBMISSION",
    // Completed by an admin (or the import's "Got Visa"). Status Visa Approved.
    "VISA_APPROVAL",
]);

export const POLICE_REPORT_VARIANTS = Object.freeze(["SL_VERIFIED", "ROMANIA", "SL_NORMAL"]);


// Documents an admin can upload for a candidate. `variants`: the variant is
// required and must be one of these; otherwise none is accepted.
export const CANDIDATE_DOCUMENT_TYPES = Object.freeze({
    PASSPORT: {},
    NIC: {},
    SKILL_VIDEO: { video: true },
    MEDICAL: {},
    POLICE_SLIP: {},
    POLICE_REPORT: { variants: POLICE_REPORT_VARIANTS },
    SCAN: {},
    // Uploaded in the Visa submission stage (a document type of its own, so
    // the single SCAN stays the scan). Not part of the required submission.
    // PDF only; uploaded and removed by VISA_SUBMISSION_ROLES only (routes/admin.js).
    VISA_SUBMISSION: { pdfOnly: true },
});

// The document TYPES the two record-driven stages read (the passport for Candidate Details; the rest for
// Document Submission). What the lists load (WORKFLOW_STATUS_SELECT), not the requirement itself.
export const REQUIRED_SUBMISSION_DOCUMENTS = Object.freeze(["PASSPORT", "MEDICAL", "POLICE_REPORT", "SCAN"]);

// The five documents the Document Submission stage requires, in checklist order. Each counts when the
// candidate has one of that type (and variant) that is not SUPERSEDED, whatever its review status (VERIFIED
// is not required). The police slip is optional; the passport belongs to Candidate Details, not here.
// `missing`: the stage's missing item (dailyReportService.js MISSING_LABELS reads it).
export const DOCUMENT_SUBMISSION_REQUIREMENTS = Object.freeze([
    { key: "MEDICAL", label: "Medical", documentType: "MEDICAL", variant: null, missing: "medical" },
    { key: "SL_NORMAL_POLICE_REPORT", label: "SL Normal Police Report", documentType: "POLICE_REPORT", variant: "SL_NORMAL", missing: "sl normal police report" },
    { key: "SL_VERIFIED_POLICE_REPORT", label: "SL Verified Police Report", documentType: "POLICE_REPORT", variant: "SL_VERIFIED", missing: "sl verified police report" },
    { key: "ROMANIA_POLICE_REPORT", label: "Romania Police Report", documentType: "POLICE_REPORT", variant: "ROMANIA", missing: "romania police report" },
    { key: "SCAN", label: "Scan", documentType: "SCAN", variant: null, missing: "scans" },
].map((requirement) => Object.freeze(requirement)));

// Is a requirement on record in these documents (rows with documentType, documentVariant, verificationStatus)?
const requirementMet = (documents, { documentType, variant }) => documents.some((d) => d.documentType === documentType
    && (variant === null || d.documentVariant === variant) && d.verificationStatus !== VERIFICATION_STATUS.SUPERSEDED);

// The requirements not on record, in checklist order.
export const missingSubmissionRequirements = (documents) => DOCUMENT_SUBMISSION_REQUIREMENTS.filter((r) => !requirementMet(documents, r));

// Skill videos only.
export const VIDEO_MIME_TYPES = Object.freeze(["video/mp4", "video/quicktime", "video/webm"]);

// A skill video and the signed Visa Submission (VISA_SUBMISSION_MAX_FILE_SIZE) may be up to 50 MB; every
// other candidate document keeps the 10 MB document limit (MAX_FILE_SIZE, shared with WhatsApp intake). The
// storage bucket's own file size limit must be at least the larger one.
export const MAX_VIDEO_FILE_SIZE = 50 * 1024 * 1024;
export const maxFileSizeFor = (documentType) => {
    if (documentType === VISA_SUBMISSION_DOCUMENT_TYPE) return VISA_SUBMISSION_MAX_FILE_SIZE;
    return CANDIDATE_DOCUMENT_TYPES[documentType]?.video ? MAX_VIDEO_FILE_SIZE : MAX_FILE_SIZE;
};
const tooLargeMessage = (limit) => `The file is larger than ${limit / (1024 * 1024)} MB.`;

const MAX_NAME_LENGTH = 100;
const MAX_ADDRESS_LENGTH = 500;
const MAX_TEXT_LENGTH = 2000;
const MAX_JOB_TYPES = 10;
const MAX_JOB_TYPE_LENGTH = 60;
const MAX_FILE_NAME_LENGTH = 200;
const MAX_NATIONALITY_LENGTH = 60;
// As printed on passports (ICAO 9303): male, female, unspecified.
export const SEX_VALUES = Object.freeze(["M", "F", "X"]);

// Sri Lankan NIC: old format 9 digits + V/X, new format 12 digits.
const NIC_PATTERN = /^(\d{9}[VX]|\d{12})$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// Same rule as the client page's passport ID parameter.
const PASSPORT_ID_PARAM_PATTERN = /^[A-Za-z0-9]{1,20}$/;

export class CandidateError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = "CandidateError";
        this.status = status;
        this.code = code;
    }
}

export const isValidCandidateIdParam = (value) => typeof value === "string" && PASSPORT_ID_PARAM_PATTERN.test(value);
export const isCandidateStage = (value) => CANDIDATE_STAGES.includes(value);

// ---------------------------------------------------------------- job types

// "Construction Worker, Caregiver" <-> ["Construction Worker", "Caregiver"].
export function parseJobTypes(job) {
    if (typeof job !== "string") return [];
    return job.split(",").map((value) => value.trim()).filter(Boolean);
}

export function formatJobTypes(jobTypes) {
    return jobTypes.join(", ");
}

// ---------------------------------------------------------------- validation

const isBlank = (value) => typeof value !== "string" || value.trim() === "";

function text(body, field, errors, { required = false, max = MAX_TEXT_LENGTH } = {}) {
    const value = body[field];
    if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
        if (required) errors.push({ field, message: "is required" });
        return null;
    }
    if (typeof value !== "string") {
        errors.push({ field, message: "must be text" });
        return null;
    }
    const trimmed = value.trim();
    if (trimmed.length > max) {
        errors.push({ field, message: `must be at most ${max} characters` });
        return null;
    }
    return trimmed;
}

function date(body, field, errors, { required = false } = {}) {
    const value = body[field];
    if (value === undefined || value === null || value === "") {
        if (required) errors.push({ field, message: "is required" });
        return null;
    }
    if (typeof value !== "string" || !DATE_PATTERN.test(value)) {
        errors.push({ field, message: "must be a date (YYYY-MM-DD)" });
        return null;
    }
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
        errors.push({ field, message: "must be a real date" });
        return null;
    }
    return parsed;
}

// Stored in the canonical form "+<country code><number>" (+94771234567), the same as
// every other candidate write (bulk import, Candidate Form confirm). Comparisons use
// phoneKey, so a WhatsApp sender's 94771234567 still matches.
function phone(body, field, errors, options = {}) {
    const value = text(body, field, errors, { required: options.required, max: 30 });
    if (value === null) return null;
    const canonical = canonicalPhoneNumber(value);
    if (!canonical) errors.push({ field, message: "must be a phone number (for example 0771234567 or +94771234567)" });
    return canonical;
}

function jobTypes(body, errors) {
    const value = body.jobTypes;
    if (!Array.isArray(value) || value.length === 0) {
        errors.push({ field: "jobTypes", message: "must list at least one job type" });
        return null;
    }
    if (value.length > MAX_JOB_TYPES) {
        errors.push({ field: "jobTypes", message: `must list at most ${MAX_JOB_TYPES} job types` });
        return null;
    }
    const cleaned = [];
    for (const item of value) {
        if (typeof item !== "string" || item.trim() === "" || item.includes(",") || item.trim().length > MAX_JOB_TYPE_LENGTH) {
            errors.push({ field: "jobTypes", message: `each job type must be text without commas, at most ${MAX_JOB_TYPE_LENGTH} characters` });
            return null;
        }
        const name = item.trim();
        if (!cleaned.some((existing) => existing.toLowerCase() === name.toLowerCase())) cleaned.push(name);
    }
    return cleaned;
}

// Registration (creating) and the Candidate Details stage (updating) take the
// same details; only registration takes the passport ID (it is the identity
// and is never changed afterwards) and the optional comment.
// Returns { values } or { errors: [{ field, message }] }.
export function parseCandidateBody(body, { creating }) {
    const errors = [];
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { errors: [{ field: "body", message: "must be a JSON object" }] };
    }

    const values = {};
    if (creating) {
        const raw = text(body, "passportId", errors, { required: true, max: 20 });
        if (raw !== null) {
            // P or N + 7 digits (utils/passportId.js); only a new candidate's number is checked this strictly.
            const passportId = parseCandidatePassportNumber(raw);
            if (!passportId) errors.push({ field: "passportId", message: CANDIDATE_PASSPORT_MESSAGE });
            else values.passportId = passportId;
        }
        values.comment = text(body, "comment", errors);
    }

    values.otherName = text(body, "surname", errors, { required: true, max: MAX_NAME_LENGTH });
    values.firstName = text(body, "otherNames", errors, { required: true, max: MAX_NAME_LENGTH });
    // Optional, everywhere (registration, saving details, completing Candidate Details).
    values.address = text(body, "address", errors, { max: MAX_ADDRESS_LENGTH });
    // Initial registration (creating) needs only surname, other names, NIC,
    // passport ID, job type and WhatsApp number; job experience and the
    // passport's issue and expiry dates may come later. Saving Candidate
    // Details still requires them, and Candidate Details only completes once
    // they are on record (automaticStageMissing). A value that is given is
    // always checked.
    values.jobExperience = text(body, "jobExperience", errors, { required: !creating });
    // Optional passport and contact details: empty is stored as NULL. Older
    // records without the passport dates still load.
    values.placeOfBirth = text(body, "placeOfBirth", errors, { max: MAX_NAME_LENGTH });
    values.dateOfBirth = date(body, "dateOfBirth", errors);
    values.passportExpiryDate = date(body, "passportExpiryDate", errors, { required: !creating });
    values.passportIssueDate = date(body, "passportIssueDate", errors, { required: !creating });
    if (values.passportIssueDate && values.passportExpiryDate && values.passportIssueDate >= values.passportExpiryDate) {
        errors.push({ field: "passportIssueDate", message: "must be before the passport expiry date" });
    }
    values.nationality = text(body, "nationality", errors, { max: MAX_NATIONALITY_LENGTH });
    const sex = text(body, "sex", errors, { max: 1 });
    if (sex !== null && !SEX_VALUES.includes(sex.toUpperCase())) errors.push({ field: "sex", message: `must be one of: ${SEX_VALUES.join(", ")}` });
    values.sex = sex === null ? null : sex.toUpperCase();
    // Required to register. On an update it may be left out: a number on
    // record is locked (updateCandidateDetails keeps it), and Candidate
    // Details can't complete without one (automaticStageMissing).
    values.whatsappNumber = phone(body, "whatsappNumber", errors, { required: creating });
    values.contactNumber = phone(body, "contactNumber", errors);

    const nic = text(body, "nic", errors, { required: true, max: 12 });
    if (nic !== null) {
        const normalized = nic.toUpperCase().replace(/\s/g, "");
        if (!NIC_PATTERN.test(normalized)) errors.push({ field: "nic", message: "must be a Sri Lankan NIC (9 digits and V or X, or 12 digits)" });
        else values.nic = normalized;
    }

    const types = jobTypes(body, errors);
    if (types) values.job = formatJobTypes(types);

    return errors.length ? { errors } : { values };
}

// The stored Test result values (candidate_stages.test_result, TEST_DETAILS). PASS is the only one
// that makes a candidate eligible for a Job assignment (jobService.js addCandidateToJob).
export const TEST_RESULTS = Object.freeze(["PASS", "FAIL"]);
export const TEST_RESULT_PASS = "PASS";

const MAX_TEST_ID_LENGTH = 50;
const MAX_AGENT_NAME_LENGTH = 120;

// Stage update: { completed?: boolean, notes?: string | null }, for
// TEST_DETAILS also { testAgentName?, testId?: string | null, testResult?:
// "PASS" | "FAIL" | null, testDate?: "YYYY-MM-DD" | null }, and for JOB_DETAILS
// also { jobDate?: "YYYY-MM-DD" | null }. A field left out is unchanged; null
// (or empty text) clears it. The Job ID and Client name of Job Details are not
// stored here: they are read from the Job assignment and cannot be written.
export function parseStageBody(body, stage) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { errors: [{ field: "body", message: "must be a JSON object" }] };
    }
    const errors = [];
    const values = {};
    if (body.completed !== undefined) {
        if (typeof body.completed !== "boolean") errors.push({ field: "completed", message: "must be true or false" });
        else values.completed = body.completed;
    }
    if (body.notes !== undefined) {
        values.notes = text(body, "notes", errors);
    }
    // Relational data (Job Management) and the retired free-text job ID: never written here.
    for (const field of ["jobId", "jobCode", "clientName"]) {
        if (body[field] !== undefined) errors.push({ field, message: field === "jobId" ? "is no longer recorded on a stage: the Test details field is testId, and a candidate's Job is assigned in Jobs" : "comes from the Job assignment and cannot be set here" });
    }
    for (const field of ["testAgentName", "testId", "testResult", "testDate"]) {
        if (body[field] !== undefined && stage !== "TEST_DETAILS") errors.push({ field, message: "is only recorded for the Test details stage" });
    }
    if (body.jobDate !== undefined && stage !== "JOB_DETAILS") errors.push({ field: "jobDate", message: "is only recorded for the Job details stage" });
    if (stage === "JOB_DETAILS" && body.jobDate !== undefined) {
        values.jobDate = date(body, "jobDate", errors);
    }
    if (stage === "TEST_DETAILS") {
        if (body.testAgentName !== undefined) {
            values.testAgentName = text(body, "testAgentName", errors, { max: MAX_AGENT_NAME_LENGTH });
        }
        if (body.testId !== undefined) {
            values.testId = text(body, "testId", errors, { max: MAX_TEST_ID_LENGTH });
        }
        if (body.testResult !== undefined) {
            if (body.testResult === null) values.testResult = null;
            else if (TEST_RESULTS.includes(body.testResult)) values.testResult = body.testResult;
            else errors.push({ field: "testResult", message: `must be one of: ${TEST_RESULTS.join(", ")}` });
        }
        if (body.testDate !== undefined) {
            values.testDate = date(body, "testDate", errors);
        }
    }
    if (!errors.length && Object.keys(values).length === 0 && body.notes === undefined) {
        errors.push({ field: "body", message: "must contain completed, notes, or (Test details) testAgentName, testId, testResult or testDate, or (Job details) jobDate" });
    }
    return errors.length ? { errors } : { values };
}

// A call: when it took place (date and time with its offset, e.g.
// "2026-10-02T14:30:00+05:30"; omitted = now) and a short note of what the
// candidate said. A call can't be in the future (a few minutes of clock
// difference are allowed). needsAttention (optional, true/false): also mark
// the new call for follow-up (Priority Follow-Ups), in the same transaction.
const CALL_NOTE_MAX_LENGTH = 500;
const CALL_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

// A real calendar date and time (JavaScript would turn 30 February into 2 March).
function parseCallTime(value) {
    if (typeof value !== "string" || !CALL_TIME_PATTERN.test(value)) return null;
    const [year, month, day, hour, minute] = value.slice(0, 16).split(/[-T:]/).map(Number);
    const check = new Date(Date.UTC(year, month - 1, day, hour, minute));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute) {
        return null;
    }
    return new Date(value);
}

// outcome (optional): ANSWERED (the default: a note is required) or NO_ANSWER
// (the candidate did not pick up: no note; one sent is ignored, and the call
// is stored with an empty note).
export const CALL_OUTCOME = Object.freeze({ ANSWERED: "ANSWERED", NO_ANSWER: "NO_ANSWER" });

export function parseCallLogBody(body, { now = new Date() } = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { errors: [{ field: "body", message: "must be a JSON object" }] };
    }
    const errors = [];
    let outcome = CALL_OUTCOME.ANSWERED;
    if (body.outcome !== undefined && body.outcome !== null) {
        if (!Object.values(CALL_OUTCOME).includes(body.outcome)) errors.push({ field: "outcome", message: `must be one of ${Object.values(CALL_OUTCOME).join(", ")}` });
        else outcome = body.outcome;
    }
    const noAnswer = outcome === CALL_OUTCOME.NO_ANSWER;
    const note = noAnswer ? "" : text(body, "note", errors, { required: true, max: CALL_NOTE_MAX_LENGTH });
    let calledAt = null;
    if (body.calledAt !== undefined && body.calledAt !== null && body.calledAt !== "") {
        const parsed = parseCallTime(body.calledAt);
        if (!parsed || Number.isNaN(parsed.getTime())) errors.push({ field: "calledAt", message: "must be a date and time" });
        else if (parsed.getTime() > now.getTime() + CLOCK_SKEW_MS) errors.push({ field: "calledAt", message: "can't be in the future" });
        else calledAt = parsed;
    }
    if (body.needsAttention !== undefined && body.needsAttention !== null && typeof body.needsAttention !== "boolean") {
        errors.push({ field: "needsAttention", message: "must be true or false" });
    }
    return errors.length ? { errors } : { values: { note, calledAt, needsAttention: body.needsAttention === true, outcome } };
}

// Contact with WhatsApp. NOT_RECORDED is not in CALL_OUTCOME: the manual call
// log route above must never accept it.
export const CALL_CHANNEL = Object.freeze({ PHONE: "PHONE", WHATSAPP: "WHATSAPP" });
export const CALL_NOT_RECORDED = "NOT_RECORDED";

// The digits of a wa.me link, or null when the number can't be used. Only ever
// the WhatsApp number, never the contact number.
export const whatsappLinkNumber = (whatsappNumber) => canonicalPhoneNumber(whatsappNumber)?.slice(1) ?? null;

// callLogId comes from the client, so a retry of the same click is the same
// row. calledAt is sent only on a retry (when the click happened); a client
// clock that runs ahead must not make the retry fail, so it is capped at now.
export function parseWhatsAppCallBody(body, { now = new Date() } = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { errors: [{ field: "body", message: "must be a JSON object" }] };
    }
    const errors = [];
    if (!isValidCallLogIdParam(body.callLogId)) errors.push({ field: "callLogId", message: "must be an ID" });
    let calledAt = null;
    if (body.calledAt !== undefined && body.calledAt !== null) {
        const parsed = parseCallTime(body.calledAt);
        if (!parsed || Number.isNaN(parsed.getTime())) errors.push({ field: "calledAt", message: "must be a date and time" });
        else calledAt = new Date(Math.min(parsed.getTime(), now.getTime()));
    }
    return errors.length ? { errors } : { values: { callLogId: body.callLogId.toLowerCase(), calledAt } };
}

export function parseWhatsAppResultBody(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { errors: [{ field: "body", message: "must be a JSON object" }] };
    }
    const errors = [];
    if (!Object.values(CALL_OUTCOME).includes(body.result)) errors.push({ field: "result", message: `must be one of ${Object.values(CALL_OUTCOME).join(", ")}` });
    const note = text(body, "note", errors, { max: CALL_NOTE_MAX_LENGTH }) ?? "";
    if (note && body.result === CALL_OUTCOME.NO_ANSWER) errors.push({ field: "note", message: "is only allowed for an answered call" });
    if (body.needsAttention !== undefined && body.needsAttention !== null && typeof body.needsAttention !== "boolean") {
        errors.push({ field: "needsAttention", message: "must be true or false" });
    }
    return errors.length ? { errors } : { values: { outcome: body.result, note, needsAttention: body.needsAttention === true } };
}

// ---------------------------------------------------------------- reading

const userSelect = {
    passportId: true, uniqueId: true, firstName: true, otherName: true, dateOfBirth: true, placeOfBirth: true,
    passportExpiryDate: true, address: true, job: true, nic: true, jobExperience: true, whatsappNumber: true,
    contactNumber: true, nationality: true, sex: true, passportIssueDate: true,
};

const isoDate = (value) => (value ? value.toISOString().slice(0, 10) : null);

// Stages no admin completes by hand (updateStage refuses their completion, 409 AUTOMATIC_STAGE):
//   CANDIDATE_DETAILS    completed by its data: the required details and a passport on record (a
//                        document received on WhatsApp counts; a superseded one doesn't).
//   DOCUMENT_SUBMISSION  completed by the manual verification ONLY (Verify documents,
//                        candidate_verification.documents_verified_at): complete iff it is set. Uploading the
//                        documents never completes it; verifying needs the five requirements on record, and
//                        a change of a required document clears it (database trigger,
//                        migration 20261022120000_candidate_verification_reset).
// The other stages have no data of their own and are completed by an admin.
export const AUTOMATIC_STAGES = Object.freeze(["CANDIDATE_DETAILS", "DOCUMENT_SUBMISSION"]);
const VERIFIED_STAGE = "DOCUMENT_SUBMISSION";

// user: a candidate row (its verification relation read as { documentsVerifiedAt }, when loaded; a row
// read without it counts as not verified). documents: rows with documentType, documentVariant and
// verificationStatus. Returns { CANDIDATE_DETAILS: [missing...], DOCUMENT_SUBMISSION: [missing...],
// documentsVerifiedAt } (DOCUMENT_SUBMISSION's items are the requirements not on record).
// Exported (with stageList and currentOf) for the Google Sheet mirror
// (candidateSheetMapper.js), so the Sheet shows exactly what this page shows.
export function automaticStageMissing(user, documents) {
    const has = (type) => documents.some((d) => d.documentType === type && d.verificationStatus !== VERIFICATION_STATUS.SUPERSEDED);
    const details = [];
    if (isBlank(user.otherName)) details.push("surname");
    if (isBlank(user.firstName)) details.push("other names");
    if (isBlank(user.nic)) details.push("NIC");
    if (!user.passportIssueDate) details.push("passport issue date");
    if (!user.passportExpiryDate) details.push("passport expiry date");
    if (!parseJobTypes(user.job).length) details.push("job type");
    if (isBlank(user.jobExperience)) details.push("job experience");
    if (isBlank(user.whatsappNumber)) details.push("WhatsApp number");
    if (!has("PASSPORT")) details.push("passport document");

    return {
        CANDIDATE_DETAILS: details,
        DOCUMENT_SUBMISSION: missingSubmissionRequirements(documents).map((r) => r.missing),
        documentsVerifiedAt: user?.verification?.documentsVerifiedAt ?? null,
    };
}

// Is an automatic stage complete, by automaticStageMissing's result? Document Submission: verified (its
// missing documents only say whether it may be verified); Candidate Details: nothing missing.
export function automaticStageCompleted(stage, missingByStage) {
    if (stage === VERIFIED_STAGE) return Boolean(missingByStage.documentsVerifiedAt);
    return (missingByStage[stage]?.length ?? 1) === 0;
}

// Every stage in order: saved notes, and completion (automatic stages from
// their data or verification, with what is still missing; the others as an admin saved it).
// completion: DATA (Candidate details), VERIFICATION (Document submission: completedAt is the
// verification time) or MANUAL.
// jobDisplay: displayJob() of the candidate's assignments (jobAssignmentReader.js: the current
// Job, else the latest historical one), for the derived Job details fields; callers that don't
// pass it get none.
export function stageList(rows, missingByStage, jobDisplay = null) {
    const byStage = new Map(rows.map((row) => [row.stage, row]));
    return CANDIDATE_STAGES.map((stage) => {
        const row = byStage.get(stage);
        const missing = missingByStage[stage];
        // Recorded on TEST_DETAILS only (null elsewhere). testId: the Test ID entered on the stage; rows saved
        // before it existed hold the old free-text value in job_id, read only as the Test ID (never as a Job).
        const test = {
            testAgentName: row?.testAgentName ?? null,
            testId: row?.testId ?? row?.jobId ?? null,
            testResult: row?.testResult ?? null,
            testDate: isoDate(row?.testDate),
        };
        // JOB_DETAILS only: the saved date, and the Job and Client read live from the assignment (never stored here).
        const job = {
            jobDate: isoDate(row?.jobDetailsDate),
            jobCode: stage === "JOB_DETAILS" ? jobDisplay?.job?.jobCode ?? null : null,
            clientName: stage === "JOB_DETAILS" ? jobDisplay?.job?.client?.name ?? null : null,
            // CURRENT | HISTORICAL | null, and the displayed job's status (PROCESSING, COMPLETED, CANCELLED, or REMOVED).
            jobSource: stage === "JOB_DETAILS" && jobDisplay?.job ? jobDisplay.source : null,
            jobStatus: stage === "JOB_DETAILS" ? jobDisplay?.status ?? null : null,
        };
        if (!missing) {
            return { stage, automatic: false, completion: "MANUAL", completed: Boolean(row?.completed), completedAt: row?.completedAt ?? null, notes: row?.notes ?? null, missing: [], ...test, ...job };
        }
        const completed = automaticStageCompleted(stage, missingByStage);
        const verified = stage === VERIFIED_STAGE;
        return {
            stage, automatic: true, completion: verified ? "VERIFICATION" : "DATA", completed,
            completedAt: verified && completed ? missingByStage.documentsVerifiedAt : null,
            notes: row?.notes ?? null, missing, ...test, ...job,
        };
    });
}

// Of some documents, the current one: the newest VERIFIED, otherwise the
// newest waiting for review. SUPERSEDED never counts.
export function currentOf(documents) {
    const live = documents
        .filter((d) => d.verificationStatus !== VERIFICATION_STATUS.SUPERSEDED)
        .sort((a, b) => b.receivedDate - a.receivedDate || b.createdDate - a.createdDate);
    const chosen = live.find((d) => d.verificationStatus === VERIFICATION_STATUS.VERIFIED) ?? live[0];
    return chosen
        ? {
            documentId: chosen.documentId,
            originalFilename: chosen.originalFilename,
            verificationStatus: chosen.verificationStatus,
            variant: chosen.documentVariant ?? null,
            receivedDate: chosen.receivedDate,
        }
        : null;
}

// The candidate's current document of each type. For a type with variants
// this is the newest of any variant (enough to say the type is included).
function currentDocuments(documents) {
    const current = {};
    for (const type of Object.keys(CANDIDATE_DOCUMENT_TYPES)) {
        current[type] = currentOf(documents.filter((d) => d.documentType === type));
    }
    return current;
}

// Types with variants keep one current document per variant: a candidate
// can have all three police reports (SL Verified, Romania, SL Normal) and
// both affidavits. `untyped`: the current one with no known variant (a police
// report received on WhatsApp, or uploaded before variants were recorded).
function variantDocuments(documents) {
    const result = {};
    for (const [type, definition] of Object.entries(CANDIDATE_DOCUMENT_TYPES)) {
        if (!definition.variants) continue;
        const ofType = documents.filter((d) => d.documentType === type);
        result[type] = {
            byVariant: Object.fromEntries(definition.variants.map((variant) => [variant, currentOf(ofType.filter((d) => d.documentVariant === variant))])),
            untyped: currentOf(ofType.filter((d) => !definition.variants.includes(d.documentVariant))),
        };
    }
    return result;
}

// Fields currentOf (and so documentStatusOf) reads.
export const CURRENT_DOCUMENT_SELECT = Object.freeze({
    documentId: true, documentType: true, originalFilename: true, verificationStatus: true,
    documentVariant: true, receivedDate: true, createdDate: true,
});

// What documents the candidate has NOW (Call Logs, Priority Follow-Ups): one
// entry per supported document type, and per variant for a type with
// variants (each police report variant has its own current document). The
// same current-document rule as the candidate page (currentOf: the newest
// VERIFIED, otherwise the newest waiting for review; SUPERSEDED never
// counts). A police report with no known variant (received on WhatsApp) is
// listed only when there is one. Read-only: computed from the rows given.
export function documentStatusOf(documents) {
    const entry = (documentType, variant, current) => ({
        documentType,
        variant,
        uploaded: Boolean(current),
        verificationStatus: current?.verificationStatus ?? null,
        receivedDate: current?.receivedDate ?? null,
    });
    const status = [];
    for (const [type, definition] of Object.entries(CANDIDATE_DOCUMENT_TYPES)) {
        const ofType = documents.filter((d) => d.documentType === type);
        if (!definition.variants) {
            status.push(entry(type, null, currentOf(ofType)));
            continue;
        }
        for (const variant of definition.variants) status.push(entry(type, variant, currentOf(ofType.filter((d) => d.documentVariant === variant))));
        const untyped = currentOf(ofType.filter((d) => !definition.variants.includes(d.documentVariant)));
        if (untyped) status.push(entry(type, null, untyped));
    }
    return status;
}

// The candidates' current document status, by passport ID, in ONE query.
export async function documentStatusByCandidate(db, passportIds) {
    const ids = [...new Set(passportIds)];
    const byCandidate = new Map(ids.map((id) => [id, []]));
    if (ids.length) {
        const rows = await db.document.findMany({
            where: { passportId: { in: ids }, documentType: { in: Object.keys(CANDIDATE_DOCUMENT_TYPES) } },
            select: { passportId: true, ...CURRENT_DOCUMENT_SELECT },
        });
        for (const row of rows) byCandidate.get(row.passportId)?.push(row);
    }
    return new Map([...byCandidate].map(([id, rows]) => [id, documentStatusOf(rows)]));
}

export function candidateSummary(user) {
    return {
        passportId: user.passportId,
        uniqueId: user.uniqueId,
        name: clientName(user),
        nic: user.nic ?? null,
        jobTypes: parseJobTypes(user.job),
    };
}

// The Candidates page shows 100 candidates a page; no request gets more.
export const CANDIDATE_LIST_PAGE_SIZE = 100;
export const CANDIDATE_LIST_DEFAULTS = Object.freeze({ page: 1, pageSize: CANDIDATE_LIST_PAGE_SIZE });

// filterAccess (candidateListFilters.js filterAccess(user)): also read the advanced filters
// (GET /candidates). Without it they are ignored, as before (the Job candidate picker).
export function parseCandidateListQuery(query = {}, { filterAccess = null } = {}) {
    const errors = [];
    const params = { ...CANDIDATE_LIST_DEFAULTS };
    const single = (field) => {
        const value = query[field];
        if (value === undefined || value === "") return undefined;
        if (typeof value !== "string") {
            errors.push({ field, message: "must be given once" });
            return undefined;
        }
        return value;
    };
    for (const [field, max] of [["page", 10_000], ["pageSize", CANDIDATE_LIST_PAGE_SIZE]]) {
        const value = single(field);
        if (value === undefined) continue;
        if (!/^\d{1,6}$/.test(value) || Number(value) < 1 || Number(value) > max) {
            errors.push({ field, message: `must be a whole number from 1 to ${max}` });
        } else {
            params[field] = Number(value);
        }
    }
    const search = single("search");
    if (search !== undefined) {
        const trimmed = search.trim();
        if (trimmed.length > 100) errors.push({ field: "search", message: "must be at most 100 characters" });
        else if (trimmed) params.search = trimmed;
    }
    // testResult=PASS: only candidates whose saved Test details result is PASS (the Job "Add candidate" search).
    const testResult = single("testResult");
    if (testResult !== undefined) {
        if (testResult === TEST_RESULT_PASS) params.testResult = TEST_RESULT_PASS;
        else errors.push({ field: "testResult", message: `must be ${TEST_RESULT_PASS}` });
    }
    // available=true: only candidates who are not currently on any PROCESSING job (no active job_candidate).
    // Candidates may hold several jobs, so the Job pages no longer send it; kept for API compatibility.
    const available = single("available");
    if (available !== undefined) {
        if (available === "true") params.available = true;
        else errors.push({ field: "available", message: "must be true" });
    }
    if (filterAccess) {
        const advanced = parseCandidateFilters(query, { access: filterAccess });
        errors.push(...advanced.errors);
        params.filters = advanced.filters;
    }
    return errors.length ? { errors } : { params };
}

// The clients search (passport ID, unique ID, names, WhatsApp number), plus NIC
// and the contact number. The contact number takes exactly the conditions the
// WhatsApp number has for the word (the substring and the 07… / 94… variants
// of a phone-like word), so the two are matched the same way.
export function candidateSearchWhere(search) {
    const where = clientSearchWhere(search);
    if (!where.AND) return where;
    const terms = searchTokens(search);
    return {
        AND: where.AND.map((word, index) => {
            const contact = word.OR.filter((condition) => condition.whatsappNumber).map((condition) => ({ contactNumber: condition.whatsappNumber }));
            return { OR: [...word.OR, ...contact, { nic: { contains: terms[index], mode: "insensitive" } }] };
        }),
    };
}

// ---------------------------------------------------------------- suggestions

// GET /api/admin/candidate-suggestions?q=&allocation= : a few candidates for the search box while the
// user types. The same search as the list (candidateSearchWhere: every word somewhere in the names,
// passport, NIC or phone numbers), AND-ed with the user's scope and, for Work Allocation, its view
// (allocation= UNALLOCATED | ALLOCATED | COMPLETED, workAllocationViewWhere),
// so a suggestion is always a candidate the list itself would show. Shorter than
// SUGGESTION_MIN_LENGTH: no suggestions (nothing is read).
export const SUGGESTION_MIN_LENGTH = 2;
export const SUGGESTION_LIMIT = 8;
// Each of the two bounded reads below; ranking picks the best SUGGESTION_LIMIT of them.
const SUGGESTION_POOL = 50;

export function parseSuggestionQuery(query = {}, { filterAccess }) {
    const errors = [];
    const params = {};
    const q = queryValue(query, "q", errors);
    if (q !== undefined) {
        if (q.trim().length > 100) errors.push({ field: "q", message: "must be at most 100 characters" });
        else params.q = normalizeSearchText(q);
    }
    const allocation = queryValue(query, "allocation", errors);
    if (allocation !== undefined) {
        if (!filterAccess.allocation) errors.push({ field: "allocation", message: "is not available for your role" });
        else if (WORK_ALLOCATION_VIEWS.includes(allocation)) params.allocation = allocation;
        else errors.push({ field: "allocation", message: `must be one of: ${WORK_ALLOCATION_VIEWS.join(", ")}` });
    }
    return errors.length ? { errors } : { params };
}

// Lower is better: 0 the full name starts with the text, 1 every word starts a word of the name,
// 2 the passport or NIC starts with it, 3 anything else the search matched (a substring).
export function suggestionRank(row, q) {
    const name = normalizeSearchText(clientName(row) ?? "");
    if (name.startsWith(q)) return 0;
    const words = name.split(" ");
    if (searchTokens(q).every((token) => words.some((word) => word.startsWith(token)))) return 1;
    if (row.passportId.toLowerCase().startsWith(q) || (row.nic ?? "").toLowerCase().startsWith(q)) return 2;
    return 3;
}

export async function listCandidateSuggestions({ db, params, scope = {} }) {
    const q = params.q ?? "";
    if (q.length < SUGGESTION_MIN_LENGTH) return { items: [] };
    const view = params.allocation ? workAllocationViewWhere(params.allocation) : {};
    const where = andWhere(scope, view, candidateSearchWhere(q));
    // The candidates whose name (or passport, NIC) STARTS with the first word are read first, so a
    // strong match is never pushed out by many newer substring matches; then the newest of the rest.
    const [first] = searchTokens(q);
    const startsWith = (column) => [{ [column]: { startsWith: first, mode: "insensitive" } }, { [column]: { contains: ` ${first}`, mode: "insensitive" } }];
    const prefix = { OR: [...startsWith("firstName"), ...startsWith("otherName"), { passportId: { startsWith: first, mode: "insensitive" } }, { nic: { startsWith: first, mode: "insensitive" } }] };
    const select = { passportId: true, firstName: true, otherName: true, nic: true };
    const [strong, recent] = await Promise.all([
        db.candidate.findMany({ where: andWhere(where, prefix), select, orderBy: CANDIDATE_LIST_ORDER, take: SUGGESTION_POOL }),
        db.candidate.findMany({ where, select, orderBy: CANDIDATE_LIST_ORDER, take: SUGGESTION_POOL }),
    ]);
    const rows = [...new Map([...strong, ...recent].map((row) => [row.passportId, row])).values()];
    const ranked = rows
        .map((row) => ({ row, rank: suggestionRank(row, q), name: clientName(row) ?? "" }))
        .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name) || a.row.passportId.localeCompare(b.row.passportId));
    return { items: ranked.slice(0, SUGGESTION_LIMIT).map(({ row, name }) => ({ passportId: row.passportId, name: name || null, nic: row.nic ?? null })) };
}

// What a list row needs: its summary (candidateSummary) and what
// automaticStageMissing reads. The candidate page reads the full record.
const listSelect = {
    passportId: true, uniqueId: true, firstName: true, otherName: true, nic: true, job: true, jobExperience: true,
    whatsappNumber: true, passportIssueDate: true, passportExpiryDate: true,
};

// ---------------------------------------------------------------- workflow status

// Which of these candidates submitted the Candidate Form, in ONE query. The Candidate Form is a separate
// application whose table (candidate_form_access) exists only where its migrations ran; where it does
// not (or cannot be read) nobody has submitted. Read-only: nothing of the form is modelled here.
async function submittedFormPassportIds(db, passportIds) {
    if (!passportIds.length || typeof db.$queryRaw !== "function") return new Set();
    try {
        const [table] = await db.$queryRaw`SELECT to_regclass('public.candidate_form_access') IS NOT NULL AS "present"`;
        if (!table?.present) return new Set();
        const rows = await db.$queryRaw`SELECT "passport_id" AS "passportId" FROM "candidate_form_access" WHERE "status" = 'SUBMITTED' AND "passport_id" = ANY(${passportIds})`;
        return new Set(rows.map((row) => row.passportId));
    } catch (error) {
        console.warn("Candidate Form submissions could not be read; Status will not show Form Submitted:", error?.code ?? error?.message);
        return new Set();
    }
}

// GET /api/admin/candidates. Server-side paging: one COUNT and one bounded
// query (LIMIT pageSize OFFSET (page - 1) * pageSize, at most 100 rows) whose
// stages and required documents Prisma loads in one batched query each, never
// per candidate. Newest first; passport ID breaks ties, so the order is the
// same on every page (no candidate on two pages, none skipped). A page past
// the last one is empty, with the real totals, so the page can go back.
// scope: the signed-in user's candidates (candidateAccess.js candidateScope),
// applied in the database before paging, so search and totals only ever
// cover the candidates the user may see.
// params.filters (candidateListFilters.js): the advanced filters, AND-ed with the
// scope, the search and each other, all before paging (pageCandidates).
export async function listCandidates({ db, params, scope = {} }) {
    const search = params.search ? candidateSearchWhere(params.search) : {};
    // Filtered on the database, from the saved Test details row (never from stage completion).
    const passed = params.testResult === TEST_RESULT_PASS ? { stages: { some: { stage: "TEST_DETAILS", testResult: TEST_RESULT_PASS } } } : {};
    const available = params.available ? { jobAssignments: { none: { isActive: true } } } : {};
    const filters = params.filters ?? {};
    const parts = [search, scope, passed, available, candidateFilterWhere(filters)].filter((part) => Object.keys(part).length);
    const where = parts.length > 1 ? { AND: parts } : parts[0] ?? {};
    const { total, rows: users } = await pageCandidates({ db, where, filters, select: WORKFLOW_STATUS_SELECT, page: params.page, pageSize: params.pageSize });
    const submitted = await submittedFormPassportIds(db, users.map((user) => user.passportId));
    return {
        items: users.map((user) => {
            const missing = automaticStageMissing(user, user.documents);
            const stages = stageList(user.stages, missing);
            const workflowStatus = workflowStatusOf(user, submitted.has(user.passportId), missing);
            return { ...candidateSummary(user), workflowStatus, stages: stages.map(({ stage, completed }) => ({ stage, completed })) };
        }),
        pagination: listPagination(params, total),
        filters: { search: params.search ?? null, ...(params.testResult ? { testResult: params.testResult } : {}), ...(params.available ? { available: true } : {}), ...filters },
    };
}

export const CANDIDATE_LIST_ORDER = Object.freeze([{ createdDate: "desc" }, { passportId: "asc" }]);

// The most candidates one filtered request may evaluate in memory (the exact job type, the
// Status and the current stage are derived values: they are computed for every candidate the
// database pre-filter returns, then paged). Far above today's candidate count; past it the
// request is refused with a clear message instead of getting slow.
export const MAX_DERIVED_FILTER_CANDIDATES = 20_000;

// One page of the candidates matching `where` (the caller's scope, base condition, search and
// the database part of `filters`, already AND-ed), newest registered first, passport ID for
// ties. Without a derived filter: one COUNT and one bounded query. With one: the database
// pre-filter read with only what the derived filters need, the derived filters over all its
// rows, then the page read with `select`. Either way the total is the whole filtered list's.
export async function pageCandidates({ db, where, filters = {}, select, page, pageSize }) {
    if (!needsDerivedFilter(filters)) {
        const [total, rows] = await Promise.all([
            db.candidate.count({ where }),
            db.candidate.findMany({ where, select, orderBy: CANDIDATE_LIST_ORDER, skip: (page - 1) * pageSize, take: pageSize }),
        ]);
        return { total, rows };
    }
    const candidates = await db.candidate.count({ where });
    if (candidates > MAX_DERIVED_FILTER_CANDIDATES) {
        throw new CandidateError(422, "TOO_MANY_TO_FILTER", "Too many candidates match. Add a registration date range or a search to narrow the list.");
    }
    const progress = Boolean(filters.workflowStatus || filters.stage);
    const all = await db.candidate.findMany({ where, select: progress ? WORKFLOW_STATUS_SELECT : { passportId: true, job: true }, orderBy: CANDIDATE_LIST_ORDER });
    const statuses = filters.workflowStatus ? await candidateWorkflowStatuses(db, all) : new Map();
    const matching = all.filter((row) => derivedFilterMatch({
        jobTypes: parseJobTypes(row.job),
        status: statuses.get(row.passportId)?.code,
        currentStage: progress ? currentStageOf(row) : null,
    }, filters));
    const pageIds = matching.slice((page - 1) * pageSize, page * pageSize).map((row) => row.passportId);
    const loaded = pageIds.length ? await db.candidate.findMany({ where: { passportId: { in: pageIds } }, select }) : [];
    const byId = new Map(loaded.map((row) => [row.passportId, row]));
    return { total: matching.length, rows: pageIds.map((id) => byId.get(id)).filter(Boolean) };
}

// The first stage not completed (null when all are), of a row read with WORKFLOW_STATUS_SELECT.
export function currentStageOf(row) {
    return stageList(row.stages, automaticStageMissing(row, row.documents)).find((stage) => !stage.completed)?.stage ?? null;
}

// What the workflow Status of a candidate row needs (the list row's summary fields too). The signals are
// loaded for every row in one batched query each (never per candidate).
export const WORKFLOW_STATUS_SELECT = Object.freeze({
    ...listSelect,
    departedAt: true,
    outcome: true,
    outcomeAt: true,
    stages: { select: { stage: true, completed: true, testResult: true } },
    documents: {
        where: { documentType: { in: REQUIRED_SUBMISSION_DOCUMENTS } },
        select: { documentType: true, documentVariant: true, verificationStatus: true },
    },
    jobAssignments: { where: { isActive: true }, select: { jobId: true }, take: 1 },
    verification: { select: { detailsVerifiedAt: true, documentsVerifiedAt: true } },
    additionalDetails: { select: { ...ADDITIONAL_DETAILS_COMPLETION_SELECT, updatedDate: true } },
});

const stageCompleted = (user, stage) => Boolean(user.stages.find((row) => row.stage === stage)?.completed);

// The derivation's inputs (candidateWorkflowStatus.js) of a row read with WORKFLOW_STATUS_SELECT.
export function workflowSignalsOf(user, formSubmitted, missing = automaticStageMissing(user, user.documents)) {
    return {
        // A recorded final outcome (Visa Not Going, Cancelled, Rejected) outranks everything.
        outcome: user.outcome ?? null,
        testResult: user.stages.find((row) => row.stage === "TEST_DETAILS")?.testResult ?? null,
        hasCurrentJob: (user.jobAssignments?.length ?? 0) > 0,
        candidateDetailsCompleted: missing.CANDIDATE_DETAILS.length === 0,
        formSubmitted,
        additionalDetailsCompleted: additionalDetailsComplete(user.additionalDetails),
        additionalDetailsStarted: additionalDetailsStarted(user.additionalDetails),
        // The tie-break times (Documents Verified vs Additional Details Verified): Additional details' last save
        // (approximate) and the Verify documents time (candidate_verification.documents_verified_at), which is
        // when Document submission was completed.
        additionalDetailsAt: user.additionalDetails?.updatedDate ?? null,
        documentSubmissionAt: missing.documentsVerifiedAt ?? null,
        // The manual verifications (candidateVerificationService.js). Not read by the Status (documentsVerified
        // is the same signal as documentSubmissionCompleted, which is what is read).
        detailsVerified: Boolean(user.verification?.detailsVerifiedAt),
        documentsVerified: Boolean(user.verification?.documentsVerifiedAt),
        // Complete iff Verify documents is recorded (candidate_verification.documents_verified_at).
        documentSubmissionCompleted: automaticStageCompleted("DOCUMENT_SUBMISSION", missing),
        // Every Document submission requirement on record (verified or not). Not read by the Status; kept for
        // scripts/auditWorkflowStatusTransition.mjs, whose previous ladder completed the stage from the documents.
        documentSubmissionDocumentsOnRecord: missing.DOCUMENT_SUBMISSION.length === 0,
        visaSubmitted: stageCompleted(user, "VISA_SUBMISSION"),
        visaApproved: stageCompleted(user, "VISA_APPROVAL"),
        // Recorded as Departed (candidate.departed_at: the import's "Departed" or an Admin's Mark departed).
        departed: Boolean(user.departedAt),
    };
}

function workflowStatusOf(user, formSubmitted, missing) {
    return deriveCandidateWorkflowStatus(workflowSignalsOf(user, formSubmitted, missing));
}

// The workflow signals of rows read with WORKFLOW_STATUS_SELECT. Map passportId -> signals.
export async function candidateWorkflowSignals(db, users) {
    const submitted = await submittedFormPassportIds(db, users.map((user) => user.passportId));
    return new Map(users.map((user) => [user.passportId, workflowSignalsOf(user, submitted.has(user.passportId))]));
}

// The same workflow Status the Candidates list shows, for rows read with WORKFLOW_STATUS_SELECT
// (Job details' assigned candidates). Map passportId -> { code, label } (plus group / subStatus for a
// sub-status of Candidate Details Verified or Documents Verified).
export async function candidateWorkflowStatuses(db, users) {
    const signals = await candidateWorkflowSignals(db, users);
    return new Map([...signals].map(([passportId, values]) => [passportId, deriveCandidateWorkflowStatus(values)]));
}

const isoOrNull = (value) => (value ? new Date(value).toISOString() : null);

// The candidate's recorded final status, of a row read with WORKFLOW_STATUS_SELECT:
// { code: DEPARTED or the outcome (candidateWorkflowStatus.js CANDIDATE_OUTCOME), at } or null. The database
// allows only one of the two (candidate_departed_or_outcome_check).
export function finalStatusOf(row) {
    if (row?.outcome) return { code: row.outcome, at: isoOrNull(row.outcomeAt) };
    if (row?.departedAt) return { code: "DEPARTED", at: isoOrNull(row.departedAt) };
    return null;
}

// total (kept for existing callers) and totalItems are the same count.
// totalPages is at least 1, so an empty list is "page 1 of 1".
export function listPagination({ page, pageSize }, total) {
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return { page, pageSize, total, totalItems: total, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1 };
}

// The stored passport ID for a requested one: the exact row, otherwise the
// one row that matches ignoring case (legacy rows may be lowercase; registration
// compares the same way). Null when there is none, or more than one.
// scope (candidateAccess.js candidateScope): a candidate outside it is
// treated exactly like one that does not exist, so the answer never tells
// a scoped user that it exists.
export async function resolveCandidatePassportId({ db, passportId, scope = {} }) {
    const scoped = Object.keys(scope).length > 0;
    const within = (where) => (scoped ? { AND: [where, scope] } : where);
    const exact = scoped
        ? await db.candidate.findFirst({ where: within({ passportId }), select: { passportId: true } })
        : await db.candidate.findUnique({ where: { passportId }, select: { passportId: true } });
    if (exact) return exact.passportId;
    const rows = await db.candidate.findMany({
        where: within({ passportId: { equals: passportId, mode: "insensitive" } }),
        select: { passportId: true },
        take: 2,
    });
    return rows.length === 1 ? rows[0].passportId : null;
}

// GET /api/admin/candidates/:passportId — null when there is no such candidate.
export async function getCandidate({ db, passportId }) {
    const user = await db.candidate.findUnique({
        where: { passportId },
        select: {
            ...userSelect,
            stages: { select: { stage: true, completed: true, completedAt: true, notes: true, jobId: true, testAgentName: true, testId: true, testResult: true, testDate: true, jobDetailsDate: true } },
            verification: { select: { detailsVerifiedAt: true, documentsVerifiedAt: true, detailsVerifiedBy: { select: { name: true } }, documentsVerifiedBy: { select: { name: true } } } },
            documents: {
                where: { documentType: { in: Object.keys(CANDIDATE_DOCUMENT_TYPES) } },
                select: {
                    documentId: true, documentType: true, originalFilename: true, verificationStatus: true,
                    documentVariant: true, receivedDate: true, createdDate: true,
                },
            },
        },
    });
    if (!user) return null;

    const documents = currentDocuments(user.documents);
    const [jobAssignments, statusRow] = await Promise.all([
        candidateJobAssignments(db, passportId),
        db.candidate.findUnique({ where: { passportId }, select: WORKFLOW_STATUS_SELECT }),
    ]);
    // The same derived Status the lists show, so the candidate page shows it changing as stages are saved.
    const workflowStatus = statusRow ? (await candidateWorkflowStatuses(db, [statusRow])).get(passportId) : null;
    return {
        jobAssignments,
        workflowStatus,
        // The recorded final status (Departed, or an outcome), for the Final status control.
        finalStatus: finalStatusOf(statusRow),
        // Manual verification state (null when not verified), for the Verify buttons.
        verification: {
            details: user.verification?.detailsVerifiedAt ? { at: user.verification.detailsVerifiedAt.toISOString(), by: user.verification.detailsVerifiedBy?.name ?? null } : null,
            documents: user.verification?.documentsVerifiedAt ? { at: user.verification.documentsVerifiedAt.toISOString(), by: user.verification.documentsVerifiedBy?.name ?? null } : null,
        },
        candidate: {
            ...candidateSummary(user),
            surname: user.otherName ?? null,
            otherNames: user.firstName,
            dateOfBirth: isoDate(user.dateOfBirth),
            placeOfBirth: user.placeOfBirth ?? null,
            passportExpiryDate: isoDate(user.passportExpiryDate),
            passportIssueDate: isoDate(user.passportIssueDate),
            nationality: user.nationality ?? null,
            sex: user.sex ?? null,
            address: user.address ?? null,
            jobExperience: user.jobExperience ?? null,
            whatsappNumber: user.whatsappNumber ?? null,
            contactNumber: user.contactNumber ?? null,
        },
        stages: stageList(user.stages, automaticStageMissing(user, user.documents), displayJob(jobAssignments)),
        documents,
        variantDocuments: variantDocuments(user.documents),
        // The Document Submission checklist: the five requirements in order (any status but SUPERSEDED counts).
        requiredDocuments: requirementChecklist(user.documents),
        // Document Submission's readiness: ready = every requirement on record (Verify documents is allowed);
        // completed = verified (the only way the stage completes). Who may verify: routes/admin.js `permissions`.
        documentSubmission: documentSubmissionView(user.documents, user.verification),
        // Whether the signed Visa Submission may be uploaded now (the upload-target / finalize gate).
        visaSubmissionUpload: statusRow ? visaUploadReadiness(statusRow) : { ready: false, missing: [] },
    };
}

const requirementChecklist = (documents) => DOCUMENT_SUBMISSION_REQUIREMENTS.map(({ key, label, documentType, variant }) => ({
    key, label, documentType, variant, included: requirementMet(documents, { documentType, variant }),
}));

function documentSubmissionView(documents, verification) {
    const missing = missingSubmissionRequirements(documents);
    return {
        ready: missing.length === 0,
        completed: Boolean(verification?.documentsVerifiedAt),
        missing: missing.map(({ key, label }) => ({ key, label })),
        verifiedAt: verification?.documentsVerifiedAt ? verification.documentsVerifiedAt.toISOString() : null,
        verifiedBy: verification?.documentsVerifiedAt ? verification.documentsVerifiedBy?.name ?? null : null,
    };
}

// ---------------------------------------------------------------- the signed Visa Submission upload gate
//
// The signed VISA_SUBMISSION document may be uploaded (upload-target and finalize) only when all of these
// hold. ONLY that upload is gated: the merged download, the unsigned save, the extraction and the sheet
// import ("Submit", requireVisaPrerequisites) are not. The visa rules of completing the stage (a passed
// test, an active Job: requireVisaPrerequisites) are unchanged and still apply after the upload.
export const VISA_UPLOAD_PREREQUISITES = Object.freeze([
    { key: "CANDIDATE_DETAILS", label: "Candidate Details", message: "Candidate Details are not complete" },
    { key: "ADDITIONAL_DETAILS", label: "Additional Details", message: "Additional Details are not complete" },
    { key: "DOCUMENT_SUBMISSION", label: "Document Submission", message: "Document Submission is not verified" },
].map((p) => Object.freeze(p)));

// row: read with WORKFLOW_STATUS_SELECT. { ready, missing: [{ key, label, message }] }.
export function visaUploadReadiness(row) {
    const stages = automaticStageMissing(row, row.documents ?? []);
    const holds = {
        CANDIDATE_DETAILS: automaticStageCompleted("CANDIDATE_DETAILS", stages),
        ADDITIONAL_DETAILS: additionalDetailsComplete(row.additionalDetails),
        DOCUMENT_SUBMISSION: automaticStageCompleted("DOCUMENT_SUBMISSION", stages),
    };
    const missing = VISA_UPLOAD_PREREQUISITES.filter((p) => !holds[p.key]).map(({ key, label, message }) => ({ key, label, message }));
    return { ready: missing.length === 0, missing };
}

export const VISA_PREREQUISITES_MISSING = "VISA_PREREQUISITES_MISSING";

// 409 VISA_PREREQUISITES_MISSING with `missing` (answered by the routes as { message, code, missing }).
async function requireVisaUploadPrerequisites(db, passportId) {
    const row = await db.candidate.findUnique({ where: { passportId }, select: WORKFLOW_STATUS_SELECT });
    if (!row) throw new CandidateError(404, "NOT_FOUND", "Candidate not found");
    const { missing } = visaUploadReadiness(row);
    if (!missing.length) return;
    const error = new CandidateError(409, VISA_PREREQUISITES_MISSING,
        `The signed Visa Submission can't be uploaded yet: ${missing.map((m) => m.message).join("; ")}.`);
    error.missing = missing;
    throw error;
}

// The documents the registration form (Add Candidate) collects.
export const REGISTRATION_DOCUMENT_TYPES = Object.freeze(["PASSPORT", "NIC", "SKILL_VIDEO"]);

// What the registration workflow shows of a candidate (getCandidate's shape, for the
// Registration Desk): the candidate's details, the Candidate Details stage (its note) and the
// registration documents. Every other stage, document, job assignment and verification is left
// out (empty), so the passport-ID lookup reveals no more than registering needs.
export function registrationView(details) {
    if (!details) return details;
    const none = (record) => Object.fromEntries(Object.keys(record).map((key) => [key, null]));
    return {
        jobAssignments: { current: null, active: [], history: [] },
        verification: { details: null, documents: null },
        candidate: details.candidate,
        stages: details.stages.filter((stage) => stage.stage === "CANDIDATE_DETAILS"),
        documents: Object.fromEntries(Object.entries(details.documents).map(([type, document]) => [type, REGISTRATION_DOCUMENT_TYPES.includes(type) ? document : null])),
        variantDocuments: Object.fromEntries(Object.entries(details.variantDocuments).map(([type, stored]) => [type, { byVariant: none(stored.byVariant), untyped: null }])),
        requiredDocuments: [],
    };
}

// ---------------------------------------------------------------- writing

const isUniqueViolation = (error) => error?.code === "P2002";
const uniqueTarget = (error) => [].concat(error?.meta?.target ?? []).join(",");

// Next free business reference: one more than the highest numeric unique ID,
// four digits at least (0001, 0002, …), like the existing records.
async function nextUniqueId(db) {
    const rows = await db.candidate.findMany({ select: { uniqueId: true } });
    const highest = rows.reduce((max, { uniqueId }) => (/^\d+$/.test(uniqueId) ? Math.max(max, Number(uniqueId)) : max), 0);
    return String(highest + 1).padStart(4, "0");
}

async function assertNicFree(db, nic, exceptPassportId) {
    const holder = await db.candidate.findUnique({ where: { nic }, select: { passportId: true } });
    if (holder && holder.passportId !== exceptPassportId) {
        throw new CandidateError(409, "NIC_EXISTS", "Another candidate is already registered with this NIC.");
    }
}

// A WhatsApp number identifies the sender of documents (identityVerificationService.js).
// One already on another record would make that person's matches ambiguous,
// so it is refused rather than shared.
async function assertWhatsappFree(db, whatsappNumber, exceptPassportId) {
    if (!whatsappNumber) return;
    const { users } = await findUsersByWhatsappNumber(whatsappNumber, { db });
    if (users.some((user) => user.passportId !== exceptPassportId)) {
        throw new CandidateError(409, "WHATSAPP_EXISTS", "Another candidate is already registered with this WhatsApp number.");
    }
}

// ---------------------------------------------------------------- audit

// Candidate activity in the audit log (audit_logs is append-only). Who did
// it is the signed-in application user (req.user). Only the candidate's own
// details are ever written, by name (CANDIDATE_AUDIT_FIELDS): nothing of the
// session, the request or the user's account. Values are cut to a bounded
// length so one long note can't bloat the log.
export const CANDIDATE_AUDIT_ACTION = Object.freeze({
    CREATE_CANDIDATE: "CREATE_CANDIDATE",
    UPDATE_CANDIDATE: "UPDATE_CANDIDATE",
    UPDATE_STAGE: "UPDATE_STAGE",
});

export const CANDIDATE_AUDIT_FIELDS = Object.freeze([
    "otherName", "firstName", "address", "nic", "job", "jobExperience", "whatsappNumber", "contactNumber",
    "placeOfBirth", "dateOfBirth", "passportIssueDate", "passportExpiryDate", "nationality", "sex",
]);
const STAGE_AUDIT_FIELDS = Object.freeze(["completed", "notes", "testAgentName", "testId", "testResult", "testDate", "jobDate"]);
const MAX_AUDIT_VALUE_LENGTH = 300;

const isAuditBlank = (value) => value === null || value === undefined || (typeof value === "string" && value.trim() === "");

// Comparable and storable: dates as YYYY-MM-DD, blanks as null, long text cut.
function auditValue(value) {
    if (isAuditBlank(value)) return null;
    if (value instanceof Date) return isoDate(value);
    if (typeof value === "boolean") return value;
    const textValue = String(value);
    return textValue.length > MAX_AUDIT_VALUE_LENGTH ? `${textValue.slice(0, MAX_AUDIT_VALUE_LENGTH)}…` : textValue;
}

// { before, after } of the fields `next` sets to a different value, or null
// when none differ (a no-op save is not audited).
function diffFields(fields, previous, next) {
    const before = {};
    const after = {};
    for (const field of fields) {
        if (next[field] === undefined) continue;
        const from = auditValue(previous[field]);
        const to = auditValue(next[field]);
        if (from === to) continue;
        before[field] = from;
        after[field] = to;
    }
    return Object.keys(after).length ? { before, after } : null;
}

const stageStatus = (completed) => (completed ? "COMPLETED" : "NOT_COMPLETED");

function writeCandidateAudit(tx, { actor, action, passportId, previousStatus, newStatus, reason = null, previousValue = null, newValue = null }) {
    return tx.auditLog.create({
        data: { auditId: crypto.randomUUID(), adminId: actor.adminId, action, passportId, previousStatus, newStatus, reason, previousValue, newValue },
    });
}

// POST /api/admin/candidates. An existing passport ID is never registered
// again (409 with the existing record's passport ID, so the admin can open it).
// actor: the signed-in user (req.user), recorded in the audit log.
export async function createCandidate({ db, values, actor = null }) {
    // Case-insensitive, like the passport lookup (legacy rows may be lowercase).
    const existing = await db.candidate.findFirst({
        where: { passportId: { equals: values.passportId, mode: "insensitive" } },
        select: { passportId: true },
    });
    if (existing) {
        const error = new CandidateError(409, "CANDIDATE_EXISTS", "A candidate with this passport ID is already registered.");
        error.passportId = existing.passportId;
        throw error;
    }
    // The contact (alternative) number is a second number, never the WhatsApp number given here
    // (compared in any written form). The Google Sheet import doesn't come through here.
    if (isSamePhoneNumber(values.contactNumber, values.whatsappNumber)) throw contactSameAsWhatsappError();
    await assertNicFree(db, values.nic);
    await assertWhatsappFree(db, values.whatsappNumber);

    const { comment, ...details } = values;
    // A parallel registration can take the same unique ID: try the next one.
    for (let attempt = 0; attempt < 5; attempt++) {
        const uniqueId = await nextUniqueId(db);
        try {
            await db.$transaction(async (tx) => {
                await tx.candidate.create({ data: { ...details, uniqueId } });
                if (comment) {
                    await tx.candidateStage.create({ data: { passportId: values.passportId, stage: "CANDIDATE_DETAILS", notes: comment } });
                }
                if (actor) {
                    await writeCandidateAudit(tx, {
                        actor,
                        action: CANDIDATE_AUDIT_ACTION.CREATE_CANDIDATE,
                        passportId: values.passportId,
                        previousStatus: "NONE",
                        newStatus: "CREATED",
                        reason: `Candidate registered (${uniqueId})`,
                        // Which details were given, not their values.
                        newValue: JSON.stringify({ uniqueId, fields: CANDIDATE_AUDIT_FIELDS.filter((field) => !isAuditBlank(details[field])) }),
                    });
                }
            });
            return { passportId: values.passportId, uniqueId };
        } catch (error) {
            if (!isUniqueViolation(error)) throw error;
            const target = uniqueTarget(error);
            if (/unique_id|uniqueId/.test(target)) continue;
            if (/nic/.test(target)) throw new CandidateError(409, "NIC_EXISTS", "Another candidate is already registered with this NIC.");
            if (/whatsapp/.test(target)) throw new CandidateError(409, "WHATSAPP_EXISTS", "Another candidate is already registered with this WhatsApp number.");
            throw new CandidateError(409, "CANDIDATE_EXISTS", "A candidate with this passport ID is already registered.");
        }
    }
    throw new CandidateError(503, "TRY_AGAIN", "The candidate could not be registered. Please try again.");
}

async function requireCandidate(db, passportId) {
    const user = await db.candidate.findUnique({ where: { passportId }, select: userSelect });
    if (!user) throw new CandidateError(404, "NOT_FOUND", "Candidate not found");
    return user;
}

// The one sentence every admin path shows (Candidate Details save, registration, Confirm of the
// form's number), worded with the admin screens' labels "Contact number" and "WhatsApp number"
// (admin CandidateFields.tsx and submittedChanges.tsx). The Candidate Form keeps its own code
// same_as_contact and wording (candidateFormDataService.ALTERNATIVE_SAME_AS_CONTACT).
export const CONTACT_SAME_AS_WHATSAPP_MESSAGE = "Contact number must be different from the WhatsApp number.";
// 400 with the field, like a body validation error ({ message, code, errors: [{ field, code, message }] }).
function contactSameAsWhatsappError() {
    const error = new CandidateError(400, "CONTACT_SAME_AS_WHATSAPP", CONTACT_SAME_AS_WHATSAPP_MESSAGE);
    error.errors = [{ field: "contactNumber", code: "same_as_contact", message: CONTACT_SAME_AS_WHATSAPP_MESSAGE }];
    return error;
}

// PUT /api/admin/candidates/:passportId (Candidate Details stage).
// A WhatsApp number already on record is never changed here: it is what
// documents sent on WhatsApp are matched by. One can only be added when the
// record has none. Resubmitting the same number (the admin's form always
// does, since the field is read-only once set) is not an attempted change —
// compared after normalizing the stored value, so an older unnormalized
// record doesn't falsely look different from itself. A genuinely different
// number is refused outright rather than silently kept.
export async function updateCandidateDetails({ db, passportId, values, actor = null }) {
    const user = await requireCandidate(db, passportId);
    await assertNicFree(db, values.nic, passportId);
    const { whatsappNumber, ...data } = values;
    if (user.whatsappNumber) {
        if (whatsappNumber && phoneKey(whatsappNumber) !== phoneKey(user.whatsappNumber)) {
            throw new CandidateError(409, "WHATSAPP_LOCKED", "The WhatsApp number is already set for this candidate and cannot be changed here.");
        }
    }
    // The contact (alternative) number is a second number: never the WhatsApp number, the one on
    // record or the one being added now (compared in any written form). Refused only when this save
    // makes them equal (a new contact number, or a WhatsApp number added): a record saved earlier
    // with the two equal can still be edited without first changing its contact number.
    const addingWhatsapp = !user.whatsappNumber && Boolean(whatsappNumber);
    const contactChanged = samePhoneKey(data.contactNumber) !== samePhoneKey(user.contactNumber);
    if ((contactChanged || addingWhatsapp) && isSamePhoneNumber(data.contactNumber, user.whatsappNumber || whatsappNumber)) {
        throw contactSameAsWhatsappError();
    }
    if (addingWhatsapp) {
        await assertWhatsappFree(db, whatsappNumber, passportId);
        data.whatsappNumber = whatsappNumber;
    }
    const changes = diffFields(CANDIDATE_AUDIT_FIELDS, user, data);
    try {
        await db.$transaction(async (tx) => {
            await setAuditActor(tx, actor);
            await tx.candidate.update({ where: { passportId }, data });
            if (actor && changes) {
                await writeCandidateAudit(tx, {
                    actor,
                    action: CANDIDATE_AUDIT_ACTION.UPDATE_CANDIDATE,
                    passportId,
                    previousStatus: "CREATED",
                    newStatus: "UPDATED",
                    reason: `Updated ${Object.keys(changes.after).join(", ")}`,
                    previousValue: JSON.stringify(changes.before),
                    newValue: JSON.stringify(changes.after),
                });
            }
        });
    } catch (error) {
        if (isUniqueViolation(error)) {
            const target = uniqueTarget(error);
            if (/whatsapp/.test(target)) throw new CandidateError(409, "WHATSAPP_EXISTS", "Another candidate is already registered with this WhatsApp number.");
            throw new CandidateError(409, "NIC_EXISTS", "Another candidate is already registered with this NIC.");
        }
        throw error;
    }
    return getCandidate({ db, passportId });
}

// The visa stages need a passed test and a Job: a candidate who failed the test can't go to visa,
// and a candidate without a Job can't be submitted or approved (the business rule; the Status ladder,
// candidateWorkflowStatus.js, relies on it). Checked only when a visa stage becomes completed:
// un-completing it, its notes, and an already completed stage stay editable.
export const VISA_STAGES = Object.freeze(["VISA_SUBMISSION", "VISA_APPROVAL"]);
// An active Job assignment: the same signal the Status uses for Job Assigned (WORKFLOW_STATUS_SELECT).
const hasActiveJob = async (db, passportId) => (await db.jobCandidate.findMany({ where: { passportId, isActive: true }, select: { jobId: true }, take: 1 })).length > 0;

// candidate: getCandidate's result (its saved Test details result is on the TEST_DETAILS stage).
async function requireVisaPrerequisites(db, candidate) {
    if (candidate.stages.find((s) => s.stage === "TEST_DETAILS")?.testResult !== TEST_RESULT_PASS) {
        throw new CandidateError(409, "VISA_NEEDS_TEST_PASS", "The candidate must pass the test before the visa stage can be completed.");
    }
    if (!(await hasActiveJob(db, candidate.candidate.passportId))) {
        throw new CandidateError(409, "VISA_NEEDS_JOB", "Assign the candidate to a Job before completing the visa stage.");
    }
}

// Scans need a Job: a candidate without one can't upload them (the other documents stay open).
export const SCAN_NEEDS_JOB_MESSAGE = "Scans can be uploaded once the candidate is assigned to a Job.";
async function requireJobForScan(db, passportId, documentType) {
    if (documentType !== "SCAN") return;
    if (!(await hasActiveJob(db, passportId))) throw new CandidateError(409, "SCAN_NEEDS_JOB", SCAN_NEEDS_JOB_MESSAGE);
}

// The Visa submission stage also follows its document (VISA_SUBMISSION): storing one completes the
// stage when the visa rules pass (requireVisaPrerequisites, as for the manual completion, which is
// unchanged); otherwise the document is still stored and the stage stays as it is, with the rule's
// code and message. Removing the document reopens the stage. The candidate_stages trigger queues the
// Google Sheet sync, as for any stage save.
const VISA_SUBMISSION_STAGE = "VISA_SUBMISSION";

// { completed, code, reason }: what storing the document will do to the stage (read before the write).
async function visaSubmissionCompletion(db, passportId) {
    const candidate = await getCandidate({ db, passportId });
    if (!candidate) throw new CandidateError(404, "NOT_FOUND", "Candidate not found");
    if (candidate.stages.find((s) => s.stage === VISA_SUBMISSION_STAGE)?.completed) return { completed: true, code: null, reason: null };
    try {
        await requireVisaPrerequisites(db, candidate);
    } catch (error) {
        if (error instanceof CandidateError) return { completed: false, code: error.code, reason: error.message };
        throw error;
    }
    return { completed: true, code: null, reason: null };
}

const visaStageRow = async (tx, passportId) =>
    (await tx.candidateStage.findMany({ where: { passportId, stage: VISA_SUBMISSION_STAGE }, select: { completed: true } }))[0] ?? null;

const writeVisaStageAudit = (tx, { actor, passportId, completed, reason }) => writeCandidateAudit(tx, {
    actor,
    action: CANDIDATE_AUDIT_ACTION.UPDATE_STAGE,
    passportId,
    previousStatus: stageStatus(!completed),
    newStatus: stageStatus(completed),
    reason,
    previousValue: JSON.stringify({ stage: VISA_SUBMISSION_STAGE, completed: !completed }),
    newValue: JSON.stringify({ stage: VISA_SUBMISSION_STAGE, completed }),
});

// In the document's transaction. A stage completed meanwhile (by hand) is left as it is.
async function completeVisaSubmissionStage(tx, { actor, passportId, now }) {
    if ((await visaStageRow(tx, passportId))?.completed) return;
    await tx.candidateStage.upsert({
        where: { passportId_stage: { passportId, stage: VISA_SUBMISSION_STAGE } },
        create: { passportId, stage: VISA_SUBMISSION_STAGE, completed: true, completedAt: now },
        update: { completed: true, completedAt: now },
    });
    await writeVisaStageAudit(tx, { actor, passportId, completed: true, reason: "Visa submission document uploaded" });
}

async function reopenVisaSubmissionStage(tx, { actor, passportId }) {
    if (!(await visaStageRow(tx, passportId))?.completed) return;
    await tx.candidateStage.upsert({
        where: { passportId_stage: { passportId, stage: VISA_SUBMISSION_STAGE } },
        create: { passportId, stage: VISA_SUBMISSION_STAGE, completed: false, completedAt: null },
        update: { completed: false, completedAt: null },
    });
    await writeVisaStageAudit(tx, { actor, passportId, completed: false, reason: "Visa submission document removed" });
}

// PUT /api/admin/candidates/:passportId/stages/:stage. Automatic stages take
// notes only; their completion follows their data (Candidate details) or the
// documents verification (Document submission).
export async function updateStage({ db, passportId, stage, values, actor = null, now = new Date() }) {
    if (!isCandidateStage(stage)) throw new CandidateError(404, "STAGE_NOT_FOUND", "Stage not found");
    const candidate = await getCandidate({ db, passportId });
    if (!candidate) throw new CandidateError(404, "NOT_FOUND", "Candidate not found");

    const current = candidate.stages.find((s) => s.stage === stage);
    if (current.automatic && values.completed !== undefined) {
        throw new CandidateError(409, "AUTOMATIC_STAGE", current.completion === "VERIFICATION"
            ? "Document Submission is completed by verifying the documents (Verify documents), not by hand."
            : "This stage is completed automatically when its details and documents are on record.");
    }
    if (AUTO_COMPLETE_STAGES.includes(stage) && values.completed !== undefined) {
        throw new CandidateError(409, "AUTOMATIC_STAGE", "This stage is completed automatically when its required details are filled in.");
    }
    // Test details saved with a Test date and no Test ID: the generated one (testId.js). A typed one is kept.
    if (stage === "TEST_DETAILS" && (values.testDate !== undefined || values.testId !== undefined)) {
        const testDate = values.testDate !== undefined ? values.testDate : current.testDate;
        const testId = values.testId !== undefined ? values.testId : current.testId;
        if (testDate && !testId) values = { ...values, testId: formatTestId(testDate) };
    }

    // Test details and Job details: completion follows the saved data (stageCompletion.js), never the request.
    if (AUTO_COMPLETE_STAGES.includes(stage)) {
        const merged = stage === "TEST_DETAILS"
            ? {
                testAgentName: values.testAgentName !== undefined ? values.testAgentName : current.testAgentName,
                testId: values.testId !== undefined ? values.testId : current.testId,
                testDate: values.testDate !== undefined ? values.testDate : current.testDate,
                testResult: values.testResult !== undefined ? values.testResult : current.testResult,
            }
            : { jobDetailsDate: values.jobDate !== undefined ? values.jobDate : current.jobDate };
        const jobDisplay = { job: current.jobCode ? { jobCode: current.jobCode, client: { name: current.clientName } } : null };
        const complete = isAutoStageComplete(stage, merged, jobDisplay);
        if (complete !== current.completed) values = { ...values, completed: complete };
    }

    const data = {};
    if (values.completed !== undefined) {
        data.completed = values.completed;
        data.completedAt = values.completed ? (current.completed ? current.completedAt : now) : null;
    }
    if (values.notes !== undefined) data.notes = values.notes;
    if (stage === "TEST_DETAILS") {
        if (values.testAgentName !== undefined) data.testAgentName = values.testAgentName;
        if (values.testId !== undefined) data.testId = values.testId;
        if (values.testResult !== undefined) data.testResult = values.testResult;
        if (values.testDate !== undefined) data.testDate = values.testDate;
    }
    if (stage === "JOB_DETAILS" && values.jobDate !== undefined) data.jobDetailsDate = values.jobDate;

    const changes = diffFields(STAGE_AUDIT_FIELDS, current, values);
    if (VISA_STAGES.includes(stage) && values.completed === true && !current.completed) await requireVisaPrerequisites(db, candidate);
    await db.$transaction(async (tx) => {
        await tx.candidateStage.upsert({
            where: { passportId_stage: { passportId, stage } },
            create: { passportId, stage, completed: false, ...data },
            update: data,
        });
        if (actor && changes) {
            await writeCandidateAudit(tx, {
                actor,
                action: CANDIDATE_AUDIT_ACTION.UPDATE_STAGE,
                passportId,
                previousStatus: stageStatus(current.completed),
                newStatus: stageStatus(changes.after.completed ?? current.completed),
                reason: "notes" in changes.after ? changes.after.notes : null,
                previousValue: JSON.stringify({ stage, ...changes.before }),
                newValue: JSON.stringify({ stage, ...changes.after }),
            });
        }
    });
    return getCandidate({ db, passportId });
}

// ---------------------------------------------------------------- uploads

// Video containers: MP4/MOV carry "ftyp" at byte 4, WebM starts with the EBML header.
function videoSignatureMatches(buffer, mimeType) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
    if (mimeType === "video/webm") return buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    return buffer.subarray(4, 8).toString("latin1") === "ftyp";
}

const UPLOAD_REJECTION_MESSAGES = {
    MISSING_MIME_TYPE: "The file has no type.",
    UNSUPPORTED_FILE_TYPE: "This file type is not accepted. Use PDF, JPG or PNG.",
    INVALID_FILE_SIZE: "The file is empty.",
    FILE_SIGNATURE_MISMATCH: "The file's content does not match its type.",
    PDF_ONLY: "This file type is not accepted. Use PDF.",
};
const PDF_MIME_TYPE = "application/pdf";

// A video document type (the skill video) takes videos only: a PDF or an
// image is refused, never checked as a document. Every other type takes
// PDF, JPEG or PNG (validateDocumentFile).
export function validateCandidateUpload({ documentType, mimeType, buffer }) {
    const definition = CANDIDATE_DOCUMENT_TYPES[documentType];
    if (definition?.video) {
        if (!mimeType) return UPLOAD_REJECTION_MESSAGES.MISSING_MIME_TYPE;
        if (!VIDEO_MIME_TYPES.includes(mimeType)) return "This file type is not accepted. Use MP4, MOV or WebM.";
        if (!buffer?.length) return "The file is empty.";
        if (buffer.length > MAX_VIDEO_FILE_SIZE) return tooLargeMessage(MAX_VIDEO_FILE_SIZE);
        return videoSignatureMatches(buffer, mimeType) ? null : UPLOAD_REJECTION_MESSAGES.FILE_SIGNATURE_MISMATCH;
    }
    // The %PDF signature itself is checked by validateDocumentFile below.
    if (definition?.pdfOnly && mimeType && mimeType !== PDF_MIME_TYPE) return UPLOAD_REJECTION_MESSAGES.PDF_ONLY;
    const result = validateDocumentFile({ mimeType, fileSize: buffer?.length ?? 0, fileBuffer: buffer, maxFileSize: maxFileSizeFor(documentType) });
    if (result.valid) return null;
    if (result.reason === "FILE_TOO_LARGE") return tooLargeMessage(maxFileSizeFor(documentType));
    return UPLOAD_REJECTION_MESSAGES[result.reason] ?? "The file was not accepted.";
}

// documentType ("type") and variant: { values } or { errors }.
export function parseUploadQuery(query = {}) {
    const errors = [];
    const documentType = typeof query.type === "string" ? query.type : undefined;
    const definition = documentType ? CANDIDATE_DOCUMENT_TYPES[documentType] : undefined;
    if (!definition) {
        errors.push({ field: "type", message: `must be one of: ${Object.keys(CANDIDATE_DOCUMENT_TYPES).join(", ")}` });
        return { errors };
    }
    const variant = typeof query.variant === "string" && query.variant !== "" ? query.variant : null;
    if (definition.variants) {
        if (!variant || !definition.variants.includes(variant)) errors.push({ field: "variant", message: `must be one of: ${definition.variants.join(", ")}` });
    } else if (variant) {
        errors.push({ field: "variant", message: "is not used for this document type" });
    }
    return errors.length ? { errors } : { values: { documentType, variant } };
}

// The name the browser reported for the file: only kept as
// documents.original_filename, never used in a storage path.
export function cleanOriginalFileName(value, fallback) {
    if (typeof value !== "string") return fallback;
    const name = value.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_FILE_NAME_LENGTH);
    return name || fallback;
}

// The file the browser says it will upload, checked by the same rules its
// bytes are checked by at finalization (validateCandidateUpload): the MIME
// type the document type accepts and the size limit. fileSize is optional
// (finalization knows the real size). Returns a message, or null.
export function checkDeclaredFile({ documentType, mimeType, fileSize }) {
    if (!mimeType) return UPLOAD_REJECTION_MESSAGES.MISSING_MIME_TYPE;
    if (CANDIDATE_DOCUMENT_TYPES[documentType]?.video) {
        if (!VIDEO_MIME_TYPES.includes(mimeType)) return "This file type is not accepted. Use MP4, MOV or WebM.";
    } else if (CANDIDATE_DOCUMENT_TYPES[documentType]?.pdfOnly) {
        if (mimeType !== PDF_MIME_TYPE) return UPLOAD_REJECTION_MESSAGES.PDF_ONLY;
    } else if (!ALLOWED_MIME_TYPES.includes(mimeType)) {
        return UPLOAD_REJECTION_MESSAGES.UNSUPPORTED_FILE_TYPE;
    }
    if (fileSize === undefined) return null;
    if (fileSize <= 0) return UPLOAD_REJECTION_MESSAGES.INVALID_FILE_SIZE;
    if (fileSize > maxFileSizeFor(documentType)) return tooLargeMessage(maxFileSizeFor(documentType));
    return null;
}

// crypto.randomUUID() (v4): the staged object's name, chosen by the server.
const UPLOAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const mimeTypeFrom = (value) => (typeof value === "string" ? value.split(";")[0].trim().toLowerCase() : "");

// POST …/documents/upload-target: { type, variant?, mimeType, fileSize, fileName? }.
export function parseUploadTargetBody(body) {
    if (!isObject(body)) return { errors: [{ field: "body", message: "must be a JSON object" }] };
    const parsed = parseUploadQuery(body);
    const errors = [...(parsed.errors ?? [])];
    if (!Number.isSafeInteger(body.fileSize) || body.fileSize < 0) errors.push({ field: "fileSize", message: "must be the file size in bytes" });
    if (errors.length) return { errors };
    return {
        values: {
            ...parsed.values,
            mimeType: mimeTypeFrom(body.mimeType),
            fileSize: body.fileSize,
        },
    };
}

// POST …/documents/finalize: { uploadId, type, variant?, mimeType, fileName? }.
export function parseFinalizeUploadBody(body) {
    if (!isObject(body)) return { errors: [{ field: "body", message: "must be a JSON object" }] };
    const parsed = parseUploadQuery(body);
    const errors = [...(parsed.errors ?? [])];
    if (typeof body.uploadId !== "string" || !UPLOAD_ID_PATTERN.test(body.uploadId)) errors.push({ field: "uploadId", message: "must be the upload ID from upload-target" });
    if (errors.length) return { errors };
    return {
        values: {
            ...parsed.values,
            uploadId: body.uploadId,
            mimeType: mimeTypeFrom(body.mimeType),
            originalFileName: cleanOriginalFileName(body.fileName, null),
        },
    };
}

const isCollision = (error) => {
    const status = String(error?.statusCode ?? error?.status ?? "");
    return status === "409" || /already exists|duplicate/i.test(error?.message ?? "");
};

// Upload under the first free standard name (nic.pdf, nic_v2.pdf, …). Never overwrites.
async function uploadToFreeName({ bucket, folder, documentType, extension, firstAttempt, buffer, mimeType }) {
    for (let version = firstAttempt; version < firstAttempt + MAX_NAME_ATTEMPTS; version++) {
        const fileName = standardFileName(documentType, version, extension);
        const storagePath = `${folder}/${fileName}`;
        const { error } = await bucket.upload(storagePath, buffer, { contentType: mimeType, upsert: false });
        if (!error) return { storagePath, fileName };
        if (isCollision(error)) continue;
        throw new Error(`Storage upload failed: ${error.message}`);
    }
    throw new Error(`No free file name after ${MAX_NAME_ATTEMPTS} attempts`);
}

// Move a staged upload to the first free standard name, like uploadToFreeName:
// a name already taken is skipped (checked first, and a move onto an
// existing object is refused by storage), so nothing is ever overwritten.
async function moveToFreeName({ bucket, from, folder, documentType, extension, firstAttempt }) {
    for (let version = firstAttempt; version < firstAttempt + MAX_NAME_ATTEMPTS; version++) {
        const fileName = standardFileName(documentType, version, extension);
        const storagePath = `${folder}/${fileName}`;
        const taken = await bucket.exists(storagePath);
        if (taken.data === true) continue;
        const { error } = await bucket.move(from, storagePath);
        if (!error) return { storagePath, fileName };
        if (isCollision(error)) continue;
        throw new Error(`Storage move failed: ${error.message}`);
    }
    throw new Error(`No free file name after ${MAX_NAME_ATTEMPTS} attempts`);
}

// The checks and the record every candidate document goes through, whoever
// moved its bytes: content, duplicate (SHA-256), the next standard name
// (place), then one transaction that supersedes the previous VERIFIED
// document of the type (of the type and variant, for a type with variants),
// creates the new one and audits it. A refused file is
// handed to discard (a staged upload is removed); a record that can't be
// written removes the placed object again.
async function storeCandidateDocument({ db, bucket, admin, passportId, documentType, variant, mimeType, buffer, originalFileName, now, place, discard }) {
    const refuse = async (error) => {
        await discard();
        throw error;
    };
    const rejection = validateCandidateUpload({ documentType, mimeType, buffer });
    if (rejection) await refuse(new CandidateError(422, "FILE_REJECTED", rejection));

    const fileSha256 = sha256Hex(buffer);
    const sameFile = await db.document.findFirst({ where: { passportId, fileSha256 }, select: { documentId: true } });
    if (sameFile) await refuse(new CandidateError(409, "DUPLICATE_FILE", "This exact file is already stored for this candidate."));

    let visaCompletion = null;
    if (documentType === VISA_SUBMISSION_DOCUMENT_TYPE) {
        try {
            visaCompletion = await visaSubmissionCompletion(db, passportId);
        } catch (error) {
            await refuse(error);
        }
    }

    const extension = extensionForMimeType(mimeType);
    const existingCount = await db.document.count({ where: { passportId, documentType } });
    let placed;
    try {
        placed = await place({ folder: clientFolderPath(passportId, documentType), documentType, extension, firstAttempt: existingCount + 1 });
    } catch (error) {
        await refuse(error);
    }
    const { storagePath, fileName } = placed;

    const documentId = crypto.randomUUID();
    // A type with variants is replaced per variant: a new Romania police
    // report supersedes the previous Romania one only, never SL Verified.
    const replaces = CANDIDATE_DOCUMENT_TYPES[documentType]?.variants ? { documentVariant: variant } : {};
    try {
        await db.$transaction(async (tx) => {
            await setAuditActor(tx, admin);
            const previous = await tx.document.findMany({
                where: { passportId, documentType, ...replaces, verificationStatus: VERIFICATION_STATUS.VERIFIED },
                select: { documentId: true },
            });
            if (previous.length) {
                await tx.document.updateMany({
                    where: { documentId: { in: previous.map((d) => d.documentId) } },
                    data: { verificationStatus: VERIFICATION_STATUS.SUPERSEDED },
                });
            }
            await tx.document.create({
                data: {
                    documentId,
                    passportId,
                    documentType,
                    originalFilename: originalFileName || `${documentType.toLowerCase()}${extension}`,
                    storedFilename: fileName,
                    storagePath,
                    mimeType,
                    fileSize: BigInt(buffer.length),
                    receivedDate: now,
                    processingStatus: DOCUMENT_PROCESSING_STATUS_STORED,
                    verificationStatus: VERIFICATION_STATUS.VERIFIED,
                    fileSha256,
                    documentVariant: variant,
                },
            });
            await tx.auditLog.create({
                data: {
                    auditId: crypto.randomUUID(),
                    adminId: admin.adminId,
                    action: "UPLOAD_DOCUMENT",
                    documentId,
                    passportId,
                    previousStatus: previous.length ? VERIFICATION_STATUS.VERIFIED : "NONE",
                    newStatus: VERIFICATION_STATUS.VERIFIED,
                    documentType,
                    fileSha256,
                    newValue: variant,
                },
            });
            if (visaCompletion?.completed) await completeVisaSubmissionStage(tx, { actor: admin, passportId, now });
        });
    } catch (error) {
        // The object is not referenced by any row: remove it again.
        const cleanup = await removeObject(storagePath, { bucket });
        if (isUniqueViolation(error) && cleanup.removed) {
            throw new CandidateError(409, "DUPLICATE_FILE", "This exact file is already stored for this candidate.");
        }
        // Paths contain the passport number, so they stay out of the message.
        throw new Error(`Document record not written (${error.message}); ${cleanup.removed ? "upload removed" : `upload NOT removed (${cleanup.error})`}`);
    }

    const details = await getCandidate({ db, passportId });
    return visaCompletion ? { ...details, stageCompletion: { stage: VISA_SUBMISSION_STAGE, ...visaCompletion } } : details;
}

// A file whose bytes are already on the server, uploaded to its standard name.
// No HTTP route takes file bytes: an admin's upload goes browser -> storage
// directly (createUploadTarget, then finalizeUpload, below).
export async function uploadCandidateDocument({ db, bucket, admin, passportId, documentType, variant, mimeType, buffer, originalFileName, now = new Date() }) {
    await requireCandidate(db, passportId);
    await requireJobForScan(db, passportId, documentType);
    return storeCandidateDocument({
        db, bucket, admin, passportId, documentType, variant, mimeType, buffer, originalFileName, now,
        place: (target) => uploadToFreeName({ bucket, buffer, mimeType, ...target }),
        discard: async () => {},
    });
}

// ---------------------------------------------------------------- direct uploads
//
// The file's bytes never pass through this API (on Vercel a request body is
// capped far below the file limits: 10 MB, 50 MB for a skill video). Instead:
//   1. createUploadTarget: the admin's browser describes the file (type,
//      variant, MIME type, size). Checked here as above; the answer is a
//      signed URL for ONE new object, upload_<uploadId><ext> in the
//      candidate's folder for that type. It expires (2 hours, set by
//      Supabase), can't overwrite anything, and names no other path.
//   2. The browser PUTs the file to that URL: browser -> storage.
//   3. finalizeUpload: the server reads the staged object back from storage
//      and gives its real bytes every check an upload had (content, size,
//      duplicate), then moves it to the standard name (medical_v2.pdf, …) and
//      writes the record, exactly as above. A staged file that fails is
//      removed. The object's path comes from the passport ID in the URL, the
//      type and the uploadId, so one candidate's upload can't be finalized
//      for another candidate or another type.
// An upload the browser never finalizes (tab closed between 2 and 3) stays
// staged; staged objects older than STAGED_UPLOAD_MAX_AGE_MS are removed the
// next time a target is requested for that candidate and type.

const STAGED_UPLOAD_PREFIX = "upload_";
export const STAGED_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000;

const stagedUploadPath = (passportId, documentType, uploadId, extension) =>
    `${clientFolderPath(passportId, documentType)}/${STAGED_UPLOAD_PREFIX}${uploadId}${extension}`;

// Best effort: a failure here never blocks an upload.
async function removeStaleStagedUploads({ bucket, folder, now }) {
    try {
        const { data, error } = await bucket.list(folder, { search: STAGED_UPLOAD_PREFIX, limit: 100 });
        if (error || !Array.isArray(data)) return;
        const stale = data
            .filter((object) => object?.name?.startsWith(STAGED_UPLOAD_PREFIX))
            .filter((object) => Date.parse(object.created_at) < now.getTime() - STAGED_UPLOAD_MAX_AGE_MS)
            .map((object) => `${folder}/${object.name}`);
        if (stale.length) await bucket.remove(stale);
    } catch {
        // Left for the next request.
    }
}

// POST /api/admin/candidates/:passportId/documents/upload-target
export async function createUploadTarget({ db, bucket, passportId, documentType, mimeType, fileSize, now = new Date() }) {
    await requireCandidate(db, passportId);
    await requireJobForScan(db, passportId, documentType);
    const rejection = checkDeclaredFile({ documentType, mimeType, fileSize });
    if (rejection) throw new CandidateError(422, "FILE_REJECTED", rejection);
    // The signed Visa Submission: no URL is issued before its prerequisites hold (checked again at finalize).
    if (documentType === VISA_SUBMISSION_DOCUMENT_TYPE) await requireVisaUploadPrerequisites(db, passportId);

    await removeStaleStagedUploads({ bucket, folder: clientFolderPath(passportId, documentType), now });
    const uploadId = crypto.randomUUID();
    const { data, error } = await bucket.createSignedUploadUrl(stagedUploadPath(passportId, documentType, uploadId, extensionForMimeType(mimeType)));
    // Paths contain the passport number, so they stay out of the message.
    if (error || !data?.signedUrl) throw new Error(`Signed upload URL not created: ${error?.message ?? "no URL returned"}`);
    return { uploadId, uploadUrl: data.signedUrl, maxFileSize: maxFileSizeFor(documentType) };
}

// POST /api/admin/candidates/:passportId/documents/finalize
export async function finalizeUpload({ db, bucket, admin, passportId, uploadId, documentType, variant, mimeType, originalFileName: providedFileName, now = new Date() }) {
    await requireCandidate(db, passportId);
    
    // Auto-rename original file name based on passport ID and document type
    const extension = extensionForMimeType(mimeType);
    const originalFileName = `${passportId} - ${documentType}${extension}`.toUpperCase();

    const declared = checkDeclaredFile({ documentType, mimeType });
    if (declared) throw new CandidateError(422, "FILE_REJECTED", declared);

    const stagedPath = stagedUploadPath(passportId, documentType, uploadId, extensionForMimeType(mimeType));
    const discard = () => removeObject(stagedPath, { bucket });
    // (the Job may have been removed, or a prerequisite of the signed Visa Submission lost, after the target
    // was issued: the staged file is discarded)
    try {
        await requireJobForScan(db, passportId, documentType);
        if (documentType === VISA_SUBMISSION_DOCUMENT_TYPE) await requireVisaUploadPrerequisites(db, passportId);
    } catch (error) {
        await discard();
        throw error;
    }
    const refuse = async (message) => {
        await discard();
        throw new CandidateError(422, "FILE_REJECTED", message);
    };

    const info = await bucket.info(stagedPath);
    if (info.error || !info.data) {
        const status = String(info.error?.statusCode ?? info.error?.status ?? "");
        if (status === "404" || status === "400" || /not.?found/i.test(info.error?.message ?? "")) {
            throw new CandidateError(404, "UPLOAD_NOT_FOUND", "The uploaded file was not found. Upload it again.");
        }
        throw new Error(`Staged upload not readable: ${info.error?.message ?? "no details"}`);
    }
    // Checked before reading it into memory: the signed URL itself can't cap the size.
    const size = Number(info.data.size);
    if (!(size > 0)) await refuse(UPLOAD_REJECTION_MESSAGES.INVALID_FILE_SIZE);
    if (size > maxFileSizeFor(documentType)) await refuse(tooLargeMessage(maxFileSizeFor(documentType)));
    // Stored with the type the browser sent while uploading: it must be the one checked here.
    const storedType = mimeTypeFrom(info.data.contentType);
    if (storedType && storedType !== mimeType) await refuse(UPLOAD_REJECTION_MESSAGES.FILE_SIGNATURE_MISMATCH);

    const downloaded = await bucket.download(stagedPath);
    if (downloaded.error || !downloaded.data) throw new Error(`Staged upload not readable: ${downloaded.error?.message ?? "no data"}`);
    const buffer = Buffer.isBuffer(downloaded.data) ? downloaded.data : Buffer.from(await downloaded.data.arrayBuffer());

    return storeCandidateDocument({
        db, bucket, admin, passportId, documentType, variant, mimeType, buffer, originalFileName, now,
        place: (target) => moveToFreeName({ bucket, from: stagedPath, ...target }),
        discard,
    });
}

// ---------------------------------------------------------------- removing a document
//
// Like Remove from Review (adminReviewActionService.js): an explicit reason,
// one audit entry (append-only, so it outlives the document), the record
// deleted in a transaction, then its file, unless another record still
// points at it. Only the candidate's current document of a candidate type
// can be removed: earlier versions (SUPERSEDED) stay as history, and the
// type's slot is left empty (not rolled back to the previous version).

export const REMOVED_STATUS = "REMOVED";
const MAX_REMOVE_REASON_LENGTH = 500;

// POST …/documents/:documentId/remove: { reason } (required).
export function parseRemoveDocumentBody(body) {
    if (!isObject(body)) return { errors: [{ field: "body", message: "must be a JSON object" }] };
    const errors = [];
    const reason = text(body, "reason", errors, { required: true, max: MAX_REMOVE_REASON_LENGTH });
    return errors.length ? { errors } : { values: { reason } };
}

// POST /api/admin/candidates/:passportId/documents/:documentId/remove
export async function removeCandidateDocument({ db, bucket, admin, passportId, documentId, reason }) {
    await requireCandidate(db, passportId);
    const notFound = () => new CandidateError(404, "DOCUMENT_NOT_FOUND", "This document is no longer on record for this candidate. Refresh the page.");

    const outcome = await db.$transaction(async (tx) => {
        await setAuditActor(tx, admin);
        const row = await tx.document.findFirst({
            where: {
                documentId,
                passportId,
                documentType: { in: Object.keys(CANDIDATE_DOCUMENT_TYPES) },
                verificationStatus: { not: VERIFICATION_STATUS.SUPERSEDED },
            },
            select: { documentId: true, documentType: true, verificationStatus: true, storagePath: true, fileSha256: true, temporaryId: true },
        });
        if (!row) throw notFound();
        // Checked here, on the record itself: the route can't tell the document's type from the request.
        if (row.documentType === VISA_SUBMISSION_DOCUMENT_TYPE && !hasRole(admin?.role, VISA_SUBMISSION_ROLES)) {
            throw new CandidateError(403, "VISA_SUBMISSION_FORBIDDEN", "Insufficient permissions");
        }

        await tx.auditLog.create({
            data: {
                auditId: crypto.randomUUID(),
                adminId: admin.adminId,
                action: "REMOVE_DOCUMENT",
                temporaryId: row.temporaryId ?? null,
                documentId: row.documentId,
                passportId,
                previousStatus: row.verificationStatus,
                newStatus: REMOVED_STATUS,
                reason,
                documentType: row.documentType,
                fileSha256: row.fileSha256 ?? null,
            },
        });
        // Only if it is still the same record: a second, concurrent removal finds nothing.
        const { count } = await tx.document.deleteMany({ where: { documentId: row.documentId, passportId, verificationStatus: row.verificationStatus } });
        if (count !== 1) throw notFound();
        if (row.documentType === VISA_SUBMISSION_DOCUMENT_TYPE) await reopenVisaSubmissionStage(tx, { actor: admin, passportId });
        // The file goes only if no other record points at it.
        const shared = row.storagePath ? await tx.document.count({ where: { storagePath: row.storagePath } }) : 0;
        return { path: shared === 0 ? row.storagePath : null };
    });

    // Committed: the record is gone. Now its file.
    const removal = outcome.path ? await removeObject(outcome.path, { bucket }) : { removed: true };
    if (!removal.removed) {
        // The path holds the passport number, so only the document ID is logged.
        console.warn("Candidate document remove: file not deleted after the record was removed", { documentId, error: removal.error });
    }
    return getCandidate({ db, passportId });
}

// ---------------------------------------------------------------- call log

// candidate_call_logs.created_date holds when the call took place (the date
// and time the admin entered, or the moment it was noted). Newest call first.
// Each call carries its newest Priority Follow-Up (call_log_follow_up), or
// null: OPEN while it needs attention (there is at most one OPEN per call),
// COMPLETED once done. documentStatus: the candidate's documents NOW (not
// when the call was made), so an old "passport not uploaded" call shows the
// passport once it is on record. activity: the candidate's own history,
// shown with the calls as Candidate History (candidateActivity, below).
export async function listCallLogs({ db, passportId, viewerId = null }) {
    const candidate = await requireCandidate(db, passportId);
    const [rows, documents, audits, stages, formResponse] = await Promise.all([
        db.candidateCallLog.findMany({
            where: { passportId },
            select: {
                callLogId: true, note: true, callOutcome: true, channel: true, adminId: true, createdDate: true, admin: { select: { name: true } },
                followUps: { select: { followUpId: true, status: true, flaggedDate: true }, orderBy: [{ flaggedDate: "desc" }, { followUpId: "asc" }], take: 1 },
            },
            orderBy: [{ createdDate: "desc" }, { callLogId: "asc" }],
        }),
        // Every document of a supported type, SUPERSEDED ones too: each was received once.
        db.document.findMany({
            where: { passportId, documentType: { in: Object.keys(CANDIDATE_DOCUMENT_TYPES) } },
            select: { ...CURRENT_DOCUMENT_SELECT, temporaryId: true },
            orderBy: [{ receivedDate: "desc" }, { documentId: "asc" }],
            take: HISTORY_QUERY_LIMIT,
        }),
        db.auditLog.findMany({
            where: { passportId, action: { in: HISTORY_AUDIT_ACTIONS } },
            select: {
                auditId: true, action: true, documentId: true, documentType: true, previousStatus: true, newStatus: true,
                newValue: true, createdDate: true, admin: { select: { name: true } },
            },
            orderBy: [{ createdDate: "desc" }, { auditId: "asc" }],
            take: HISTORY_QUERY_LIMIT,
        }),
        db.candidateStage.findMany({
            where: { passportId, completed: true, completedAt: { not: null } },
            select: { stage: true, completedAt: true },
        }),
        // The Candidate Form answers: one row, written only by a successful submission
        // (candidateFormDataService.js submitCandidateForm). Only when and through which
        // kind of link, never the answers or the link secret.
        db.candidateFormResponse.findUnique({
            where: { passportId },
            select: { submittedAt: true, submittedViaLink: { select: { kind: true, job: { select: { jobCode: true } } } } },
        }),
    ]);
    const { activity, truncated } = candidateActivity({ documents, audits, stages, formResponse, complete: documents.length < HISTORY_QUERY_LIMIT && audits.length < HISTORY_QUERY_LIMIT });
    return {
        items: rows.map((row) => {
            const followUp = row.followUps?.[0];
            return {
                callLogId: row.callLogId,
                note: row.note,
                outcome: row.callOutcome ?? CALL_OUTCOME.ANSWERED,
                channel: row.channel ?? CALL_CHANNEL.PHONE,
                // The signed-in user's own call: only they record its result.
                mine: viewerId !== null && row.adminId === viewerId,
                calledAt: row.createdDate,
                adminName: row.admin?.name ?? null,
                followUp: followUp ? { followUpId: followUp.followUpId, status: followUp.status, flaggedAt: followUp.flaggedDate } : null,
            };
        }),
        documentStatus: documentStatusOf(documents),
        activity,
        activityTruncated: truncated,
        whatsappLinkNumber: whatsappLinkNumber(candidate.whatsappNumber),
    };
}

// ---------------------------------------------------------------- candidate history
//
// What happened to the candidate, next to the calls (Candidate History). Only
// what is on record, never reconstructed or guessed:
//   DOCUMENT_RECEIVED   each document of a supported type (SUPERSEDED ones
//                       too: each was received once), at its received date.
//                       source STAFF with the uploader (UPLOAD_DOCUMENT
//                       audit), WHATSAPP (stored from a WhatsApp submission),
//                       or null when neither is known (older records). An
//                       upload whose document was removed later still shows.
//   DOCUMENT_VERIFIED   approved in Review (APPROVE, REPLACE_VERIFIED)
//   DOCUMENT_REMOVED    removed from the candidate page (REMOVE_DOCUMENT)
//   CANDIDATE_REGISTERED, DETAILS_UPDATED (the changed fields' names only,
//                       never their values), ADDITIONAL_DETAILS_UPDATED
//   STAGE_COMPLETED / STAGE_REOPENED / STAGE_UPDATED   an admin's stage save
//                       (UPDATE_STAGE). A completion saved before stage saves
//                       were audited comes from candidate_stages.completed_at
//                       (no actor). The automatic stages (Candidate details,
//                       Document submission) keep no completion history.
//   CANDIDATE_FORM_SUBMITTED   the candidate submitted the Candidate Form, at
//                       candidate_form_response.submitted_at (one row per
//                       candidate, written once, only on success). formLink:
//                       SINGLE or JOB_GROUP (with the job's code), or null
//                       when the link is no longer on record.
// Newest first, at most MAX_CANDIDATE_ACTIVITY entries.
export const MAX_CANDIDATE_ACTIVITY = 100;
const HISTORY_QUERY_LIMIT = 200;
const HISTORY_AUDIT_ACTIONS = Object.freeze([
    CANDIDATE_AUDIT_ACTION.CREATE_CANDIDATE, CANDIDATE_AUDIT_ACTION.UPDATE_CANDIDATE, CANDIDATE_AUDIT_ACTION.UPDATE_STAGE,
    "UPLOAD_DOCUMENT", "REMOVE_DOCUMENT",
    // Review approvals (adminReviewActionService.js REVIEW_ACTION).
    "APPROVE", "REPLACE_VERIFIED",
    // candidateAdditionalDetailsService.js ADDITIONAL_DETAILS_AUDIT_ACTION.
    "CREATE_ADDITIONAL_DETAILS", "UPDATE_ADDITIONAL_DETAILS",
]);
// A stage completion and its audit entry are written in one transaction.
const SAME_SAVE_MS = 60 * 1000;

function parseAuditJson(value) {
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function candidateActivity({ documents, audits, stages, formResponse = null, complete = true }) {
    const entry = (activityId, kind, occurredAt, actorName, extra = {}) => ({
        activityId, kind, occurredAt, actorName: actorName ?? null, source: null, documentType: null, variant: null, stage: null, fields: [], ...extra,
    });
    const documentById = new Map(documents.map((d) => [d.documentId, d]));
    const uploads = new Map(audits.filter((a) => a.action === "UPLOAD_DOCUMENT" && a.documentId).map((a) => [a.documentId, a]));
    const activity = [];

    for (const document of documents) {
        const upload = uploads.get(document.documentId);
        const source = upload ? "STAFF" : document.temporaryId ? "WHATSAPP" : null;
        activity.push(entry(`document:${document.documentId}`, "DOCUMENT_RECEIVED", document.receivedDate, upload?.admin?.name, {
            source, documentType: document.documentType, variant: document.documentVariant ?? null,
        }));
    }

    const stageCompletions = [];
    for (const audit of audits) {
        const id = `audit:${audit.auditId}`;
        const actor = audit.admin?.name;
        switch (audit.action) {
            case "UPLOAD_DOCUMENT":
                // Its document was removed since: the upload still happened.
                if (!documentById.has(audit.documentId) && CANDIDATE_DOCUMENT_TYPES[audit.documentType]) {
                    activity.push(entry(id, "DOCUMENT_RECEIVED", audit.createdDate, actor, { source: "STAFF", documentType: audit.documentType, variant: audit.newValue ?? null }));
                }
                break;
            case "APPROVE":
            case "REPLACE_VERIFIED": {
                // The type is the document's own; one removed since is not guessed.
                const document = documentById.get(audit.documentId);
                if (document) activity.push(entry(id, "DOCUMENT_VERIFIED", audit.createdDate, actor, { documentType: document.documentType, variant: document.documentVariant ?? null }));
                break;
            }
            case "REMOVE_DOCUMENT":
                if (CANDIDATE_DOCUMENT_TYPES[audit.documentType]) activity.push(entry(id, "DOCUMENT_REMOVED", audit.createdDate, actor, { documentType: audit.documentType }));
                break;
            case CANDIDATE_AUDIT_ACTION.CREATE_CANDIDATE:
                activity.push(entry(id, "CANDIDATE_REGISTERED", audit.createdDate, actor));
                break;
            case CANDIDATE_AUDIT_ACTION.UPDATE_CANDIDATE: {
                const fields = Object.keys(parseAuditJson(audit.newValue) ?? {}).filter((field) => CANDIDATE_AUDIT_FIELDS.includes(field));
                activity.push(entry(id, "DETAILS_UPDATED", audit.createdDate, actor, { fields }));
                break;
            }
            case "CREATE_ADDITIONAL_DETAILS":
            case "UPDATE_ADDITIONAL_DETAILS":
                activity.push(entry(id, "ADDITIONAL_DETAILS_UPDATED", audit.createdDate, actor));
                break;
            case CANDIDATE_AUDIT_ACTION.UPDATE_STAGE: {
                const stage = parseAuditJson(audit.newValue)?.stage;
                if (!isCandidateStage(stage)) break;
                const kind = audit.previousStatus === audit.newStatus ? "STAGE_UPDATED" : audit.newStatus === "COMPLETED" ? "STAGE_COMPLETED" : "STAGE_REOPENED";
                if (kind === "STAGE_COMPLETED") stageCompletions.push({ stage, at: audit.createdDate });
                activity.push(entry(id, kind, audit.createdDate, actor, { stage }));
                break;
            }
        }
    }

    // A completion with no audited save of it (saved before stage saves were audited).
    for (const row of stages) {
        if (!isCandidateStage(row.stage) || !row.completedAt) continue;
        const audited = stageCompletions.some((c) => c.stage === row.stage && Math.abs(new Date(c.at) - new Date(row.completedAt)) <= SAME_SAVE_MS);
        if (!audited) activity.push(entry(`stage:${row.stage}`, "STAGE_COMPLETED", row.completedAt, null, { stage: row.stage }));
    }

    if (formResponse?.submittedAt) {
        const link = formResponse.submittedViaLink;
        activity.push(entry("form:submitted", "CANDIDATE_FORM_SUBMITTED", formResponse.submittedAt, null, {
            formLink: link?.kind ?? null, jobCode: link?.kind === "JOB_GROUP" ? link.job?.jobCode ?? null : null,
        }));
    }

    activity.sort((a, b) => new Date(b.occurredAt) - new Date(a.occurredAt) || (a.activityId < b.activityId ? -1 : a.activityId > b.activityId ? 1 : 0));
    return { activity: activity.slice(0, MAX_CANDIDATE_ACTIVITY), truncated: !complete || activity.length > MAX_CANDIDATE_ACTIVITY };
}

export async function addCallLog({ db, admin, passportId, values }) {
    await requireCandidate(db, passportId);
    // The user picks only HH:MM, so two calls in the same minute would get the
    // exact same createdDate and sort in random UUID order.  Preserve the user's
    // date/hour/minute but stamp the *current* seconds + milliseconds so that
    // entries within the same minute are still ordered by real insertion time.
    let storedDate = undefined;                       // let the DB default to now()
    if (values.calledAt) {
        const entered = new Date(values.calledAt);
        const now = new Date();
        entered.setSeconds(now.getSeconds(), now.getMilliseconds());
        storedDate = entered;
    }
    const callLogId = crypto.randomUUID();
    const noAnswer = values.outcome === CALL_OUTCOME.NO_ANSWER;
    const data = {
        callLogId, passportId, adminId: admin.adminId,
        note: noAnswer ? "" : values.note,
        // Omitted for an answered call: the column's default, as before.
        ...(noAnswer ? { callOutcome: CALL_OUTCOME.NO_ANSWER } : {}),
        ...(storedDate ? { createdDate: storedDate } : {}),
    };
    if (values.needsAttention) {
        // One call, and its follow-up with it, or neither.
        const followUp = await db.$transaction(async (tx) => {
            await tx.candidateCallLog.create({ data });
            return openFollowUp(tx, { actor: admin, passportId, callLogId });
        });
        // After the commit, best-effort (E2).
        await notifyNeedAttention(db, { followUpId: followUp?.followUpId, passportId, actorId: admin.adminId });
    } else {
        await db.candidateCallLog.create({ data });
    }
    return listCallLogs({ db, passportId, viewerId: admin.adminId });
}

// Saved when the chat is opened, before any result: the system can't detect the
// call, and the user may never come back to say how it went.
export async function startWhatsAppCall({ db, admin, passportId, values }) {
    const candidate = await requireCandidate(db, passportId);
    const { callLogId, calledAt } = values;
    const saved = () => db.candidateCallLog.findUnique({ where: { callLogId }, select: { passportId: true, adminId: true, channel: true } });
    const list = () => listCallLogs({ db, passportId, viewerId: admin.adminId });
    const answerRepeat = (row) => {
        if (row.passportId === passportId && row.adminId === admin.adminId && row.channel === CALL_CHANNEL.WHATSAPP) return list();
        throw new CandidateError(409, "CALL_LOG_ID_IN_USE", "This call log ID is already in use.");
    };

    const existing = await saved();
    if (existing) return answerRepeat(existing);
    if (!whatsappLinkNumber(candidate.whatsappNumber)) {
        throw new CandidateError(409, "NO_WHATSAPP_NUMBER", "This candidate has no valid WhatsApp number.");
    }
    try {
        await db.candidateCallLog.create({
            data: {
                callLogId, passportId, adminId: admin.adminId, note: "",
                channel: CALL_CHANNEL.WHATSAPP, callOutcome: CALL_NOT_RECORDED,
                ...(calledAt ? { createdDate: calledAt } : {}),
            },
        });
    } catch (error) {
        // The same click sent twice at the same moment.
        const row = error?.code === "P2002" ? await saved() : null;
        if (!row) throw error;
        return answerRepeat(row);
    }
    return list();
}

// Updates the call saved above: only the user's own, and only once.
export async function recordWhatsAppResult({ db, admin, passportId, callLogId, values }) {
    await requireCandidate(db, passportId);
    const own = { callLogId, passportId, adminId: admin.adminId, channel: CALL_CHANNEL.WHATSAPP };
    const record = () => db.$transaction(async (tx) => {
        const { count } = await tx.candidateCallLog.updateMany({
            where: { ...own, callOutcome: CALL_NOT_RECORDED },
            data: { callOutcome: values.outcome, note: values.note },
        });
        if (count !== 1) {
            const exists = await tx.candidateCallLog.findFirst({ where: own, select: { callLogId: true } });
            if (!exists) throw new CandidateError(404, "CALL_LOG_NOT_FOUND", "Call log not found");
            throw new CandidateError(409, "RESULT_ALREADY_RECORDED", "The result of this call is already recorded.");
        }
        if (!values.needsAttention) return null;
        // Already flagged from the history: that follow-up stands.
        const open = await tx.callLogFollowUp.findFirst({ where: { callLogId, status: "OPEN" }, select: { followUpId: true } });
        return open ? null : openFollowUp(tx, { actor: admin, passportId, callLogId });
    });
    let followUp;
    try {
        followUp = await record();
    } catch (error) {
        // Flagged at the same moment: the transaction was rolled back, and now sees that follow-up.
        if (error?.code !== "P2002") throw error;
        followUp = await record();
    }
    // After the commit, best-effort (E2).
    if (followUp) await notifyNeedAttention(db, { followUpId: followUp.followUpId, passportId, actorId: admin.adminId });
    return listCallLogs({ db, passportId, viewerId: admin.adminId });
}
