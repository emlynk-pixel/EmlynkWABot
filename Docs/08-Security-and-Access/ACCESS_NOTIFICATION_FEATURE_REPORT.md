# Access & Notification Management: Final Feature Report

Branch: `feature/access-notification-management` (base `dev` at `a28f3e4`)
Sources: the repository, the git log, `access-notification-audit.md` and `ACCESS_TEST_REPORT.md`. Items that these do not prove are marked **Not verified**.

## 1. Summary

The feature adds a screen at **Settings > Access & Notifications**. The Owner and Admins can use it to decide what each role and each user may do, to create their own roles, and to choose which roles receive each in-app notification.

**Top rule: existing roles, users' access and notifications stay unchanged.** The new system starts as an exact copy of current behaviour. Build, migration, seed, deploy and rollback do not change anyone's access. Access changes only when the Owner or an Admin saves a change in the new screen. No user has to sign in again, reset a password or be given a new role.

## 2. Scope

**Included**
- Role permissions: view and edit the permissions of each role.
- Per-user overrides: grant or revoke single permissions, and reset a user to the role defaults.
- Custom roles: create, rename, set attributes, delete (with reassignment of users).
- Notifications: choose recipient roles per notification type, which switches in-app delivery on or off.
- Review before saving, with an optional reason.
- Audit log entry for each saved change.
- Version check on every save, so two admins cannot overwrite each other.
- Configuration snapshot before every save, and a restore function with a break-glass script.

**Not in v1**
- No restore or "revert" button in the screen (restore is by script).
- No channels other than in-app. No email or WhatsApp notification settings.
- No self-service opt-out for users.
- No per-user notification recipients: the table allows them, but nothing writes or applies them.
- No new alerts (for example, "your access changed").
- No change to the public Candidate Form or its login.
- The user-management hierarchy stays fixed in code.

## 3. How it works

**Permission keys** have the form `module.action`, for example `candidates.verify_documents`. The catalog is defined in code: **58 keys** in 26 modules, of which **56 are grantable**. `access.manage` and `users.manage` are not grantable.

**Built-in roles** and seeded permission counts: OWNER 58, ADMIN 51, TEAM_LEAD 32, ANALYST 21, REGISTRATION_DESK 7, JOB_HANDLER 13.

**Effective permission**

```
effective(user) = role is OWNER ? all keys
                : (role permissions + user grants) - user revokes
```

Role attributes (candidate scope "all" or "allocated", allocation target, unallocate on role change) belong to the role. User overrides cannot change them.

**Safety rules (checked on the server)**

| Rule | Behaviour |
|---|---|
| Who can manage | OWNER and ADMIN only (fixed role check) |
| Grant ceiling | Nobody can grant or revoke a permission they do not hold or cover |
| ADMIN role and ADMIN users | Only an OWNER may edit them |
| OWNER role and OWNER users | Read-only for everyone |
| Self-edit | Nobody edits their own user or their own role |
| Active owner | A save is refused if there is no ACTIVE OWNER |
| Non-grantable keys | `access.manage` and `users.manage` are refused in roles and overrides |
| Built-in roles | Cannot be renamed or deleted; OWNER and ADMIN are protected |
| Concurrent saves | A stale `expectedVersion` gives 409 `VERSION_CONFLICT` |
| Mandatory notifications | A1, A3, A5, B2, C3, D4, E9, F1, F2 cannot be switched off |

**Enforcement.** With enforcement off, the old role checks decide. In an enforced route group, the permission gate decides and the old role check steps aside. User management and access management keep a fixed role check in every mode.

**Baseline and changed state.** The counter `access_settings_version` decides the state.
- **Baseline** (version read as 0): the database equals current behaviour, so the code baseline is a safe stand-in if rows cannot be read.
- **Changed** (version above 0): the database is the only source of truth. The code baseline is never used, because it could give back access that was removed.
- **Undetermined** (version cannot be read): treated as changed.

**503 `ACCESS_UNAVAILABLE`.** In a changed or undetermined state, if permissions cannot be loaded and there is no recent copy (under 60 seconds), the server answers 503 with `Retry-After: 5`. It never allows the request by guessing. The OWNER is not affected by missing permission rows. The admin app shows a "retrying" message and does not sign the user out.

**Startup guard.** If changes exist but the configuration does not enforce all 14 groups, the server refuses that setting and enforces all groups. If the state cannot be read at startup, non-OWNER users get 503 on admin routes until a read succeeds, even when enforcement is configured off.

## 4. Database changes

There is **one new migration**: `prisma/migrations/20261201120000_access_management_tables`.

| Checksum (SHA-256 of `migration.sql`) | Value |
|---|---|
| Committed file (LF line endings; matches the audit record) | `9ae7293cde163755011d17a2a548b04ea96807ba934e0c4b0739ed575d8d2c50` |
| Windows working copy (CRLF line endings) | `46fc95c7b17d929734f1bec84e112e87398db22237190612d8bd322bf384a317` |

| New table | Purpose and main columns |
|---|---|
| `access_role` | One row per role: `key` (same text as `user.role`), `label`, `is_system`, `is_protected`, `candidate_scope`, `allocation_target`, `unallocates_on_role_change` |
| `access_role_permission` | `role_key`, `permission_key`, `granted` (granted and denied pairs are both stored) |
| `user_permission_override` | `user_id`, `permission_key`, `effect` (GRANT or REVOKE), `set_by`, `set_at` |
| `notification_type_setting` | `type_code`, `enabled`, `mandatory`, `updated_by` |
| `notification_recipient_rule` | `type_code`, `kind` (ROLE, USER, DYNAMIC), `subject`, `effect` (INCLUDE, EXCLUDE), `created_by` |
| `access_config_revision` | `settings_version`, `snapshot` (full JSON), `reason`, `created_by`; written before every save |
| `access_settings_version` | Single row: `version`, increased by 1 on every change |

**The migration is additive only.** It creates seven new tables, their indexes and two foreign keys between the new tables, with row-level security on and no access for the Supabase `anon` and `authenticated` roles. No existing table, column or row is changed, and `audit_logs` is not altered. `prisma/schema.prisma` gains the matching models.

**Seed.** `scripts/seedAccessBaseline.js` is a dry run unless `--apply` is given. It is insert-only (`ON CONFLICT DO NOTHING`), so it never overwrites a later change. It inserts 6 roles, 348 role-permission pairs and the **version 0** baseline. Notification tables are not seeded: a type with no saved setting keeps today's recipients. Migrate, build, start and deploy never run the seed.

**Commands used to apply them** (run manually by the project owner on the testing database in the existing `.env`, 2026-12-01):

```
npx prisma migrate deploy
node scripts/seedAccessBaseline.js            # dry run
node scripts/seedAccessBaseline.js --apply
```

The audit records `migrate deploy` and the seed with `--apply`; the exact `npx` prefix is **Not verified**. Read-only checks afterwards showed 7 new tables, 6 roles, 348 pairs, version 0, 2 active OWNERs and no change to existing data (only `_prisma_migrations` gained one row). A backup was taken first, outside the repository. Whether stage uses this database is **Not verified**.

**Database state (testing database).** Read-only check on 2026-12-02, after local manual testing:

| Item | Value |
|---|---|
| `access_settings_version` | 3 (changed state) |
| Custom roles | 1 (test role, 1 user) |
| Live role-permission pairs | 406 (348 for built-in roles, 58 for the custom role) |
| Built-in roles | All match the baseline |
| User overrides | 0 |
| Notification rows | 0 |
| Active OWNERs | 2 |

**Test role kept on purpose in the testing DB for further testing.** DB state as of 2026-12-02: `access_settings_version` 3, 1 custom role, 406 live pairs, 0 overrides, 0 notification rows. Not part of the release: production starts at version 0 after migration and seed. The custom role is `VISA_SUBMMISON_TESTER` (1 user).

Because this database is above version 0, it is in the changed state: code from this branch enforces all 14 groups on it, whatever the variables say.

## 5. Environment variables

Each is read once per process; a change needs a redeploy or restart. None of the three is listed in `.env.example`.

| Variable | What it does |
|---|---|
| `PERMISSIONS_ENFORCE` | `off` (default; also for unset or unknown values), `shadow` (old checks decide, differences are logged) or `enforce` |
| `PERMISSIONS_ENFORCE_GROUPS` | Comma list of groups to enforce; used only with `enforce`. No "all" value. With no valid group it behaves as shadow |
| `ACCESS_MGMT_WRITES_ENABLED` | Only `true` allows saving changes. Saving also requires all 14 groups enforced and a passed preflight check |

**The 14 groups, in rollout order:** `reports`, `audit_logs`, `master_data`, `notifications`, `jobs`, `settings`, `users`, `review`, `candidate_work`, `work_allocation`, `overview`, `visa`, `candidate_documents`, `candidates_core`.

| Environment | `PERMISSIONS_ENFORCE` | `..._GROUPS` | `..._WRITES_ENABLED` |
|---|---|---|---|
| Local (disposable or test database) | `off` by default; `enforce` for testing | all 14 when testing writes | `true` only on a database no other deployment uses |
| Stage | `off` or `shadow`; `enforce` only after migration, seed and approval | added one at a time | unset until every process on that database runs this code |
| Production | `off` until migration and seed, then `shadow` | added one at a time, with approval | unset until all 14 groups are enforced and approved |

Never set `enforce` before the migration and seed. After a change has been saved, enforcement cannot be turned back down by these variables.

## 6. Backend and frontend changes

**New endpoints** (all under `/api/admin/settings/access`; callers: OWNER or ADMIN, and the rules in section 3 apply; every non-GET call also needs writes to be enabled)

| Method | Path (after the prefix) | Purpose |
|---|---|---|
| GET | `/` | Catalog, roles, permissions, version, write state |
| GET | `/users/:userId` | A user's overrides and effective permissions |
| PATCH | `/roles/:roleKey/permissions` | Edit role permissions |
| PATCH | `/users/:userId/overrides` | Grant or revoke for a user |
| POST | `/users/:userId/overrides/reset` | Reset a user to role defaults |
| GET | `/notifications` | Notification types and recipients |
| PATCH | `/notifications/:typeKey/recipients` | Change recipient roles (ADMIN membership: OWNER only) |
| POST | `/roles` | Create a custom role |
| PATCH | `/roles/:roleKey` | Rename or change attributes |
| DELETE | `/roles/:roleKey` | Delete, with `reassignTo` if users remain |
| POST | `/roles/:roleKey/delete` | Same as DELETE, for clients that cannot send a body |

**Changed behaviour**

| Method and path | Change | Callers |
|---|---|---|
| GET `/auth/me` | Adds `permissions[]`; the field is left out if it cannot be loaded | Any active user |
| GET `/api/admin/users` | Adds `roles[]` (`key`, `label`, `isSystem`) | OWNER, ADMIN |
| POST `/api/admin/users/invite`, PUT `/api/admin/users/:userId/role` | Accept custom roles, within the hierarchy | OWNER, ADMIN |
| Other `/api/admin/*` routes | In an enforced group, permissions decide; 503 is possible | Holders of the permission |

**Key backend modules (`src/access/`)**

| Module | Role |
|---|---|
| `permissionCatalog`, `permissionBaseline`, `permissionRules`, `routePermissions`, `routeGroups` | Keys, today's behaviour as data, route mapping, groups |
| `permissionResolver`, `permissionShadow`, `permissionEnforcement`, `accessState` | Effective permissions, shadow mode, gate and preflight, state |
| `accessManagement`, `accessRoles`, `roleValidation` | Management rules, custom roles, role checks |
| `accessConfigWriter`, `accessSnapshot`, `accessConfigRestore`, `accessBaselineSeed` | Versioned writes, snapshots, restore, seed |
| `notificationCatalog`, `notificationRecipientRules` | 26 notification types and recipient resolution |

Also: `src/routes/accessManagement.js`, `src/middleware/permissionGateRegistry.js`, `requireFixedRole` in `requireRole.js`, and `scripts/accessBreakGlass.js`.

**Main admin UI files:** `pages/AccessManagementSettings.tsx`, `api/accessManagement.ts`, `auth/roles.ts`, `auth/AuthProvider.tsx`, `layout/navigation.ts`, `App.tsx`, `api/client.ts`, `api/useAdminResource.ts`, plus the Change Roles, Invitations, Settings, Overview, Daily Report and Audit Logs pages (all under `admin/src/`). `candidate-form/` is not changed.

**File counts**

`git diff --stat dev...HEAD` at `775ba1f`: **99 files changed, 16,037 insertions, 313 deletions.**

| Area | Files (new / changed) | Insertions / deletions |
|---|---|---|
| `src/` (backend) | 44 (20 / 24) | 5,081 / 123 |
| `test/` (backend tests and one helper) | 22 (22 / 0) | 7,367 / 0 |
| `admin/src/` (UI and its tests) | 29 (8 / 21) | 3,177 / 190 |
| `prisma/` | 2 (1 / 1) | 271 / 0 |
| `scripts/` | 2 (2 / 0) | 141 / 0 |
| `candidate-form/` | 0 | 0 / 0 |

## 7. Commit list on this branch

`git log dev..HEAD --oneline` (29 commits, newest first):

```
775ba1f chore(access): clean test and temp files
b9d2fee fix(access): keep user and access management OWNER/ADMIN only under enforcement
61146b9 fix(admin): decide custom-role access by /auth/me permissions only
fa4d378 test(access): pin GET /api/admin/users roles contract and access catalogue numbers
f25a48f Phase 8 step 5: custom roles UI, pickers, and lift grant block
da56809 Phase 8 step 4: decide access by permissions when enforced
e9ec4bb Phase 8: verify and tighten pre-Step-4 security invariants
0bf0f69 feat(access): wire stored role attributes instead of role names (phase 8 step 3)
b833015 feat(access): data-driven role validation for custom roles and user management (phase 8 step 2)
9962cb2 feat(access): custom role create, rename, attributes and delete with reassignment (phase 8 step 1)
de0aae4 feat(admin): notification recipient control UI (phase 10)
24f310e feat(access): notification control backend with baseline-equal recipients (phase 9)
87a84a9 feat(admin): Access & Notifications tab with role and user access editing (phase 7)
40246fa feat(access): access-management APIs for role permissions and user overrides (phase 6b)
a02baf1 feat(access): held-preflight alert, access-management write flag and runtime writesPermitted (phase 6b)
fc4bad8 feat(access): restore to baseline or a revision, and the break-glass script (phase 6a)
9f65f6d feat(access): config writer helper with version bump, and the seed / re-seed version split (phase 6a)
3252d5d feat(access): access state latch, held preflight, cold-start wait, gate-fault rule and startup guard (phase 6a)
d194751 feat(admin): menus, routes and buttons read /auth/me permissions (phase 5)
f4e2ccc chore: stop tracking access audit report
7b763af test(access): narrowest-of-both value rules and registration-view fixes (phase 4e)
3a7a420 test(access): cover police-date review actions and refresh rules comment (phase 4d)
09253ea Updatd md file
f4fd0d0 perf(access): one round trip and a role-pair cache for the resolver (phase 4f)
84b113d feat(admin): handle 503 ACCESS_UNAVAILABLE without signing out (phase 4b)
e407586 feat(access): add per-group permission gate, preflight and 503 (phase 4a)
4aa7f5d feat(access): add permission resolver, shadow mode and /auth/me permissions (phase 3)
d7cd2ce feat(access): add access management tables migration and insert-only seed (phase 2)
8a8d168 feat(access): add permission catalog, code baseline and parity tests (phase 1)
```

## 8. Testing

**Cleanup commit `775ba1f`** removed seven `console.log` lines from five backend test files. No file was deleted and no application code changed. All runs below were made on 2026-12-02.

| Suite | Before cleanup (`b9d2fee`) | After cleanup (`775ba1f`) |
|---|---|---|
| Backend, full (`npm test`) | 3307 tests: 3282 pass, **2 fail (flaky)**, 23 skipped; 1000 s | Full suite not re-run |
| Backend, five cleaned files | Included in the full run: 1 of the 2 failures was in these files | 66 tests: 66 pass; 299 s |
| Admin (vitest, 66 files, PowerShell) | Not run on this commit | 1154 tests: 1150 pass, **4 fail (timeouts)**; 226 s |
| Candidate-form (13 files) | Not run on this commit | 213 tests: 213 pass; 141 s |

The cleanup changed no admin or candidate-form file. For comparison, the test report run at `f25a48f` gave admin 1106 tests with 2 timeouts, and candidate-form 213 of 213.

**Failures and re-runs**

| Test | Failure in the full run | Re-run alone | Assessment |
|---|---|---|---|
| Backend `candidateImportRollback.test.js`, "500 candidates over five chunks" | Rollback still in progress when checked (65 s) | 31/31 pass, 3 of 3 runs (85 to 88 s) | Flaky (known) |
| Backend `permissionShadow.test.js`, "GET /auth/me: permissions, each role" | `permissions` field missing for ADMIN; consistent with the 1.5 s limit being exceeded under load | 14/14 pass, 3 of 3 runs; passed again after cleanup | Flaky (newly seen) |
| Admin `advancedFilters.test.tsx` (UI-5..7 in the full run) | 5 s timeout | **Failed 3 of 3 runs** at the default timeout (1 or 2 of 22) | Flaky (known), timing |
| Admin `candidates.test.tsx`, WhatsApp prefix | 5 s timeout | File: 155/155 in runs 2 and 3; 2 timeouts in run 1 | Flaky (known), timing |
| Admin `candidates.test.tsx`, REGISTRATION-REQ-002..007 and 012 (2 tests) | Timeouts (20 s shown for 002..007) | As above | Flaky (newly seen), timing |

Both admin files together then passed **177 of 177** with a longer timeout given on the command line (`--testTimeout=60000 --no-file-parallelism`; no file changed). The admin failures are therefore put down to speed on this machine, where these runs took about twice as long as in the test report.

**Test report verdict** (`ACCESS_TEST_REPORT.md`, run at `f25a48f`): **PASS WITH CONDITIONS.** Every access and notification test passed. Conditions: the owner confirms the manual cases, and the break-glass script has not been run end to end.

**Bugs found and fixed**

| Bug | Description | Resolution |
|---|---|---|
| B-1 (High) | An uncommitted edit removed `roles` from `GET /api/admin/users`, so custom roles vanished from the Change Roles picker | Edit reverted; never committed |
| B-2 (Low) | No test checked that response, so B-1 went unnoticed | Contract test added (`fa4d378`) |
| Custom role "Access Restricted" | A custom role saw an empty menu and "Access Restricted", because the UI checked role names | Fixed in `61146b9`: custom roles are decided by their permissions |
| Raw non-grantable keys | A `users.manage` or `access.manage` row written directly to the database could pass those areas when enforced | Fixed in `b9d2fee`: fixed role check |

**Manual test cases** (performed by the project owner, locally, against the testing database in `.env`; reported by the owner and not independently verified):
1. Each of the six roles signs in; menus and landing page match current behaviour.
2. OWNER and ADMIN edit a role through the review dialog; the affected user sees the change.
3. Grant and revoke a user override, then reset.
4. Create a custom role, assign a user, check menu and scope.
5. Delete a custom role that has users, with reassignment.
6. Change notification recipients; mandatory locks cannot be unticked.
7. Enforce on a test environment: no unexpected 403 or 503.
8. 503 behaviour: calm message, no sign-out.
9. The public Candidate Form is unaffected.

## 9. Known issues and follow-up tickets

| # | Item |
|---|---|
| 1 | Flaky, timing-dependent: `candidateImportRollback.test.js` (500-candidate batch case), `permissionShadow.test.js` (`/auth/me` permissions), admin `advancedFilters.test.tsx` and `candidates.test.tsx` (timeouts; `advancedFilters` can fail even when run alone on a slow machine) |
| 2 | Batch timeouts compared with the baseline: whether `dev` shows the same timeouts is **Not verified** (no comparison run is recorded) |
| 3 | Analyst notification types (A1, A2, A4, A5) are tied to the ANALYST role name, so custom allocation-target roles do not receive them |
| 4 | Bulk import officer matching recognises built-in roles only; a custom-role officer is not matched |
| 5 | New access actions show as "Other" in the Audit Logs category filter (`UPDATE_FORM_BRANDING` has the same older issue) |
| 6 | A custom role holding a raw `users.manage` row (manual database edit only) is refused by the server, but the UI may still show the related Settings tabs (read from code; **Not verified** in a browser) |
| 7 | Break-glass script not run end to end on a disposable database. Do this before relying on it |
| 8 | Shared database risk: stage and other deployments with older code reject custom role names and may ignore saved changes. Whether stage shares the `.env` database is **Not verified** |
| 9 | Six admin pages do not retry automatically on 503 |
| 10 | Not tested: real Supabase/Postgres through Prisma, real-browser end-to-end, accessibility and large-matrix performance, a role-delete versus user-assignment race |
| 11 | Add the three new variables to `.env.example`; update stale comments and the "held in shadow mode" alert text |
| 12 | The `.env` database holds two migrations from other branches (load testing). Their owners should decide what to do |

**Suggested separate cleanup** (not part of this feature, so left in this branch): the tracked root files `check-duplicates.cjs`, `check-duplicates.js`, `check-duplicates.mjs`, `check.sql` and the empty `Architecture.txt`. `.dockerignore` references `Architecture.txt`, so update it at the same time.

Older inconsistencies kept on purpose (the seed copies them) are listed in section 10 of the audit.

## 10. Release plan (not executed)

Each step needs approval. Nothing below has been done on production.

1. Confirm the target database, which deployments share it, and that at least one ACTIVE OWNER exists.
2. Take and check a database backup.
3. Apply the migration: `npx prisma migrate deploy`.
4. Seed: dry run first, then `node scripts/seedAccessBaseline.js --apply`.
5. Deploy the code with `PERMISSIONS_ENFORCE=shadow`. Run **at least 7 days** and require zero mismatches.
6. Enforce **group by group** in the order of section 5, with approval at each step: 3 business days per group (5 for `notifications` and `candidates_core`); low-traffic groups may be batched.
7. After all 14 groups are stable and stage runs the same code, decide whether to set `ACCESS_MGMT_WRITES_ENABLED=true`.

**Rollback**

| Situation | Action |
|---|---|
| Before any change is saved | Set `PERMISSIONS_ENFORCE` back to `shadow` or `off` and redeploy |
| After a change is saved | Restore a snapshot or the baseline with `restoreAccessConfig`, run through the break-glass script. Variables cannot turn enforcement back down |
| Code rollback after changes | Only after restoring the baseline, or after accepting that the changes are lost (old code ignores the new tables) |

```
node scripts/accessBreakGlass.js --owner-email <email> --to-baseline --reason "<text>"          # dry run
node scripts/accessBreakGlass.js --owner-email <email> --revision <id> --reason "<text>" --apply
```

A restore replaces the whole access configuration, including every user's overrides, and writes an audit row. It does not change any user row. It also counts as a new version.

## 11. Status

- `origin/feature/access-notification-management` is at `09253ea`. That push carries **7 commits** (phases 1 to 4f plus `09253ea`):

```
09253ea Updatd md file
f4fd0d0 perf(access): one round trip and a role-pair cache for the resolver (phase 4f)
84b113d feat(admin): handle 503 ACCESS_UNAVAILABLE without signing out (phase 4b)
e407586 feat(access): add per-group permission gate, preflight and 503 (phase 4a)
4aa7f5d feat(access): add permission resolver, shadow mode and /auth/me permissions (phase 3)
d7cd2ce feat(access): add access management tables migration and insert-only seed (phase 2)
8a8d168 feat(access): add permission catalog, code baseline and parity tests (phase 1)
```

- **All later commits (22) are local only.** Exact output of `git log origin/feature/access-notification-management..HEAD --oneline`:

```
775ba1f chore(access): clean test and temp files
b9d2fee fix(access): keep user and access management OWNER/ADMIN only under enforcement
61146b9 fix(admin): decide custom-role access by /auth/me permissions only
fa4d378 test(access): pin GET /api/admin/users roles contract and access catalogue numbers
f25a48f Phase 8 step 5: custom roles UI, pickers, and lift grant block
da56809 Phase 8 step 4: decide access by permissions when enforced
e9ec4bb Phase 8: verify and tighten pre-Step-4 security invariants
0bf0f69 feat(access): wire stored role attributes instead of role names (phase 8 step 3)
b833015 feat(access): data-driven role validation for custom roles and user management (phase 8 step 2)
9962cb2 feat(access): custom role create, rename, attributes and delete with reassignment (phase 8 step 1)
de0aae4 feat(admin): notification recipient control UI (phase 10)
24f310e feat(access): notification control backend with baseline-equal recipients (phase 9)
87a84a9 feat(admin): Access & Notifications tab with role and user access editing (phase 7)
40246fa feat(access): access-management APIs for role permissions and user overrides (phase 6b)
a02baf1 feat(access): held-preflight alert, access-management write flag and runtime writesPermitted (phase 6b)
fc4bad8 feat(access): restore to baseline or a revision, and the break-glass script (phase 6a)
9f65f6d feat(access): config writer helper with version bump, and the seed / re-seed version split (phase 6a)
3252d5d feat(access): access state latch, held preflight, cold-start wait, gate-fault rule and startup guard (phase 6a)
d194751 feat(admin): menus, routes and buttons read /auth/me permissions (phase 5)
f4e2ccc chore: stop tracking access audit report
7b763af test(access): narrowest-of-both value rules and registration-view fixes (phase 4e)
3a7a420 test(access): cover police-date review actions and refresh rules comment (phase 4d)
```

- **Nothing is merged.** The feature commits are only on this branch and its remote copy.
- **Production was never touched.** The only database the records show being changed is the testing database in the existing `.env`, which the audit found to differ from production.
- `09253ea` has an unclear message ("Updatd md file") and also holds code, tests and the audit file as it then was. History was not rewritten; the audit file was untracked afterwards.
