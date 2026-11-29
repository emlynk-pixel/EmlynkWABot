# Visa Submission: Architecture (Phase 1)

See [README.md](README.md) for the overview. Phase 1 is described first; Phase 2 (bulk extraction) starts at "5. Phase 2: bulk extraction".

## Files

**Backend**
| File | Change |
|---|---|
| `src/config/visaSubmission.js` | New. `VISA_SUBMISSION_ROLES`, `VISA_SUBMISSION_DOCUMENT_TYPE`, `VISA_SUBMISSION_SLOTS`, `VISA_SUBMISSION_SLOT_KEYS` |
| `src/services/visaSubmissionService.js` | New. Manifest, file stream, download audit |
| `src/routes/admin.js` | 3 new routes; role check for `VISA_SUBMISSION` on upload-target and finalize |
| `src/services/candidateService.js` | PDF-only rule, stage completion on finalize, stage reopen on remove |
| `src/services/auditLogService.js` | Action `VISA_SUBMISSION_MERGED_DOWNLOAD` (category `DOCUMENT`) |
| `src/utils/storageTimeout.js` | `settleWithin` exported |
| `test/visaSubmission.test.js` | New |
| `test/candidates.test.js`, `test/adminReviewActions.test.js` | Updated for the new behaviour and route |

**Admin frontend**
| File | Change |
|---|---|
| `admin/src/auth/roles.ts` | `VISA_SUBMISSION_ROLES`, `canUseVisaSubmission()` |
| `admin/src/api/candidates.ts` | Manifest, file and audit calls; `stageCompletion` type |
| `admin/src/utils/visaSubmissionMerge.ts` | New. Browser merge with `pdf-lib` (lazy-loaded) |
| `admin/src/components/candidate/VisaSubmissionDownload.tsx` | New. Download button and flow |
| `admin/src/components/candidate/StagePanels.tsx`, `DocumentRow.tsx` | Visa section, PDF-only check, completion messages |
| `admin/src/pages/AuditLogsPage.tsx` | Label "Visa submission downloaded" |
| `admin/package.json`, `package-lock.json` | `pdf-lib` added (admin only) |
| `admin/src/test/visaSubmission*.test.ts(x)` | New tests |

No Prisma schema change, no migration, no change to the stage CHECK constraint.

## Routes

All under `/api/admin`. Roles: `VISA_SUBMISSION_ROLES` (ADMIN, TEAM_LEAD; OWNER implied). Others get 403.

| Method | Path | Notes |
|---|---|---|
| GET | `/candidates/:passportId/visa-submission/manifest` | `{ passportId, slots: [{ order, key, label, documentType, variant, status, document }] }`. `document` is `{ documentId, mimeType, size, fileUrl }` only when `VERIFIED` |
| GET | `/candidates/:passportId/visa-submission/files/:documentId` | Streams the file. 404 `DOCUMENT_NOT_FOUND` unless it is the current VERIFIED document of one of the 6 slots for that candidate. 502 on storage error |
| POST | `/candidates/:passportId/visa-submission/merged-download` | Body `{ includedSlots: [key] }`. 201 `{ auditId, passportId, includedSlots, excludedSlots }`. 409 `SLOT_NOT_VERIFIED` if a slot changed. 400 on a bad body |
| POST | `/candidates/:passportId/documents/upload-target` | For type `VISA_SUBMISSION`: `VISA_SUBMISSION_ROLES` only (403 `VISA_SUBMISSION_FORBIDDEN`), PDF only, up to 50 MB (`VISA_SUBMISSION_MAX_FILE_SIZE`; every other type 10 MB) (422 `FILE_REJECTED`) |
| POST | `/candidates/:passportId/documents/finalize` | Same rules, plus `stageCompletion` in the response |
| POST | `/candidates/:passportId/documents/:documentId/remove` | For `VISA_SUBMISSION`: role check in the service; reopens the stage |

Slot status uses the existing `currentOf` rule: the newest VERIFIED document, otherwise the newest one waiting for review. Superseded documents never count. A police report without a variant fills no slot.

## Merge slot config

One list in `src/config/visaSubmission.js`, exposed to the frontend only through the manifest (the frontend has no second copy).

| Order | Key | Type | Variant |
|---|---|---|---|
| 1 | `PASSPORT` | PASSPORT | none |
| 2 | `SL_NORMAL_POLICE_REPORT` | POLICE_REPORT | SL_NORMAL |
| 3 | `SL_VERIFIED_POLICE_REPORT` | POLICE_REPORT | SL_VERIFIED |
| 4 | `ROMANIA_POLICE_REPORT` | POLICE_REPORT | ROMANIA |
| 5 | `MEDICAL` | MEDICAL | none |
| 6 | `SCAN` | SCAN | none |

## Data flow

1. **Manifest:** the browser calls the manifest route and gets each slot's status.
2. **Confirm:** missing or unverified slots are listed; the user cancels or continues. With no verified slot, it stops.
3. **Stream:** the browser fetches each verified file one at a time from the files route (streamed from Supabase; the path comes from the database record, never the request). The merge runs in the browser because of Vercel's response and time limits.
4. **Merge:** `pdf-lib` (loaded on first use) appends PDF pages in slot order and puts JPEG/PNG images on A4 pages. A failing file stops the merge and the error names it.
5. **Audit:** after a successful merge, the browser calls `merged-download`. The server re-checks that every included slot is still VERIFIED and writes one audit row with the included slots, excluded slots and document ids. If this call fails, the file is not saved.
6. **Save:** the browser saves `{passportId}_Visa_Submission_Unsigned.pdf`, and (since 2026-11-29) uploads the same file to `VISA SUBMISSION/{date}/{JobCode}/Plan B/{passportId}_Unsigned.pdf` (section 6.4).

## Completion logic (signed upload)

Only for document type `VISA_SUBMISSION`:

1. `upload-target` and `finalize` check the role, the upload prerequisites (section 6.3: 409 `VISA_PREREQUISITES_MISSING`) and require a PDF (declared type and `%PDF` header; a bad file is removed from staging) of at most 50 MB (`VISA_SUBMISSION_MAX_FILE_SIZE`, via `maxFileSizeFor`; other types keep 10 MB). The Supabase project and bucket file size limits must be at least 50 MB.
2. In the finalize transaction the document is saved (the previous VERIFIED one is superseded).
3. The existing `requireVisaPrerequisites` runs (test PASS, active Job).
   - Pass: `CandidateStage(VISA_SUBMISSION)` becomes `completed=true`, `completedAt=now`, with an `UPDATE_STAGE` audit entry. If it was already completed, nothing changes.
   - Fail: the document stays saved, the stage is not changed, and the response has `stageCompletion { completed: false, code: VISA_NEEDS_TEST_PASS | VISA_NEEDS_JOB, reason }`.
4. Removing the VISA_SUBMISSION document sets `completed=false`, `completedAt=null` (audited, only if it was completed).
5. The manual route `PUT /candidates/:passportId/stages/VISA_SUBMISSION` is unchanged.
6. Sheet sync follows the existing database trigger on `candidate_stages`.

---

## 5. Phase 2: bulk extraction

### Files
**Backend**
| File | Change |
|---|---|
| `prisma/schema.prisma`, `prisma/migrations/20261124140000_visa_submission_extractions/` | Models `VisaSubmissionExtraction` and `VisaSubmissionExtractionLock` |
| `src/config/visaSubmission.js` | Shared constants: `VISA_SUBMISSION_ROOT`, `VISA_SUBMISSION_PLAN_FOLDER`, batch sizes, ZIP limits, `VISA_SUBMISSION_MAX_FILE_SIZE` (50 MB signed upload) |
| `src/services/visaExtractionService.js` | Eligibility, jobs list, preview, lock, batch |
| `src/services/visaExtractionExcel.js` | Creates and appends the two Excel files |
| `src/services/visaSubmissionStorage.js` | Path validation, folder list, file and ZIP streaming, download audit |
| `src/routes/admin.js`, `src/services/auditLogService.js` | 6 routes; 3 audit actions |
| `package.json` | `archiver` 7.0.1 (pinned) |
| `test/visaExtraction.test.js` | New |

**Admin frontend**
| File | Change |
|---|---|
| `admin/src/pages/VisaSubmissionPage.tsx`, `admin/src/api/visaSubmissionExtraction.ts` | New page and API calls |
| `admin/src/api/client.ts` | `apiGetForFile` (authenticated download that keeps the server file name and error code) |
| `admin/src/layout/navigation.ts`, `admin/src/App.tsx`, `admin/src/components/Icon.tsx` | Nav item, guarded route, icons |
| `admin/src/pages/AuditLogsPage.tsx` | Labels for the 3 new actions |

### Model
- `VisaSubmissionExtraction` (`visa_submission_extraction`): `id`, `passportId`, `jobId`, `documentId` (UNIQUE, nullable, SET NULL), `clientName`, `storagePath`, `extractedAt`, `extractedById`.
- `VisaSubmissionExtractionLock` (`visa_submission_extraction_lock`): `lock_key`, `holder`, `expires_at`.

### Routes
All under `/api/admin`. Roles: `VISA_SUBMISSION_ROLES` (ADMIN, TEAM_LEAD; OWNER implied). Others get 403.

| Method | Path | Notes |
|---|---|---|
| GET | `/visa-submission/extraction/jobs` | `{ jobs: [{ jobId, jobCode, companyJobId, status, client, primaryTrade, eligibleCount }] }`. Every PROCESSING job, plus completed or cancelled jobs that still have eligible candidates |
| GET | `/visa-submission/extraction/jobs/:jobId` | Preview: `{ job, date, folder, jobFolder, files, candidates, skipped, batchSize, maxBatchSize }` (`folder`: the Job's `Plan B/`, `jobFolder`: where the Excel files go). 404 `JOB_NOT_FOUND` |
| POST | `/visa-submission/extraction/jobs/:jobId/extract` | Body `{ passportIds: [1..15] }`. 200 `{ date, folder, jobFolder, processed, extracted, skipped, failed, deferred, remaining }`. 409 `EXTRACTION_IN_PROGRESS`, 502 `EXCEL_UPDATE_FAILED`, 404, 400 |
| GET | `/visa-submission/storage?path=` | `{ root, path, entries, truncated }`. 400 `INVALID_PATH`, 404 `FOLDER_NOT_FOUND`, 502 `STORAGE_UNAVAILABLE` |
| GET | `/visa-submission/storage/file?path=` | Streams one file as an attachment. 404 `FILE_NOT_FOUND` |
| GET | `/visa-submission/storage/zip?path=` | Streams a folder as a ZIP. The root is refused. 413 `ZIP_TOO_LARGE` before streaming |

Audit actions (category `DOCUMENT`): `VISA_SUBMISSION_EXTRACTION` (one per batch that extracted or failed anything), `VISA_SUBMISSION_FILE_DOWNLOAD`, `VISA_SUBMISSION_ZIP_DOWNLOAD`. None holds a URL or session data.

### Extraction data flow
1. **Preview:** the server finds eligible candidates (see README section 8) ordered by `documents.receivedDate`, then `createdDate`, then `passportId`. A candidate is skipped with a warning for an unusable passport number or a case-only duplicate.
2. **Batches:** the browser splits the preview into chunks of `batchSize` and posts each chunk. The server re-checks eligibility of every id and ignores ones that are no longer eligible, so a retry is safe. Candidates the server did not reach in time come back as `deferred` and are queued again (at most 3 times each). `failed` ones are shown and not retried. `remaining` is informational: looping until it reached 0 could never end for a candidate that keeps failing.
3. **Per batch, in this order:**
   1. Take the lock for `{Colombo date}/{JobCode}`.
   2. Copy each signed PDF on the server (`bucket.copy`) to `VISA SUBMISSION/{date}/{JobCode}/Plan B/{passportId}.pdf` (the folder resolved once for the batch). An existing destination is removed first, because Supabase refuses to copy onto it. The original is not touched.
   3. Download, update and re-upload the Job's two Excel files in `VISA SUBMISSION/{date}/{JobCode}/` (rows matched by passport number, case-insensitive).
   4. In one short transaction insert the extraction rows (`createMany` with `skipDuplicates`) and one audit row.
   5. Release the lock.
   A candidate whose PDF copy failed gets no extraction row. An unreadable existing Excel file is never replaced by a fresh one.

   **Failure and retry flow.** The extraction rows are written last (copy PDFs, update both Excel files, then one DB transaction), so a row exists only for a candidate who is already in both files. The Excel files are therefore the safe side of any failure:
   - *An Excel step fails* (502 `EXCEL_UPDATE_FAILED`, for example the bucket refuses `.xlsx`, or Candidate_Details was uploaded and Extra_Details was not): no rows are recorded, so every candidate of the batch stays eligible. The retry copies the PDFs again (replacing), and Excel rows are matched by passport number, so a candidate already written by the half-finished attempt is updated in place and keeps their Running No.; the others are appended with the next Running No. Nobody appears twice.
   - *The Excel files are written but the rows fail to commit* (database error): same recovery, because the retry finds them in the files and only updates their rows.
   - The server logs the failed step and the underlying storage or exceljs cause (`Visa extraction: Excel update failed`, with `error`, `cause`, `causeStatus`; values redacted, no secrets). The user sees only the generic message.
   - The copied PDFs of a failed batch stay in the folder and are overwritten on retry. A transaction was not used because the files are in storage, not in the database, so no transaction can span both; ordering the writes gives the same guarantee without a rollback.
4. **Time budget:** every storage call times out after 15 s, and no new copy starts after 30 s. Those candidates are returned as `deferred`.
5. **Folder date:** `Asia/Colombo`, so 18:29:59 UTC is still the same day and 18:30:00 UTC is the next one.

### Lock design
A lease row in `visa_submission_extraction_lock`, taken by one atomic `INSERT ... ON CONFLICT (lock_key) DO UPDATE ... WHERE expires_at <= now() RETURNING holder`. It also takes over an expired lease.
- **Key:** `{Colombo date}/{JobCode folder name}`, the Job's pair of Excel files being protected (before 2026-11-29: `{date}/{client file name}`).
- **Lease:** 120 s (longer than Vercel's 60 s limit), renewed and checked just before the Excel read-modify-write, and deleted at the end.
- **Busy:** HTTP 409 `{ code: "EXTRACTION_IN_PROGRESS", message: "Extraction in progress, try again" }`; the page waits 3 s and retries the same chunk (up to 5 attempts).
- **Why not a Postgres advisory lock:** the app reaches Postgres through a pooler (Supavisor plus a small `pg.Pool`), so a session lock may be taken and released on different connections. A transaction-level advisory lock would need one transaction open across about 20 storage calls, which ties up a pooled connection and meets Prisma's transaction timeout.

### Browsing, files and ZIP
- Every storage route validates the relative path and always prefixes it with `VISA SUBMISSION/`, so `clients/` and other roots cannot be reached. Rejected: any `%` (encoded and double-encoded traversal), backslashes, control characters, a leading `/`, empty, `.` or `..` segments, segments starting with `.`, leading or trailing spaces, unexpected characters, a repeated `path`, more than 6 segments or 512 characters.
- Listing pages through Supabase's 100-entry limit, up to 1,000 entries.
- Files stream with `Content-Disposition: attachment`, a sandbox CSP, `nosniff` and `no-store`. No signed URLs.
- ZIP uses `archiver`, stored without compression, one file fetched at a time. Limits are checked first from storage metadata: 300 files, 200 MB, 100 folders walked (a day walks 1 + 2 per Job folder, so up to 49 Jobs; the file and byte limits are reached first).
- The deepest path is four segments below the root (`{date}/{JobCode}/Plan B/{file}`), inside the 6-segment limit. Unsigned `{passportId}_Unsigned.pdf` files are listed and served like any other file.

### Frontend
- `NAV_ITEMS` entry "Visa Submission" with `roles: VISA_SUBMISSION_ROLES` and a route under `<AllowRoles roles={VISA_SUBMISSION_ROLES}>`. Both use `hasRole`, which admits OWNER wherever ADMIN is listed.
- The Extract section drives the batches (progress, 409 retry, deferred re-queue, failed list). The `beforeunload` warning is registered only while batches run and removed on every exit path.
- The Files section builds paths only from what the server returned. Downloads use `apiGetForFile` (authenticated, keeps the server file name and the error code).

---

## 6. Job folders, Document Submission verification, signed-upload gate, unsigned save (2026-11-29)

No Prisma schema change, no migration, no Excel structure or mapping change. Existing completions are not rewritten.

### 6.1 Files
**Backend**
| File | Change |
|---|---|
| `src/config/visaSubmission.js` | Layout described; `VISA_UNSIGNED_SUFFIX`, `VISA_UNSIGNED_MAX_FILE_SIZE` (50 MB) |
| `src/services/visaSubmissionStorage.js` | The one set of path builders: `jobFolderNameOf`, `jobFolderPath`, `planFolderPath`, `legacyPlanFolderPath`, `extractionPdfPath`, `unsignedPdfPath`, `relativeToRoot`, `parseVisaObjectKey` (removed: `extractionFolder`) |
| `src/services/visaExtractionService.js` | Job folder per batch, lock per `{date}/{JobCode}`, `jobFolder` in preview / batch / audit |
| `src/services/visaUnsignedService.js` | New. Unsigned upload target and finalize |
| `src/services/visaSubmissionFolderMigration.js`, `scripts/migrateVisaSubmissionToJobFolders.js`, `package.json` (`visa:migrate-job-folders`) | New. Old layout to Job folders |
| `src/services/candidateService.js` | `DOCUMENT_SUBMISSION_REQUIREMENTS`, `missingSubmissionRequirements`, `automaticStageCompleted`; Document Submission complete iff verified; `requiredDocuments`, `documentSubmission`, `visaSubmissionUpload` in the candidate; `VISA_UPLOAD_PREREQUISITES` and the gate in `createUploadTarget` / `finalizeUpload`; `updateStage` message |
| `src/services/candidateVerificationService.js` | Five-document rule, `DOCUMENTS_VERIFIER_ROLES`, role and scope re-check, `missing` on 409 |
| `src/routes/admin.js` | Verification route tier; `permissions` in the candidate; `missing` in errors; 2 new routes |
| `src/services/candidateSheetMapper.js`, `src/services/dailyReportService.js` | Read the verification for the Document Submission status / reasons |
| `src/services/auditLogService.js` | `VISA_SUBMISSION_UNSIGNED_SAVED` (category `DOCUMENT`) |
| `src/services/candidateWorkflowStatus.js`, `overviewService.js`, `notificationScanService.js`, `visaExtractionExcel.js` | Comments only |
| `scripts/auditWorkflowStatusTransition.mjs` | Its "previous ladder" keeps reading the documents on record |

### 6.2 Document Submission
- Requirements (`DOCUMENT_SUBMISSION_REQUIREMENTS`, in order): `MEDICAL`, `POLICE_REPORT/SL_NORMAL`, `POLICE_REPORT/SL_VERIFIED`, `POLICE_REPORT/ROMANIA`, `SCAN`. One counts when a document of that type (and variant) is not `SUPERSEDED`, any other status.
- `automaticStageMissing(user, documents)` returns `{ CANDIDATE_DETAILS, DOCUMENT_SUBMISSION, documentsVerifiedAt }`; `automaticStageCompleted("DOCUMENT_SUBMISSION", m)` is `Boolean(m.documentsVerifiedAt)`. Every reader uses it: `stageList` (candidate page, list, current-stage filter, Work Allocation, Daily Report, Sheet mirror) and `workflowSignalsOf.documentSubmissionCompleted` (the Status). Each loads `verification.documentsVerifiedAt` (WORKFLOW_STATUS_SELECT, CANDIDATE_AGGREGATE_SELECT, the Daily Report select). E4 "Missing Documents or Information" counts missing documents only (now the five), not "not verified".
- Stage entry: `{ stage: "DOCUMENT_SUBMISSION", automatic: true, completion: "VERIFICATION", completed, completedAt (the verification time when completed), missing: [items], notes, ... }`. Other stages carry `completion: "DATA"` (Candidate details) or `"MANUAL"`.
- `PUT /candidates/:id/stages/DOCUMENT_SUBMISSION` with `completed`: 409 `AUTOMATIC_STAGE` ("Document Submission is completed by verifying the documents (Verify documents), not by hand."). Notes save.
- Reset: database trigger `documents_changed_reset` (migration `20261022120000`, unchanged). Its type set is `PASSPORT, MEDICAL, POLICE_REPORT, SCAN`: it covers every requirement (every POLICE_REPORT variant), never POLICE_SLIP, and also PASSPORT (not a requirement any more).
- The Google Sheet mirror's DOCUMENT SUBMISSION STATUS follows the same rule, but there is no sheet-sync trigger on `candidate_verification`: a verify / unverify reaches the Sheet with the candidate's next captured change or the next full reconcile (a reset caused by a document change is captured with that change).

**`POST /candidates/:passportId/verification`**
- Roles: route `requireRole([ADMIN, TEAM_LEAD, ANALYST])` (OWNER through hasRole); `kind: "DETAILS"` additionally ADMIN only (403 otherwise). Candidate resolved within the user's scope (an Analyst: allocated only, 404 otherwise). The service re-checks role (403 `VERIFICATION_FORBIDDEN`) and scope (404) in the transaction.
- Body `{ kind: "DOCUMENTS" | "DETAILS", verified: boolean }` (400 otherwise).
- 200: the candidate (as `GET /candidates/:id`, with `permissions`). Repeating the current state changes nothing.
- 409 `DOCUMENTS_MISSING`: `{ message: "Add every required document before verifying the documents: Medical, Scan.", code, missing: [{ key, label }] }`.

**Candidate payload additions** (`GET /candidates/:passportId` and every route that answers the candidate):
```jsonc
"requiredDocuments": [            // was [{ documentType, included }] for PASSPORT, MEDICAL, POLICE_REPORT, SCAN
  { "key": "MEDICAL", "label": "Medical", "documentType": "MEDICAL", "variant": null, "included": true },
  { "key": "SL_NORMAL_POLICE_REPORT", "label": "SL Normal Police Report", "documentType": "POLICE_REPORT", "variant": "SL_NORMAL", "included": false },
  { "key": "SL_VERIFIED_POLICE_REPORT", "...": "..." }, { "key": "ROMANIA_POLICE_REPORT", "...": "..." }, { "key": "SCAN", "...": "..." }
],
"documentSubmission": {
  "ready": false,                  // every requirement on record: Verify documents is allowed
  "completed": false,              // verified (the stage's completion)
  "missing": [{ "key": "SL_NORMAL_POLICE_REPORT", "label": "SL Normal Police Report" }],
  "verifiedAt": null,              // ISO time or null
  "verifiedBy": null               // name or null
},
"visaSubmissionUpload": {
  "ready": false,                  // the signed upload is allowed now
  "missing": [{ "key": "ADDITIONAL_DETAILS", "label": "Additional Details", "message": "Additional Details are not complete" }]
},
"permissions": {                   // this user's; not in the REGISTRATION_DESK view
  "verifyDocuments": true,         // ADMIN, OWNER, TEAM_LEAD, ANALYST (an Analyst only ever sees allocated candidates)
  "verifyDetails": false,          // ADMIN, OWNER
  "visaSubmission": true           // VISA_SUBMISSION_ROLES: download / unsigned save / signed upload
}
```
`verification.documents` (`{ at, by }` or null) is unchanged.

### 6.3 The signed upload gate
`POST /candidates/:passportId/documents/upload-target` and `.../finalize` with `type: "VISA_SUBMISSION"`, after the role check (403 `VISA_SUBMISSION_FORBIDDEN`) and the declared-file check (422 `FILE_REJECTED`):
```json
{
  "code": "VISA_PREREQUISITES_MISSING",
  "message": "The signed Visa Submission can't be uploaded yet: Candidate Details are not complete; Additional Details are not complete; Document Submission is not verified.",
  "missing": [
    { "key": "CANDIDATE_DETAILS", "label": "Candidate Details", "message": "Candidate Details are not complete" },
    { "key": "ADDITIONAL_DETAILS", "label": "Additional Details", "message": "Additional Details are not complete" },
    { "key": "DOCUMENT_SUBMISSION", "label": "Document Submission", "message": "Document Submission is not verified" }
  ]
}
```
HTTP 409. Only the missing ones are listed, in this order. At finalize the staged file is removed. `requireVisaPrerequisites` (test PASS, active Job; also used by the manual stage form and the sheet import) is unchanged and not involved.

### 6.4 The unsigned save
**`POST /candidates/:passportId/visa-submission/unsigned/upload-target`** (VISA_SUBMISSION_ROLES; scope applied; 404 unknown candidate)
- Body `{ "fileSize": <bytes, integer > 0>, "mimeType": "application/pdf" }` (400 otherwise).
- 200, saved: `{ "skipped": false, "uploadUrl": "<signed upload URL, upsert>", "path": "2026-11-29/JOB-2026-000123/Plan B/N1234567_Unsigned.pdf", "fileName": "N1234567_Unsigned.pdf", "date": "2026-11-29", "job": { "jobId": "...", "jobCode": "JOB-2026-000123" }, "maxFileSize": 52428800 }`. `path` is below `VISA SUBMISSION/` (what the Files browser takes). The Job is the candidate's active one (newest active assignment); the date is Asia/Colombo now.
- 200, skipped: `{ "skipped": true, "reason": "NO_ACTIVE_JOB" | "TOO_LARGE", "message": "...", "maxFileSize": 52428800 }`. No URL is issued.
- The browser then PUTs the PDF to `uploadUrl` (as `uploadToSignedUrl` does for documents, `Content-Type: application/pdf`). The URL may overwrite the existing file of that name.

**`POST /candidates/:passportId/visa-submission/unsigned/finalize`** (same roles and scope)
- Body `{ "path": "<the path from upload-target>" }`.
- 201 `{ "saved": true, "path", "fileName", "size", "date", "job": { "jobId", "jobCode" } }`, and one audit entry `VISA_SUBMISSION_UNSIGNED_SAVED` (`newValue`: root, path, size, jobId, jobCode, date; no URL).
- 400 `INVALID_PATH`: not `{date}/{a folder of one of this candidate's Jobs}/Plan B/{passportId}_Unsigned.pdf`. 404 `UPLOAD_NOT_FOUND`: nothing stored there. 422 `FILE_REJECTED`: empty, over 50 MB or not a PDF content type (the object is removed).
- Not gated by 6.3. The file content is not read (no `%PDF` check: the server would have to download up to 50 MB); the type and size come from storage metadata.

### 6.5 Migration
`src/services/visaSubmissionFolderMigration.js`: `planVisaFolderMigration({ db, bucket })` (reads only) returns `{ root, dates, records, alreadyMigrated, copies: [{ from, to }], rowUpdates: [{ id, from, to }], excel: [{ date, jobId, jobCode, folder, files, candidateCount, ... }], deletes: [key], unmapped: { objects: [{ key, reason }], records, missingSources } }`; `applyVisaFolderMigration({ db, bucket, plan })` runs copy, record update (only `WHERE storage_path = old`), Excel rebuild, delete, and returns what was done and what failed. See README section 10 for usage and rules.
