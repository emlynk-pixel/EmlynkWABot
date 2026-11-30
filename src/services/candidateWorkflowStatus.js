// The candidate's workflow Status (Admin > Candidates list, Work Allocation, Job details, the
// candidate page): ONE derived value, computed here from the candidate's existing data on every
// read. Nothing stores the Status and nobody edits it, so it follows the data at once: a stage
// completed on the candidate page, a verification, a Candidate Form submission, a bulk import or a
// recorded final status shows everywhere on the next read.
//
// Order of precedence (the first that holds wins):
//   1. a recorded final outcome (candidate.outcome): VISA_NOT_GOING, CANCELLED or REJECTED. Final:
//      it outranks everything, the test result included. Set by the bulk import's VISA STATUS (Got
//      Visa Not Going / Cancelled / Reject) or by an Admin on the candidate page.
//   2. STOPPED_WITH_TEST while the saved Test details result is FAIL (an override, not a step: when the
//      result is no longer FAIL the ladder below is read again from the current data).
//   3. the sheet-driven states, highest first, each on its own signal (no earlier step needed):
//        DEPARTED            candidate.departed_at (import "Departed", or an Admin on the candidate page)
//        VISA_APPROVED       the Visa approval stage is completed (import "Got Visa", or completed by hand)
//   4. the Candidates tab flow, gated up to Job Assigned: a step counts only when every earlier step holds.
//        1 REGISTERED                  otherwise
//        2 TEST_PASSED                 the saved Test details result is PASS
//        3 JOB_ASSIGNED                an active job assignment
//      then three INDEPENDENT stages, each counted on its own once Job Assigned holds (none gates another):
//      Candidate details, Document submission, Additional details. The first that holds:
//        VISA_DOCUMENT_READY           Document submission, Additional details and Visa submission all complete
//                                      (Candidate details and the Candidate Form are not needed)
//        VISA_SUBMITTED                (see below)
//        otherwise the stage completed LAST, by the times: Document submission = documentSubmissionAt (the Verify
//        documents time), Additional details = additionalDetailsAt (approximate: the row's last save), Candidate
//        details has no stored time (treated as the oldest). A
//        tie or a missing time falls back in this order: ADDITIONAL_DETAILS_VERIFIED, DOCUMENTS_VERIFIED,
//        CANDIDATE_DETAILS_VERIFIED. So:
//          Documents and Additional details both complete: DOCUMENTS_VERIFIED only when documentSubmissionAt is
//            strictly later than additionalDetailsAt, else ADDITIONAL_DETAILS_VERIFIED
//          ADDITIONAL_DETAILS_VERIFIED   every Additional details field is filled (additionalDetailsCompletion.js)
//          DOCUMENTS_VERIFIED            the Document submission stage is complete (Additional details not). It
//                                        completes ONLY by Verify documents (candidate_verification.documents_verified_at),
//                                        never by the documents on record alone
//          CANDIDATE_DETAILS_VERIFIED    the Candidate details stage alone
//        JOB_ASSIGNED                  none of the three complete (the form progress is not shown here)
//      Sub-statuses: while Additional details are NOT complete and Documents Verified or Candidate Details Verified
//      is shown, a submitted Candidate Form is shown inside it: ADDITIONAL_DETAILS_COLLECTED (form submitted and
//      Additional details started) or FORM_SUBMITTED, with `group` the status shown (Documents Verified when the
//      Document submission stage is complete, otherwise Candidate Details Verified). `code` / `label` stay the flat
//      sub-status (what the ?workflowStatus= filter matches), so a filter on FORM_SUBMITTED or
//      ADDITIONAL_DETAILS_COLLECTED matches both groups, and a filter on DOCUMENTS_VERIFIED does not match a
//      candidate shown as Documents Verified · <sub-status>.
//      VISA_SUBMITTED (import "Submit", or completed by hand): the Visa submission stage is complete and NONE of
//      Candidate details, Document submission, Additional details counts as complete (all three are read only
//      after Job Assigned, so a sheet-imported "Submit" candidate without a PASS and a Job stays Visa Submitted).
//      With any of them complete, the status above shows, so Visa submission never skips a step.
// CANDIDATE_DETAILS_COLLECTED and DETAILS_VERIFIED are no longer derived; the codes and labels are kept so
// old links and saved filters stay valid.
// Docs/20-candidate-management.md §4.0 has the signals.

export const WORKFLOW_STATUS = Object.freeze({
    REGISTERED: "REGISTERED",
    STOPPED_WITH_TEST: "STOPPED_WITH_TEST",
    TEST_PASSED: "TEST_PASSED",
    JOB_ASSIGNED: "JOB_ASSIGNED",
    FORM_SUBMITTED: "FORM_SUBMITTED",
    DETAILS_VERIFIED: "DETAILS_VERIFIED",
    DOCUMENTS_VERIFIED: "DOCUMENTS_VERIFIED",
    VISA_DOCUMENT_READY: "VISA_DOCUMENT_READY",
    VISA_SUBMITTED: "VISA_SUBMITTED",
    VISA_APPROVED: "VISA_APPROVED",
    DEPARTED: "DEPARTED",
    VISA_NOT_GOING: "VISA_NOT_GOING",
    CANCELLED: "CANCELLED",
    REJECTED: "REJECTED",
    CANDIDATE_DETAILS_COLLECTED: "CANDIDATE_DETAILS_COLLECTED",
    ADDITIONAL_DETAILS_COLLECTED: "ADDITIONAL_DETAILS_COLLECTED",
    CANDIDATE_DETAILS_VERIFIED: "CANDIDATE_DETAILS_VERIFIED",
    ADDITIONAL_DETAILS_VERIFIED: "ADDITIONAL_DETAILS_VERIFIED",
});

export const WORKFLOW_STATUS_LABELS = Object.freeze({
    REGISTERED: "Registered",
    STOPPED_WITH_TEST: "Stopped with Test",
    TEST_PASSED: "Test Passed",
    JOB_ASSIGNED: "Job Assigned",
    FORM_SUBMITTED: "Form Submitted",
    DETAILS_VERIFIED: "Details Verified",
    DOCUMENTS_VERIFIED: "Documents Verified",
    VISA_DOCUMENT_READY: "Visa Document Ready",
    VISA_SUBMITTED: "Visa Submitted",
    VISA_APPROVED: "Visa Approved",
    DEPARTED: "Departed",
    VISA_NOT_GOING: "Visa Not Going",
    CANCELLED: "Cancelled",
    REJECTED: "Rejected",
    CANDIDATE_DETAILS_COLLECTED: "Candidate Details Collected",
    ADDITIONAL_DETAILS_COLLECTED: "Additional Details Collected",
    CANDIDATE_DETAILS_VERIFIED: "Candidate Details Verified",
    ADDITIONAL_DETAILS_VERIFIED: "Additional Details Verified",
});

// The sub-statuses of Candidate Details Verified (and of Documents Verified), in order. The Status is then the
// sub-status (its own code and label, what filters match) and carries `group` (the status it belongs to:
// Candidate Details Verified or Documents Verified) and `subStatus`.
export const CANDIDATE_DETAILS_SUB_STATUSES = Object.freeze([
    WORKFLOW_STATUS.FORM_SUBMITTED, WORKFLOW_STATUS.ADDITIONAL_DETAILS_COLLECTED,
]);

// The final outcomes a candidate can have recorded (candidate.outcome; the database CHECK holds the
// same list). Departed is recorded separately (candidate.departed_at); a candidate never has both.
export const CANDIDATE_OUTCOME = Object.freeze({
    VISA_NOT_GOING: "VISA_NOT_GOING",
    CANCELLED: "CANCELLED",
    REJECTED: "REJECTED",
});
export const isCandidateOutcome = (value) => Object.hasOwn(CANDIDATE_OUTCOME, value);

// A completed placement (Work Allocation's Completed view): Departed, Cancelled or Rejected. Visa Not
// Going is NOT completed. Derived from candidate.departed_at / candidate.outcome, as Prisma `where`s.
export const COMPLETED_OUTCOMES = Object.freeze([CANDIDATE_OUTCOME.CANCELLED, CANDIDATE_OUTCOME.REJECTED]);
export const completedPlacementWhere = () => ({ OR: [{ outcome: { in: [...COMPLETED_OUTCOMES] } }, { departedAt: { not: null } }] });
// Written out rather than NOT(completed): outcome is nullable, and NOT (outcome IN (...)) is NULL, not true, for a NULL outcome.
export const notCompletedPlacementWhere = () => ({ departedAt: null, OR: [{ outcome: null }, { outcome: { notIn: [...COMPLETED_OUTCOMES] } }] });

const status = (code) => ({ code, label: WORKFLOW_STATUS_LABELS[code] });
// A sub-status: its own code and label (what filters match), plus the status it belongs to (groupCode).
const subStatus = (groupCode, code) => ({ ...status(code), group: status(groupCode), subStatus: status(code) });

// A Date, ISO string or ms as ms; null when missing or invalid.
const timeOf = (value) => {
    const time = value === null || value === undefined ? NaN : new Date(value).getTime();
    return Number.isNaN(time) ? null : time;
};

// signals (plain booleans / the saved test result / the recorded outcome / two times, gathered by candidateService):
//   outcome             candidate.outcome (VISA_NOT_GOING | CANCELLED | REJECTED) or null
//   testResult          the saved TEST_DETAILS result ("PASS" | "FAIL" | null)
//   hasCurrentJob       an active job_candidate on a PROCESSING job
//   candidateDetailsCompleted     the Candidate details stage is complete (automaticStageMissing)
//   formSubmitted       the Candidate Form was submitted (candidate_form_access.status = SUBMITTED)
//   additionalDetailsCompleted    every Additional details field is filled (additionalDetailsCompletion.js)
//   additionalDetailsStarted      an Additional details row with at least one field filled
//   additionalDetailsAt           candidate_additional_details.updated_date, or null
//   documentSubmissionCompleted   the Document submission stage is complete (the documents are verified:
//                                 candidate_verification.documents_verified_at is set)
//   documentSubmissionAt          when it was completed: candidate_verification.documents_verified_at, or null
//   visaSubmitted       the Visa submission stage is completed
//   visaApproved        the Visa approval stage is completed
//   departed            candidate.departed_at is set
// detailsVerified / documentsVerified may be passed and are ignored (documentsVerified is the same signal
// as documentSubmissionCompleted, which is what is read).
export function deriveCandidateWorkflowStatus({
    outcome = null, testResult = null, hasCurrentJob = false, candidateDetailsCompleted = false, formSubmitted = false,
    additionalDetailsCompleted = false, additionalDetailsStarted = false, additionalDetailsAt = null,
    documentSubmissionCompleted = false, documentSubmissionAt = null, visaSubmitted = false, visaApproved = false, departed = false,
} = {}) {
    if (isCandidateOutcome(outcome)) return status(WORKFLOW_STATUS[outcome]);
    if (testResult === "FAIL") return status(WORKFLOW_STATUS.STOPPED_WITH_TEST);
    if (departed) return status(WORKFLOW_STATUS.DEPARTED);
    if (visaApproved) return status(WORKFLOW_STATUS.VISA_APPROVED);

    const testPassed = testResult === "PASS";
    const jobAssigned = testPassed && hasCurrentJob;
    // The three stages after Job Assigned, each on its own (no stage gates another).
    const detailsDone = jobAssigned && candidateDetailsCompleted;
    const documentsDone = jobAssigned && documentSubmissionCompleted;
    const additionalDone = jobAssigned && additionalDetailsCompleted;

    if (documentsDone && additionalDone && visaSubmitted) return status(WORKFLOW_STATUS.VISA_DOCUMENT_READY);
    // Visa submission with none of the three stages complete: Visa Submitted.
    if (visaSubmitted && !detailsDone && !documentsDone && !additionalDone) return status(WORKFLOW_STATUS.VISA_SUBMITTED);
    // The stage completed last. Candidate details has no stored time (the oldest), so it shows only alone;
    // Documents vs Additional details by their times, a tie or a missing time is Additional Details Verified.
    if (documentsDone && additionalDone) {
        const documentsAt = timeOf(documentSubmissionAt);
        const additionalAt = timeOf(additionalDetailsAt);
        const documentsLast = documentsAt !== null && additionalAt !== null && documentsAt > additionalAt;
        return status(documentsLast ? WORKFLOW_STATUS.DOCUMENTS_VERIFIED : WORKFLOW_STATUS.ADDITIONAL_DETAILS_VERIFIED);
    }
    if (additionalDone) return status(WORKFLOW_STATUS.ADDITIONAL_DETAILS_VERIFIED);
    // Additional details not complete: the form progress is a sub-status of the status shown (Documents
    // Verified, else Candidate Details Verified). With neither complete it stays plain Job Assigned.
    const shown = documentsDone ? WORKFLOW_STATUS.DOCUMENTS_VERIFIED : detailsDone ? WORKFLOW_STATUS.CANDIDATE_DETAILS_VERIFIED : null;
    if (shown && formSubmitted && additionalDetailsStarted) return subStatus(shown, WORKFLOW_STATUS.ADDITIONAL_DETAILS_COLLECTED);
    if (shown && formSubmitted) return subStatus(shown, WORKFLOW_STATUS.FORM_SUBMITTED);
    if (shown) return status(shown);
    if (jobAssigned) return status(WORKFLOW_STATUS.JOB_ASSIGNED);
    if (testPassed) return status(WORKFLOW_STATUS.TEST_PASSED);
    return status(WORKFLOW_STATUS.REGISTERED);
}
