# Test Plan and Test Cases: Candidate API (2026-11-30)

Status: written BEFORE any test execution. Note: `Docs/` and `Docs/10-Testing-and-Quality/` did not exist in this checkout (branch `dev`, commit a28f3e4); both were created by the test specialist. No README/convention file exists, so the task's `test-reports/` convention is used. `Docs/` is Git-ignored outside `docs/restructure`, so these files are local-only.

## 1. Objective
Independently verify the existing candidate API (`/api/admin/candidates*` in `src/routes/admin.js`, backed by `src/services/candidateService.js`, `candidateListFilters.js`, `candidateWorkflowStatus.js`, `candidateAccess.js`) via the existing automated tests. No application code is changed.

## 2. Scope
In: registration (POST /candidates), lookup (GET /candidates/:passportId), update (PUT), stage updates (PUT .../stages/:stage), list/search/pagination/filters, call logs, document upload target/finalize/remove, role boundaries (ADMIN, ANALYST, REGISTRATION_DESK, UNKNOWN), phone canonicalisation, workflow status, allocation.
Out: OCR worker, WhatsApp webhook, Google Sheet sync, import pipeline, admin/candidate-form frontends, Playwright e2e, real Supabase/DB/storage, production.

## 3. Risks
- Role leaks (UNKNOWN/REGISTRATION_DESK reaching staff routes).
- Duplicate passport/NIC/WhatsApp registration; case-variant passport IDs.
- Stage completion drift from data; stages completable without prerequisites.
- Documents: bad type/size/MIME accepted; orphaned storage objects.
- Pagination/search/filter errors.

## 4. Approach and environment
- Runner: `node --test` (Node v22.18.0, Windows 11), files below only. Tests use in-memory fakes; no DB or network is expected. Test code is not edited, weakened or skipped.
- Files: test/candidates.test.js, candidateListPagination.test.js, candidateNameSearch.test.js, candidateWorkflowStatus.test.js, candidatePhoneCanonical.test.js, candidateAllocatedTo.test.js.
- Then, as an extra regression, the complete `npm test` suite only if the focused run shows it is safe (no DB env use).
- No .env files read. Branch dev, commit a28f3e4, clean tree at start.

## 5. Test cases (mapped to existing automated tests)
| ID | Type | Scenario | Expected | Existing test (file: describe/test) |
|---|---|---|---|---|
| TC-CAND-001 | Positive | Register candidate with only the six required fields | Created, next unique ID, other details empty | candidates: "REGISTRATION-REQ-001/008/009/010/013", "creates the candidate in users..." |
| TC-CAND-002 | Positive | Registration normalises passport ID, NIC, sex, phones | Normalised/canonical storage | candidates: "registration normalizes...", "values are normalized..." |
| TC-CAND-003 | Negative | Register existing passport ID (any case) | Refused, no new row | candidates: "an existing passport ID (any case) is never registered again" |
| TC-CAND-004 | Negative | NIC already on another candidate | Refused | candidates: "an NIC already registered..." |
| TC-CAND-005 | Negative | WhatsApp number already on another record | Refused | candidates: "a WhatsApp number already on another record is refused" |
| TC-CAND-006 | Negative | Missing required field / bad NIC / bad optional value | Validation error | candidates: "required fields, NIC format...", "an optional value that is given must be valid", REGISTRATION-REQ-002..007/012 |
| TC-CAND-007 | Edge | Optional fields empty, stored as NULL; legacy record without new details | Reads and saves correctly | candidates: "registration succeeds with every optional field empty", "an existing record without any of the new details..." |
| TC-CAND-008 | Positive | Update existing record; passport ID/comment not changeable | Updated in place | candidates: "updates the existing record...", "updating never takes a new passport ID" |
| TC-CAND-009 | Edge | Lookup by passport ID, legacy lowercase, case-duplicate rows | Exact then case-insensitive; ambiguous gives 404, no writes | candidates: "registration lookup of an existing passport ID", "two records differing only in case" |
| TC-CAND-010 | Positive | Stages: any order, six stages in display order, completion follows data | Per spec | candidates: "independent stages"; candidateWorkflowStatus |
| TC-CAND-011 | Negative | Manual tick of derived stage; visa stages without passed test/active job; free-text jobId | Refused | candidates: "a cleared required field...", "the visa stages need a passed test...", STAGE-JOB-005 |
| TC-CAND-012 | Positive | List with NIC, job types, stage progress; NIC search | Correct list | candidates: "lists candidates with NIC..." |
| TC-CAND-013 | Edge | Pagination boundaries, name search, filters | Correct pages/matches | candidateListPagination, candidateNameSearch |
| TC-CAND-014 | Edge | Phone canonical form and duplicates | Canonical +CC form | candidatePhoneCanonical |
| TC-CAND-015 | Positive | Call notes with author, time, newest first | As spec | candidates: "call notes are kept...", "a call keeps the date and time..." |
| TC-CAND-016 | Negative | Call note too short / future time | Refused | candidates: "call note validation" |
| TC-CAND-017 | Negative (RBAC) | UNKNOWN role lists/registers/edits | 403 | candidates: "an UNKNOWN role cannot..." |
| TC-CAND-018 | Negative (RBAC) | REGISTRATION_DESK limited to registration workflow; ANALYST cannot register | 403 outside scope | candidates: "REGISTRATION_DESK runs...", "...gets nothing outside..." |
| TC-CAND-019 | Positive | Document upload becomes current; previous superseded; audited | Per spec | candidates: "document uploads" |
| TC-CAND-020 | Negative | Wrong type / video header / oversize (10 MB docs, 50 MB video) / duplicate file | Refused, nothing stored, staged copy removed | candidates: "file size limits", "direct uploads", "an upload of a PDF as the skill video stores nothing" |
| TC-CAND-021 | Positive/Negative | Remove a document with reason (max 500), audited; other candidate's doc not found | Per spec | candidates: "removing a document" |
| TC-CAND-022 | Edge | Allocation (allocatedTo) visibility on candidates | Per spec | candidateAllocatedTo |
| TC-CAND-023 | Negative | Storage write failure after upload removes stored object | No orphan | candidates: "a record that can't be written after the move..." |

Gaps known before running: no real DB integration, no HTTP-level test with a real Express server for every route (tests use in-process fakes), no load/concurrency test for registration races, no Playwright e2e.
