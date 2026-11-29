# Visa Submission

A guide for new team members. For files, routes and data flow see [ARCHITECTURE.md](ARCHITECTURE.md).

| Phase | Status |
|---|---|
| Phase 1: merged unsigned PDF download and signed PDF upload (per candidate) | **Implemented** |
| Phase 2: bulk extraction tab, Excel files and ZIP download | **Implemented** |
| Job folders, Document Submission verification, signed-upload gate, unsigned save (2026-11-29) | **Implemented (backend)**; admin UI follows the API contract in [ARCHITECTURE.md](ARCHITECTURE.md) section 6 |

---

## 1. What it does

In the **VISA SUBMISSION** stage of a candidate, staff can:

1. **Download** one PDF that merges the candidate's documents. This is the unsigned file the lawyer signs. The same merged file is also **saved** to `VISA SUBMISSION/{today}/{JobCode}/Plan B/{passportId}_Unsigned.pdf` (section 9).
2. **Upload** the lawyer-signed PDF with the existing Upload button. This is allowed only once Candidate Details, Additional Details and Document Submission (verified) are complete (section 9).
3. When the upload is saved and the normal visa rules pass, the stage is marked **completed** automatically.

## 2. Business flow

1. The candidate reaches the VISA SUBMISSION stage.
2. A Team Lead or Admin clicks **Download**. The browser builds the merged PDF.
3. The lawyer signs the PDF.
4. The Team Lead or Admin uploads the signed PDF (PDF only). Before the upload starts, the server checks the three upload prerequisites; if one is missing the upload is refused (409 `VISA_PREREQUISITES_MISSING`) and the message lists what is missing.
5. The system saves it and checks the visa rules (test result is PASS, and the candidate has an active Job).
   - Rules pass: the stage becomes **Completed**.
   - Rules fail: the document is still saved, the stage stays open, and the screen shows the reason.
6. If the signed document is removed later, the stage goes back to **not completed**.
7. The manual completion form still works as before.

**Phase 2:** the admin **Visa Submission** tab extracts completed candidates per Job into dated Supabase folders, one folder per Job with its two Excel files, and a file browser with ZIP download (section 8).

## 3. Merge order

| # | Document | Type and variant |
|---|---|---|
| 1 | Passport | `PASSPORT` |
| 2 | SL Normal Police Report | `POLICE_REPORT` / `SL_NORMAL` |
| 3 | SL Verified Police Report | `POLICE_REPORT` / `SL_VERIFIED` |
| 4 | Romania Police Report | `POLICE_REPORT` / `ROMANIA` |
| 5 | Medical | `MEDICAL` |
| 6 | Scan (Agreement + Affidavit EN/SI) | `SCAN` |

The Police Slip is **not** part of the merge. The order lives in one place: `src/config/visaSubmission.js`.

### Missing or unverified documents

Each slot has one status, using only the current (not replaced) document:

| Status | Meaning | In the merged PDF? |
|---|---|---|
| `VERIFIED` | A verified document exists | Yes |
| `UNVERIFIED` | A document exists but is waiting for review | No |
| `MISSING` | No document | No |

- If any slot is missing or unverified, a dialog lists them (for example "Medical (missing)", "Romania Police Report (not verified)"). You can **Cancel** or **Download anyway**.
- If no slot is verified, an error is shown and nothing is downloaded.
- PDF pages keep their size. JPEG and PNG images are placed on A4 pages, scaled to fit.
- The file is named `{passportId}_Visa_Submission_Unsigned.pdf`.

## 4. Permissions

| Action | Allowed roles |
|---|---|
| See the Download button, save the unsigned PDF, upload or remove the signed PDF | ADMIN, OWNER, TEAM_LEAD |
| Everyone else (ANALYST, REGISTRATION_DESK, JOB_HANDLER) | Blocked (backend returns 403; the UI shows a read-only row) |
| **Verify documents** (completes Document Submission) and remove that verification | ADMIN, OWNER, TEAM_LEAD, and ANALYST for the candidates allocated to them (any other candidate is 404). Never REGISTRATION_DESK or JOB_HANDLER (403) |
| Verify details | ADMIN, OWNER (unchanged) |

OWNER is allowed because the project treats OWNER as ADMIN wherever ADMIN is listed (`hasRole()`).

### Adding a new role

The role list is `VISA_SUBMISSION_ROLES`. Change it in two places only:

- Backend: `src/config/visaSubmission.js`
- Frontend: `admin/src/auth/roles.ts`

Do not copy the list anywhere else. Phase 2 (the tab and all its routes) uses the same constants.

## 5. Security and decisions

| Decision | Reason |
|---|---|
| Only VERIFIED documents are merged | Unchecked files must not reach the lawyer or the visa file. |
| The merge runs in the browser | Vercel limits responses (about 4.5 MB) and function time (60 s); six documents can be larger and slower than that. |
| Files are streamed one by one from the server | Streaming avoids the response size limit and never loads a whole file into server memory. |
| The unsigned merged PDF is saved to `VISA SUBMISSION/{date}/{JobCode}/Plan B/{passportId}_Unsigned.pdf` (changed 2026-11-29) | The team needs the unsigned file next to the signed one. It is stored only in the private bucket below `VISA SUBMISSION/`, reachable only through the role-checked browser, and uploaded straight from the browser with a signed URL the server issues for exactly that path. The file the user downloads is unchanged. |
| The unsigned save never blocks the download | No active Job or a file over 50 MB: the save is skipped with a message; the download still happens. |
| Document Submission completes only by **Verify documents** (changed 2026-11-29) | Uploading documents must not complete the stage. A person checks the five required documents (Medical, SL Normal, SL Verified and Romania police reports, Scan) and verifies; `candidate_verification.documents_verified_at` is the record. Verify is allowed when all five are on record, whatever their review status. A later change to a required document clears the verification (database trigger). |
| The signed upload is gated by three prerequisites | Candidate Details complete, Additional Details complete (the existing rule), Document Submission verified. Only the signed upload (`upload-target` and `finalize` for `VISA_SUBMISSION`) is gated; the merged download, the unsigned save, the extraction and the sheet import's "Submit" are not. The visa rules (test PASS, active Job) are unchanged. |
| The folder key is the Job code | One folder per Job and day. The path is resolved once per batch or save and the full path is stored (`visa_submission_extraction.storage_path`), so a later Job-code change never breaks an existing file. |
| No signed download URLs | Every file goes through the API, so role and candidate checks run on each request. |
| The server builds the storage path from the database record | A request can never point at another file. |
| ANALYST access removed for this document type | Visa submission is handled by Team Lead and Admin only. Other document types are unchanged. |
| The signed upload accepts PDF only | A signed legal document must be a PDF. Checked in the browser and on the server (file type and the `%PDF` header). |
| The signed upload may be up to 50 MB (other documents stay at 10 MB) | The signed file is a merge of six documents that is rescanned after signing, so it often passes 10 MB. The limit is `VISA_SUBMISSION_MAX_FILE_SIZE` in `src/config/visaSubmission.js`, enforced on `upload-target` and `finalize` (the message says "larger than 50 MB"). The file still goes straight from the browser to storage; it never passes through the API. **The Supabase project's global file size limit and the bucket's own limit must both be at least 50 MB** (Storage settings), or the upload fails at storage before the app can check it. |
| Completion uses the existing visa rules | One source of truth: test PASS and an active Job, as the manual form requires. |
| Rules failing still saves the document | The file is not lost; staff see why the stage is not completed. |
| Removing the signed document reopens the stage | The stage must not stay completed without its document. |
| A leave-page warning is shown only while merging | Closing or reloading the tab cancels the merge and loses the work. The warning is removed as soon as the merge ends, so it never appears at other times. |
| Extraction **copies** the signed PDF, never moves it | The candidate's own record and storage must stay intact. |
| One lock per date and Job while the Excel files are updated | Two people extracting the same Job at once could overwrite each other's rows and corrupt the files. A busy lock returns "Extraction in progress, try again". Different Jobs (even of the same client) no longer wait for each other. |
| The lock is a short database lease, not a Postgres advisory lock | The app talks to Postgres through a pooler, where a session lock can be taken on one connection and released on another. |
| Extraction runs in batches of 10 (max 15) | Vercel stops a request after 60 s. The browser sends the batches one after another and shows progress. |
| Eligibility is tied to the document id | A re-uploaded signed document is a new document, so the candidate becomes eligible again without any reset step. |
| The folder date uses the Asia/Colombo time zone | The business day in Sri Lanka, not UTC, decides the folder. Sri Lanka midnight is 18:30 UTC the day before. |
| The browser only reaches `VISA SUBMISSION/` | Every path is checked and rebuilt on the server; `..`, `%`, backslashes and other roots (such as `clients/`) are refused. |
| Extraction rows are written only after both Excel files are updated | If the Excel step fails, no candidate is marked as extracted, so a retry adds them to the files. Excel rows are matched by passport number, so a retry never duplicates a row and keeps the Running No. The server logs the cause; the user sees a generic message. |
| Files and ZIPs are streamed, with no signed URLs | Role checks run on every request. |
| The vacancy count never blocks an extraction | Vacancies are managed elsewhere; extraction only follows the eligibility rules. |
| Downloads and extractions are audited | `VISA_SUBMISSION_EXTRACTION`, `VISA_SUBMISSION_FILE_DOWNLOAD` and `VISA_SUBMISSION_ZIP_DOWNLOAD`. |
| Every confirmed download is audited | `VISA_SUBMISSION_MERGED_DOWNLOAD` records who downloaded and which documents were included or left out. |

## 6. Limits of the browser merge

- The browser downloads every document, so a slow internet connection makes it slower.
- A very large merge needs PC memory. Close heavy tabs if it fails.
- **Keep the tab open** until the file is saved. While the merge runs, the browser shows its own "leave site?" warning if you close or reload the tab. The warning appears only during the merge. Clicking a link inside the admin app (for example the sidebar) or the Back button is **not** blocked and silently cancels the merge, because the app's router cannot block in-app navigation without a larger change.
- A password-protected or corrupt PDF stops the merge, and the error names the document.
- Images are not compressed, so the file can be large.
- A copy is saved as `{passportId}_Unsigned.pdf` in today's folder of the candidate's active Job (section 9); without an active Job, or over 50 MB, no copy is saved and the page says so.
- If a document changes while you wait on the dialog, the download is refused and you are asked to try again.

## 7. How to test manually

1. Sign in as ADMIN, OWNER or TEAM_LEAD. Open a candidate with a test PASS and an active Job, and open the **Visa submission** stage.
2. Check that **Download** is next to **Upload**.
3. Click Download with some documents missing. Check the dialog lists them. Click **Cancel**: nothing downloads.
4. Click Download again, then **Download anyway**. Check the progress text ("Preparing document 3/6…"), then the file `{passportId}_Visa_Submission_Unsigned.pdf`.
5. Open the PDF. Check the order is Passport, police reports, Medical, Scan, and images are on A4 pages.
6. On a candidate with no verified documents, check the error and that nothing downloads.
7. Upload a non-PDF (for example a JPG). It must be rejected.
8. Upload a PDF. Check the message "stage is now completed" and that the stage shows completed.
9. Try a candidate without an active Job. The document should save, the stage stay open, and the reason show.
10. Remove the signed document. The stage must go back to not completed.
11. Sign in as ANALYST. Download must be hidden and Upload disabled.
12. As ADMIN open **Audit Logs**. Find "Visa submission downloaded" for the download in step 4.
13. Start a download with a large set of documents and try to close or reload the tab while "Preparing document…" shows. The browser should warn you. After the file is saved, closing the tab must not warn.

---

## 8. Phase 2: bulk extraction

### Flow
1. Open **Visa Submission** in the sidebar (Admin, Owner, Team Lead only).
2. **Extract:** pick a Job (shown with client, primary trade and the number of eligible candidates) and click **Extract Completed Candidates**.
3. A preview lists the candidates in order, any warnings, the target folder and the two Excel file names. Confirm to start.
4. The browser sends the candidates in batches and shows "Batch 2 of 5". Keep the tab open: a leave-page warning shows only while batches run.
5. A summary lists extracted, skipped, failed (with reasons) and warnings.
6. **Files:** browse `VISA SUBMISSION` (date, then the Job code, then `Plan B`). Download a file, or **Download ZIP** for a folder.

### Eligibility rules
A candidate is extracted for a Job when **all** are true:
1. The candidate has a `JobCandidate` row for that Job that has **not been released** (`releasedAt` is empty). Active or inactive both count.
2. The `VISA_SUBMISSION` stage is completed.
3. The candidate has a current, verified signed `VISA_SUBMISSION` document.
4. That document has not been extracted before.

Order is the upload time of the signed document, oldest first. A re-uploaded signed document is a new document, so the candidate is extracted again. A candidate is **skipped with a warning** if the passport number is not usable as a file name, or if two candidates on the Job have passport numbers that differ only by letter case.

### Folder structure
```
VISA SUBMISSION/
  2026-11-29/                       (Asia/Colombo date; the same folder all day)
    JOB-2026-000123/                (the Job code; one folder per Job)
      Candidate_Details_{Client}.xlsx
      Extra_Details_{Client}.xlsx
      Plan B/
        AB1234567.pdf               (copy of the signed PDF, named by passport number)
        AB1234567_Unsigned.pdf      (the unsigned merged file, saved by the download)
```
Same-day extractions of a Job use the same folder. A PDF with the same name is replaced. The original in the candidate's storage is never touched. Client names are made safe for file names but stay readable. The folder is the Job code as it is (Job codes are already safe); the path is stored in full, so renaming a Job code later does not move or break existing files.

**Before 2026-11-29** the layout was `VISA SUBMISSION/{date}/Plan B/` with every Job of the day in one folder and one Excel pair per client. Those objects are moved by `npm run visa:migrate-job-folders` (section 10). Until moved they stay browsable where they are.

### Excel files (one pair per Job, named after its client)
**Candidate_Details_{Client}.xlsx**: `First name | Last name | Passport number | Profession`. First name is `firstName`, Last name is `otherName`, Passport number is `passportId`, Profession is empty.

**Extra_Details_{Client}.xlsx**: row 1 is the title `EXTRA DETAIL FOR ({Client})` (merged, bold, yellow); row 2 holds the headers (dark blue, white bold, wrapped): `GROUP`, `Running No.`, `Candidate's First Name`, `Candidate's Last Name`, `Primary Trade מקצוע ראשי`, `Secondary Trade מקצוע משני / Soft skill`, `PP No.`, `Communication Skills ידע אנגלית-רמת תקשורת`, `cloths size`, `Pant size`, `Shoe size`.

| Column | Source |
|---|---|
| GROUP | Empty |
| Running No. | 1, 2, 3, continuing from the last number in the file |
| First / Last name | `firstName` / `otherName` |
| Primary Trade | First job type of the Job |
| Secondary Trade / Soft skill | `Can Read Drawings: Yes, Team Leading: Yes, Languages: ...`, only the parts that apply; empty if none |
| PP No. | `passportId` |
| Communication Skills | `englishKnowledge` (older levels are read as ENGLISH 6 to 10) |
| cloths / Pant / Shoe size | T-shirt, pant and shoe size from Additional Details |

**Append rules:** if the file exists it is downloaded, new rows are added in completed order, and it is uploaded again. If the passport number already has a row (a re-extraction after a re-upload), that row is updated instead of adding a duplicate; it keeps its Running No. Cells starting with `=`, `+`, `-` or `@` are escaped so they cannot run as formulas.

### Storage bucket requirements

- The bucket's **allowed MIME types** MUST include `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` (`.xlsx`), in dev, stage and production. If it does not, the Excel upload is refused by Supabase and extraction fails with "The Excel files could not be updated" (the server log names the storage error).
- The Supabase project and bucket **file size limit** MUST be at least **50 MB** (the signed Visa Submission upload).

### Limitations
- **ZIP limit:** at most 300 files and 200 MB per ZIP, checked before streaming starts. Over the limit the page says to download files one by one (413 `ZIP_TOO_LARGE`). This keeps the stream inside Vercel's 60 s limit.
- The folder browser shows up to 1,000 entries per folder and says when the list is cut.
- Closing the tab in the middle of a run stops it. Already finished batches stay; start again and only the remaining candidates are extracted.
- Each Job has its own pair of Excel files; two Jobs of one client have two pairs (one per Job folder), each with its own Running No.
- Removing a candidate document keeps its extraction record with an empty document link.
- The system does not edit the Excel files after creating them, except to append. If someone edits a file by hand, the next append reads that edited file.
- A day's ZIP now holds every Job folder of that day, so it reaches the 300 files / 200 MB limit sooner (unsigned PDFs up to 50 MB each count too). Download a Job folder, or its `Plan B`, instead.
- Folder names with spaces (`VISA SUBMISSION`, `Plan B`) were checked only against the Supabase client library, not a real bucket. If a bucket rejects them, change `VISA_SUBMISSION_ROOT` and `VISA_SUBMISSION_PLAN_FOLDER` in `src/config/visaSubmission.js` (for example to `VISA_SUBMISSION` and `Plan_B`).

### How to test manually
1. Prepare a Job with two candidates that have a completed Visa Submission stage and a signed PDF, and one without.
2. Sign in as ADMIN, TEAM_LEAD or OWNER and open **Visa Submission**. Check the Job shows an eligible count of 2.
3. Click **Extract Completed Candidates**. Check the preview order (oldest signed upload first) and confirm.
4. Check progress, then the summary: 2 extracted.
5. In **Files** open today's date, then the Job code. Check the two Excel files for the client there, and `{passportId}.pdf` for both in `Plan B`.
6. Open `Extra_Details_{Client}.xlsx`: check the title, headers, and one row per candidate with Running No. 1 and 2. Open `Candidate_Details_{Client}.xlsx`: check Profession is empty.
7. Run Extract again. Nothing should be eligible.
8. Upload a new signed PDF for one candidate and extract again. Check that candidate is extracted again, the PDF is replaced, and the Excel row is updated (no duplicate row).
9. Complete another candidate and extract. Check the new row has Running No. 3.
10. Download one file, then **Download ZIP** for the Job folder. Open the ZIP: the Excel files and `Plan B/`.
14. Extract a second Job of the same client the same day: it gets its own folder and its own Excel pair (Running No. starts at 1).
11. Sign in as ANALYST. The Visa Submission item must be missing, and opening the address must redirect.
12. In **Audit Logs** find "Visa submission extracted", "file downloaded" and "ZIP downloaded".
13. While a run is in progress try to close the tab. The browser should warn you.

---

## 9. Document Submission verification, the signed-upload gate and the unsigned save (2026-11-29)

### Document Submission: complete only when verified
- The stage is **complete only when the documents are verified** (Verify documents on the candidate page). Uploading the documents, an OCR result or a review approval never completes it.
- **Verify** is allowed when all five required documents are on record, in any review status (VERIFIED is not required; a superseded file does not count):

  | # | Requirement | Type / variant |
  |---|---|---|
  | 1 | Medical | `MEDICAL` |
  | 2 | SL Normal Police Report | `POLICE_REPORT` / `SL_NORMAL` |
  | 3 | SL Verified Police Report | `POLICE_REPORT` / `SL_VERIFIED` |
  | 4 | Romania Police Report | `POLICE_REPORT` / `ROMANIA` |
  | 5 | Scan | `SCAN` |

  The police slip is optional. The passport is part of Candidate Details, not of this stage. With one missing the server answers 409 `DOCUMENTS_MISSING` and the `missing` list.
- **Who:** ADMIN, OWNER, TEAM_LEAD, and an ANALYST for their allocated candidates. Never REGISTRATION_DESK or JOB_HANDLER. Removing a verification takes the same permission.
- **Reset:** a change to a required document (added, removed, replaced, status or file changed) clears the verification in the same transaction (the existing database trigger). The stage then shows not complete until someone verifies again. The trigger also fires on PASSPORT changes (it was written for the earlier document list and is not changed), so a passport change also clears Verify documents.
- The manual stage form cannot complete or reopen Document Submission (409 `AUTOMATIC_STAGE`); notes still save.
- The candidate page gets the checklist (`requiredDocuments`), the readiness (`documentSubmission`) and the user's `permissions`, so it can show or hide Verify.

### The signed Visa Submission upload gate
Before a signed PDF can be uploaded, all three must hold:
1. Candidate Details complete (the existing rule: required details and a passport on record).
2. Additional Details complete (the existing rule: every applicable field filled).
3. Document Submission verified.

Otherwise `upload-target` and `finalize` answer 409 `VISA_PREREQUISITES_MISSING`, with `missing` and a message such as "The signed Visa Submission can't be uploaded yet: Additional Details are not complete; Document Submission is not verified." A prerequisite lost between `upload-target` and `finalize` refuses the finalize and removes the staged file. The candidate page gets `visaSubmissionUpload: { ready, missing }`.

Not gated: the merged download, the unsigned save, the extraction (eligibility unchanged), the manual Visa Submission stage form and the sheet import's "Submit".

### The unsigned save
After the browser merges the PDFs (unchanged), it also uploads the merged file straight to storage at `VISA SUBMISSION/{today, Asia/Colombo}/{JobCode of the active Job}/Plan B/{passportId}_Unsigned.pdf`, replacing a file of that name. The server resolves the Job and the path; the browser never chooses it. Skipped, with a message, when the candidate has no active Job or the file is over 50 MB. Each save is audited (`VISA_SUBMISSION_UNSIGNED_SAVED`). The unsigned files are listed and downloadable in the Files browser like any other file.

### Existing data
Nothing is reset or rewritten. A candidate whose Document Submission used to show complete because the documents were on record now shows **not complete** until someone verifies. A completed Visa Submission stage stays completed. (At the 2026-11-29 check: 6 candidates were complete by the old rule; 2 of them have a verification and stay complete; the other 4 show not complete; all 6 have the five documents, so they can be verified at once.)

### How to test manually
1. As ADMIN open a candidate with some documents. Document Submission shows not complete; the checklist shows the five requirements.
2. Click Verify documents with one missing: refused, the message names the missing ones.
3. Upload the missing ones (any review status). The stage still shows not complete. Verify: it becomes complete.
4. Upload a new Medical: the stage goes back to not complete (verification cleared).
5. As an ANALYST on an allocated candidate, verify: allowed. On another candidate: not found. As REGISTRATION_DESK: no Verify button, and the API refuses.
6. As TEAM_LEAD try to upload a signed Visa Submission for a candidate without Additional Details: refused, the message lists what is missing. Complete everything and verify: the upload works.
7. Click Download on the Visa Submission stage: the file downloads as before, and `{passportId}_Unsigned.pdf` appears in Files under today, the Job code, `Plan B`. Download it from Files. Download again: the file is replaced.
8. Try Download for a candidate without an active Job: the download works; the page says the unsigned file was not saved.
9. In Audit Logs find "Visa submission unsigned saved", "Verify documents".

## 10. Moving the old folders (migration script)

```
npm run visa:migrate-job-folders              # dry run (default): prints the full plan, changes nothing
npm run visa:migrate-job-folders -- --apply   # carries it out
npm run visa:migrate-job-folders -- --json    # the plan as JSON
```
- The extraction records (`visa_submission_extraction`) are the mapping: each old `{date}/Plan B/{passportId}.pdf` goes to `{date}/{JobCode}/Plan B/` of the Job it was extracted for.
- Order: copy every PDF, update each record's `storage_path`, rebuild each Job's two Excel files from the records (the same Excel code; structure unchanged; rows in extraction order; names, sizes and trade as they are in the database now), and delete the old objects **last**. Old paths stay browsable until then.
- An object no record points to is reported as unmapped and never touched. A failure (a copy, an Excel upload) keeps everything that depends on it; run the script again to finish.
- Idempotent: a second run after a complete one finds nothing to do.
- The output names object paths, which contain passport numbers: keep it to the operators. Run the dry run first in each environment and read it before `--apply`; take a database backup first.
- Limitation: the rebuilt Excel rows use the candidates' current names and Additional Details, not the values at the time of extraction; Running No. is renumbered from 1 per Job.

## Excel formatting

The two generated Excel files in `VISA SUBMISSION/{date}/{JobCode}/` are formatted, but their content is unchanged: the header text, column order, data, Running No. and append behaviour are the same as before.

All styles are defined in one place, the `EXCEL_STYLE` object in `src/services/visaExtractionExcel.js`.

- **Both files:** thin black borders on every header and data cell. Cells are centered horizontally and vertically with wrap text on. Data is Calibri 11 in rows 45 pt high, so two-line names fit. The header rows are frozen. Pages print landscape, fit to 1 page wide.
- **Candidate_Details_{Client}.xlsx:** row 1 headers on a #D9D9D9 fill with bold black text. Column widths A 22, B 40, C 20, D 16. Profession stays empty.
- **Extra_Details_{Client}.xlsx:** row 1 is the merged title `EXTRA DETAIL FOR ({Client})`, bold 16 pt black on #FFC000. Row 2 headers are bold white on #1F4E78, wrapped, 45 pt high. Column widths are A 10, B 9, C 22, D 38, E 18, F 18, G 16, H 20, I 9, J 9, K 9. Rows 1-2 are frozen.
- **Appending the same day:** new and updated rows get the same data style. The header and title styles are refreshed, and the title merge is kept as it is, never duplicated. Rows already in an older file are not restyled.
