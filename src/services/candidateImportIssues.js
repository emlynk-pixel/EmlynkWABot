// Bulk candidate import: THE readable message and severity of every reason code. One catalog for
// both places an admin reads them, so they can never disagree:
//   the preview's "Rows to review" table (CandidateImportDialog.tsx)
//   the ERRORS / WARNINGS columns of the downloaded validation sheet (validationWorkbook.ts)
// Both get the messages from the preview response (rowIssues / problems), built here.
//
// Severity:
//   ERROR    the row is NOT imported (the candidate can't be identified or registered safely)
//   WARNING  the row is imported; the value named was dropped, ignored, replaced or needs a look.
//            An Officer problem is never an error: the row is imported and its assignment is not changed.
// Messages hold no cell value: only the column's header and the reason. "{column}" is the header of
// the field the issue is about.

import { sourceHeaderForField } from "./candidateImportSourceMapping.js";

export const ISSUE_SEVERITY = Object.freeze({ ERROR: "ERROR", WARNING: "WARNING" });
const E = ISSUE_SEVERITY.ERROR;
const W = ISSUE_SEVERITY.WARNING;

export const ISSUE_CATALOG = Object.freeze({
    // Identity and names
    MISSING_PASSPORT: { severity: E, message: "Passport number is missing" },
    INVALID_PASSPORT: { severity: E, message: "Passport number format is invalid (P or N followed by 7 digits)" },
    LEGACY_PASSPORT_FORMAT: { severity: W, message: "Passport number is in the old format (8 digits)" },
    MISSING_SURNAME: { severity: E, message: "Surname is missing" },
    MISSING_OTHER_NAMES: { severity: E, message: "Other name is missing" },
    NAME_TOO_LONG: { severity: E, message: "{column} is longer than 100 characters" },
    OTHER_NAMES_NOT_APPLICABLE: { severity: W, message: "Other name is N/A" },
    MISSING_NIC: { severity: W, message: "NIC number is missing" },
    INVALID_NIC: { severity: W, message: "{column} format is invalid" },
    NIC_CORRUPTED: { severity: W, message: "{column} was changed by Excel into a number (like 1.99E+11); type it as text" },
    MISSING_JOB_ROLE: { severity: E, message: "Job role is missing" },
    UNKNOWN_JOB_TYPE: { severity: W, message: "Job role does not match a job type in Emlynk" },
    TOO_MANY_JOB_TYPES: { severity: W, message: "Job role lists more than 10 job types" },
    // Contact
    MISSING_WHATSAPP: { severity: W, message: "WhatsApp number is missing" },
    INVALID_PHONE: { severity: W, message: "{column} is not a valid phone number" },
    MULTIPLE_PHONE_NUMBERS: { severity: W, message: "{column} has more than one number; only the first is used" },
    FOREIGN_PHONE_UNVERIFIED: { severity: W, message: "{column} is a foreign number that could not be checked" },
    WHATSAPP_CONFLICT: { severity: W, message: "WhatsApp number belongs to another candidate; imported without it" },
    // Values
    TEXT_TOO_LONG: { severity: W, message: "{column} is too long" },
    INVALID_DATE: { severity: W, message: "{column} is not a valid date (use DD.MM.YYYY)" },
    PASSPORT_DATES_INCONSISTENT: { severity: W, message: "Passport issue date is not before the expiry date" },
    INVALID_SEX: { severity: W, message: "Sex is not M or F" },
    INVALID_CIVIL_STATUS: { severity: W, message: "{column} is not a known civil status" },
    CIVIL_STATUS_CONFLICT: { severity: W, message: "Marital status and civil status differ" },
    INVALID_BLOOD_GROUP: { severity: W, message: "Blood group is not valid" },
    INVALID_HEIGHT: { severity: W, message: "Height is not valid" },
    INVALID_WEIGHT: { severity: W, message: "Weight is not valid" },
    INVALID_SIZE: { severity: W, message: "{column} is not valid" },
    INVALID_ENGLISH_LEVEL: { severity: W, message: "English knowledge is not a known level" },
    INVALID_EMAIL: { severity: W, message: "Email is not valid" },
    INVALID_YES_NO: { severity: W, message: "{column} is not Yes or No" },
    FAMILY_PASSPORT_LOOKS_LIKE_NIC: { severity: W, message: "{column} looks like a NIC number, not a passport" },
    INVALID_FAMILY_PASSPORT: { severity: W, message: "{column} is not valid" },
    MARRIED_WITHOUT_SPOUSE_NAME: { severity: W, message: "Married, but Emlynk has no spouse name: marital status not imported" },
    SPOUSE_DETAILS_NOT_MARRIED: { severity: W, message: "Spouse details given, but not married: spouse details not imported" },
    SPOUSE_DETAILS_CLEARED: { severity: W, message: "Marital status changed by the sheet: spouse/child details cleared" },
    // The file and the database
    DUPLICATE_SOURCE_ROW: { severity: E, message: "Passport number appears on more than one row" },
    NIC_CONFLICT: { severity: E, message: "NIC number belongs to another candidate, or differs from this candidate's NIC" },
    SKIPPED_VERIFIED: { severity: W, message: "Candidate details are verified in Emlynk: details not changed (the Test details and a visa status are still applied)" },
    // Officer
    OFFICER_MISSING: { severity: W, message: "Officer is missing: the candidate is not assigned" },
    OFFICER_NOT_FOUND: { severity: W, message: "Officer does not match a system user: assignment not changed (a new candidate is imported unallocated)" },
    OFFICER_AMBIGUOUS: { severity: W, message: "Officer matches more than one active user with that first name: assignment not changed" },
    OFFICER_NOT_ACTIVE: { severity: W, message: "Officer matches a user who is not active: assignment not changed" },
    OFFICER_REASSIGNED: { severity: W, message: "Candidate was assigned to another user: reassigned to this Officer" },
    // Only for a candidate whose details are verified (its Officer is not applied).
    OFFICER_DIFFERS: { severity: W, message: "Candidate is already assigned to another user: not reassigned" },
    // Visa and Test
    FINAL_STATUS_KEPT: { severity: W, message: "Emlynk already has a different final status (Departed, Visa Not Going, Cancelled or Rejected): not changed" },
    UNKNOWN_VISA_STATUS: { severity: W, message: "Visa status is not one Emlynk maps (Not Submit, Submit, Got Visa, Got Visa Not Going, Departed, Cancelled, Reject): ignored" },
    INVALID_TEST_RESULT: { severity: W, message: "Interview pass/fail is not PASS, FAIL or empty: ignored" },
    TEST_DETAILS_DIFFER: { severity: W, message: "Emlynk already has different test details: not changed" },
    // Job (Interview Date + UNIQUE NUMBER hundreds block, importJobGroups.js)
    INVALID_UNIQUE_NUMBER: { severity: W, message: "Unique number is not a whole number: not put on a Job" },
    JOB_GROUP_INCOMPLETE: { severity: W, message: "Unique number is missing: the candidate is not put on a Job (a Job needs the Interview date and the Unique number)" },
    NOT_PASSED_NO_JOB: { severity: W, message: "Test result is not PASS: imported, but not put on its Job" },
    TEST_FAIL_WITH_VISA: { severity: W, message: "Test result says FAIL, but the visa status means the test was passed: treated as PASS and put on its Job" },
    JOB_GROUP_NO_INTERVIEW_DATE: { severity: W, message: "Interview date is missing: the candidate is not put on a Job (a Job needs the Interview date and the Unique number)" },
    VISA_WITHOUT_JOB: { severity: W, message: "Visa status is set, but without an Interview date and a Unique number the candidate can't be put on a Job: assign the Job by hand" },
    JOB_GROUP_ROW_MISMATCH: { severity: W, message: "Names a different company or agent than the rest of its Job group: imported, but not put on that Job" },
    JOB_GROUP_NOT_CREATED: { severity: W, message: "Its Job group has a problem (see Jobs from this upload): not put on a Job" },
    JOB_GROUP_JOB_CLOSED: { severity: W, message: "Its Job is completed or cancelled: not added to it" },
    JOB_MEMBER_REMOVED_KEPT: { severity: W, message: "The candidate was removed from this Job by a user: not added back" },
    JOB_CODE_TAKEN: { severity: W, message: "Its Job ID was taken at the same time: not put on a Job; upload again" },
    JOB_GROUP_NO_CLIENT: { severity: W, message: "Its Job has no usable Client and Agent: not put on a Job" },
    JOB_GROUP_NO_JOB_TYPE: { severity: W, message: "Its Job has no active job type: not put on a Job" },
    // Job group level (shown in the "Jobs from this upload" table)
    JOB_GROUP_COMPANY_CONFLICT: { severity: E, message: "Candidates of this group name different companies: no Job" },
    JOB_GROUP_AGENT_CONFLICT: { severity: E, message: "Candidates of this group name different agents: no Job" },
    JOB_GROUP_COMPANY_DIFFERS: { severity: E, message: "The existing Job is for another Client than this group's company: nobody added" },
    JOB_GROUP_NO_COMPANY: { severity: E, message: "No candidate of this group names a company: no Job" },
    JOB_GROUP_NONE_PASSED: { severity: W, message: "No candidate of this group passed the test: no Job yet" },
    JOB_GROUP_ADDED_LATER: { severity: W, message: "This date already has Jobs: the next free two digits are proposed; change them if needed" },
    JOB_GROUP_NO_SUFFIX_LEFT: { severity: E, message: "All 99 Job IDs of this date are used: no Job" },
    // Client and Agent
    CLIENT_NEEDS_AGENT: { severity: W, message: "Company is new and has no Agent: the Client is not created" },
    AGENT_NEEDS_COMPANY: { severity: W, message: "Agent given without a Company: the Agent is not created" },
    AGENT_AMBIGUOUS: { severity: W, message: "Agent name matches agents in more than one country: not linked" },
    AGENT_INACTIVE: { severity: W, message: "Agent is inactive: not linked to the Client" },
    COMPANY_NUMBER_CONFLICT: { severity: W, message: "Company number differs from the Client's number (in Emlynk or on another row): not changed" },
    COMPANY_NUMBER_WITHOUT_COMPANY: { severity: W, message: "Company number given without a Company: ignored" },
    // Commit failures (a row that could not be saved)
    UNIQUE_ID_COLLISION: { severity: E, message: "Could not be saved (a unique ID was taken at the same time); upload again" },
    PASSPORT_EXISTS: { severity: E, message: "Could not be saved (the passport number was registered at the same time)" },
    DB_ERROR: { severity: E, message: "Could not be saved; upload again" },
});

const UNKNOWN = Object.freeze({ severity: W, message: "Needs a look ({code})" });

// One issue -> { severity, message }.
export function describeIssue({ field = null, code }) {
    const entry = ISSUE_CATALOG[code] ?? UNKNOWN;
    const column = (field && sourceHeaderForField(field)) ?? "Value";
    return { severity: entry.severity, message: entry.message.replace("{column}", column).replace("{code}", code) };
}

export const isErrorCode = (code) => ISSUE_CATALOG[code]?.severity === ISSUE_SEVERITY.ERROR;

// A row's issues -> { errors: [message], warnings: [message] }, each message once, in order.
export function describeIssues(issues) {
    const errors = [];
    const warnings = [];
    for (const issue of issues) {
        const { severity, message } = describeIssue(issue);
        const list = severity === ISSUE_SEVERITY.ERROR ? errors : warnings;
        if (!list.includes(message)) list.push(message);
    }
    return { errors, warnings };
}
