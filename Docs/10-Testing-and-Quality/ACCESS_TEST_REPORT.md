# Access & Notification Management: Test Report

Date: 2026-12-02. Branch `feature/access-notification-management`, HEAD `f25a48f`.
**The working tree was dirty during the run** (uncommitted `src/routes/users.js` and `admin/src/pages/AdminRolesPage.tsx`; see Bug B-1). Results describe the tree as it was. **Update after the run:** both files were later reverted to HEAD (`f25a48f`) and the tree is clean; B-1 and B-2 are resolved (section 5). The suites were not re-run in full after that change.
Environment: Windows 11, Node (project default), PGlite only (no `.env` read, no real database, no network, no migration). Nothing was staged or committed. This file is untracked and must stay local.

## 1. Summary

| Suite | Command | Total | Pass | Fail | Skipped | Duration | Result |
|---|---|---|---|---|---|---|---|
| Backend | `npm test` | 3296 | 3272 | 1 | 23 | 839 s (reported 837 s) | 1 failure, classified flaky |
| Admin | `cd admin; npm test` (vitest, 64 files) | 1106 | 1104 | 2 | 0 | 179 s | 2 failures, classified flaky |
| Candidate-form | `cd candidate-form; npm test` (13 files) | 213 | 213 | 0 | 0 | 79 s (81 s wall) | PASS |
| New gap tests | `node --test test/accessCatalogPinning.test.js` | 5 | 5 | 0 | 0 | under 1 s | PASS |

Failures rerun alone 3 times each: all 3 passed in every case (see section 3). No failure is a real access-feature defect.
The 23 backend skips are OCR image fixtures (22), the PostgreSQL rate-limit store (needs `RATE_LIMIT_TEST_DATABASE_URL`) and one test that needs an architecture doc absent from the checkout. None concern access or notifications.

**Verdict: PASS WITH CONDITIONS.** Every access and notification test passed in the full runs. The three failures were load-timing tests that pass alone. One functional bug was found in the uncommitted working tree (B-1) that no existing test detected; it is now resolved (reverted) and pinned by a new contract test. Conditions: owner must confirm the manual cases in section 6; the break-glass script has not been run end to end.

## 2. Test case catalogue

Status key: PASS = covering automated file(s) ran in the full run above and passed (file level; I did not run each case in isolation). MANUAL = owner-reported, not verified by me. GAP = no or partial automated coverage.
Backend files are under `test/`, admin files under `admin/src/test/`. Type is "automated" unless stated.

### 2.1 Catalogue and baseline
| ID | Description / expected result | Files | Status |
|---|---|---|---|
| CAT-01 | Catalog has 58 keys, 56 grantable; only `access.manage` and `users.manage` not grantable | accessCatalogPinning (new), permissionParity | PASS |
| CAT-02 | Six built-in roles; seeded granted counts OWNER 58, ADMIN 51, TL 32, AN 21, RD 7, JH 13 | accessCatalogPinning (new), accessMigrationSeed | PASS |
| CAT-03 | Only OWNER and ADMIN hold `access.manage` / `users.manage` | accessCatalogPinning (new), permissionParity | PASS |
| CAT-04 | Every route x role (generated from the Express router) equals today's legacy result; every route has a mapping; no stale mapping | permissionParity, permissionParityRoutes, permissionEnforcementParity | PASS |
| CAT-05 | Multi-level rules per role: Overview views, Allocated To levels, list filters, RD upload types, RD registration view and details stage, visa types, verify documents vs details, import suffix, allocation targets, unallocation, import rollback | permissionParity, permissionParityRoutes, roleAttributes, roleChangeAllocation | PASS |
| CAT-06 | Migration applies on PGlite, adds only the 7 tables, idempotent, RLS on, check constraints; seed insert-only, never overwrites an admin change, re-inserts a deleted pair, concurrent seeds safe | accessMigrationSeed | PASS |
| CAT-07 | Grant-ceiling coverage table (narrower keys, transitive, never reversed, never `access.manage`; no effect on evaluation) | permissionParity | PASS |
| CAT-08 | Retired MANAGER and unknown roles refused on every route | permissionParity, roleValidation, retiredRoleMigration | PASS |

### 2.2 Enforcement (off, shadow, enforce)
| ID | Description / expected result | Files | Status |
|---|---|---|---|
| ENF-01 | Mode parsing: off by default, unknown value off with warning, shadow ignores groups, enforce needs valid groups | permissionEnforcement, permissionShadow | PASS |
| ENF-02 | 14 groups in order, every route in exactly one group, `/auth/me` in none | permissionEnforcement | PASS |
| ENF-03 | Identical responses (status, body, headers) across off, shadow, enforce-all and each single group at baseline | permissionEnforcementParity, permissionHandlerRules, permissionNarrowing | PASS |
| ENF-04 | Shadow logs zero mismatches at baseline; deliberately wrong pairs are logged; resolver faults do not change the response | permissionShadow | PASS |
| ENF-05 | Revoked pair gives 403 (same body as `requireRole`); only listed groups gated; GRANT opens a route when enforced | permissionEnforcement, permissionDecision | PASS |
| ENF-06 | 503 `ACCESS_UNAVAILABLE` with Retry-After and no-store when state is changed or undetermined and rows are unreadable; OWNER still served; 403 is never swapped for 503 at baseline | permissionEnforcement, accessState | PASS |
| ENF-07 | Preflight: passes on clean seed; each failing check; missing tables give shadow (never 503); lazy re-run; held in changed state | permissionEnforcement, accessState | PASS |
| ENF-08 | Cold start: first enforced request waits for preflight; timeout gives 503 only when state is known changed | accessState | PASS |
| ENF-09 | Gate fault: 503 in changed state, legacy answer at baseline; OWNER unaffected | accessState | PASS |
| ENF-10 | Last-good cache: served under 60 s, not after; failed loads never stored; fresh process with failing first read is unavailable | permissionEnforcement, permissionResolver | PASS |
| ENF-11 | Flag-back guard: changed state refuses off/shadow/subset and forces enforce on all 14 groups | accessState | PASS |
| ENF-12 | Preflight/enforce on the real Vercel entry (`httpHandler`) and `app.js` | httpHandler, appSecurity, vercelConfig, runtimeSetup | PASS |
| ENF-13 | CORS preflight (OPTIONS) is not blocked by the gate | appSecurity, adminApi (no dedicated gate-OPTIONS case found) | GAP (partial) |
| ENF-14 | Real Supabase/Postgres through Prisma (not PGlite) | none | NOT RUN (no real database allowed) |

### 2.3 Resolver
| ID | Description / expected result | Files | Status |
|---|---|---|---|
| RES-01 | Baseline state: missing pair filled from code per pair; load failure falls back to code only when version positively read as 0 | permissionResolver | PASS |
| RES-02 | Changed state: missing pair denied and logged; no code fallback; re-seed hook inserts that pair only | permissionResolver | PASS |
| RES-03 | Undetermined (version read throws, times out, row missing, unparseable, table missing, fresh process) is treated as changed; removed permission never granted | permissionResolver, accessState | PASS |
| RES-04 | OWNER holds every key regardless of rows; retired role gets nothing; custom role gets exactly its rows | permissionResolver | PASS |
| RES-05 | Overrides: GRANT adds, REVOKE removes; overrides on non-grantable or unknown keys ignored | permissionResolver, permissionDecision | PASS |
| RES-06 | Cache keyed by (role, version), 60 s cap, version read fresh each request, 1 query on hit and 2 on miss, version bump invalidates | permissionResolver, accessConfigWriter | PASS |

### 2.4 Management APIs and safety rules
| ID | Description / expected result | Files | Status |
|---|---|---|---|
| MGT-01 | Non-admin roles get tier 403 on all access routes, flag on or off | accessManagement, accessRoles | PASS |
| MGT-02 | Write flag rules: unset or off gives 409 `ACCESS_WRITES_DISABLED`; not enforce-all gives 409; refused or held state gives 409; rechecked inside the transaction | accessManagement, accessRoles, notificationRecipients | PASS |
| MGT-03 | Role permission edits, user overrides, reset, orphan override cleanup, audit rows | accessManagement | PASS |
| MGT-04 | Version conflict gives 409 `VERSION_CONFLICT`, nothing written; atomicity on audit fault | accessManagement, accessRoles, notificationRecipients, accessConfigWriter | PASS |
| MGT-05 | Snapshot written before each save; version bumps by exactly 1; unbumped change rolled back; concurrent writers serialised | accessConfigWriter | PASS |
| MGT-06 | Restore to baseline or a revision; refuses without ACTIVE OWNER or when a user would be left on a missing role; custom role restored with attributes | accessConfigRestore, accessRoles | PASS |
| MGT-07 | Break-glass script end to end | accessConfigRestore (wiring and argument refusals only) | GAP (not run against a disposable database) |
| SAF-01 | No self-edit (own overrides, own reset, ADMIN editing ADMIN role) gives 400 `SELF_CHANGE` | accessManagement, accessRoles | PASS |
| SAF-02 | Only OWNER edits ADMIN users and the ADMIN role (403 `OWNER_REQUIRED`) | accessManagement, roleValidation | PASS |
| SAF-03 | No escalation: grant ceiling 403 `GRANT_CEILING`, narrower key covered by broader | accessManagement, accessRoles, roleValidation | PASS |
| SAF-04 | Last ACTIVE OWNER: 409 `NO_ACTIVE_OWNER`, concurrent deactivation with ordered row locks | accessManagement, accessRoles, notificationRecipients | PASS |
| SAF-05 | `access.manage` and `users.manage` never grantable, in roles or overrides, even for OWNER | accessManagement, roleValidation, permissionParity | PASS |
| SAF-06 | OWNER role and OWNER user read-only (403 `OWNER_LOCKED`) | accessManagement, accessRoles, ownerRole | PASS |
| SAF-07 | Fixed-in-code rules still enforced under full enforcement: user hierarchy, import rollback ownership | permissionDecision, ownerRole, candidateImportRollback | PASS (rollback file: see F-1, flaky) |
| SAF-08 | User-management route: last-OWNER guard on role change and deactivate | none (OWNER accounts are not changeable via the app by design) | NOT APPLICABLE / unverified |

### 2.5 Custom roles
| ID | Description / expected result | Files | Status |
|---|---|---|---|
| CR-01 | Create with defaults, attributes and initial permissions within ceiling; reserved keys and duplicates refused | accessRoles | PASS |
| CR-02 | Rename and edit attributes (key immutable); built-ins cannot be renamed, edited or deleted; ADMIN delete gives 409 `ROLE_PROTECTED` | accessRoles | PASS |
| CR-03 | Delete empty role (pairs cascade, recipient rules removed); delete with users requires `reassignTo`; target must be assignable | accessRoles | PASS |
| CR-04 | Reassign into a role with `unallocates_on_role_change` unallocates; without, allocations kept; atomic on fault | accessRoles, roleChangeAllocation | PASS |
| CR-05 | Validation: role accepted by `requireActiveUser` and `/auth/me`; lookup failure gives 503; built-ins need zero lookups | roleValidation | PASS |
| CR-06 | Candidate scope attribute (default allocated; switches to all) and allocation target (lists and allocation accept or refuse) | roleAttributes | PASS |
| CR-07 | Fail-closed: unknown role 403, custom role with no rows gets nothing, rows unreadable gives 503 | roleValidation, permissionResolver | PASS |
| CR-08 | MANAGER refused before any lookup and never a custom role key | roleValidation, accessRoles, retiredRoleMigration | PASS |
| CR-09 | Cross-branch behaviour: stage code rejecting custom role strings | none (documented design, flag off on shared DB) | GAP |

### 2.6 Notifications
| ID | Description / expected result | Files | Status |
|---|---|---|---|
| NOT-01 | 26 types, each once; F1, F2 and personal types fixed; mandatory set is A1, A3, A5, B2, C3, D4, E9, F1, F2 | notificationRecipients, accessCatalogPinning (new) | PASS |
| NOT-02 | Recipients, titles, messages, dedupe keys equal today's for all types and all six roles (old path vs new path); real producers write the same rows | notificationRecipients, notifications | PASS |
| NOT-03 | Scheduled scan (D1, E3) writes identical rows at baseline and with tables absent | notificationRecipients, notificationScan | PASS |
| NOT-04 | Rules: change a type's recipients; OWNER locked; no self-change; mandatory baseline role cannot be removed; ADMIN membership by OWNER only | notificationRecipients | PASS |
| NOT-05 | Per-type enable (type with no recipients is switched off) and read-failure behaviour (changed state: non-mandatory to nobody, mandatory keep baseline) | notificationRecipients, notificationSettings.test.tsx | PASS |
| NOT-06 | E1 still excludes the acting user under a changed rule | notificationRecipients | PASS |

### 2.7 Frontend
| ID | Description / expected result | Files | Status |
|---|---|---|---|
| FE-01 | Menus, routes, buttons by role and by permission; fallback to role logic without `permissions`; permission can narrow, never widen | permissionsFrontend, roleNavigation, ownerRole, teamLead, jobHandler, settingsTabs, settings, breadcrumbs | PASS |
| FE-02 | 503 `ACCESS_UNAVAILABLE`: calm message, auto retry up to 3 times, no sign-out, writes never retried | accessUnavailable | PASS |
| FE-03 | Settings tab "Access & Notifications" visible only with `access.manage`; URL refused without a request | accessManagement.test.tsx, settingsTabs | PASS |
| FE-04 | Roles tab: ceiling, read-only OWNER and own role, ADMIN role OWNER-only, create / rename / delete with reassignment | accessManagement.test.tsx | PASS |
| FE-05 | User Access tab: GRANT and REVOKE offered within ceiling, own / OWNER / other ADMIN user not editable | accessManagement.test.tsx | PASS |
| FE-06 | Notifications tab: fixed and personal read-only, mandatory locks, OWNER column locked, review before save, version conflict, 503 | notificationSettings.test.tsx | PASS |
| FE-07 | Review before save: PATCH equals staged change with `expectedVersion` | accessManagement.test.tsx, notificationSettings.test.tsx | PASS |
| FE-08 | Writes off banner, controls disabled | accessManagement.test.tsx, notificationSettings.test.tsx | PASS |
| FE-09 | Custom roles shown in Change Roles and Invite pickers (mocked backend) | accessManagement.test.tsx | PASS (mocked; the real backend contract is now pinned by `adminUsersRolesContract.test.js`, see B-2) |
| FE-10 | Six pages (AuditLogs, ClientDetails, ReviewDetail, VisaSubmission, AdminRoles.loadAdmins, JobDetails) auto-retry on 503 | none | GAP (known, see section 7) |
| FE-11 | Accessibility and large-matrix performance of the permission matrix | none found | GAP |
| FE-12 | Real-browser role walkthroughs (Playwright `e2e/`) | none (e2e is gitignored, not run) | NOT RUN |

### 2.8 Manual cases (owner reported complete, not verified by me)
| ID | Description | Status |
|---|---|---|
| MAN-01 | Log in as each of the six roles; menus and landing page match today's behaviour | MANUAL, reported by owner, not verified |
| MAN-02 | OWNER and ADMIN: edit a role, save with review dialog, affected user sees the change on next request or focus | MANUAL, reported by owner, not verified |
| MAN-03 | User override grant and revoke, then reset | MANUAL, reported by owner, not verified |
| MAN-04 | Create custom role, assign a user, user logs in and sees correct menu and scope | MANUAL, reported by owner, not verified |
| MAN-05 | Delete custom role with users and reassignment dialog | MANUAL, reported by owner, not verified |
| MAN-06 | Notification recipient change reaches the right users; mandatory locks cannot be unticked | MANUAL, reported by owner, not verified |
| MAN-07 | Enforce on a disposable or test environment: no unexpected 403 or 503 for any role | MANUAL, reported by owner, not verified |
| MAN-08 | 503 behaviour (simulate rows unavailable): calm message, no sign-out | MANUAL, reported by owner, not verified |
| MAN-09 | Candidate Form (public) unaffected | MANUAL, reported by owner, not verified |

## 3. Failures

### F-1 Backend: `test/candidateImportRollback.test.js` > "a large import" > "500 candidates over five chunks, with Jobs: reversed in short batches, completely, with bounded work per batch"
- Error (full run, 63.4 s): `AssertionError [ERR_ASSERTION]` at `candidateImportRollback.test.js:594`, `deepStrictEqual` actual `[ 'ROLLING_BACK', 1800, 715 ]` expected `[ 'ROLLED_BACK', 2515, 0 ]`. The rollback was still in progress when the assertion ran.
- Classification: **flaky** (load/timing; the known timing-sensitive test).
- Rerun alone, 3 times, `node --test test/candidateImportRollback.test.js`: run 1 31/31 pass (80 s), run 2 31/31 pass (78 s), run 3 31/31 pass (83 s).
- Note: this is import rollback, not part of the access feature. It ran about 63 s under a full-suite load; assertions and timeouts were not touched.

### F-2 Admin: `src/test/advancedFilters.test.tsx` > "Candidates: Filters > UI-5..7 filters stack: text (after a pause, …"
- Error: `Test timed out in 5000ms` (full run, 64 parallel workers).
- Classification: **flaky** (timeout under load).
- Rerun alone, 3 times, `npx vitest run src/test/advancedFilters.test.tsx`: 22/22 pass each time (17 s, 16 s, 17 s).

### F-3 Admin: `src/test/candidates.test.tsx` > "WhatsApp number: fixed + prefix > the prefix + is fixed and outside the input; + cannot be removed; …"
- Error: `Test timed out in 5000ms` (full run).
- Classification: **flaky** (timeout under load).
- Rerun alone, 3 times, `npx vitest run src/test/candidates.test.tsx`: 155/155 pass each time (65 s, 66 s, 65 s).

No environment issue was seen. (A stale Prisma client was not an issue in this run.)

## 4. Coverage gaps and risks

**Enforcement**
- Everything runs on PGlite through raw SQL, not Prisma on Supabase. Real latency, pool and timeout behaviour is untested (the 5 to 15 ms per request is an estimate in the audit).
- No dedicated test found for CORS preflight (OPTIONS) passing the gate (ENF-13); `appSecurity` only partly covers it.
- Enforcement has been proven at baseline (parity) and with targeted revocations. There is no test with a large randomised set of changed configurations across all routes.
- Cold-start and gate-fault behaviour is covered with fakes and PGlite only; a real serverless cold start is not exercised.
- Writes are protected by a flag that cannot protect other deployments (stage, previews, older code) sharing the same database; this is a process risk, not testable here.
- Stage sharing the `.env` database is still undetermined (audit 11e/D13).

**Custom roles**
- Cross-branch case (stage code vs custom role string) is only documented, not tested (CR-09).
- Custom role plus every candidate-scope service is covered through `roleAttributes`, but not every scoped route per custom role.
- Concurrent role delete plus user assignment race is not explicitly tested (only atomicity on fault).

**Other**
- Break-glass script never run end to end (MGT-07).
- No automated accessibility or large-list performance test for the permission matrix (FE-11).
- No real-browser E2E (`e2e/` not tracked).
- The audit text predates Phases 6b to 10; behaviours from those phases were catalogued from the code and test names, not from an updated design record.

## 5. Bugs found

| ID | Severity | Area | Description and evidence | Steps |
|---|---|---|---|---|
| B-1 | **High** (functional; uncommitted working tree only). **RESOLVED**: working tree reverted to HEAD, `GET /api/admin/users` returns `roles` again (`users.js:95`) | Backend `src/routes/users.js` and Admin Change Roles page | The uncommitted edit removes `roles: await listRoles(...)` from `GET /api/admin/users` (and the `listRoles` import). `admin/src/pages/AdminRolesPage.tsx:62` still does `setRoles(data.roles)`, and `assignableRoleOptions` (`admin/src/auth/roles.ts:193-195`) falls back to built-in roles only when `roles` is empty. Result: custom roles and their labels disappear from the Change Roles role picker. `listRoles` still exists in `userAccountService.js` but is now unused. Every test still passes, because `accessManagement.test.tsx` mocks the backend, and no backend test asserts `roles` in the response. | 1. Create a custom role (Settings, Access & Notifications). 2. Open Settings, Change Roles as OWNER or ADMIN. 3. Custom role is not offered. Verify with `git diff -- src/routes/users.js`. Likely an unfinished edit; revert it or update the page and add a contract test. |
| B-2 | Low. **RESOLVED** | Test gap, not a product bug. Fixed by `test/adminUsersRolesContract.test.js` (commit `fa4d378`; real app and PGlite; asserts `roles` items are exactly `{ key, label, isSystem }`; failed when `roles` was temporarily removed). | Nothing asserts the `GET /api/admin/users` response contract (`roles` field) used by the admin UI. This is why B-1 went unnoticed. | See B-1. |
| B-3 | Info. **MOOT** | Whitespace; `AdminRolesPage.tsx` is no longer modified. | `AdminRolesPage.tsx` diff is mostly reindentation (78 lines changed) with no logic change visible; review with `git diff -w`. | n/a |

No failure from the suites is a confirmed product bug.

## 6. Manual testing

The project owner reports that manual testing across all roles is complete. I recorded this as **reported by owner, not verified**. I did not run a browser, a real Supabase, or any manual session.
Cases still needing the owner's confirmation (with date and environment): MAN-01 to MAN-09 in section 2.8. In particular please confirm which environment was used (disposable or test) and whether enforce was on for all 14 groups, and re-test the Change Roles picker with a custom role (B-1 is resolved; confirm in the real UI).

## 7. Known issues and deferred items

- Flaky under load: `candidateImportRollback.test.js` (bounded work per batch), admin `advancedFilters.test.tsx` and `candidates.test.tsx` (5 s timeouts). They passed alone 3 of 3 each time.
- Audit log category for the new access actions shows as "Other" (`AUDIT_CATEGORIES`); `UPDATE_FORM_BRANDING` missing is an older known issue (audit section 10 item 5).
- Break-glass script (`scripts/accessBreakGlass.js`) not yet run against a disposable database.
- Six admin pages without automatic 503 retry (audit 11i).
- Stale wording in header comments of `permissionBaseline.js` and `routePermissions.js` (audit 11m); `ACCESS_PREFLIGHT_FAILED` text says "held in shadow mode" (audit 11o).
- Gated GRANT overrides depended on `requireRole` removal (Constraint A); the Phase 8 step 4 commit addresses it, and parity for that path is covered by `permissionDecision`.
- **Known gap, Analyst notification types:** personal types A1, A2, A4 and A5 (`notificationEvents.js`, `notificationScanService.js`) are tied to the ANALYST role by name, not to the `allocation_target` attribute. A custom role that is an allocation target never receives them. Not changed because TEAM_LEAD also has `allocation_target=true` but gets no A1/A5 today, so a plain switch would add notifications for TEAM_LEAD. A custom-role-only extension would keep built-ins identical. Deferred (decided 2026-12-02).
- **Known gap, import officer matching:** `candidateImportClassifier.js` (`KNOWN_ROLES`) matches the OFFICER column against built-in roles only, so a custom-role officer is never matched and the candidate stays unallocated. Behaviour gap, not an access check. Deferred (decided 2026-12-02).
- **Decision recorded:** sheet sync and bulk import stay permission-based (grantable keys `sheet_sync.manage`, `candidate_import.manage`); they are not role-only. User management and `/settings/access` stay role-fixed (`requireFixedRole`), and import rollback keeps the importer-or-OWNER rule.
- A "Vitest failed to find the current suite" error appears when running admin tests through Git Bash on this machine; PowerShell was used.
- Admin vitest output redirected from PowerShell is UTF-16; convert with `iconv` if reading it in bash.

## 8. New tests added

- `test/accessCatalogPinning.test.js` (5 tests, all pass): pins 58 keys / 56 grantable, six roles with 58/51/32/21/7/13 granted counts, `access.manage` and `users.manage` held only by OWNER and ADMIN, 26 notification types, and the exact mandatory set. No existing test was altered. Committed in `fa4d378`.
- `test/adminUsersRolesContract.test.js` (1 test, passes): real app and PGlite; `GET /api/admin/users` returns `roles` items exactly `{ key, label, isSystem }`; built-in roles `isSystem: true`, custom role `SUPERVISOR` `isSystem: false`. Committed in `fa4d378`. A related set of 92 tests passed.

## 9. Commands to reproduce

```
# Backend (bash or PowerShell, repo root)
npm test
node --test test/candidateImportRollback.test.js        # rerun x3
node --test test/accessCatalogPinning.test.js           # new tests

# Admin (use PowerShell, not Git Bash)
cd admin; npm test
cd admin; npx vitest run src/test/advancedFilters.test.tsx   # rerun x3
cd admin; npx vitest run src/test/candidates.test.tsx        # rerun x3

# Candidate-form
cd candidate-form; npm test
```
Raw outputs of this run are in the session temp folder (`%TEMP%\atr\`) and are not kept in the repository.
