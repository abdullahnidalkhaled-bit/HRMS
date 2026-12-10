# Phase 8 - Production database initialization (fresh database `hrms-system-db`)

> **Phase 9 note:** after this report the 29 migrations listed in section 4 were replaced by ONE baseline migration (`20261214000000_baseline`; the 29 are archived in `prisma/migration-history/`). The database itself was not touched by that change except its migration history (README, "Database migrations"). This report describes the state at the end of Phase 8.

Date of the work: 2026-12-10. Repository HEAD at the start: `e89dc6e` (Phase 7, committed by the user). Nothing was committed, pushed or deployed by this phase.
No password, token or connection string appears in this report.

**Status: INITIALIZATION SUCCESSFUL** - with two deliberate deviations from the literal wording of sections 7-8, explained in section 13. This is a database initialization, not a release: the Phase 7 decisions are still open (section 14).

---

## 1. Server and target identity

| | |
|---|---|
| Server | PostgreSQL **19.0** on x86_64-windows, data directory `C:/Program Files/PostgreSQL/19/data`, `127.0.0.1:5433` (verified with `inet_server_port()` and `data_directory`) |
| Other server | A PostgreSQL 18 service also runs on port 5432. `.env` does not point to it; it was not touched. |
| Application connection | role `hr_app` (restricted), `DATABASE_URL`, port 5433 |
| Migration connection | role `postgres` (owner, superuser in this development installation), `MIGRATE_DATABASE_URL`, port 5433 |
| Target database | `hrms-system-db`, owner `postgres`, UTF8, same collation as the other databases of the server |
| Databases at the end | `hr_test` (the disposable test database), `hrms-system-db`, `postgres`, the two templates |

## 2. `hrms-system-db` was created

`CREATE DATABASE "hrms-system-db" OWNER postgres` (the identifier is quoted because of the hyphens), on the empty-database path: the database did not exist, nothing was copied into it, no data of `hr_system` was imported.

## 3. `hr_system` was removed

**Yes, removed.** Before the drop, with the new database already verified: the database was `hr_system` (owner `postgres`, port 5433), it still had the old experimental content (5 migrations, last `20261206121332_attendance_user_indexes_and_work_date`, 12 users, 4 units, 28 sessions, 102 audit rows, 6 tables), **0 connections**, 0 subscriptions, 0 replication slots, 0 role settings, **0 references in `.env`**. `DROP DATABASE "hr_system"` (no `FORCE`, so it would have failed rather than disconnected anybody). No session was terminated, no other database was touched.

## 4. Migrations (29 of 29)

`prisma migrate deploy` (the approved workflow; no `db push`, no `reset`, no edited files). All applied in this order, all `finished`, none rolled back, and **the checksum of each recorded migration equals the SHA-256 of the file in the repository**:

1. `20261129085436_init`
2. `20261206105430_attendance_auto_close_and_audit_log`
3. `20261206121036_security_tokens_audit_and_password_reset`
4. `20261206121119_orgunit_name_uniqueness_ci`
5. `20261206121332_attendance_user_indexes_and_work_date`
6. `20261209090000_super_admin_role_enum`
7. `20261209090100_organization_model_and_backfill`
8. `20261209090200_organization_referential_integrity`
9. `20261209090300_user_role_organization_checks`
10. `20261209090400_organization_requires_unit`
11. `20261209090500_attendance_snapshots_and_one_session_per_workdate`
12. `20261209120000_active_unit_invariant`
13. `20261209120100_attendance_work_date_consistency`
14. `20261209120200_runtime_role_privileges`
15. `20261209130000_business_time_zone`
16. `20261209130100_organization_check_gate`
17. `20261209140000_orgunit_names_among_active_units`
18. `20261210100000_organization_management_privilege`
19. `20261210100100_last_privileged_account_protection`
20. `20261211100000_manager_assignment_history`
21. `20261211100100_manager_assignment_recording`
22. `20261211100200_orgunit_hierarchy_acyclic`
23. `20261212100000_employee_unit_history`
24. `20261212100100_employee_unit_recording`
25. `20261212100200_orgunit_organization_immutable`
26. `20261213100000_attendance_snapshot_cutover`
27. `20261213100100_attendance_snapshot_guards`
28. `20261213100200_attendance_runtime_privileges`
29. `20261213100300_audit_log_ip_address`

Then `db-roles.sql` as the migration role (`npx prisma db execute --schema prisma/schema.prisma --file prisma/db-roles.sql`): "Script executed successfully" - it verifies the effective privileges itself and fails, changing nothing, if they differ from the model. Run twice: repeatable.

## 5. Objects and integrity (verified)

* **Catalog comparison:** the catalog of `hrms-system-db` was compared with a **fresh application of the same 29 migrations on a disposable schema**. Identical in every category: 10 tables (the 9 models of `schema.prisma` + `_prisma_migrations`), 85 columns, 115 constraints (10 primary keys, 29 foreign keys of which **9 composite same-Organization**, 9 CHECK, 61 NOT NULL, 6 deferred constraint triggers), 43 indexes, **20 triggers** (all enabled for every session), **22 functions** (none `SECURITY DEFINER`), 1 enum (`Role`), extension `pg_trgm`. (Only difference first seen: how `pg_get_indexdef` prints the trigram operator class, which depends on `search_path`; normalized, same index.)
* **Named items checked explicitly (67 checks, all pass):** partial unique index `Attendance_one_session_per_workdate` (and `Attendance_one_open_per_user`); unique `User(email)`; the two `pg_trgm` indexes; `User_role_organization_unit_check`; the `SystemConfiguration` singleton CHECK; `OrgUnit_parent_is_acyclic` (hierarchy cycles); `AuditLog_append_only`, `ManagerAssignmentHistory_append_only`, `EmployeeUnitHistory_append_only`; `Attendance_snapshot_guard`, `Attendance_snapshot_is_immutable`, work-date consistency, legacy-exemption guard; deferred constraint triggers (an Organization needs its unit / an active unit / an ADMIN, the system keeps a SUPER_ADMIN); history-recording triggers; `OrgUnit_organization_is_immutable`; the `SystemConfiguration` guard.
* **Time zone:** `SystemConfiguration` has its single row, `businessTimeZone = 'UTC'` (the migration default for an installation without sessions), `attendanceSnapshotsSince` = the moment of the migrations (2026-12-10T10:18:52Z). **Set the real company zone before anyone checks in** (README, "Time zone and clock").
* **Rollback-only probe on the real database:** an Organization inserted without its first unit is refused at commit; nothing persisted.

## 6. Roles and permissions (verified)

Every table is owned by `postgres`; `hr_app` owns nothing; `hr_app` is not a superuser, has no CREATEDB / CREATEROLE / REPLICATION / BYPASSRLS; it has `CONNECT` and schema `USAGE`, cannot create anything in the database or the schema. Table privileges are exactly the approved model: `User` and `Organization` SELECT/INSERT/UPDATE; `OrgUnit` SELECT/INSERT + UPDATE on `name, parentId, isActive, updatedAt` only; `Attendance` SELECT/INSERT + UPDATE on `checkOutAt, autoClosed, correctedAt` only; `AuditLog`, `ManagerAssignmentHistory`, `EmployeeUnitHistory` SELECT/INSERT only; `PasswordResetToken` SELECT/INSERT/UPDATE/DELETE; `SystemConfiguration` SELECT; `_prisma_migrations` nothing. No DELETE and no TRUNCATE on any data table; no UPDATE on the guarded columns (a unit's Organization; a session's owner, start, day, zone, unit, Organization). The role's timeouts (statement 5 s, lock 3 s, idle-in-transaction 10 s) are set **for this database only**. As `hr_app`, nine forbidden statements (UPDATE/DELETE/TRUNCATE of the audit trail, DELETE of history and Organizations, UPDATE of `SystemConfiguration`, reading `_prisma_migrations`, `CREATE TABLE`) were each refused. Information: `hr_app` keeps the default PUBLIC `TEMP` privilege (security review finding F9; not changed, not part of the approved model).

## 7. Prisma validation and drift (verified)

`prisma validate`: valid. `prisma migrate status`: up to date. `prisma migrate diff` against `schema.prisma`: **11 statements, exactly the known ones** (9 `DROP CONSTRAINT ..._same_organization_fkey` + `DROP INDEX User_email_trgm` / `User_name_trgm`: objects Prisma cannot describe; never to be applied). Nothing else.

## 8. Backend connectivity (verified)

With the unchanged `.env` (only `PORT` overridden), `node src/server.js` started, answered 401 to an anonymous request, answered 401 `INVALID_CREDENTIALS` to a login of an unknown account (so it reached the database and queried it), and `pg_stat_activity` showed its connection as `hr_app` -> `hrms-system-db`. No configuration points to `hr_system` any more (`.env`: 0 lines; repository: only the historical Phase 6 and Phase 7 reports mention it, as it was then). Your own `npm start` (started 13:20) held an `hr_app` connection to `hrms-system-db` when I looked at 13:24; it was no longer running when I finished.

## 9. SUPER_ADMIN bootstrap

**Done by you, not by me.** At 13:21:44 (after my verification and before my rehearsal) the existing command `npm run bootstrap:super-admin` created the SUPER_ADMIN of `hrms-system-db` from the `.env` settings (audit row `SUPER_ADMIN_BOOTSTRAPPED`, actor: the system, no request id, address none = CLI origin; e-mail and name equal the `.env` values). At 13:24:08 the account replaced its one-time password through the application (`USER_PASSWORD_CHANGED`, from `::1`; `mustChangePassword` now `false`, `tokenVersion` 1): the forced-change flow therefore worked on the real database. I did not log in as that account, did not use its credential, did not change it. I ran the command **once more** on the real database to prove repetition is safe: exit code 2, "A SUPER_ADMIN already exists: nothing was changed", no credential in the output, and the user row (`updatedAt` included) and the audit count identical before and after.
Concurrent execution was proven on a throw-away database (section 11): four bootstrap processes at the same moment -> exactly one created (exit 0), three refused (exit 2).

## 10. First Organization + first unit + initial ADMIN

**Not created in `hrms-system-db`.** Creating it needs your SUPER_ADMIN's credential and, by design, cannot be undone (Organizations are never deleted, the audit trail is append-only, and I may not disable the protections to clean up). The exact workflow was run on a throw-away database built with the same commands: `POST /api/organizations` -> 201 with its first unit and its initial ADMIN in one request (database: 1 Organization, 1 active root unit, 1 ADMIN without unit who must change the password); a duplicate ADMIN e-mail is a clean 409 and leaves nothing behind; the new ADMIN gets 403 on everything until the password is replaced. You can do the same in the application as SUPER_ADMIN.

## 11. Functional verification

Because test data can never be removed cleanly from the real database (append-only audit and history, no deletes, protections that must stay on), the workflows were run on **a throw-away database built from scratch with the repository's own tools** (`CREATE DATABASE`, `migrate deploy`, `db-roles.sql`), which was dropped afterwards, plus read-only and rolled-back probes on the real one.

* **End-to-end rehearsal: 80 of 80 checks pass** (the real bootstrap CLI, the real server as `hr_app`, the real HTTP API): concurrent bootstrap; forced password change; Organization + first unit + initial ADMIN; sub-units; case-insensitive sibling names; hierarchy cycle refused; MANAGER and EMPLOYEEs created; an ADMIN cannot create an ADMIN; manager assignment and employee transfer through their endpoints, no-op repeat, **history rows written by the database** (2 + 2); attendance check-in with the zone of the database and the unit snapshot; second check-in 409; **8 simultaneous check-ins -> exactly one session**; check-out; a second session on the same day refused; ADMIN/SUPER_ADMIN cannot check in; correction with reason (only the check-out changes; day, zone, snapshot intact); cross-Organization correction 404 and audited; audit trail has every expected action and **no credential**; other Organization isolated (404/404/400/403); as `hr_app`, rewriting the audit trail, deleting sessions, rewriting a snapshot or history, changing a unit's Organization are refused; **even the owner role cannot update/delete the audit trail or rewrite a snapshot** (triggers); the server log of the run holds no credential or hash.
* **Whole backend suite against that database** (`TEST_DATABASE_URL` = the throw-away database; the guard refuses the real one): **1391 tests, 1388 pass, 0 fail, 0 skipped, 3 todo**, 159.6 s.
* On the real database: connectivity, catalog, privileges, constraint/permission probes in rolled-back transactions (sections 5-8).

## 12. Files changed

* `backend/.env` (ignored by git, your runtime file): **only the database name** in `DATABASE_URL` and `MIGRATE_DATABASE_URL` (`hr_system` -> `hrms-system-db`); credentials and every other setting untouched (checked key by key).
* `backend/.env.example`: the two URLs now name `hrms-system-db` (placeholders only).
* `backend/README.md`: database creation (`createdb ... hrms-system-db`, quoting note), the `db execute` command **corrected** (it needs `--schema prisma/schema.prisma` with the installed Prisma; the old text fails with "Either --url or --schema must be provided"), the "migrating a real database" sentence.
* `backend/prisma/db-roles.sql`: **one comment line** (the same command correction); no statement changed.
* `backend/tests/integration/test-database-config.unit.test.js`: the fixture name `hr_system` -> `hrms-system-db` (5 places); 14/14 pass.
* New: this report. **No migration, no schema, no source file, no endpoint changed.**

## 13. Failures, deviations, unresolved

1. **Deviation (section 8):** the focused functional tests were not executed with persistent writes on `hrms-system-db` itself; they ran on a throw-away database built identically (and the suite harness refuses non-`*_test` databases by design). Reason above (section 11).
2. **Deviation (section 7):** the bootstrap on the real database was run by you; I verified it afterwards (audit rows, e-mail/name match, repeat refused).
3. **My mistake:** an early `grep` of `.env` printed the two database URLs **including the local development password** (the same 8-character password for `hr_app` and `postgres`) into this session's transcript. Treat it as exposed: set strong, **different** passwords for `hr_app` and the migration role (the same password for both defeats the least-privilege split) - this needs your action (`ALTER ROLE ... PASSWORD`) and the matching `.env` change.
4. A first rehearsal clone (a template copy of `hrms-system-db`) was made before I knew you had bootstrapped; it therefore contained a copy of your account row. I dropped it at once and rebuilt the rehearsal from an empty database. It was dropped after use; the debris check found 0 leftover schemas or `hr_it_*` roles.
5. `.env` still has `COMPANY_TIMEZONE` (ignored; the server warns at startup: remove it), `SEED_ADMIN_*` (legacy seed, **not run**), and `BOOTSTRAP_SUPER_ADMIN_PASSWORD` (the one-time credential is already replaced, but the README advises removing it from every file). I left your `.env` otherwise untouched.
6. The migration role is a superuser (accepted for development by the README); a non-superuser owner is advisable in production.

## 14. Phase 7 deferred decisions - status: all still open, nothing implemented

| Item | Status |
|---|---|
| `JWT_SECRET` unique and unpredictable | The value in `.env` is 96 hex characters (the format of the README generator), not the placeholder, not the `.env.example` text. Its uniqueness and its production use remain your responsibility; the startup check still only tests the length (F1). |
| Audit IP address privacy and retention | Open (decision). `ipAddress` is recorded from the connection address. |
| Reverse-proxy trust (`trust proxy`) | Open. Not configured. |
| F4 self e-mail change without re-authentication | Open, unchanged. |
| F3 refused-request audit volume | Open, unchanged. |
| F6 initial account password policy | Open, unchanged. |
| D3 NUL byte in a search or a name | Open, documented low-severity defect (2 `todo` tests). |

## 15. Final status

**INITIALIZATION SUCCESSFUL** - `hrms-system-db` exists, holds exactly the 29 approved migrations (checksums equal to the files), a catalog identical to a fresh application of them, the approved permission model for `hr_app`, one bootstrapped and already password-changed SUPER_ADMIN, and no other data; the backend connects to it; `hr_system` is gone. The application is **not** declared production-ready.
