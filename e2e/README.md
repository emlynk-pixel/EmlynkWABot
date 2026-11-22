# End-to-end tests (Playwright)

Browser tests for the admin dashboard: the Work Allocation **Completed** tab and the bulk import's
**Officers not found** warning (`OFFICER_NOT_FOUND` / `unmatchedOfficers`). They run against the app
**started locally**, which uses the database configured in the root `.env`, so **they write to that
database**: one throwaway import per run, rolled back at the end.

Playwright is a dev dependency of this folder only (`@playwright/test` 1.65.0, Chromium only).

## 1. Install (once)

```sh
cd e2e
npm install
npx playwright install chromium
```

The test sheet is written with `exceljs` from the admin app's install (`admin/node_modules`), so the
admin dependencies must be installed too: `npm run admin:install` in the repository root.

## 2. Start the app locally (two terminals, repository root)

```sh
npm start            # backend (Express) on http://localhost:3000, reads the root .env
npm run admin:dev    # admin dev server (Vite) on http://localhost:5173/admin/
```

- The admin dev server proxies `/auth`, `/api` and `/health` to `http://localhost:3000`
  (`admin/vite.config.ts`; override with `ADMIN_API_PROXY_TARGET`), so the browser and the tests
  talk to one origin.
- Sign-in needs `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in `admin/.env.local`.
- Check: open http://localhost:5173/admin/login and http://localhost:5173/health.

## 3. Credentials

```sh
cp .env.e2e.example .env.e2e   # inside e2e/; .env.e2e is git-ignored
```

Fill in `E2E_EMAIL` / `E2E_PASSWORD` for an **ACTIVE ADMIN** user (the import is under Settings,
which only ADMIN can open). Sign-in is plain email + password (Supabase `signInWithPassword`, the
`/login` page). It has no captcha, magic link or OAuth step. Optional settings (`E2E_JOB_ROLE`,
`E2E_SELF_OFFICER`, `E2E_API_URL`) are described in `.env.e2e.example`.

## 4. Run

```sh
cd e2e
npx playwright test --list   # dry run: lists the tests, opens no browser
npx playwright test          # the real run (headless Chromium, 1 worker)
npx playwright show-report   # HTML report
```

Output (all git-ignored):

- `artifacts/run-<unix-seconds>/NN-<step>.png`: a full-page screenshot for every step, the generated
  `e2e-import-<run>.xlsx`, and `trace.zip` when a test failed (`npx playwright show-trace <path>`)
- `test-results/`, `playwright-report/`: Playwright's own output

## What the suite does (`tests/workAllocationCompleted.spec.ts`, serial, one session)

1. **Login** with `E2E_EMAIL` / `E2E_PASSWORD`. The user must be ADMIN.
2. **Work Allocation**: the view buttons are Unallocated, Allocated, Completed (in that order);
   Completed shows a count. It reads the Unallocated and Completed counts and opens each tab (a table
   or an empty state).
3. **Import** (Settings > Google Sheet Sync > Upload): it builds an `.xlsx` with headers
   `PASSPORT NUMBER, NIC NUMBER, SURNAME, OTHER NAME, JOB ROLE, OFFICER, VISA STATUS`. Every row is
   unique to the run: passport `N9<5 digits><row>`, NIC `1900<7 digits><row>`, SURNAME `E2ETEST`,
   OTHER NAME `Zz Run<run> <A..G>`.

   | row | VISA STATUS  | OFFICER                         | expected view |
   |-----|--------------|---------------------------------|---------------|
   | a   | `Cancelled`  | blank                           | Completed     |
   | b   | `departed `  | blank                           | Completed     |
   | c   | `REJECTED`   | blank                           | Completed     |
   | d   | blank        | blank                           | Unallocated   |
   | e   | `Not Submit` | `Zzunmatched<run>`              | Unallocated   |
   | f   | `Departed`   | `Zzunmatched<run>`              | Completed     |
   | g*  | blank        | signed-in user's first name     | Allocated     |

   \* Row g is added only when `E2E_SELF_OFFICER=1`.

   **Safety check.** The preview must report exactly N new candidates, with no existing, invalid,
   duplicate or conflicting rows and no unknown job roles. If it reports anything else, the test
   cancels the import and fails, and nothing is written. The preview must show the **Officers not
   found** note with `Officer "Zzunmatched<run>" (2 rows)`. The test then confirms the import. The
   result screen must show the note again, in the past tense. The import id comes from the preview
   response; the UI does not display it. The result dialog stays open on this tab.
4. **Placement** (second tab, same session): each row's passport is searched in every view. It must
   appear only in its expected view. Expected count changes: Completed +4 and Unallocated +2. These
   are soft checks, because other people may be using a shared database at the same time.
5. **Existing features**: the Analyst dropdown is on Allocated and Completed but not on Unallocated.
   Choosing an Analyst sets `?analyst=`, and All Analysts clears it. The search box finds the run's
   Completed rows by the run tag, shows an empty state for a term that matches nothing, and Clear
   search clears it.
6. **Rollback (UI)**: Roll back this import… > tick the confirmation > Roll back N changes > "The
   import was rolled back". Then a search for the run tag must be empty in every view.

**Cleanup always runs** (`afterAll`, also after a failure). If the import was committed and step 6
did not finish, the suite rolls back **this run's import id only** through the app's rollback API
with the same session's token (`GET …/import/<id>/rollback/preview`, then `POST …/import/<id>/rollback`
until done; an import still committing is aborted first). It then checks through the API that no
candidate of the run is left in any view. An import that was only previewed wrote nothing, so it
needs no cleanup.

Side effects to know about: a committed import (and its rollback) asks for a Google Sheet sync of the
Candidate Operational Mirror. Rollback keeps records with personal data if the server's change-ledger
key is not configured (the rollback preview says so). In that case the "candidates gone" checks fail
and the leftovers must be removed by hand.
