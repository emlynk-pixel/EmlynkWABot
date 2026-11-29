# 2026-11-29: Visa Submission Job folders, Document Submission verification, signed-upload gate, unsigned save

Branch `feature/visa-submission`. Backend part; the admin UI is built against the contract in `Docs/Visa Submission/ARCHITECTURE.md` section 6. No Prisma schema change, no database migration, no Excel structure or mapping change.

## What changed

1. **Job folders.** The extraction writes to one folder per Job and day:
   `VISA SUBMISSION/{YYYY-MM-DD Asia/Colombo}/{JobCode}/Candidate_Details_{Client}.xlsx`, `.../Extra_Details_{Client}.xlsx`, and the PDFs in `.../{JobCode}/Plan B/{passportId}.pdf`. One Excel pair per Job (names and structure unchanged). The extraction lock is per (date, Job). The full path is stored in `visa_submission_extraction.storage_path`, so a later Job-code change breaks nothing. Path builders live in `src/services/visaSubmissionStorage.js` only.
2. **Document Submission is completed by Verify documents only.** Complete iff `candidate_verification.documents_verified_at` is set. Verify needs the five requirements on record (any status but SUPERSEDED): Medical, SL Normal / SL Verified / Romania police reports, Scan. The police slip is optional; the passport is not part of this stage. Uploads never complete it; the stage form refuses it (409 `AUTOMATIC_STAGE`). Every reader follows the rule: candidate page, list and stage filter, Status, Work Allocation, Daily Report, Google Sheet mirror. The existing reset trigger clears the verification when a required document changes.
3. **Who may verify documents:** ADMIN, OWNER, TEAM_LEAD, and an ANALYST for their allocated candidates. Not REGISTRATION_DESK or JOB_HANDLER. Same for removing it. Route and service both check. Verify details stays ADMIN / OWNER only.
4. **Signed upload gate.** The signed Visa Submission (`upload-target` / `finalize`, type `VISA_SUBMISSION`) needs Candidate Details complete, Additional Details complete and Document Submission verified; otherwise 409 `VISA_PREREQUISITES_MISSING` with `missing`. Nothing else is gated (merged download, unsigned save, extraction, stage form, sheet-import Submit).
5. **Unsigned save.** Two new routes let the browser upload the merged unsigned PDF straight to `VISA SUBMISSION/{today}/{JobCode of the active Job}/Plan B/{passportId}_Unsigned.pdf` (overwrite), with skip results for no active Job or over 50 MB, audited as `VISA_SUBMISSION_UNSIGNED_SAVED`. The Files browser lists and serves them.
6. **Candidate payload:** `requiredDocuments` is now the five requirements (`key`, `label`, `documentType`, `variant`, `included`); new `documentSubmission`, `visaSubmissionUpload` and `permissions`. Stage entries carry `completion` (`DATA` / `VERIFICATION` / `MANUAL`).
7. **Migration script** `npm run visa:migrate-job-folders` (dry run by default, `--apply` to act) moves the old `{date}/Plan B/` objects into Job folders and rebuilds the Excel files per Job.

## Existing data
Not reset or rewritten. Read-only check on 2026-11-29 (counts only, 833 candidates): 6 candidates had Document Submission complete under the old automatic rule; 2 of them are verified and stay complete; 4 now show not complete (all 6 have the five documents, so they can be verified straight away). Of the 6, the Status changes for 1 (Visa Document Ready to Visa Submitted); 4 stay Visa Submitted and 1 Visa Approved. 3 candidates have a verification in total; 1 of them was verified under the old "at least one document" rule without all five documents and now shows complete (complete iff verified).

Migration dry run on 2026-11-29 (read only): 2 dates, 5 extraction records, 5 copies into 2 Job folders, 5 record updates, 2 Job folders of Excel files rebuilt, 9 old objects to delete last (5 PDFs, 4 Excel files), nothing unmapped. Not applied.

## Deploy order
1. Deploy the backend and the admin UI together (the UI reads the new payload fields and handles 409 `VISA_PREREQUISITES_MISSING`).
2. Run `npm run visa:migrate-job-folders` (dry run) in each environment, read the plan, take a backup, then `-- --apply`.
3. Tell the team: Document Submission now needs Verify documents; 4 candidates need verifying.

## Known limitations / open points
- The documents reset trigger (unchanged) also fires on PASSPORT changes, which is no longer a Document Submission requirement. Changing it needs a migration (not done).
- There is no sheet-sync trigger on `candidate_verification`: a verify / unverify reaches the Google Sheet's DOCUMENT SUBMISSION STATUS with the candidate's next captured change or the next reconcile.
- The unsigned finalize checks size and content type from storage metadata, not the `%PDF` header (reading up to 50 MB in a function).
- The Overview "Police reports yet to receive" figure still counts SL Verified and Romania only (unchanged on purpose).
- The migration rebuilds Excel rows from current candidate data and renumbers Running No. per Job.

## Tests
New: `test/documentSubmissionVerification.test.js`, `test/visaJobFolders.test.js`. Updated for the intended changes: `test/visaExtraction.test.js`, `test/visaSubmission.test.js`, `test/candidates.test.js`, `test/candidateWorkflowStatus.test.js`, `test/candidateSheetMapper.test.js`, `test/auditWorkflowStatusTransition.test.js`, `test/jobHandlerRole.test.js`, `test/teamLeadRole.test.js`, `test/adminReviewActions.test.js`; helper `test/helpers/visaPrerequisites.js`.
