# Test Report: Candidate API (2026-11-30)

Plan and test cases (TC-CAND-001..023): `Docs/10-Testing-and-Quality/test-reports/2026-11-30-candidate-api-test-plan.md` (created 2026-11-30 10:47:06 +05:30, before the first test run which started 10:47:06 and ended 10:47:35).

## 1. Objective
Independently verify the existing candidate API through existing automated tests, without changing application code.

## 2. Scope
In: `/api/admin/candidates*` routes, candidate services, list/search/pagination, stages, documents, call logs, RBAC, phone canonicalisation, allocation. Out: OCR, WhatsApp, sheet sync, import, frontends, Playwright e2e, real DB/storage.

## 3. Plan summary
Branch `dev`, commit a28f3e4, clean tree at start, Node v22.18.0, Windows 11. Tests use in-process fakes (no DB writes). Risks: role leaks, duplicate registration, stage drift, document validation, pagination. See the plan file for details.

## 4. Test cases
See plan file section 5 (TC-CAND-001..023, each mapped to existing automated tests).

## 5. Execution
Command 1 (focused):
`node --test test/candidates.test.js test/candidateListPagination.test.js test/candidateNameSearch.test.js test/candidateWorkflowStatus.test.js test/candidatePhoneCanonical.test.js test/candidateAllocatedTo.test.js`
Result: exit 0; `# tests 229, # suites 40, # pass 229, # fail 0, # cancelled 0, # skipped 0, # todo 0`, duration 27.9 s.

Per file (run individually, each exit clean):
| File | tests | pass | fail | skipped |
|---|---|---|---|---|
| candidates.test.js | 99 | 99 | 0 | 0 |
| candidateListPagination.test.js | 18 | 18 | 0 | 0 |
| candidateNameSearch.test.js | 18 | 18 | 0 | 0 |
| candidateWorkflowStatus.test.js | 72 | 72 | 0 | 0 |
| candidatePhoneCanonical.test.js | 15 | 15 | 0 | 0 |
| candidateAllocatedTo.test.js | 7 | 7 | 0 | 0 |

Command 2 (full regression): `npm test` (= `node --test "test/**/*.test.js"`)
Result: `# tests 3020, # suites 656, # pass 2997, # fail 0, # cancelled 0, # skipped 23, # todo 0`, duration 222 s. No `not ok` lines.
The 23 skips are outside the six candidate files (those report 0 skipped); the skipped tests were not individually identified or investigated.

## 6. Case results
All TC-CAND-001..023 map to existing tests inside the six files above, which all passed: PASS for every case (23 PASS, 0 FAIL, 0 SKIPPED, 0 BLOCKED). Mapping is by test names/describe blocks; I did not instrument per-test results for each TC ID beyond the file-level pass of all tests.

Overall verdict: PASS.

## 7. Discovered issues
No functional defects found. Observations:
- Low: `Docs/` and `Docs/10-Testing-and-Quality/` did not exist in this checkout (Docs/ is Git-ignored outside `docs/restructure`), so no folder conventions or README could be consulted.
- Info: 23 skipped tests in the full suite (outside candidate files), reason not examined.

## 8. Gaps / untested
- No real database/Supabase integration, storage or signed-URL test; tests use fakes.
- No true HTTP/Express-level run against a live server; no Playwright e2e (`e2e/`) run.
- No concurrency test for simultaneous registration of the same passport/NIC against a real DB.
- Frontend (admin, candidate-form) behaviour not tested.
- Test-case-to-test mapping is name-based, not coverage-measured.

## 9. Git state
`git status --short` after execution: only ignored/untracked docs outputs, no tracked file modified (see final message). Report is local-only (Docs/ is Git-ignored).
