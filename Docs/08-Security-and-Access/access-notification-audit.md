# Access & Notification Management: Audit and Plan (rev. 12)
Base: `dev` @ a28f3e4 (branch `feature/access-notification-management`). Everything is verified in code unless marked **[ASSUMPTION]**. This document is audit and planning only. No code, schema, data or configuration was changed.

## 0. Binding guarantees (the top rule)
1. Existing roles, users' roles, accesses and notifications are never changed, renamed, removed or reassigned by this feature.
2. The new permission data starts as an exact copy of today's behaviour. With no change made in the new tab, behaviour is identical to today.
3. Build, migration, seed, deploy and rollback must not change access. Access changes only when an Admin or Owner saves a change in the new tab.
4. Re-running a seed never overwrites a later change (section 5).
5. No user action is needed: no role reassignment, account change, password reset or forced re-login. Tokens and `/auth/me` stay compatible. `permissions[]` is an additive field.
6. Parity tests for every role and route must pass before enforcement.
7. Any step that could interrupt users is marked STOP-AND-ASK and is not done without explicit go-ahead.

## 1. Current state (summary)
- **Roles:** `OWNER, ADMIN, TEAM_LEAD, ANALYST, REGISTRATION_DESK, JOB_HANDLER` (`src/middleware/requireRole.js:32-44`). `public."user".role` is plain TEXT, with no enum or CHECK (`prisma/schema.prisma:21-28`). `status` is `INVITED|ACTIVE|INACTIVE`. The retired `MANAGER` role is refused everywhere.
- **OWNER vs ADMIN:** `hasRole` lets OWNER pass any tier that names ADMIN (`requireRole.js:54`, mirrored in `admin/src/auth/roles.ts:80-81`). Only OWNER can manage ADMIN accounts and assign ADMIN (`requireRole.js:63-73`, `userAccountService.js:85-101`), roll back any admin's import (`candidateImportRollback.js:80`, string literal), run the MANAGER conversion, and receive F1 alerts. OWNER accounts cannot be changed in the app. "One OWNER" is a convention. Nothing guarantees an OWNER exists.
- **Storage:** permissions are fixed role lists in code (tiers at `src/routes/admin.js:227-249` plus service-level lists). There are no permission, role or override tables. The role is not in the JWT.
- **Session:** each `/api/admin/*` request runs `requireActiveUser`. It calls Supabase `auth.getUser`, reads the user row, returns 403 if the status is not ACTIVE, and 403 `ROLE_NOT_SUPPORTED` for a role outside the six (`requireActiveUser.js:48-59`). Nothing is cached, so changes apply on the next request. The admin UI loads `/auth/me` once and keeps the role until reload (`AuthProvider.tsx:94-165`). A deactivated user gets 403, not 401, so the UI does not sign them out (`useAdminResource.ts:34`).
- **Data scoping:** `candidateAccess.js:18-32`: ADMIN/OWNER, TL, RD and JH are unrestricted. ANALYST sees only candidates allocated to them. Other roles get none (fail closed). Also `overviewService.js:49-63`, `jobService.js:474-555`, `candidateAllocationVisibility.js:14-29`, `candidateListFilters.js:77-82`.
- **Audit log:** `audit_logs` is append-only (DB trigger blocks UPDATE/DELETE/TRUNCATE). It has who, action, previous/new value, reason and time. It already records `UPDATE_USER_ROLE` and similar. No column holds the target user; the target id is in `reason`. New actions must be added to `AUDIT_CATEGORIES` (`auditLogService.js:20-29`).
- **Related flows:** the Candidate Form uses separate public auth (HMAC token) and has no staff roles. Workers and schedulers use DB credentials, OIDC or IAM and no app roles. Invite, role change and deactivate lock both rows `FOR UPDATE` and re-check rules in a transaction (`userAccountService.js:107-118, 298-307`).

## 2. Permission inventory
Legend: A = ADMIN (includes OWNER), TL = TEAM_LEAD, AN = ANALYST (scoped to allocated candidates), RD = REGISTRATION_DESK, JH = JOB_HANDLER. Refs are in `src/routes/admin.js` unless stated. Enforcement is in the backend everywhere. Frontend gating is 2b.

### 2a. Backend
| Module | Action | Roles today | Enforced at |
|---|---|---|---|
| Notifications | list, unread count, mark read (own only) | all 6 | :306-318 |
| Overview | view. Three views: A gets `system` (every candidate, `view` query ignored, no picker). TL gets `mine` (default) or `full` (every allocated candidate). AN gets `mine` only (403 on `view=full`). Other roles 403. | A, TL, AN | :327; overviewService:49-57 |
| Documents (admin) | missing, list | A | :342, 351 |
| Legacy clients | list, detail | A | :361, 411 |
| Daily report | daily, summary, incomplete | A, TL | :371-391 |
| Daily report | roles list | A | :400 |
| Review / Police | list, detail, file, police list | A | :431-487 |
| Review actions | approve, keep, remove, retry, replace, version, type, assign-client, police-date | A | :540-568, 604 |
| Temp documents | delete | A | :573 |
| Candidates | list, filter options, suggestions | A, TL, AN, JH | :690-714 |
| Candidates | register | A, TL, RD | :735 |
| Candidates | view (RD gets registration view only) | A, TL, AN, JH, RD | :746 |
| Candidates | edit details | A, TL, AN, RD | :756 |
| Candidates | stage update (RD: details stage only) | A, TL, AN, RD | :772-775 |
| Candidates | verify documents | A, TL, AN | :790; candidateVerificationService:30 |
| Candidates | verify details | A | :790; candidateVerificationService:31 |
| Candidates | final status | A | :803 |
| Candidate documents | upload, finalize. Visa type: A, TL only. RD: only PASSPORT, NIC, SKILL_VIDEO (`REGISTRATION_DOCUMENT_TYPES`), 403 for any other type. | A, TL, AN, RD | :817-843 (RD limit at :823, 842); candidateService:1074 |
| Candidate documents | remove | A, TL, AN | :857 |
| Visa submission | manifest, files, unsigned upload, merge download | A, TL | :881-949; config/visaSubmission:10 |
| Visa extraction | jobs, extract, storage, zip | A, TL | :972-1025 |
| Call logs | read | A, TL, AN, JH | :1046 |
| Call logs | create, flag follow-up | A, TL, AN | :1052, 1071 |
| Need Attention | list, complete | A, TL, AN | :1080, 1089 |
| Need Attention | delete | A | :1095 |
| Additional details | read | A, TL, AN, JH | :1103 |
| Additional details | write | A, TL, AN | :1111 |
| Form submission | read | A, TL, AN, JH | :1133 |
| Form submission | confirm/reject field or all | A, TL, AN | :1145-1167 |
| Form share | get, create, revoke | A, TL, AN | :1187-1204 |
| Work allocation | read, assign, auto, allocate, unassign | A, TL | :1216-1252 |
| Jobs | options, list, detail, create, edit, members, complete, cancel | A, TL, JH | :1277-1396 |
| Jobs | job-type choices | A, TL, AN, JH, RD | :1293 |
| Job types | manage | A | :1299-1309 |
| Jobs | job-group form-share | A | :1362-1372 |
| Jobs | import suffix edit | A, JH, AN (own jobs) | :1380; importJobGroups:383 |
| Agents / Clients | all | A, TL, JH | :1416-1488 |
| Audit logs | view, export | A | :1498, 1511 |
| Users | list, invite, role, rename, deactivate | OWNER, ADMIN, with hierarchy rules | users.js:58-103; userAccountService |
| Sheet sync | status, test, run, destination, runs | A | sheetSyncSettings.js:38-76 |
| Bulk import | 13 routes (rollback: importer or OWNER) | A | candidateImport.js:49-191 |
| Form branding | get, put | A | :1554-1555 |

### 2b. Frontend gating (UI only; the backend stays authoritative)
Route allow-lists (`App.tsx:57-150`), sidebar (`navigation.ts:16-43`), Settings tabs (`navigation.ts:47-53`, all ADMIN-only), about 30 `canX(user)` helpers (`roles.ts`), and per-page or per-button checks. The server-supplied `permissions` flags on candidate detail (`admin.js:659-663` → `StagePanels.tsx:179-180, 253`) are the only existing server-driven gating and are the model for the new design.

## 3. Notification inventory
In-app is the **only outbound channel** (`notification` table, `notificationService.js`). Email exists only as Supabase Auth mails. WhatsApp is inbound only. There are no preferences or per-type switches. The only env gate turns the whole scheduled scan on or off (`tasks.js:31-32`). Audiences (`notificationRecipients.js:16-22`): ADMIN_TEAM = OWNER, ADMIN, TL. JOB_HANDLERS = JH. OWNERS = OWNER. SHEET_SYNC_STAFF = ADMIN, TL.

| Module | Event | Channel | Recipients today |
|---|---|---|---|
| Allocation / Import | A1 New candidates allocated | in-app | each Analyst who received them (must still be ANALYST) |
| Candidate Form | A4 Form submitted | in-app | the allocated Analyst |
| Jobs | A5 Job assigned | in-app | the allocated Analyst |
| Users | B2 Role updated (only if RD is old or new role) | in-app | the changed user |
| Jobs / Import | C1 New job added | in-app | JH |
| Agents / Import | C2 Missing country info | in-app | JH |
| Candidates | E1 Cancelled | in-app | OWNER, ADMIN, TL, minus actor |
| Follow-ups | E2 Moved to Need Attention | in-app | OWNER, ADMIN, TL, minus actor |
| Sheet sync | E9 Sync failed | in-app | ADMIN, TL |
| Sheet sync | F1 Sync error | in-app | OWNER |
| Form share | E10 Link failed (max 1/hour) | in-app | OWNER, ADMIN, TL |
| System | F2 System alert (one per issue per day) | in-app | OWNER |
| Scheduled 06:00 | F2 health check | in-app | OWNER |
| Scheduled 16:00 | D2 Daily report updated | in-app | TL |
| Scheduled 18:00 | A2 Pending follow-ups | in-app | each Analyst |
| Scheduled 18:00 | A3 / C3 / D4 Password reminders (3 months / 2 months / 30 days) | in-app | AN / JH / TL (none for ADMIN, OWNER) |
| Scheduled 18:00 | B1 Monthly registration summary (month end) | in-app | each RD |
| Scheduled 18:00 | D1 Unallocated, D3 New vacancies | in-app | TL |
| Scheduled 18:00 | E3 to E8 (new candidates, missing docs, need-attention, stuck jobs, docs awaiting review, staff inactivity) | in-app | OWNER, ADMIN, TL |
| Auth | Invite / password setup / forgot password | email (Supabase) | invitee or requester (out of scope) |

Sources: `notificationEvents.js`, `notificationScanService.js:454-471`, call sites in `workAllocationService.js`, `jobService.js`, `candidateFinalStatusService.js`, `sheetSyncStore.js`, and others (all under `src/services/`).

### 3a. Mandatory list (accepted)
Cannot be switched off, and their baseline recipients cannot be removed: A3/C3/D4 password reminders, B2 (as today), F2 and F1 (OWNER), E9 (at least one active recipient always remains), A1 and A5 (to the assignee). Supabase auth mails are outside the app. Everything else is switchable by Admin/Owner. An Admin or Owner may **add** recipients to a mandatory type.

### 3b. Optional new alerts (NOT in any phase, need approval)
- Notify the affected user and OWNER when access, role or overrides change (today B2 covers RD only).
- Extend B2 to every role change.
- An OWNER "access changed" alert.

## 4. Design

### 4.1 Effective access
```
effective(user) = role is OWNER ? ALL
                : (rolePerms(role) ∪ userGrants) − userRevokes
```
- Permission keys are `module.action`, such as `candidates.verify_documents`. The **catalog is defined in code** so a key cannot exist without an enforcing check. The DB stores only who holds which key.
- Built-in roles are seeded with exactly today's tier membership. OWNER = all and is not editable.
- **Grant ceiling:** an actor can grant, revoke or assign only permissions they hold **or that a key they hold covers** (section 4.5). Nobody edits their own access.
- `access.manage` is not in the grantable catalog. It is held only by the OWNER and ADMIN system roles. The API rejects it in custom roles and overrides.
- Fail closed: an unknown role gives 403. A load failure for a custom role, or for any user once changes exist, gives a temporary error (section 7.4), not an allow.

**Who edits what (single rule, used in sections 4, 6 and 7):**

| Target | Who may edit |
|---|---|
| OWNER role | nobody (read-only) |
| ADMIN role's permissions | OWNER only, **except `access.manage`**, which is fixed. ADMIN cannot edit it. |
| ADMIN users (overrides, role) | OWNER only |
| Other built-in roles and custom roles | OWNER or ADMIN, within their own grant ceiling |
| Users below ADMIN | OWNER or ADMIN, never themselves |

The ADMIN role cannot be renamed or deleted.

### 4.2 Moving from role-name checks to permission checks
1. Add the catalog and `requirePermission(key)` beside `requireRole`. Nothing is removed.
2. Express every tier constant as permission keys. A **parity test generates the route × role matrix from the Express router** (not hand-written) and asserts old result equals new result for all 6 roles. This closes the gap in `test/jobHandlerRole.test.js`, whose sweep misses notifications, visa, final-status, form-submission, suffix, branding and others.
3. **Shadow mode:** the old check enforces, the new one is computed, and mismatches are logged. Run on dev, then stage, then production until there are zero mismatches.
4. Flip enforcement per route group (`PERMISSIONS_ENFORCE = off | shadow | enforce`).
5. Replace string-literal role checks (`candidateImportRollback.js:80`, `importJobGroups.js:383`, notification lists) with permission checks. Role validation becomes data-driven and still fails closed.
6. `/auth/me` adds `permissions[]`. Frontend helpers read it and fall back to the old role logic when it is absent.

### 4.3 Notifications
One resolver behind `notifyAll` (`notificationService.js:83-91`), the single change point for event and scheduled notifications. It reads `notification_type_setting` and `notification_recipient_rule`. The seed reproduces today's audiences exactly. Admin/Owner manage everything. There is no self-service opt-out, and in-app is the only channel (no dead toggles).

### 4.5 Coverage between broader and narrower keys (for granting only)
Some narrower keys are limits that exist only as separate keys because today's code has a limited form of a right (RD sees the registration view, an Analyst sees only Analyst holders, and so on). Today's holders of the broader key do **not** hold the narrower key, so without a rule the grant ceiling would stop OWNER and ADMIN from granting or assigning the narrower key at all.

**Rule:** a key **covers** the narrower keys listed below. Coverage is used **only** by the grant ceiling (and the role and override editors that call it). It is **never** used to compute effective access, so nobody's current access changes, and no role gains or loses any permission. Evaluation stays "highest key held wins" as in 4.4.

| Broader key (the one actors hold) | Covers (may be granted or assigned) |
|---|---|
| `candidates.view` | `candidates.view_registration` |
| `candidates.stage_all` | `candidates.stage_details` |
| `candidate_documents.upload` | `candidate_documents.upload_registration` |
| `candidates.see_allocated_to_all` | `candidates.see_allocated_to_staff`, `candidates.see_allocated_to_analysts` |
| `candidates.see_allocated_to_staff` | `candidates.see_allocated_to_analysts` |
| `overview.view_system` | `overview.view_full`, `overview.view_own` |
| `overview.view_full` | `overview.view_own` |

- Coverage is transitive (`see_allocated_to_all` covers `…_analysts` through `…_staff`) and one-directional. A narrower key never covers a broader one, so a holder of `view_registration` cannot grant `view`.
- Keys with no row in the table are covered only by themselves. Coverage never covers `access.manage`, which is not grantable.
- Seeded baselines are unchanged. For example, ADMIN does not hold `candidates.view_registration`. ADMIN may only grant it to others.
- Granting a covered key to a user who already holds the covering key is allowed and has no effect on that user's access, because the broader key wins.

### 4.4 Role-conditional behaviour that is not simple allow/deny
| Behaviour (today) | Source | How it is modelled | Custom roles and overrides |
|---|---|---|---|
| Candidate scope: ANALYST allocated only; others unrestricted; unknown none | `candidateAccess.js:18-32`, `overviewService.js:49-63`, `jobService.js:474-555` | Role attribute `candidate_scope` (`all` or `allocated`). Seeded from today. Applies to every "scoped" permission. | Custom role picks it (default allocated). **Overrides cannot change scope.** Unknown role = none. |
| RD gets the registration view only | `admin.js:655-667` | Split into `candidates.view` (full) and `candidates.view_registration`. Full wins if both are held. Seeded RD has only the limited one. | Grantable independently |
| RD may only update the details stage | `admin.js:772-775` | Split into `candidates.stage_details` and `candidates.stage_all` | Same |
| Overview, three views: A gets `system` (every candidate, no picker). TL gets `mine` or `full` (every allocated candidate), with a picker. AN gets `mine` only. Others 403. | `overviewService.js:49-57` | Three explicit keys: `overview.view_system` (seeded A, OWNER), `overview.view_full` (TL), `overview.view_own` (TL, AN). **No derivation rule**: each key is checked on its own, and the view served is the highest one held. | Same |
| "Allocated To" visibility, three levels: A/OWNER see the holder of any role (`null` filter). TL sees only holders who are ANALYST or TEAM_LEAD. AN sees only holders who are ANALYST. Other roles get no `allocatedTo` field. | `candidateAllocationVisibility.js:14-19` (`canSeeAllocatedTo`) | Three keys, highest held wins: `candidates.see_allocated_to_all` (A, OWNER), `candidates.see_allocated_to_staff` (TL), `candidates.see_allocated_to_analysts` (AN). Holding none = no field. This is reachable in real data: import allocates to the sheet's OFFICER of any role (`workAllocationService.js:32-34`), and a change to ADMIN keeps allocations (only RD and JH unallocate, `:492`). So for a candidate allocated to an ADMIN, A sees the holder and TL does not. | Same |
| RD document upload limit: PASSPORT, NIC, SKILL_VIDEO only. Visa type is a separate rule (A, TL). | `admin.js:823, 842`, `candidateService.js:1074`, `config/visaSubmission.js:10` | `candidate_documents.upload` (all types except visa; seeded A, TL, AN) and `candidate_documents.upload_registration` (the three registration types only; seeded RD). The full key wins if both are held. `visa.submit` stays separate and unchanged. | Grantable independently |
| List filters (allocation: A, TL; job relation: A, TL, JH; else 400) | `candidateListFilters.js:77-82` | Two filter permissions | Same |
| Officers list and allocation targets: only active ANALYST or TL | `candidateListFilters.js:273`, `workAllocationService.js:41` | Role attribute `allocation_target` (seeded for ANALYST, TL) | Custom roles default false. Only Admin/Owner can set it. |
| Role change unallocates candidates. Only a move **to** REGISTRATION_DESK or JOB_HANDLER unallocates. ADMIN and OWNER have no `allocation_target` but keep their allocations. | `workAllocationService.js:492` (`UNALLOCATING_ROLES`) | **Explicit role attribute `unallocates_on_role_change`**, not derived from `allocation_target`. Seeded true for REGISTRATION_DESK and JOB_HANDLER, false for every other built-in (including ADMIN and OWNER). In the Phase 1 baseline this is `BASELINE_UNALLOCATING_ROLES`. | Built-ins behave exactly as today. **Custom roles default to `unallocates_on_role_change = true` when `allocation_target` is false** (and false when it is true), and Admin/Owner may change it. The default is applied when the role is created and stored, never re-derived at runtime. |
| Verify documents vs verify details; visa-type documents; police-date | `candidateVerificationService.js:30-31`, `config/visaSubmission.js:10`, `admin.js:529` | Separate permissions (`verify_documents`, `verify_details`, `visa.submit`, `review.police_date`) | Same |
| Import suffix edit: A, JH, AN with a job holding their candidate | `importJobGroups.js:383` | Permission **plus** the scope check | Scoped by `candidate_scope` |
| User management hierarchy (OWNER vs ADMIN, no self-change, owner locked) | `userAccountService.js:85-101` | Stays **fixed in code** and is not permission-driven | Custom roles cannot manage users |
| Import rollback (importer or OWNER) | `candidateImportRollback.js:80` | Unchanged rule, OWNER literal kept | n/a |
| Notification audiences and role-specific reminder periods | `notificationRecipients.js`, `notificationScanService.js:459-461` | Recipient rules, plus kind `DYNAMIC` (assignee, actor-excluded) | Custom roles receive nothing by default. Admin can add rules. |
| A1/A5 require the recipient to still be ANALYST | `notificationEvents.js:87-157` | The assignee must hold `allocation_target` | Same |
| Landing page per role (`roles.ts:154`) | frontend | First page the user has access to | Custom roles work |
| Retired MANAGER | `retiredRoleService.js` | Remains refused | Not a custom role key |

## 5. Data model and migration approach
All additions are **additive**. RLS is on, and `REVOKE ALL FROM anon, authenticated`, following migration `20260924140000`.

| Table | Purpose |
|---|---|
| `access_role` | `key` (equals `user.role` text), `label`, `is_system`, `is_protected`, `candidate_scope`, `allocation_target`, `unallocates_on_role_change` (boolean, explicit, see 4.4), timestamps |
| `access_role_permission` | (role key, permission key, `granted` boolean). **Both granted and denied pairs are stored.** |
| `user_permission_override` | user id, permission key, `effect` GRANT or REVOKE, set by, set at |
| `notification_type_setting` | type code, `enabled`, `mandatory` |
| `notification_recipient_rule` | type code, kind (ROLE, USER, DYNAMIC), subject, effect (INCLUDE, EXCLUDE). **One table for role and individual control.** |
| `access_config_revision` | full JSON snapshot of roles, permissions, overrides and notification settings, written before every save |
| `access_settings_version` | single counter bumped on every change |

- **`audit_logs` is not altered.** New actions are added to `AUDIT_CATEGORIES`. The target user and role go in `previous_value`/`new_value` JSON and `reason`. (An optional `target_user_id` column is a later, separately approved change.)
- **`user.role` stays TEXT, and no existing column, row or enum is touched.**
- **Seeds:** insert only missing rows (`ON CONFLICT DO NOTHING`) and only for pairs not yet present. A pair an admin set to `granted = false` stays false when a seed re-runs. New catalog keys added later are seeded only for themselves. A seed never updates or deletes.
- Prisma Migrate with `migrate deploy` only, never `migrate dev` or `db push` (`Deployment/03-SUPABASE-SETUP.md:60-78`). Idempotent SQL. Migrations must also run on PGlite (`test/helpers/pgliteDatabase.js`).

### Shared dev/stage database
- `dev` has 4 migrations that `stage` lacks (`20261123120000_audit_log_export_indexes`, `20261124120000_notifications`, `20261124140000_visa_submission_extractions`, `20261127120000_notification_entity_ids`). Additive-only is safe. **[ASSUMPTION]** `migrate deploy` from stage tolerates DB-only migrations. Verify on a local disposable DB before Phase 2.
- **Stage code rejects unknown role strings (403 `ROLE_NOT_SUPPORTED`).** A custom role assigned on a shared DB would lock that user out of the stage app. So custom roles, overrides and role edits stay **disabled by a write flag on the shared DB** until stage runs the same code. Until then the tables contain only the seeded system roles.
- No column is ever renamed or removed (expand, then contract).

## 6. UI proposal (Settings tab "Access & Notifications")
One `SETTINGS_TABS` entry plus a `<Route>` (`navigation.ts:47-53`, `SettingsPage.tsx`). It is visible to Admin and Owner and enforced in the backend. Reuse `ConfirmDialog`, `States`, `StatusBadge`/`ToneBadge`, `Form`, `ui.ts`, `Pager`, `AdvancedFilters`, `useRememberedSearchParams`, `useAdminResource` and the `AdminRolesPage` table pattern. **No new dependency.**
- Three sub-views: **Roles**, **User Access**, **Notifications**.
- **Roles:** list with a system badge and user counts. Create, rename and delete (a reassignment dialog if users remain). The OWNER role is read-only for everyone. The ADMIN role is read-only except for OWNER, who may change its permissions but not `access.manage`. Selecting a role opens a permission matrix, grouped by module, collapsible, with search, filters (granted, not granted, changed) and per-group select all. Permissions the actor does not hold are disabled. Role attributes (`candidate_scope`, `allocation_target`) are shown separately.
- **User Access:** searchable, filterable user list. The user detail shows each permission with a source badge: **Role**, **Granted (override)** or **Revoked (override)**. "Reset to role defaults" is per user. The actor's own row is read-only.
- **Notifications:** grouped by module. Each row shows recipients as role chips and user chips and an in-app on/off switch. Mandatory types show a lock and cannot be turned off or have baseline recipients removed.
- **Review before saving:** edits are staged locally. A sticky bar opens a diff dialog (old → new, by module, with warnings such as "affects N users"). One atomic save with `expectedVersion` to prevent two admins overwriting each other.
- **No "Revert this change" button in v1** (see 7.3).

## 7. Safety design

### 7.1 Rules
| Rule | Mechanism |
|---|---|
| Only Admin/Owner manage | `access.manage`, held only by the OWNER and ADMIN system roles and not grantable, enforced in the backend |
| Only OWNER edits ADMIN users or the ADMIN role | Checked server-side, per the table in 4.1. ADMIN may edit users and roles below ADMIN. OWNER may edit the ADMIN role's permissions except `access.manage`. The OWNER role is never editable. |
| Nobody edits own access | Rejected server-side for overrides, role assignment and role edits that affect the actor's own role |
| No escalation | `granted ⊆ effective(actor)` on every write |
| At least one ACTIVE OWNER | Same transaction as the change, `FOR UPDATE` on OWNER rows, in the new tab and in the provisioning scripts. Rejected if it would leave zero ACTIVE OWNERs. |
| Protected roles | OWNER and ADMIN cannot be deleted or renamed and cannot lose `access.manage`. OWNER is fully read-only. ADMIN's other permissions are editable by OWNER only. Other built-ins keep today's access, are editable later by Admin/Owner, and cannot be deleted. |
| Audit | Each save writes `audit_logs` rows in the same transaction (who, what, old, new, when) |
| Deleting a role with users | Blocked until reassignment. A dialog requires a target role the actor may assign. Reassign and delete are one transaction, audited, and unallocation applies when the new role has `unallocates_on_role_change = true`. |

### 7.2 When changes take effect
Backend: on the **next request**. The permission load is one indexed query, with an optional short cache keyed on `access_settings_version` that is invalidated on save. Frontend: refresh `/auth/me` on window focus and on any 403, so menus follow without logout. The 403 `ACCOUNT_NOT_ACTIVE` sign-out gap is tracked in section 10 (separate ticket).

### 7.3 Rollback
Reverting to legacy checks after an Admin has removed or added access would silently restore removed access and lock out custom-role users, so that is **not** a rollback path once any change is saved.
- **Stage A, before anything is changed in the tab:** the seeded state equals legacy, so `PERMISSIONS_ENFORCE=shadow/off` (legacy) is safe and instant.
- **Stage B, after any admin change:** the flag **cannot** be set back to legacy (a guard refuses it if `access_settings_version` is above baseline). Rollback is **restore a previous configuration snapshot**: `access_config_revision` holds a full JSON snapshot before every save. A break-glass script (modelled on `scripts/createUser.js`) restores a chosen revision or the seeded baseline, **itself audited**, and bumps the version so caches reload. **v1 has no UI button.** A restore UI can come later.
- **Code rollback (a previous deploy):** the schema is additive and old code ignores the new tables. Before any change is saved this is harmless. After changes exist, a code rollback would drop them, so a deploy rollback is allowed only after a restore to baseline (or after the loss is accepted). The runbook states this.
- The code baseline (7.4) covers a missing or partly seeded table **only in baseline state**. After any change, load failures give a temporary 503 and never a fallback to code.

### 7.4 Lockout prevention and fallback rules
The system has two states, decided by `access_settings_version`:
- **Baseline state** (version = seed baseline, no admin change ever saved). The DB must equal today's behaviour, so the code baseline is a safe stand-in.
- **Changed state** (any admin change exists). The DB is the only source of truth. The code baseline is **never** used to grant access, because it could restore access an admin removed.
- **Undetermined state = changed state.** Baseline state is assumed only when `access_settings_version` was **positively read and equals the seed baseline**. If the version cannot be read for any reason (DB error or timeout, missing or empty row, unparseable value, table missing, a fresh process after a restart or redeploy that has not yet read it), the system treats it as **changed state**. The state is never cached as "baseline" from a previous process or an earlier read. Each process determines it by a successful read, and a failed read leaves it undetermined. In this case the code baseline is **never** used, per the changed-state rules below (503 `ACCESS_UNAVAILABLE` on load failure, deny only the missing pair, OWNER implicit). Once a later read succeeds, the state is set from that read.

**Fallback per (role, permission) pair, not per role:**

| Situation | Baseline state | Changed state |
|---|---|---|
| Pair present | use the row | use the row |
| Pair missing (partial or no seed) | use the code baseline for **that pair** | treat as "not seeded yet": **insert-only re-seed of that pair from the baseline** (a pair an admin deliberately set to false is a row and is never touched), then re-read once. If it is still missing: deny that one permission and log it. Never grant from code. |
| OWNER | all, implicit, independent of DB rows | same |
| Unknown role, or a custom role with no rows | 403 | 403 |

**Load failure (DB error or timeout while reading permissions):**
- Baseline state (**only if positively determined**, see above): fall back to the code baseline (identical to the DB by definition).
- Changed or undetermined state: **no fallback to code.** The request gets a temporary **503 `ACCESS_UNAVAILABLE` with `Retry-After`**. The frontend shows a retry message and does **not** sign the user out. A short-lived in-memory copy of the **last successfully loaded** permissions for that user may serve for a bounded time (for example 60 seconds). Failed loads are never cached. Every occurrence is logged and alerts the OWNER through the existing F2 system alert. OWNER requests do not depend on DB rows and are not affected.

**Enforcement preflight (read-only):**
- (a) **At least one ACTIVE OWNER exists.** Always checked.
- (b) **Seed-vs-code checksum matches. Checked only in baseline state.** Once the first admin change is saved, this check is skipped permanently, so a restart or redeploy after legitimate edits never fails the preflight or disables enforcement. In changed state a different integrity check applies: the schema tables exist and the latest `access_config_revision` is readable.
- If (a) fails, enforcement stays in `shadow`, never `off`, and the OWNER is alerted.

**OWNER check before rollout:** today nothing guarantees an OWNER. A read-only count runs before Phase 4, **only after approval to connect to the target database. If no ACTIVE OWNER exists, work stops and is reported. No role is reassigned.**

**Break-glass script:** restores an ACTIVE OWNER's access and the baseline or a chosen revision without touching other users.

## 8. Testing

### 8.1 With a shared dev/stage database
- **All override, custom-role, scope, delete-reassign and last-OWNER tests run on isolated PGlite** (the existing pattern with `test/helpers/pgliteDatabase.js` and `test/helpers/fakeSupabaseAuth.js`). Nothing creates custom roles or overrides in the shared DB.
- **Backward compatibility:** apply the new migrations to PGlite, then run the **current `dev` and `stage` test suites unchanged** against them. They must stay green. This proves old code is safe against the new schema.
- **Cross-branch:** a test seeds a custom role and runs a stage-style check to confirm and document the exact "custom roles disabled on shared DB" behaviour.
- **On the shared DB itself:** only read-only parity and shadow checks, and the seed baseline checksum. Migration rehearsal and integration runs use a **local disposable database only** (section 11a).
- The write flag `ACCESS_MGMT_WRITES_ENABLED` stays off on every shared environment until stage runs the same code.

### 8.2 Test types
Generated route × role parity, per-permission allow/deny, **baseline-versus-code parity for the multi-level rules for every role** (Allocated To: all, staff, analysts and none; Overview: system, full, own and 403; RD document upload types; RD registration view and details-stage limit; visa types; documents versus details verification; import suffix), **grant-ceiling coverage tests** (OWNER and ADMIN can grant and assign each narrower key in 4.5, including transitive `see_allocated_to_all` → `…_analysts` and `overview.view_system` → `overview.view_own`; a holder of a narrower key cannot grant the broader one; coverage is not used in evaluation, so ADMIN still has no `candidates.view_registration` in its effective set and no role's effective permissions change; `access.manage` is never covered or grantable; a custom role granted only a narrower key behaves as the narrower rule; granting a covered key to a holder of the covering key has no effect), scope tests per role and attribute, escalation attempts, self-edit, ADMIN-edits-ADMIN, last-OWNER (concurrent), seed re-run does not overwrite, partial seed handled per pair, load failure in changed state returns 503 and not an allow, **undetermined state is treated as changed state** (with an admin-removed permission in the DB, simulate each of: `access_settings_version` read throws or times out, row missing or empty, unparseable value, table missing, and a fresh process after restart where the first read fails. In every case the removed permission is never granted from the code baseline, the request gets 503 `ACCESS_UNAVAILABLE` or a deny, OWNER still works, and a later successful read restores normal behaviour. A cached "baseline" from an earlier process or read is never reused), preflight (checksum only in baseline state), notification recipient parity per event against today, mandatory locks, frontend vitest suites (`roleNavigation`, `ownerRole`, `teamLead`, `settings`, new ones), and a11y plus large-list performance for the matrix.

## 9. Phased plan
Every phase is additive and can be released while users work. "User impact" means impact for live users.

| # | Phase | User impact | Tests | Risk |
|---|---|---|---|---|
| 0 | Read-only OWNER count (**ask before connecting to production**); migration rehearsal on a **local disposable DB** only | none | none | low |
| 1 | Permission catalog, tier-to-permission map, baseline in code, generated parity matrix | none (no behaviour change) | parity test, old equals new | low |
| 2 | Additive migration, then idempotent seed. `audit_logs` is untouched. | none expected. **STOP-AND-ASK before the shared-DB migration**, to confirm timing. | migration on PGlite, old suites on the new schema, seed re-run | medium |
| 3 | Resolver, **shadow mode**, `/auth/me` adds `permissions[]` | none (old checks still enforce) | mismatch logging, resolver unit tests | low |
| 4 | **Enforce `requirePermission`** per route group behind the flag, with the preflight. Remove role-name literals. | none **if parity holds**. **STOP-AND-ASK** before enabling each group. | full parity, existing RBAC suites (`adminRbacAuth`, `ownerRole`, `teamLeadRole`, `jobHandlerRole`, `roleScopeRegression`) | **HIGHEST** |
| 5 | Frontend reads `permissions[]` with fallback. Refresh on focus or 403. | none | vitest suites | medium |
| 6 | Management API: overrides, per-user reset, grant ceiling, last-OWNER guard, audit, version, snapshots, break-glass script. Writes flag off on shared. | none (no UI yet, flag off) | escalation, concurrency, audit, snapshot-restore | high |
| 7 | UI: User Access and Roles tabs with review-before-save | none until used | component tests, a11y, performance | medium |
| 8 | Custom roles: create, rename, delete with reassignment. **Only after stage runs the same code**; then the shared-DB write flag may be turned on | none for existing users | delete-with-users, protected roles, cross-branch | high |
| 9 | Notification engine, seeded rules equal today | none (recipient parity proven first) | recipient parity per event, mandatory locks, dedupe | medium |
| 10 | Notifications tab UI, runbook and docs | none | component tests, stage E2E | low |

**Riskiest: Phase 4.** It changes the real access decision on every route. It is mitigated by the parity matrix (1), shadow mode (3), the preflight (7.4), per-group enablement, and a safe rollback (7.3). **Phase 8** is second because of the shared-DB role-string incompatibility.

## 10. Existing inconsistencies (separate tickets; the seed reproduces them exactly)
1. RD Need Attention: comments say read access, the code gives none (`admin.js:1065`, `requireRole.js:20-21`).
2. TL cannot edit the import suffix although TL is a job manager (`importJobGroups.js:383`).
3. "Assign to Job" from the candidate page is ADMIN-only in the UI, but the API allows TL and JH (`roles.ts:139`, `admin.js:1344`). The button stays hidden for custom roles.
4. Daily Report role dropdown excludes JH, but the backend accepts every role (`DailyReportPage.tsx:26`, `dailyReportService.js:66-68`).
5. `UPDATE_FORM_BRANDING` is missing from `AUDIT_CATEGORIES`.
6. A deactivated user gets 403 and the UI does not sign them out (`useAdminResource.ts:34`).
7. Password-age reminders read `auth.users.updated_at`, which may change on non-password updates (`notificationScanService.js:113-119`).
8. The schema comment omits TEAM_LEAD (`schema.prisma:21`). `Deployment/10-ADMIN-AND-OPTIONAL-COMPONENTS.md:129` is stale about notifications.
9. The hand-written route sweep in tests misses newer routes. No tracked E2E RBAC tests (`e2e/` is gitignored).
10. Sheet-sync destination switch and "Sync now" are not in `audit_logs`.
11. No guarantee an ACTIVE OWNER exists today. `Docs/ROLES_AND_PERMISSIONS.md` and `Docs/OWNER_ROLE.md` are cited in code but are gitignored and not present locally, so they are **unverified**.

## 11. Decisions recorded and what is still open
### 11a. Decided
1. **OWNER count:** a read-only count of ACTIVE OWNERs will be run. Approval is requested before connecting to production. If there is no ACTIVE OWNER, work stops and is reported. No role is changed.
2. **Test database (changed in rev. 7):** for Phase 2 the user decided to use **the database in the existing `.env`, which is a testing database**. This **replaces the local rehearsal step** for Phase 2. It is used only after the preparation step is reviewed and approved: the migration and seed are first proven on PGlite, a backup is taken outside the repository, and nothing is applied to the `.env` database until the user approves. If its host or name looks like production, or cannot be told apart from production, work stops. Whether stage uses the same database is checked and reported before approval. Migration and seed on the `.env` database are additive only, with no custom roles or user overrides created. The original rule below still applies to everything else: **a local disposable database** is used for migration rehearsal and integration runs. The shared and production databases are never used for rehearsal. If no local database is available, what is needed will be listed (for example a local PostgreSQL install or a Docker container; `docker-compose.yml` exists in the repo, but whether it provides a database has not been checked).
3. **Approvals:** approval is requested before the shared-DB migration and before each enforcement step (each route group).
4. **Rollback in v1:** the snapshot table with a break-glass restore script is accepted. There is no restore UI.
5. **Optional alerts (3b):** stay out of all phases.
6. **Docs files:** `Docs/ROLES_AND_PERMISSIONS.md` and `Docs/OWNER_ROLE.md` are not present in the local checkout (searched the repo, read-only). They are marked **unverified**, so no comparison with the code is possible. If they are placed locally, they will be compared with the code and differences reported.

### 11e. Rev. 8: Phase 2 record (database use, identity result, accepted design choices)
- **Database used:** the database in the existing `.env`, a testing database (decision in 11a item 2). Phase 2 files are committed as `d7cd2ce` before anything is applied, and the applied migration file (`20261201120000_access_management_tables`) must not change afterwards.
- **Identity check (project ref only, no value printed):** `.env` vs prod = **DIFFERENT**. `.env` vs preview = **UNKNOWN** (it could not be determined). Work continued because `.env` vs prod was clearly DIFFERENT. **Whether stage shares this database is still undetermined**: the repository does not record it (`Deployment/10-ADMIN-AND-OPTIONAL-COMPONENTS.md:83`). If stage shares it, stage code will see a migration it does not have, which is already true today for `20261124140000_visa_submission_extractions`.
- **Key count correction:** the catalog has **58 keys, not 66** (56 grantable, 2 not grantable: `access.manage` and `users.manage`). An earlier summary of Phase 1 said 66 in error. The seed inserts 6 roles and 348 role-permission pairs (6 × 58).
- **Design choices accepted for Phase 2:**
  1. No foreign key from `user_permission_override` to `user`, so the migration takes no lock on and adds no constraint to any existing table. The cost is possible orphan override rows if a user is ever hard-deleted, so the Phase 6 API must clean them.
  2. The baseline `access_settings_version` is **0**.
  3. `candidate_scope` defaults to `'allocated'`. `unallocates_on_role_change` has no default and must always be set explicitly.
  4. The notification tables are created but **not seeded**. Notification seeding stays in Phase 9.
  5. Role labels match the admin UI (`ROLE_LABELS`).
  6. Recipient rules are unique per (type, kind, subject).
  7. `updated_at` updates automatically only through the Prisma client, so any raw SQL that writes these tables must set it itself.
- **New files:** `prisma/migrations/20261201120000_access_management_tables/migration.sql`, seven models appended to `prisma/schema.prisma`, `scripts/seedAccessBaseline.js` (dry run by default, `--apply` to write, insert-only, never run by migrate, build or deploy), `src/access/accessBaselineSeed.js`, `test/accessMigrationSeed.test.js`.
- **Backup (read-only, taken before anything was applied):** `C:\Users\Shamal Sathsara\Backups\emlynk-db\2026-12-01T05-29-53-621Z\db.dump`, outside the repository. `pg_dump` 18.6 custom format (`--no-owner --no-privileges`) against PostgreSQL 17.6 in a read-only session. Size 4,367,606 bytes, `pg_restore --list` exit 0 with 767 entries (76 tables, 79 table-data entries, 168 indexes, 84 foreign keys, 65 row-security entries), SHA-256 `3d2bfb25f19cde7172d8963628ec9ed060dd907c6cde1beb310e5da1707b192d`. It contains personal data and is never staged or committed.
- **Two database-only migrations (accepted unexpected result):** `prisma migrate status` reports two migrations applied in the `.env` database that do not exist on this branch or on `dev`. Both are additive and do not touch the new tables. They are **not merged, copied, resolved or deleted** by this work, and `migrate resolve`, `migrate dev`, `db push` and `migrate reset` are not used.
  | Migration | Source branch (commit) | What it does |
  |---|---|---|
  | `20261031120000_candidate_list_ordering_index` | `version/load-testing` (d830c40) | creates index `candidate_created_date_passport_id_idx` on `candidate(created_date DESC, passport_id)` |
  | `20261105120000_candidate_unique_id_sequence` | `hotfix/loadtest-production-fixes` (bc9a4a8) | creates sequence `candidate_unique_id_seq`, sets its value from the current candidate IDs, revokes anon and authenticated |
  This suggests the `.env` database has been used for load testing. **Lesson recorded:** `prisma migrate status` printing "up to date" does not rule out database-only migrations. They appear once a migration is pending. Whether those two migrations should reach `dev` is a separate decision for the owners of those branches.
- **Stage sharing is undetermined.** `.env` vs prod = DIFFERENT. `.env` vs preview = UNKNOWN. The repository does not record whether stage uses this database.
- **How it was applied:** the specialist's attempt to run `prisma migrate deploy` was denied by the permission system before it ran, and no workaround was tried. **The user then ran `prisma migrate deploy` and the seed (`--apply`) manually.** The specialist verified the result with read-only checks only (`migrate status`, the seed dry run inside a READ ONLY transaction, and READ ONLY snapshot queries). Before the user's deploy, the database had 39 public tables, `_prisma_migrations` had 67 rows, and there were 2 ACTIVE OWNERs.
- **Result of applying to the `.env` database (all checks passed, nothing unexpected):**
  | Check | Expected | Actual |
  |---|---|---|
  | HEAD, migration SHA-256, git status | `d7cd2ce`, `9ae7293c…d2c50`, only the untracked report | identical |
  | `prisma migrate status` | our migration applied, nothing pending or failed | 64 migrations found, "Database schema is up to date!" (exit 0). The two database-only migrations were not listed this time, because Prisma lists them only while something is pending. Both rows are still present and unchanged. |
  | Seed dry run, six roles | `toInsert=0`, `differentFromBaseline=0` | 0 and 0 for all six. Roles in the database but not in the baseline: 0. Settings version 0. |
  | New tables | 7 | 7 (public tables 39 → 46, none removed) |
  | Row-level security | on for all 7 | on for all 7 |
  | anon / authenticated | no access | 0 of 98 table privilege checks and 0 of 6 sequence checks granted |
  | Empty tables | 0 rows each | `user_permission_override`, `notification_type_setting`, `notification_recipient_rule`, `access_config_revision` all 0 |
  | `access_role` / `access_role_permission` | 6 / 348 | 6 / 348 |
  | Granted / denied per role | ADMIN 51/7, ANALYST 21/37, JOB_HANDLER 13/45, OWNER 58/0, REGISTRATION_DESK 7/51, TEAM_LEAD 32/26 | identical |
  | Role flags | per baseline | `is_system` true for all six. `is_protected` only OWNER and ADMIN. `unallocates_on_role_change` only JOB_HANDLER and REGISTRATION_DESK. `allocation_target` only ANALYST and TEAM_LEAD. `candidate_scope` is `allocated` for ANALYST only, `all` for the other five. |
  | `access_settings_version` | one row, id 1, version 0 | `(1, 0)` |
  | ACTIVE OWNER count | 2 (before) | 2 |
  - **Existing data before vs after:** the only row-count difference in any existing table is `_prisma_migrations`, 67 → 68 (the new migration row). The other 38 existing tables are identical, including `audit_logs` 17,082, `candidate` 833, `notification` 111 and the `sheet_sync_*` tables. `user` rows by role and status are identical (ADMIN 2, ANALYST 6, JOB_HANDLER 1, OWNER 2, REGISTRATION_DESK 1, TEAM_LEAD 1, all ACTIVE). All 67 earlier `_prisma_migrations` rows are identical in name, checksum, `finished_at`, `rolled_back_at` and `applied_steps_count`, including the two database-only migrations and the two old rolled-back history rows.
  - **The one new migration row:** `20261201120000_access_management_tables`, finished 2026-12-01T05:44:22.028Z, not rolled back, one applied step.
  - **Not done in Phase 2:** no custom roles or user overrides were created, nothing in the running app uses the new tables, and the notification tables are empty (seeded in Phase 9). Phase 3 has not started.

### 11g. Rev. 11: Phase 4 plan decisions, constraints and blockers
The Phase 4 plan (enforcing permissions per route group) was written by the project analyst against `4aa7f5d`. Decisions D1 to D14 were **accepted as recommended**, with two constraints.

**Decisions accepted.**
| # | Decision |
|---|---|
| D1 | Global `PERMISSIONS_ENFORCE=off\|shadow\|enforce` plus `PERMISSIONS_ENFORCE_GROUPS` (comma list), read once at startup. A redeploy or new revision changes it. Unlisted groups stay in shadow. An empty or invalid list behaves as shadow with a warning. Unknown ids are ignored with a warning. There is no `all` token. |
| D2 | **Stack** the permission gate beside `requireRole` (a request must pass both). `requireRole` is removed only in Phase 8. Value rules use "narrowest of both" (4e), before Phase 6, so REVOKE overrides narrow. |
| D3 | Keep 7.4: 503 `ACCESS_UNAVAILABLE` plus a 60 second last-good copy when the state is undetermined. |
| D4 | Production without the migration: the preflight keeps shadow, no bulk 503. Never set `enforce` before migration and seed. |
| D5 | Alerts go to the OWNER through the existing F2 (once per business day). The first app write is approved and limited to F2 `notification` rows. The in-app re-seed stays unwired until Phase 6. |
| D6 | At least 7 days of shadow on production first, then 3 business days per group (5 for G4 notifications and G14 candidates_core). Low-traffic groups may be batched. |
| D7 | A settings version above 0 seen in Phase 4 is a preflight failure (shadow plus alert), because no legitimate writer exists. **Valid only until Phase 6 (see constraint B).** |
| D8 | Group order G1 to G14: reports, audit_logs, master_data, notifications, jobs, settings, users, review, candidate_work, work_allocation, overview, visa, candidate_documents, candidates_core. |
| D9 | The frontend does not require `/auth/me` `permissions` (Phase 5 keeps a fallback). `/auth/me` is never enforced and never returns 503. |
| D10 | Read the version fresh on every request; cache only role pairs keyed by (role, version), TTL 60 seconds or less (4f). The state itself is never cached, so 7.4 holds. |
| D11 | Fix the stale `schema.prisma` access-model comment (comment only, in 4a). |
| D12 | The flaky candidate-form branding test is a separate ticket and must not mask Phase 4 CI. |
| D13 | Determine whether stage shares the `.env` database before enabling anything on stage. |
| D14 | Confirm which entry file serves production (`src/app.js` or `src/httpHandler.js`) and make the preflight work for both. |

**Constraint A: stacked grants have no effect until `requireRole` is removed.**
- Because Phase 4 stacks the gate beside `requireRole`, a permission or user override that **grants** something the role's tier does not allow has **no effect** until `requireRole` is removed (Phase 8). Only REVOKEs take effect before then.
- Recorded as a known limitation, and **not decided now**.
- **Before Phase 7** (the UI that lets Admins edit permissions) a proposal must be written and approved. The two options to compare: (1) move the removal of `requireRole` earlier, safely, per route group after parity and soak; or (2) block ineffective grants in the API and show them in the UI as "no effect yet", so an Admin is never told a grant works when it does not.

**Constraint B (Phase 6 blocker): D7 and "preflight failure keeps shadow" are valid only while no access change can exist.**
- Phase 6 introduces the first writer. **Before Phase 6 enables writes**, D7 must be replaced. A saved change would otherwise fail the preflight, and the system would fall back to shadow, which **restores access an Admin had removed**.
- Required before the Phase 6 write flag is turned on: (a) changed state is a valid, healthy state with its own integrity check (tables exist, the latest `access_config_revision` readable); (b) a failed preflight in changed state must never relax enforcement to legacy or shadow; it holds the last good enforcement and raises an alert; (c) the guard that refuses to flip the flag back to legacy after a saved change; (d) snapshot restore and the break-glass script, tested.
- Recorded as a **Phase 6 blocker**.

**Phase 6 blockers (full list).** Each item below is acceptable **only while no access change can exist**. Each must be replaced or removed **before Phase 6 enables writes**, because each one ignores REVOKEs:
1. **D7 and "preflight failure keeps shadow"** (constraint B above): a saved change fails the preflight and falls back to shadow, which restores removed access.
2. **A fault in the gate passes the request through** to the existing checks (it is counted). The pass-through uses the legacy tier only, so a REVOKE is ignored for that request. Before writes exist this is safe, because the gate can only take access away and the seed equals the legacy tiers. Once changes exist it must fail closed for non-OWNER users on enforced groups (a temporary 503, never a pass-through). **Blocker.**
3. **The cold-start window**: on each cold start, until the first preflight completes (milliseconds), enforced groups behave as shadow, so REVOKEs are not applied in that window. It never grants access beyond the legacy tiers. Before Phase 6 enables writes, the first enforced request must wait for the preflight (or enforced groups must start closed until it passes). **Blocker.**
4. **Guard against flipping back to legacy** after the first saved change, **snapshot restore** and the **break-glass script**, tested (constraint B items c and d).
5. **Every writer of role permissions must bump `access_settings_version`** (Phase 6 saves, the seed when it inserts missing pairs, the in-app re-seed, the break-glass script and snapshot restore). Since 4f the resolver caches role pairs keyed by (role, version) for up to 60 seconds, so a role-permission change without a version bump is **served stale for up to 60 seconds**. The version bump and the permission rows must be written in the same transaction. A test must prove that a write without a bump is rejected by the writer's own code path, and that a bump invalidates the cache on the next request. **Blocker.** (The seed script today inserts pairs on a database at version 0 and does not bump the version, which is correct only because it inserts pairs the baseline already assumes; it must not be used to change existing pairs.)

**4a scope (this record is updated when 4a finishes).** Flag and group parsing, the route-group registry (all 129 routes in 14 groups), the stacked gate placed after `requireAdmin`, 503 `ACCESS_UNAVAILABLE`, the preflight, the F2 alert, the internal `denySource`, the stats log, the startup mode log line and the schema comment. The default stays off, and `enforce` is not enabled in `.env` or any environment. Frontend 503 handling is 4b and the single-round-trip cache is 4f.

### 11i. Phase 4b record (frontend 503 handling), commit `84b113d`
**Scope.** The admin app handles `503 {"code":"ACCESS_UNAVAILABLE"}` with `Retry-After`. Backend and `candidate-form/` are not touched. No existing test was changed.
- **Reads** (`useAdminResource`): the state shows `Access check temporarily unavailable, retrying…`. The read retries automatically after `Retry-After` (integer seconds or an HTTP date, clamped to 1 to 30 seconds, default 5), at most 3 retries (4 requests in total), and is aborted on unmount, a new key, a reload or a sync. After the retries it shows `Access check temporarily unavailable. Please try again in a moment.` with the existing "Try again" button, which starts the count again.
- **Writes** show the same calm text through one shared helper (`errorMessageFor` in `admin/src/api/client.ts`, used by `apiRequest`, `apiGetForFile`, `apiPostForFile` and `apiRequestBlob`). **No mutation is ever retried automatically.** Write errors keep the existing red `DialogError` box.
- **No sign-out and no redirect** on this 503 anywhere. Only 401 signs out. 403 and every other status keep their old messages. In `AuthProvider` the start-up profile load retries after `Retry-After` (up to 3 times) and never calls the Supabase sign-out for this 503. `refreshUser` keeps the current session. `signIn` undoes the half-finished sign-in as it does for an unusable account.
- **`NotificationBell`**: the 30 second poll skips a 503 quietly and keeps the last count. The panel list shows the calm message.
- **Shared component**: `ErrorState` shows the access texts neutrally (`role="status"`, a spinner while retrying, a clock afterwards) and hides the button while the automatic retry runs.
- **Tests**: 10 new tests in `admin/src/test/accessUnavailable.test.tsx` (Retry-After parsing; read retry then data; retries exhausted after exactly 4 requests; 401 still signs out; 403 unchanged; a write shows the message with exactly 1 request and no sign-out; start-up `/auth/me` 503 retried; bell poll quiet). 148 of 148 across the 10 affected admin test files, and `tsc --noEmit` exits 0.
- **Accepted as built:** (1) if the start-up `/auth/me` 503 outlasts 3 retries the app ends on the login page with the calm message, the same as today's unreachable-backend case (the Supabase session is kept); the backend never sends this 503 for `/auth/me`. (2) The six pages below keep their own loading code. (3) "3 attempts" means 3 retries after the first request. (4) Write errors stay in the red box.

**Known issue (for the final testing and bug-fix stage).** Six pages load data with their own code instead of `useAdminResource`. On this 503 they show the calm message, never sign out and keep their existing manual retry, but they **do not retry automatically**: `AuditLogsPage`, `ClientDetailsPage`, `ReviewDetailPage`, `VisaSubmissionPage`, `AdminRolesPage.loadAdmins` and `JobDetailsPage`. To be reviewed in the final stage (either add the automatic retry per page or move them onto `useAdminResource`).

### 11j. Phase 4d record (stacked in-handler rules)
**Commits.** The code was pushed inside `09253ea` (message "Updatd md file", which also carried the 4e code and this file; history was not rewritten). The follow-up is `3a7a420`.
**Scope.** `bindPermissionRules` (`src/access/permissionEnforcement.js`) binds deny-only checks to the permissions the gate already resolved and leaves them on `res.locals.permissionRules`, only for a route of an ENFORCED group that passed the gate. Each handler runs its own legacy check first, then refuses only if the permission side refuses, and answers the legacy check's own error (`res.locals.denySource = "handler"`, never sent). Call sites in `src/routes/admin.js`: police date (`reviewAction`), stage update, verification kind, document upload-target and finalize, and document removal (`permissionRemoval`, `src/services/candidateService.js`, VISA_SUBMISSION checked after the stored-type role check). No extra query; the default stays off and `requireRole` is untouched.
**Tests.** `test/permissionHandlerRules.test.js`: baseline-seed responses byte-identical across off and the enforced groups (138 requests per run), one revoked-pair test per rule, gate-tier refusals, no extra queries. `3a7a420` adds the `replace-verified` police-date action (the only other `policeDateAdminOnly` action) and a test that keep-pending, keep-as-version, retry and remove ignore a sent date. 11 of 11 pass. `3a7a420` also refreshed the stale header comment in `permissionRules.js`.

### 11k. Phase 4e record (narrowest-of-both value rules)
**Commits.** Code in `09253ea`; tests and one fix in `7b763af`.
**Scope.** `narrowingRules` (same module): the candidate page's registration view and flags (`servesRegistrationView`, `narrowPageFlags`), "Allocated To" (`narrowAllocatedTo`), the overview view and picker (`narrowOverview`), the list filters and their choices (`narrowFilterAccess`, `narrowFilterOptions`). Each takes the legacy value and returns it or something narrower; never wider, so a GRANT has no effect before Phase 8 (11g constraint) and only REVOKEs take effect. Applied only in enforced groups.
**Bug fixed in `7b763af`.** A user served the registration view because of the permission side still received `allocatedTo` (legacy registration view never carries it). `candidateView` now skips `allocatedTo` when the permission side picks the registration view.
**Tests.** `test/permissionNarrowing.test.js` (13): parity with the baseline seed over 132 read requests per configuration (off, three single groups, all three), and revoked or swapped pairs for `overview.view_full`, `overview.view_system`, `see_allocated_to_*`, `candidates.view` to `view_registration`, `filter_allocation`, `filter_job_relations`, `visa.submit`, plus a "never wider" test.
**Accepted as built.** (1) `servesRegistrationView` is true when the user has no view key at all. On GET `/candidates/:id` the gate refuses first; on the mutation routes that return the candidate page the response is the registration view (narrower). (2) The registration view has no `permissions`; the admin page falls back to role checks (`StagePanels.tsx`, optional field), and the server refuses every action itself. (3) Work Allocation list names and the filter-options `officers` list stay at route tier (not limited by the `see_allocated_to_*` level).

### 11l. Phase 4f record (one round trip and role-pair cache), commit `f4fd0d0`
An enforced request makes 1 query on a role-cache hit and 2 on a miss (was 3). The settings version is read fresh on every request and the state is never cached (7.4 holds); role pairs are cached by (role, version) for at most 60 seconds (D10). Tests that waited on real time now await pending work.

### 11n. Phase 5 record (frontend reads permissions)
**Scope (admin app only; no backend change, `requireRole` untouched, no database use).** `GET /auth/me` already answers `permissions`; the admin app now keeps them on the user (`api/auth.ts`, `AppUser.permissions?`). `auth/roles.ts` `hasRole(user, roles, keys?)` is true only when the role list admits the user AND, when `permissions` is present, the user holds at least one of the keys (`hasAnyPermission`). **When `permissions` is absent (the server could not determine them) the role lists decide alone, exactly as before.** Stacked like the backend gate (D2): a permission can only narrow, so a GRANT beyond the role opens nothing until Phase 8.
**Where it applies.** Every role predicate in `roles.ts` (buttons and page checks that already call them), the sidebar and breadcrumb links (`NAV_ITEMS[].permissions`), the route guards in `App.tsx` (`AllowRoles permissions`), and the Settings tabs and entry (`SETTINGS_TABS[].permissions`, `SETTINGS_ENTRY_KEYS`). Key choices: documents.view, review.view, legacy_clients.view, reports.daily, reports.daily_roles, candidates.list/view/register/stage_all/verify_documents/verify_details/final_status, need_attention.view/complete/delete, jobs.view/manage/edit_import_suffix/group_form_share, agents.manage, clients.manage, visa.submit (actions) and visa.extract (the Visa Submission page), work_allocation.manage, audit_logs.view, users.manage, sheet_sync.manage, job_types.manage, form_branding.manage, candidate_import.manage, review.act, review.police_date, form_submission.review, overview.* (any of the three).
**Left as role logic only (no permission key exists for them):** `isAdmin` and the user-management hierarchy (fixed in code), `canFilterOwnAllocations` (Team Lead attribute), `canAssignJobFromCandidatePage` (ADMIN workflow), the Registration Desk's own "Add Candidate" entry list, and the Overview "view" picker (the server narrows it). The candidate page's own `permissions` flags (4e) are unchanged.
**Tests.** `admin/src/test/permissionsFrontend.test.ts` (15): for each of the six roles, baseline permissions give exactly what the role logic gives for every predicate, nav entry and Settings tab; the fallback without `permissions`; a revoked key hides only what it covers; a permission never opens what the role does not allow; OWNER keeps every ADMIN entry; `/auth/me` parsing. With the related files (roleNavigation, ownerRole, teamLead, jobHandler, settingsTabs, breadcrumbs, auth, accessUnavailable): 9 files, 127 of 127 pass; `tsc --noEmit` exits 0. The full admin suite was not rerun (pending with Phase 4).
**Environment finding.** In this Windows setup, running the admin vitest through Git Bash intermittently fails every file with "Vitest failed to find the current suite"; the same command through PowerShell works. Use PowerShell (or a normal terminal) for the admin suite.

### 11o. Phase 6a record (safety blockers resolved; no write API yet)
**Commits.** `3252d5d` (state latch, held preflight, cold-start wait, gate-fault rule, startup guard), `9f65f6d` (config writer with version bump, seed split), `fc4bad8` (restore and break-glass script). **No migration, no schema change, no `.env`, PGlite only, no write route or UI.** Default stays off.
**Blockers (11g) and how each is closed.**
1. **D7 / "preflight failure keeps shadow".** `src/access/accessState.js` classifies NOT_INSTALLED (all seven tables absent, keeps D4), BASELINE (version read, 0), CHANGED (read, above 0) and UNDETERMINED. A per-process one-way latch treats a later read of 0 as CHANGED (`version_regressed`). In CHANGED the preflight checks the tables, an ACTIVE OWNER, and that the latest `access_config_revision` parses and is below the current version (`REVISION_UNREADABLE`, `VERSION_REGRESSED`). A failed run in CHANGED or UNDETERMINED holds enforcement and alerts; only a failure at BASELINE still gives shadow.
2. **Gate fault.** In CHANGED or UNDETERMINED, a non-OWNER on an enforced or unknown group gets 503 `ACCESS_UNAVAILABLE`, never a pass-through. At baseline or when nothing indicates a change it passes through as before.
3. **Cold start.** The first request on an enforced group waits up to 5 s for the first preflight; on timeout a CHANGED or UNDETERMINED state answers 503.
4. **Legacy rollback guard.** `establishPermissionRuntime` (awaited by `src/app.js` and `src/httpHandler.js`) reads the state once at startup (5 s limit). CHANGED with any mode other than enforce on all 14 groups: the configured mode is refused and enforce on all 14 is used, with a warning line and a new F2 alert `ACCESS_FLAG_REFUSED` (once per business day). UNDETERMINED: enforce on all 14, starting closed, re-checked at most every 5 s. BASELINE or NOT_INSTALLED: configured mode unchanged (off and shadow get a dormant gate and a re-check at most every 60 s). A later read of CHANGED switches to refused at once.
5. **Cache and version bump.** `src/access/accessConfigWriter.js` `withAccessConfigWrite`: one transaction, version row locked FOR UPDATE, fingerprint before and after, revision snapshot written, version bumped by exactly 1 or `UNBUMPED_CHANGE` (rolled back); no change rolls back. `seedAccessBaseline` and `insertMissingRolePairs` use it at version above 0; at version 0 they assert the inserts changed nothing a resolver sees. The resolver does not cache the post-reseed read and uses the last-good copy only for the same version.
6. **Snapshot restore and break-glass.** `src/access/accessConfigRestore.js` `restoreAccessConfig` (baseline or a revision): requires an ACTIVE OWNER, replaces the config tables wholesale (other users' overrides included, counts audited), removes the OWNER's own overrides, refuses if a user would be left on a missing role, audits `ACCESS_CONFIG_RESTORE` (v n to v n+1), never writes a `user` row. `scripts/accessBreakGlass.js` (`--owner-email`, `--to-baseline` or `--revision`, `--reason`, `--apply`; dry run in a READ ONLY transaction by default; prints ids and counts only) is wired to no npm script or deploy hook.
**Existing tests changed (two, as required):** `permissionEnforcement.test.js` (the D7 expectation became `REVISION_UNREADABLE`) and `accessMigrationSeed.test.js` (the writer allow-list gains `accessConfigWriter.js` and `accessConfigRestore.js`, sorted).
**Test results (PGlite, run per file).** accessState 14/14, accessConfigWriter 10/10, accessConfigRestore 7/7 (rerun in the main session), permissionEnforcement 27/27, permissionResolver 40/40, accessMigrationSeed 16/16, permissionShadow 14/14, permissionHandlerRules 11/11, permissionNarrowing 13/13, permissionEnforcementParity 1/1 (all routes, roles and modes), httpHandler 4/4, appSecurity 12/12, runtimeSetup 8/8, vercelConfig 14/14, and sixteen admin and public API files, 0 failures. The full backend, admin and candidate-form suites were **not** run (verification pending, see 11m).
**Deviations from the plan (accepted).** (1) The v0 seed assertion compares before and after (nothing a resolver sees changed) instead of the literal `pairsDifferent===0`, because unchangeable tests start with a differing pair. (2) The writer writes an audit row only when an actor is given (`audit_logs.admin_id` has a foreign key to `user`); the revision still records `created_by=system:<kind>`. `scripts/seedAccessBaseline.js` is unchanged and at version above 0 produces a revision and a bump but no audit row. (3) With the version row missing and revisions present, the seed re-inserts version 0 only if the configuration equals the baseline exactly, else `VERSION_ROW_MISSING`. (4) Snapshot helpers live in `accessSnapshot.js`. (5) The gate-fault pass-through rule is "nothing indicates CHANGED or UNDETERMINED". (6) The text of `ACCESS_PREFLIGHT_FAILED` still says "held in shadow mode", which is inaccurate for a held failure (a separate warn line says enforcement is held); fix in 6b. (7) The break-glass script is tested for wiring and argument refusals only, not run end to end (no `DATABASE_URL` in the PGlite helper); `restoreAccessConfig` is fully tested.
**Where baseline behaviour can differ slightly (owner to weigh).** (a) The production entries now do one database read at startup (two queries, at most 5 s) and `httpHandler` loads the Prisma client at cold start. (b) **If the database is unreachable at startup the state is UNDETERMINED, so admin routes answer 503 to non-OWNERs until a read succeeds, even with enforce off.** Before, an off process served legacy answers (which would then fail on the database anyway). (c) Enforce at baseline: first requests wait for the preflight and are then enforced instead of passing as shadow (answers equal legacy at a clean baseline). (d) Enforce at baseline: a preflight that errors (database or timeout) is classed UNDETERMINED and holds enforcement instead of going to shadow.
**Open for 6b and before writes are enabled.** The write flag must require enforce on all 14 groups (a REVOKE in a group that is not enforced is ignored). The guard cannot protect other deployments on the same database (stage, previews) or older code, so keep the write flag off there. The Audit Logs page may show the raw `ACCESS_CONFIG_RESTORE` action. Run the break-glass script once against a disposable database before relying on it.

### 11m. Deferred items after Phase 4 (not done; do not treat as done)
- **FULL VERIFICATION OF PHASE 4 IS PENDING.** The full backend, admin and candidate-form suites were not completed after 4d to 4f; they are deferred to the final stage. Only the new files were run (`permissionHandlerRules` 11 of 11, `permissionNarrowing` 13 of 13, `visaJobFolders` 19 of 19 after `prisma generate`), plus one admin run of 1065 of 1066 (a load timeout in `advancedFilters.test.tsx`).
- **Role attributes not wired** (decide in Phase 6 or 8): `candidate_scope` (`candidateScope(req.user)` call sites in `admin.js`, `importJobGroups.js`, `jobService.js`, `candidateVerificationService.js`), `allocation_target` (`candidateListFilters.js`, `workAllocationService.js`) and `unallocates_on_role_change` (`workAllocationService.js`). The permission side does not read `resolved.attributes`. No effect today because seeded attributes equal the legacy values and nothing writes attributes before Phase 6.
- **Stale wording** "nothing enforces permissions yet" remains in the header comments of `src/access/permissionBaseline.js` and `src/access/routePermissions.js`.
- **4c (enablement)** not started; `enforce` is not enabled in `.env` or any environment.
- **Six pages without automatic 503 retry** (see 11i).
- **Environment notes.** After pulling schema changes run `npx prisma generate` (a stale `generated/` client made 5 tests in `test/visaJobFolders.test.js` fail with `prisma.visaSubmissionExtraction` undefined). The flaky `advancedFilters.test.tsx` 5 s timeout under load is a separate ticket (D12). A one-off "Vitest failed to find the current suite" on every admin file was not reproduced and is not caused by the access work.
- **Commit hygiene.** `09253ea` carries a misleading message and the whole audit file; this file was untracked afterwards (own commit) and stays local only.

### 11h. Rev. 12: Phase 4a record (per-group gate, preflight, 503), commit `e407586`
**Scope.** The flags, the route-group registry, a stacked gate, 503 `ACCESS_UNAVAILABLE`, the preflight, the F2 OWNER alert, the internal `denySource`, the stats and startup log lines, and the schema comment fix. **The default stays off, and `enforce` is not enabled in `.env` or any environment.** Frontend 503 handling (4b) and the single-round-trip cache (4f) have not started. No migration and no new dependency.

**Flags (read once per process).**
- `PERMISSIONS_ENFORCE`: `off`, unset or empty mounts nothing (0 per-request work). An unknown value is off with one warning. `shadow` mounts the observer only. `enforce` mounts the observer plus the gate for the listed groups only.
- `PERMISSIONS_ENFORCE_GROUPS`: a comma list, trimmed, case-insensitive, de-duplicated. Unknown ids are ignored with one warning that gives only the count. If no valid id remains, `enforce` behaves exactly like `shadow`, with one warning. There is no `all` token.

**Gate.**
- It sits directly after `router.use(requireAdmin)` in `src/routes/admin.js` (6 lines added, no `requireRole` or other line changed). It is provided through the small registry module `src/middleware/permissionGateRegistry.js`, so `admin.js` does not import `src/access` and the exact allow-list of importers stays unchanged.
- It applies only to a route in an enforced group, and only after the preflight has passed. OWNER passes with no database read. A denial returns 403 with `requireRole`'s exact body `{"message":"Insufficient permissions"}`. Allowed requests still go on to `requireRole` (**stacked AND**: the gate can only take access away).
- A path that does not match, or a group that is not enforced, passes through untouched.
- `res.locals.denySource` is `"gate"` or `"gate_unavailable"` (gate) and `"tier"` or `"handler"` (shadow). It never appears in a body or header. A tier 403 and an in-handler 403 with the same body cannot be told apart.

**503.** When the resolver reports `unavailable` (changed or undetermined state, rows unreadable, no last-good copy under 60 seconds), or when the gate's 5 second wait runs out: `503 {"message":"Access temporarily unavailable. Please retry.","code":"ACCESS_UNAVAILABLE"}` with `Retry-After: 5` and `Cache-Control: no-store`. It raises an F2 OWNER alert (`ACCESS_UNAVAILABLE`), fire-and-forget and deduplicated per business day, and a failing alert never changes the answer. A load failure when the version was positively read as 0 uses the code baseline.

**Preflight (read only; enforce mode only).** Checks, in order: (1) all seven access tables exist and `access_settings_version` is positively read; (2) at least one ACTIVE OWNER; (3) version 0: the seed comparison, strict, in a READ ONLY transaction, so every role row must be present with 0 missing and 0 different pairs (an incomplete seed also fails); (4) version above 0 is a failure (D7). On failure every group stays in shadow (never off), the line `Permission enforcement preflight failed {check}` is logged with the check name only, and the OWNER is alerted once a day (`ACCESS_PREFLIGHT_FAILED`). Missing tables (production today) give shadow plus an alert, never a bulk 503. It starts when the runtime is built and then re-runs **lazily**, on the first request after 5 minutes while failing or 30 minutes after passing, so no timer is left running (this avoids changing the `setTimeout` allow-list test and suits serverless).

**Group registry (129 routes, each in exactly one group; `/auth/me` is in none).**
| Group | Routes | Group | Routes |
|---|---|---|---|
| reports | 4 | candidate_work | 16 |
| audit_logs | 2 | work_allocation | 6 |
| master_data | 13 | overview | 1 |
| notifications | 3 | visa | 11 |
| jobs | 15 | candidate_documents | 3 |
| settings | 23 | candidates_core | 9 |
| users | 5 | review | 18 |
Ambiguous routes accepted as built: documents, legacy clients, temporary documents and police-date are in `review`; job-types is in `settings`; job-type-choices is in `jobs`.

**Logs.** Startup line, for example `Permission mode: shadow (PERMISSIONS_ENFORCE="shadow", groups=none)`, `Permission mode: off (PERMISSIONS_ENFORCE=null)`, or `Permission mode: enforce (PERMISSIONS_ENFORCE="enforce", groups=reports,users, preflight=pending)`. An unknown mode prints `=invalid`, never the raw value. No other env value is printed. A periodic stats line (lazy, only when the mode is not off) shows the shadow counters, the gate denials per group, the 503 count and the preflight state. Logs carry role, permission key, route pattern and group id only.

**Which entry serves production (D14).** `src/httpHandler.js` on Vercel: `vercel.json` declares one function, `api/index.js`, which imports `../src/httpHandler.js` (`Deployment/04-VERCEL-DEPLOYMENT.md:45`; `main` deploys to Production at `:28`). The Dockerfile runs `src/app.js` for Docker or local use, and `Dockerfile.worker` runs only the worker. Both entries print the startup line and share the same runtime. Nothing uses a long-lived timer, so the serverless function leaves no open handles.

**Writes.** The only app write added is the F2 `notification` row through the existing `notifySystemAlert` (two new issue types, `ACCESS_UNAVAILABLE` and `ACCESS_PREFLIGHT_FAILED`). **The app never writes the seven access tables**, and the isolation test now asserts this (only the seed module writes them).

**Test changes to existing tests.** `test/accessMigrationSeed.test.js`: the approved isolation change (adds the no-write assertion; it had no import rule on `notificationEvents.js`, so there was nothing to widen). `test/permissionShadow.test.js`: the test pinning "enforce is not available" was updated to the new rule (`enforce` returns `enforce` with no warning, and `on`, `true`, `1` are off with one warning), and the test about mounting was rewritten to use the runtime and to cover that `enforce` with groups mounts both the shadow and the gate. No other existing test changed.

**Test evidence (PGlite only; no real database, `.env` not read).**
- Backend 3148 tests (3125 pass, 0 fail, 23 skipped), admin 1056 of 1056, candidate-form 213 of 213, run one at a time.
- With the seed equal to the baseline, all 129 routes times 6 roles gave **byte-identical** status, body, content type and cache-control in off, shadow, enforce-all and each of the 14 single-group runs (16 runs of 774 requests, 0 mismatches, 0 503s).
- Eleven existing RBAC suites (adminRbacAuth, ownerRole, teamLeadRole, jobHandlerRole, roleScopeRegression, overviewRoles, roleChangeAllocation, retiredRoleMigration, adminAuth, adminInvitation, userNames, candidateAllocatedTo and the Phase 1 to 3 files) pass with the gate on for all groups, with 0 503s and 0 gate errors.
- Single-group gate denials sum to the enforce-all total of 366, which shows the gate denies only what legacy already denies.

**Cost.** Enforced group, non-OWNER: 3 sequential indexed queries before the handler (`access_settings_version`, `access_role` joined to `access_role_permission`, `user_permission_override`), about 3 ms on PGlite and an estimated 5 to 15 ms on Supabase (estimate, not measured) until 4f. OWNER: 0. A group that is not enforced: 0 in the request and 3 after the response. Off: 0. The preflight runs about 4 queries plus the 3-query read-only seed comparison at most every 5 or 30 minutes.

**Coverage gaps.** The gate enforces the route tier only; the section 4.4 value rules are 4e. The preflight re-run and the stats line depend on traffic. A real `DROP TABLE` was tested at the resolver level in Phase 3, and the gate tests simulate a missing version table. The harness talks to PGlite directly, not through Prisma.

**Accepted as built (decisions 1 to 4, the registry module and the isolation-test note), and the Phase 6 blockers.** The gate-fault pass-through and the cold-start window both ignore REVOKEs. They are acceptable **only while no access change can exist** and are recorded as Phase 6 blockers in section 11g (together with the D7 and preflight-fallback items from constraint B).

**Not started (as of 4a; superseded by 11j to 11m below).** 4c (enablement) is still not started and is a rollout step, not code.

### 11f. Rev. 10: Phase 3 record (permission resolver and shadow mode)
**Scope.** A read-only permission resolver, a shadow mode that only logs mismatches, and an additive `permissions` field on `GET /auth/me`. Existing checks keep deciding every request. `PERMISSIONS_ENFORCE=enforce` is **not implemented** and never changes a decision. No migration, no frontend change, no new dependency, and **no database write from the running app**.

**Files.**
| File | Purpose |
|---|---|
| `src/access/permissionResolver.js` (new) | read-only resolver: role pairs plus user overrides, with the section 7.4 state, fallback and failure rules |
| `src/access/permissionShadow.js` (new) | mode parsing, route matching, decision comparison, the shadow middleware |
| `src/access/accessBaselineSeed.js` | adds `insertMissingRolePairs`, the 7.4 insert-only re-seed. **Not wired into the app.** |
| `src/createApp.js` | mounts the shadow middleware in the existing `app.use("/api/admin", ...)` call, only when the mode is `shadow` |
| `src/routes/auth.js` | `GET /auth/me` additionally returns `permissions` |
| `test/permissionResolver.test.js`, `test/permissionShadow.test.js` (new) | 32 and 14 tests, on PGlite and fakes only |
| `test/accessMigrationSeed.test.js` | only the isolation test changed: exactly `src/createApp.js` and `src/routes/auth.js` may import `src/access`, and nothing outside `src/access` may name the seven new tables or Prisma models |
| Comments in `src/access/*` | stale "Phase 1: nothing imports this module" wording corrected (comments only) |

**Resolver behaviour (7.4 as built).**
- OWNER gets every catalog key with no database read. Other roles get their granted pairs, plus user GRANT overrides, minus REVOKE overrides. A retired role (MANAGER) gets nothing and an unknown role gets nothing.
- The state is read on every call and never cached. It is baseline only when `access_settings_version` is positively read and equals 0. A read that throws, times out, finds no row or table, or returns an empty, negative or unparseable value is **undetermined and treated as changed**.
- A missing pair: in baseline state the code baseline fills that one pair. In changed or undetermined state that one key is denied and logged (role and key only). The 7.4 re-seed is **not** performed in this phase, because the app may not write. It exists as a function tested on PGlite only.
- A row load failure: baseline state uses the code baseline. Changed or undetermined state uses a last-good copy under 60 seconds old for the same role, otherwise the result is `unavailable`. **No 503 is returned in this phase.** Failed loads are never stored.
- Overrides on the non-grantable keys (`access.manage`, `users.manage`) or on unknown keys are ignored and logged, so ADMIN cannot lose `access.manage` through an override.
- Timeouts reuse the existing bounded-wait helper `settleWithin` from `src/utils/storageTimeout.js`, so the `setTimeout` allow-list test is unchanged.

**`/auth/me` behaviour.**
- `permissions` is the sorted list of effective keys the user holds, including `access.manage` and `users.manage`. It sits next to the unchanged `user` field.
- It is computed on every call, **whatever `PERMISSIONS_ENFORCE` says**, because it only reads. It is not added to any other endpoint.
- It is bounded to 1.5 seconds. If loading fails, times out or the resolver reports `unavailable`, **the field is omitted and the request still returns 200**.
- Cost: 3 indexed queries in sequence inside the request. Measured about 3.1 ms per resolve on PGlite. On Supabase an estimated 5 to 15 ms (an estimate, not measured).
- In an environment without the Phase 2 migration (production today), `/auth/me` runs 2 queries that fail, omits the field and logs a warning at most once a minute.

**How to enable shadow mode on dev.**
1. Set `PERMISSIONS_ENFORCE=shadow` in that deployment's environment. For a Vercel Preview: Settings, Environment Variables, Preview scope. Then redeploy.
2. Lines appear in the function logs (the console locally): `Permission shadow mismatch {role, route: "METHOD /pattern", check, permission, legacy, resolver, source}` and `Permission shadow: permissions unavailable`. Each distinct line appears at most once a minute. They contain no user ids, emails, path parameters, query strings, tokens or bodies.
3. Unset the variable (or set `off`) to switch it off. Unset, `off` and any unknown value mean off. `enforce` is treated as off with one warning at startup.
4. **Cost.** Mode off: no middleware is mounted and there are 0 extra queries on admin routes. Mode on: about 0.56 microseconds of in-request work, then after the response is sent 3 indexed queries (`access_settings_version`, `access_role` joined to `access_role_permission`, `user_permission_override`), with a 3 second timeout and at most 2 concurrent evaluations. OWNER and retired roles run no queries. Admin responses get no added latency, but the shadow work uses pool connections afterwards.

**Test evidence (PGlite and fakes only; no real database was touched in this phase).**
- Parity with shadow on: 960 requests (every route times six roles, plus in-handler variants), **0 mismatches**. 959 compared, 1 skipped (ADMIN inviting an ADMIN, a refusal fixed in code). 414 of the matches were denials.
- Deliberately wrong pairs (ANALYST `call_logs.view`, TEAM_LEAD `visa.submit`, TEAM_LEAD `overview.view_full`) were each logged as a mismatch, and the log was clean after reverting.
- Responses (status, body, content type, cache-control) were identical across six variants: shadow off, shadow on, and a resolver that throws, rejects, hangs or returns garbage, over 66 requests per variant.
- All undetermined-state cases from section 8.2 pass: an admin-removed permission is never granted from the code baseline, OWNER is unaffected, a later successful read restores normal behaviour, and no baseline is ever cached.

**Coverage gaps (shadow mode).**
- Compared live: the route tier for every route; the stage, verification-kind and RD document-type checks (they return the same 403 body as the tier); visa refusals (`VISA_SUBMISSION_FORBIDDEN`); verification kind (`VERIFICATION_FORBIDDEN`); police date (`POLICE_DATE_ADMIN_ONLY`); the Overview 403 and the view served; on the candidate page the full versus registration view, the `permissions` flags and the "Allocated To" field and roles.
- Not observable from outside, so covered by tests that compare the resolver with `permissionRules.js` and the real service functions for every role: candidate scope (an out-of-scope 404 looks like not found); list filters (the 400 cannot be separated from other 400s); import-suffix scope; allocation targets and unallocation; hidden "Allocated To" holders.
- Not compared at all: refusals decided by rules that stay fixed in code (the user-hierarchy codes and `NOT_YOUR_IMPORT`).
- A tier refusal cannot be told apart from a later in-handler refusal that returns the same 403 body. On a 5xx only the tier is compared.

**Open items.** `prisma/schema.prisma` still carries a comment saying the access models are not used by the running application and nothing imports them until the resolver phase. It is still literally true that no code imports the Prisma models (the resolver uses raw SQL), but the resolver now reads those tables. It was left unchanged because it is outside the approved comment scope. The Phase 4 work (enforcement, the 503 `ACCESS_UNAVAILABLE` behaviour, the changed-state re-seed in the app) has not started.

### 11d. Rev. 6 decisions (from the Phase 1 results; no code change)
1. **Unallocation on role change** uses the explicit attribute `unallocates_on_role_change` (section 4.4 and the `access_role` table in section 5), not `allocation_target`. Found when Phase 1 compared the report with `workAllocationService.js:492`: only REGISTRATION_DESK and JOB_HANDLER unallocate, while ADMIN and OWNER have no `allocation_target` and keep their allocations. Built-ins behave exactly as today. Custom roles default to unallocate when `allocation_target` is false.
2. **Phase 1 key choices accepted:** `users.manage` (not grantable, held only by OWNER and ADMIN, standing for the `users.js` tier, with the hierarchy staying in code); the finer route keys (`jobs.view`/`jobs.manage`, `visa.submit`/`visa.extract`, `need_attention.view`/`.complete`/`.delete`, `agents.manage`/`clients.manage`, `audit_logs.view`/`.export`); and `overview.view_full` held without `overview.view_own` gives TL's behaviour (`mine` by default, `full` on request, with the picker).
3. **Also modelled exactly as the code runs, as description only:** the `/candidates/:passportId/verification` tier is "any of verify_documents or verify_details" followed by the per-kind check. Sheet-sync import routes are checked twice (`sheet_sync.manage` at the mount, `candidate_import.manage` inside the import router).

### 11c. Rev. 5 corrections (report fixed to match the code; no code change)
Found when Phase 1 checked the report against the code. The code is the source of truth, so the report was corrected: (1) "Allocated To" has three levels, not two (`candidateAllocationVisibility.js:14-19`). (2) RD document upload is limited to PASSPORT, NIC and SKILL_VIDEO (`admin.js:823, 842`, `candidateService.js:1074`). (3) Overview serves three views, with an explicit `overview.view_system` key and no derivation rule (`overviewService.js:49-57`). Section 4.5 (coverage for granting) was added. Any further mismatch that is only a more precise description is modelled exactly and recorded here. A mismatch that needs a code change, a behaviour change or a design decision stops work and is raised first.

### 11b. Still open
None blocking this report. The remaining dependencies are item 2 (whether a local database exists) and the approvals in item 3 at release time.
