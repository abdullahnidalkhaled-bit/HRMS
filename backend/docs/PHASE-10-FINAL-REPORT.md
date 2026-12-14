# HRMS — Direct Database & Backend Authorization: final implementation report

Date: 2026-12-14. Nothing is committed. Every number below was measured in this session; where something was **not** verified, it says so.

**Status legend** — **APPLIED** = changed in `hrms-system-db`; **CODE** = implemented in the repository; **TESTED** = exercised by an executed test or query with the result shown; **PENDING** = needs your decision; **LIMIT** = known limitation.

## 1. Actual repository baseline

| Item | Value |
|---|---|
| Branch / HEAD | `main` / `f00024a` "remove Migrations records"; working tree **clean** at the start |
| Stack | Express 5.3, Prisma 6.19, PostgreSQL 19.0 (port 5433), zod 4, Node 26.12.1. **Not** NestJS / Redis / Docker (the brief named them; the repo never had NestJS, and Redis and Docker were removed by earlier commits) |
| Migrations | `prisma/migrations` and `prisma/migration-history` were deleted **on purpose** by you; they were not restored |
| Tests before | 65 backend test files; 62 built their schema with `prisma migrate deploy` from the deleted folder, so none of them could run |
| Authorization before | `utils/permissions.js` with `ADMIN_ROLES`/`isAdministrator` (SUPER_ADMIN + ADMIN together); `organizationScope(SUPER_ADMIN)` returned `{}` (= "everything") |

## 2. Actual database baseline (`hrms-system-db`, before any change)

Verified by read-only inspection: host `localhost:5433`, role `postgres` (owner) and `hr_app` (application), PostgreSQL 19.0.

| Object | Count |
|---|---|
| Tables | 10 (9 application tables + `_prisma_migrations`, 1 inert row) |
| Rows | Organization 1 ("Qanater"), OrgUnit 4, User 7, Attendance 4, AuditLog 57, ManagerAssignmentHistory 2, EmployeeUnitHistory 3, PasswordResetToken 0, SystemConfiguration 1 |
| Triggers / functions / indexes / constraints | 20 / 22 / 43 / 115 |
| Drift | Prisma diff = exactly 11 statements: 9 composite same-organization FKs + 2 trigram indexes (SQL-only objects Prisma cannot express; expected) |

**Backup (before any change)** — `Desktop\HRMS-DB-Backups\hrms-system-db-20261214-004313\` (`pg_dump -Fc` v19, 88,042 bytes, roles without passwords, row counts). **Verified by restoring it into a scratch database**: identical row counts, triggers, functions, indexes and constraints. A second backup, `…-before-void-insert-fix-20261214-013647\` (120,741 bytes), was taken before the second change; its archive header was read (valid `pg_dump` custom archive of `hrms-system-db`), but it was **not** restored. Both contain password hashes: delete them when no longer needed.

## 3. Database schema changes applied (APPLIED, TESTED)

Two transactions, each with preconditions (target name, expected state) and postconditions, each **rehearsed on the restored copy first**. Records: `docs/PHASE-10-APPLIED-CHANGES.sql` and `docs/PHASE-10-APPLIED-CHANGES-2-VOID-INSERT-GUARD.sql` (documentation, not migrations).

**Change 1**
- `Organization.setupCompletedAt` (default `CURRENT_TIMESTAMP`: a writer that does not know the column makes an *operational* organization, which must have its unit at commit, exactly as before; only `POST /api/organizations` writes NULL).
- Six new tables: `Module`, `SubscriptionPlan`, `PlanModule`, `OrganizationSubscription`, `OrganizationModule`, `OrganizationModuleException` (partial unique index `…_one_active`; CHECKs; no enums; no expiry or renewal fields).
- `Attendance.voidedAt`, `Attendance.voidReason`; CHECKs `Attendance_void_columns_together`, `_reason_check` (only `ACCIDENTAL_CHECK_OUT`), `_is_a_plain_closed_session`.
- `Attendance_one_session_per_workdate` narrowed to non-voided rows; new partial unique `Attendance_one_void_per_workdate`. (The one open session per user index is unchanged.)
- `SystemConfiguration.accidentalCheckoutSeconds` (default 10, CHECK 1–60).

**Change 2** (found by the new database tests): `Attendance_void_guard` now also fires on INSERT. Before it, a *closed* voided row of any length could be inserted directly, **even by the application role**.

Result on the live database: 16 tables (15 + `_prisma_migrations`), **26 triggers, 29 functions, 62 indexes, 169 constraints (all validated)**. No row was deleted or changed except the backfills in section 5.

## 4. SQL functions and triggers changed (APPLIED, TESTED)

- **Replaced (same names, same SQLSTATE 23514, same constraint names and messages): 4 integrity functions** `organization_requires_unit`, `organization_requires_active_unit`, `organization_keeps_unit`, `organization_keeps_active_unit` — now protect an organization once its setup is complete. And `attendance_void_guard` (change 2).
- **New functions (7):** `organization_setup_is_one_way`, `organization_setup_requires_active_unit`, `user_member_requires_operational_organization`, `organization_module_exception_guard`, `organization_module_effective(org, code)`, `attendance_module_guard`, `attendance_void_guard`.
- **New triggers (6):** `Organization_setup_is_one_way`, `Organization_setup_requires_active_unit` (deferred), `User_member_requires_operational_organization`, `OrganizationModuleException_guard`, `Attendance_new_session_module_enabled`, `Attendance_void_guard`.
- Nothing was silently removed: the only dropped object was `Attendance_one_session_per_workdate`, re-created narrower in the same transaction.

## 5. Data backfills performed (APPLIED)

| Backfill | Result |
|---|---|
| `Organization.setupCompletedAt = createdAt` | 1 row: "Qanater" is complete; not locked out |
| Catalog | `Module` ATTENDANCE; plan `LEGACY_FULL` (includes ATTENDANCE) |
| Existing organization | on `LEGACY_FULL`; ATTENDANCE activated; `organization_module_effective` = true |
| Attendance | 4 rows untouched; **none voided** by the change |

## 6. Prisma schema changes (CODE, TESTED)

`schema.prisma`: `Organization.setupCompletedAt`; `Attendance.voidedAt/voidReason`; `SystemConfiguration.accidentalCheckoutSeconds`; the six models with relations and comments; raw-SQL notes updated. `prisma validate` ✔, `prisma generate` ✔, `prisma migrate diff` against the live database = **exactly the 11 known statements** (no new drift). `prisma/schema.sql` (new) is a `pg_dump` **snapshot** used only by the tests; a fresh database built from it has **identical structure to live on all six digests** (tables 15, columns 116, constraints 163, indexes 61, triggers 26, functions 29). It is not a runner and has no history table.

## 7. Backend authorization changes (CODE, TESTED)

`Router → Middleware → Controller → Service → Policy → Database`, with `utils/permissions.js` as the single policy.

- **SUPER_ADMIN is a platform identity:** `organizationScope(SUPER_ADMIN)` throws **403** (`PLATFORM_IDENTITY`); there is no "empty filter"; `ADMIN_ROLES` and `isAdministrator` no longer exist.
- **Onboarding gate** in `authenticate.js` (one query, after the forced-password-change gate): pending organizations may only call `GET /api/auth/me`, `POST /api/auth/logout`, `PATCH /api/users/:ownId`, `GET /api/org-units/tree`, `POST /api/org-units` (root only); everything else → 403 `ORGANIZATION_SETUP_REQUIRED`. The first root unit completes the setup in the same transaction (audit `ORGANIZATION_SETUP_COMPLETED`).
- **Modules:** `requireModule` after `authorize`, plus an in-transaction re-check, plus the database trigger → 403 `MODULE_NOT_AVAILABLE` on every attendance route (historical reads included). The cleanup job is not gated.
- **Manager status path** (`PATCH /api/users/:id` with only `isActive`): one transaction, lock order shared hierarchy lock → employee's unit `FOR SHARE` → manager row `FOR SHARE` → employee row `FOR NO KEY UPDATE`; subtree recomputed inside it.
- **Accidental check-out:** decided inside the check-out `UPDATE` (no try-and-fallback), rounded to milliseconds exactly as the column is; the database trigger re-validates.
- **Subscriptions API (SUPER_ADMIN only, audited, no deletes):** plans, subscription assignment (activates nothing), module activation, exceptions (grant/revoke).

## 8. Updated permission matrix (TESTED)

| Capability | SUPER_ADMIN | ADMIN | MANAGER | EMPLOYEE |
|---|---|---|---|---|
| Create/manage organizations, plans, modules, exceptions | ✔ | ✘ | ✘ | ✘ |
| Create / (de)activate **ADMIN** accounts (last active ADMIN protected) | ✔ | ✘ | ✘ | ✘ |
| Create MANAGER/EMPLOYEE; (de)activate them | ✘ | ✔ (own org) | EMPLOYEES of own subtree, `isActive` only | ✘ |
| List/read users | ADMIN accounts only | whole org | self, subtree (other managers in it: basic info only, I6) | self |
| Units: create/update/deactivate | ✘ | ✔ | ✘ | ✘ |
| Units: read tree | ✘ | whole org | own subtree | own unit |
| Manager assignments, transfers | ✘ | ✔ | ✘ | own transfer history |
| Check in / out; own attendance (`/me`) | ✘ | ✘ | ✔ | ✔ |
| Team attendance | ✘ | whole org | own + EMPLOYEES in subtree (I1) | ✘ |
| Voided sessions | none | whole org (`includeVoided=true`) | none (I2) | own |
| Correct attendance | ✘ | ✔ (never a voided one) | ✘ | ✘ |

Status codes: cross-organization → **404**, same-organization refusal → **403**, no/invalid token → **401**.

## 9. Routes and services modified (CODE)

`users` (service, routes), `organizations` (service, schemas), `org-units` (service, routes, schemas), `manager-assignments`, `employee-transfers` (service, routes), `attendance` (service, routes, schemas), `auth` (`GET /me` now returns `organization.setupComplete` and `modules`), `middlewares/authenticate.js`, `app.js`, `utils/{permissions,audit,orgTree,orgUnitAccess,organization,managerAssignments,employeeTransfers}.js`. **New:** `modules/subscriptions/*` (7 route groups), `middlewares/requireModule.js`, `utils/modules.js`.

## 10. Database privilege verification (TESTED, live)

`hr_app`: not superuser/createdb/createrole/replication/bypassrls; owns nothing; no CREATE on `public` or the database; privileges exactly the model (new tables: `Module` SELECT; `SubscriptionPlan`/`PlanModule` SELECT+INSERT; `OrganizationSubscription`/`OrganizationModule`/`OrganizationModuleException` SELECT+INSERT + column-level UPDATE only on `planId`, `isEnabled`, `revokedAt/revokedById/revokeReason`); `Attendance` column-level UPDATE adds only `voidedAt`, `voidReason`; **no DELETE anywhere except `PasswordResetToken`**; no TRUNCATE/REFERENCES/TRIGGER; nothing on `_prisma_migrations`; timeouts 5 s / 3 s / 10 s. The application role connected to the live database and read the new structure.

## 11. Security issues discovered and resolved

| # | Issue | Resolution |
|---|---|---|
| 1 | `organizationScope(SUPER_ADMIN)` returned `{}` (unrestricted) | now throws 403; old exports removed; route-inventory test proves SUPER_ADMIN is refused on every operational route |
| 2 | **Voided rows could be INSERTED directly** (any length, by `hr_app` too) | fixed in the live database (change 2) and covered by 4 formerly-`todo` tests that now pass |
| 3 | Manager write path had no race safety | implemented with the lock order above; 9 race scenarios × 8 rounds |
| 4 | `listMine` threw synchronously instead of rejecting | made `async` |
| 5 | Tests could not build a schema without the deleted migrations | schema now built from `prisma/schema.sql` |

## 12. Exact test results

| Run | Tests | Pass | Fail | Todo | Notes |
|---|---|---|---|---|---|
| Baseline after the harness change and new rules | 1246 | 1099 | **144** | 3 | expected: old SUPER_ADMIN behaviour |
| After the test workers' first pass | 1350 | 1339 | 8 | 3 | all 8 fixed |
| Two runs after all new tests | 1817 | 1812 | 2 | 3 | 2 void tests named an older constraint after fix 2 |
| **Final clean run A** | **1818** | **1815** | **0** | 3 | exit 0, 190 s |
| **Final clean run B (consecutive)** | **1818** | **1815** | **0** | 3 | exit 0, 186 s |

Both final runs: 0 cancelled, 0 skipped; no test schema or role left in `hr_test`. The 3 `todo` are the 2 known NUL-byte tests and 1 `todo` in `process-guards`. After run B only one comment in one test file changed (syntax-checked).

New test files (each also run on its own): accidental-checkout 23, subscriptions-modules 42, onboarding 27, super-admin-admin-accounts 23, manager-status 57, manager-status-races 9, manager-visibility-phase10 16, platform-exclusion 26, attendance-void 44, onboarding-integrity 25, module-integrity 41, route-inventory 26, phase10-audit 29, permissions-policy (unit, no database) 145 = **533 tests**. 14 new files; 7 history-specific files removed (section 14).

**Evidence for the exact boundary:** 10.000 s voids and 10.001 s does not, proved at database level (`attendance-void`, plus 53/53 SQL checks in the rehearsal). The API cannot pin the database clock, so API tests use coarse points. **Not run:** the application against `hrms-system-db` end to end (the live database was only checked with read-only SQL and a read as `hr_app`), the frontend, the Postman collection.

## 13. Remaining unresolved interpretations (PENDING: your confirmation)

Implemented as the approved text reads, each isolated so one line flips it (`src/utils/permissions.js`):

| Id | Implemented | Alternative |
|---|---|---|
| I1 | manager team attendance = own + **EMPLOYEE** sessions in subtree | include managers' sessions: change `MANAGER_TEAM_ATTENDANCE_ROLES` |
| I2 | manager sees **no** voided session, own included | `MANAGER_SEES_VOIDED_ATTENDANCE = true` (own only) |
| I3 | ADMIN manages only MANAGER and EMPLOYEE | n/a (also stated by your prompt) |
| I4 | assigning a plan **does not activate** a module | auto-activate: a service change |
| I5 | transfers and histories are core (not module-gated) | gate them: add `requireModule` |
| I6 | manager sees the `{id,name,email,role,isActive}` of the other managers of their own unit and the units below it, nobody else (*Phase 10 read it as every manager of the Organization; corrected 2026-12-14, the constant was removed*) | n/a: no switch, the scope is the manager's subtree |

## 14. Files added, modified, removed

- **Modified (62):** 28 source/config files (`README.md`, `prisma/db-roles.sql`, `prisma/schema.prisma`, the files in section 9) and 34 test files.
- **Added (26 files, this report included):** `prisma/schema.sql`; `docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md`, `docs/PHASE-10-APPLIED-CHANGES.sql`, `docs/PHASE-10-APPLIED-CHANGES-2-VOID-INSERT-GUARD.sql`, this report; `src/modules/subscriptions/` (4), `src/middlewares/requireModule.js`, `src/utils/modules.js`; 14 test files; `tests/attendance/attendance-support.js`.
- **Removed (9):** `tests/database/{baseline-adoption,baseline-equivalence,baseline-fail-closed,legacy-upgrade,migration-fail-closed}.integration.test.js`, `{migration-baseline,migration-safety}.unit.test.js`, `tests/support/{catalog,legacy}.js` — they only tested the deleted migration history.
- Not touched: `frontend/`, the Postman collection, `package.json`, the lockfile. No dependency added. No secret in any changed file (scan of 96 files).

## 15. Incomplete operations, limitations and pending decisions

**Done:** both full-suite runs green; final database verification passed; `hrms_snapshot_verify` and `hrms_backup_verify` dropped (the clone was first proved safe: no connections, no dependencies, identical structure and row content, and two real backups exist). Only `hr_test`, `hrms-system-db` and `postgres` remain.

**Pending decisions (not made by me):**
1. **ADMIN recovery.** The approved feature (a one-time, server-generated temporary password) is **not implemented**, as your prompt said not to invent it. Today: the e-mail forgot/reset flow, and a SUPER_ADMIN may set an ADMIN's password (chosen by the caller, forced change at next login, audited). Needed from you: lifetime, whether it is consumed at first login, route shape, format.
2. **I1–I6** (section 13). *Update 2026-12-14: approved by the owner and verified across the backend at route, service and query level; one deviation (I6 for the managers of a manager's own subtree) was fixed, and a later correction (Stage B, 2026-12-14) narrowed I6 to the managers of the manager's own unit and the units below it: see [SECURITY-FINALIZATION.md](SECURITY-FINALIZATION.md#4-the-approved-decisions-i1-to-i6-at-every-layer).*
3. **Audit TRUNCATE protection.** Measured on a scratch copy (rolled back): the **owner role can TRUNCATE `AuditLog`** (the append-only trigger is row-level); `hr_app` cannot (no privilege). Pre-existing. Option: a statement-level `BEFORE TRUNCATE` trigger with a declared maintenance setting (the project already uses that pattern); the test harness' `reset()` relies on owner TRUNCATE and would need that setting. **Resolved on 2026-12-14 for every role except the owner: see [AUDIT-PROTECTION.md](AUDIT-PROTECTION.md).** A statement-level `BEFORE TRUNCATE` trigger (`AuditLog_no_truncate`) refuses it for every role, also by `CASCADE`, and both audit triggers are `ENABLE ALWAYS` (the fifth database change, [AUDITLOG-APPLIED-CHANGES.sql](AUDITLOG-APPLIED-CHANGES.sql)); no maintenance setting was added: test fixtures switch that one trigger off inside their own transaction (`h.truncateTables`). The owner, a superuser, can still switch the protection off on purpose.
4. **NUL byte** in a text field still answers a generic 500 (Phase 7 Low finding, not a leak, no state change; 2 `todo` tests record the desired 400). Proposed one-line `refine` on the shared string schemas — your decision, as Phase 7 left it. **Resolved on 2026-12-14**: a guard answers `400` before authentication and `toAppError` maps the two SQLSTATEs to the same `400`; the two `todo` tests are ordinary tests now: see [SECURITY-FINALIZATION.md](SECURITY-FINALIZATION.md#3-nul-byte-input).
5. **Frontend and Postman (not updated; will break):** the organization dialog sends `unitName` (now 400); `permissions.js` still grants SUPER_ADMIN user listing, unit management, assignments, transfers and attendance; unit-tree hooks send `organizationId` (now 400); SUPER_ADMIN dashboard queries refused endpoints. Missing screens: onboarding, ADMIN-account tab, plan/module/exception management, manager status control, voided-session views. Postman: 154 requests; the create-organization body and SUPER_ADMIN operational requests are outdated. Needs a frontend phase.
6. **Accidental threshold range 1–60 s** is my technical guard (no approved range was given): confirm or give the range.
7. **Hardening left as found:** `hr_app` has `TEMP` on the database and table-level UPDATE on `User`/`Organization`; `_prisma_migrations` (1 inert row) remains.
8. **`backend/.env`** (git-ignored): `BOOTSTRAP_SUPER_ADMIN_PASSWORD` and `SEED_ADMIN_PASSWORD` are non-empty (values never read) plus six stale variables: recommend removing them; your local file, so untouched.
9. **Commit:** nothing committed; changes are in the working tree.
