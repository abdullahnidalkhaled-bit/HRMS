# AuditLog protection: who can change the audit trail, and what stops them (reference)

Backend and database only. Everything here was checked against the live database `hrms-system-db` (read-only queries), against a **restored copy** of it (where the destructive statements were run and rolled back), against
`prisma/schema.sql`, `prisma/db-roles.sql`, `prisma/schema.prisma`, against the SQL that was applied ([`AUDITLOG-APPLIED-CHANGES.sql`](AUDITLOG-APPLIED-CHANGES.sql), the fifth change, on top of
[`PHASE-10-APPLIED-CHANGES.sql`](PHASE-10-APPLIED-CHANGES.sql), its successors and [`ATTENDANCE-APPLIED-CHANGES.sql`](ATTENDANCE-APPLIED-CHANGES.sql)) and against `tests/security/audit-log-protection.integration.test.js`.
Where an older document ([the README](../README.md), [ATTENDANCE.md](ATTENDANCE.md), [PHASE-10-FINAL-REPORT.md](PHASE-10-FINAL-REPORT.md)) calls the owner's `TRUNCATE` of `"AuditLog"` a pending decision, **this
file wins**: it was *not* refused for the owner before the fifth change, and it is now, with the limits in [section 6](#6-what-this-does-not-protect-the-residual). (The README also said that `TRUNCATE` of the two append-only
*history* tables is refused "for everybody, the owner included": that was never true for the owner and is corrected there; the residual about the other tables is in section 6.)

> **In one paragraph.** The application role (`hr_app`) could never empty or rewrite the trail, and still cannot. The role that **owns** the tables, `postgres`, which is a **superuser**, could empty it with one statement
> (directly, or through a `CASCADE` from `"User"`, `"OrgUnit"` or `"Organization"`) and could skip the row-level trigger in `session_replication_role = replica`. After the fifth change a statement-level trigger refuses
> `TRUNCATE` for every role and both triggers fire in every session. **What no privilege or trigger can do** is stop the owner or a superuser from switching the protection off on purpose (`ALTER TABLE … DISABLE TRIGGER`,
> `DROP TRIGGER`, `DROP TABLE`): the guarantee is against accident, against every other role, and against the cascade and replica-role routes. It is **not** a guarantee against the owner, and no document or test claims it is.

Contents: [1 Summary](#1-summary) · [2 Roles and privileges](#2-roles-and-privileges) · [3 The layers](#3-the-layers-of-protection) · [4 Before and after](#4-previous-state-and-final-state-measured) ·
[5 The fifth change](#5-the-fifth-live-change-how-it-was-made-and-verified) · [6 What this does not protect](#6-what-this-does-not-protect-the-residual) · [7 Test fixtures](#7-test-fixtures-and-how-the-suite-empties-the-trail) ·
[8 Recommendations](#8-recommendations-decisions-for-the-owner-not-implemented) · [9 Tests](#9-tests) · [10 See also](#10-see-also)

## 1. Summary

| | Before the fifth change | After |
|---|---|---|
| `hr_app` (what the API runs as) | `SELECT`, `INSERT` only; refused for `UPDATE`, `DELETE`, `TRUNCATE` by privilege | **unchanged** |
| the owner role (`postgres`, a superuser) `UPDATE` / `DELETE` | refused by the row-level trigger `AuditLog_append_only` (SQLSTATE `42501`) | unchanged |
| the owner role `TRUNCATE "AuditLog"` | **succeeded** | **refused** (`42501`, `AuditLog is append-only: TRUNCATE is not allowed`) by the new trigger `AuditLog_no_truncate` |
| the owner role `TRUNCATE "User"`, `"OrgUnit"` or `"Organization"` `… CASCADE` (reaches `"AuditLog"` through its foreign keys) | **succeeded** | **refused** (the same trigger fires for every table a cascade touches) |
| the owner role in `session_replication_role = replica`: `TRUNCATE`, `DELETE`, `UPDATE` | **all succeeded** (the row trigger was enabled for origin sessions only) | **all refused** (both triggers are `ENABLE ALWAYS`) |
| the owner role switching a trigger off, dropping it, or dropping the table | allowed | **still allowed** (the residual, [section 6](#6-what-this-does-not-protect-the-residual)) |
| triggers in the database | 30 | 31 |
| rows of `"AuditLog"` | 57 | 57, with the same checksum |

## 2. Roles and privileges

The tiers of the question "who can do what" collapse in this deployment, because the owner **is** a superuser. They are separated here so that nobody reads a guarantee into a role that does not have it.

| Role | Kind | Used by | On `"AuditLog"` | Can it empty or rewrite the trail? |
|---|---|---|---|---|
| `hr_app` | **application**: `LOGIN`, not superuser, no `CREATEDB`, `CREATEROLE`, `REPLICATION` or `BYPASSRLS`; no role memberships; owns **no** object in `public`; per-role settings are timeouts only (`statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`) | the running API and the cleanup job (`DATABASE_URL`) | `SELECT`, `INSERT` (table level and every column); no `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER`; cannot `ALTER` or `DROP` anything it does not own, cannot `SET session_replication_role` | **no**: every route is refused (`42501`) |
| `postgres` | **owner and administrative**: `LOGIN`, **superuser** (`CREATEDB`, `CREATEROLE`, `BYPASSRLS`); owns every table and function | operators: `psql`, `pg_dump`, the applied-change scripts, the test harness against `hr_test`. The URL for it (`MIGRATE_DATABASE_URL`) is read by **no file** under `src`, `prisma` or `scripts` | all privileges (`arwdDxtm`) | not by a plain statement (the triggers refuse it); **yes, by deliberately switching a trigger off or dropping the table** |
| a superuser | the same role here | | privilege checks do not apply to it at all | as the owner |
| `hr_test`, `kh` | other roles on the server (`hr_test` can log in; `kh` cannot); neither is superuser | the test database; nobody | **none**: the table's ACL lists only the owner and `hr_app` | no privilege |
| the integrity role | **tests only**: a non-superuser the harness creates (`h.integrityClient`) that may write and delete rows of `Organization`, `OrgUnit` and `User`; it does not exist in the live database | `tests/database` | **none at all** (not even `SELECT`) | no privilege |

The access control list of the table, read from the live database: `{postgres=arwdDxtm/postgres, hr_app=ar/postgres}`. There is no row-level security policy, no rule, no view that depends on the table, no default privilege and no
`SECURITY DEFINER` function in `public`. Foreign keys **from** `"AuditLog"` to `"User"` (`actorId`, `subjectUserId`) and `"Organization"` (`organizationId`) are `ON DELETE RESTRICT ON UPDATE CASCADE`; none points **to**
`"AuditLog"`.

## 3. The layers of protection

| Layer | What it does | Applies to |
|---|---|---|
| **Privileges** (`prisma/db-roles.sql`) | the application role has `SELECT` and `INSERT` on the table and on every column; nothing else. `db-roles.sql` also removes drift: a privilege the role collected over time is revoked | `hr_app` |
| **`AuditLog_append_only`** | `BEFORE DELETE OR UPDATE … FOR EACH ROW`, function `audit_log_is_append_only()`, `RAISE EXCEPTION 'AuditLog is append-only: % is not allowed'` (`42501`) | every role, the owner included; since the fifth change **`ENABLE ALWAYS`** |
| **`AuditLog_no_truncate`** (fifth change) | `BEFORE TRUNCATE … FOR EACH STATEMENT`, the **same function** (`TG_OP` is `TRUNCATE`; the message is `AuditLog is append-only: TRUNCATE is not allowed`). PostgreSQL fires a `TRUNCATE` trigger on **every table a statement truncates**, a `CASCADE` included, so `TRUNCATE "User" CASCADE` is refused when it would reach the trail. `ENABLE ALWAYS` | every role |
| **`ENABLE ALWAYS`** on both triggers | an ordinary trigger (`tgenabled = 'O'`) does not fire in a session with `session_replication_role = replica`, which is how a superuser skips triggers; an `ALWAYS` trigger (`'A'`) does | the replica-role route |
| **Foreign keys `RESTRICT`** | a user, an Organization or a unit that has audit rows cannot be deleted | everybody |
| **Atomic audit writes** (services) | a row is written in the transaction of the change; if either fails, neither exists | the application |

A row-level trigger **never fires on `TRUNCATE`**: that is why `AuditLog_append_only` alone could not protect the trail from it, and why the earlier statements in the README were wrong for the owner.

The function `audit_log_is_append_only()` is not `SECURITY DEFINER`, takes no argument, and always raises. Nothing is written when it raises, so nothing needs undoing.

## 4. Previous state and final state (measured)

Measured on a scratch database restored from a verified `pg_dump` of the live database (57 audit rows), by real statements run as the real roles, each inside a sub-transaction that is always rolled back: **nothing was kept**, and after each run the
table still had 57 rows with the same checksum. The destructive statements were **not** run on the live database.

| Statement | owner, **before** | owner, **after** | `hr_app`, before and after |
|---|---|---|---|
| `TRUNCATE "AuditLog"` | succeeded | refused `42501` (trigger) | refused `42501` `permission denied for table AuditLog` |
| `TRUNCATE "User" CASCADE` | succeeded (the notices list `"AuditLog"` among the cascaded tables) | refused `42501` (trigger) | refused `42501` `permission denied for table User` |
| `TRUNCATE "Organization" CASCADE`, `TRUNCATE "OrgUnit" CASCADE` | succeeded | refused `42501` (trigger) | refused (same, by privilege) |
| `DELETE FROM "AuditLog"` | refused `42501` (trigger) | refused `42501` (trigger) | refused `42501` (privilege) |
| `UPDATE "AuditLog" SET …` | refused `42501` (trigger) | refused `42501` (trigger) | refused `42501` (privilege) |
| the same three in `session_replication_role = replica` | **all succeeded** | **all refused** `42501` (trigger) | `hr_app` cannot `SET session_replication_role` (`42501 permission denied to set parameter`) |
| `INSERT` of a new audit row | succeeded | succeeded | succeeded |
| `SELECT count(*)` | n/a | n/a | succeeded |
| `ALTER TABLE … DISABLE TRIGGER` (one trigger or `ALL`), `DROP TRIGGER`, `DROP TABLE` | allowed (it owns the table) | **allowed** | refused `42501` `must be owner of table AuditLog` |

What the tests add on top (`tests/security/audit-log-protection…`, real roles, a schema built from `prisma/schema.sql`): the variants `TRUNCATE ONLY`, `RESTART IDENTITY`, `CONTINUE IDENTITY`, `DELETE … USING`, `MERGE`,
`INSERT … ON CONFLICT DO UPDATE`; a refused cascade leaves **every** table's rows and checksum unchanged; and the owner's deliberate bypass, asserted inside transactions that are rolled back ([section 6](#6-what-this-does-not-protect-the-residual)).

## 5. The fifth live change: how it was made and verified

Procedure, as for the earlier changes (README, "How a change is made"):

1. **Inspection** of the live database, read-only: owner, ACL, triggers, event triggers (none), role attributes and memberships, default privileges (none), functions that mention the table, foreign keys.
2. **A fresh backup**, `pg_dump -Fc` with the PostgreSQL 19 client, in `Desktop\HRMS-DB-Backups\hrms-system-db-before-auditlog-*` (about 132 KB) with the live row counts beside it. It was **restored into a scratch database**
   and compared: identical row counts and identical structure digests (tables, columns, constraints, indexes, triggers, functions).
3. **Rehearsal** on that restored copy: the destructive statements of [section 4](#4-previous-state-and-final-state-measured) before the change, the change itself, the same statements after it.
4. **Verification that the live database was unchanged since the backup** (structure digests and row counts equal), then **the change on the live database**: one transaction, `psql -v expected_db=hrms-system-db`, a guard that
   refuses to run on any other database, preconditions (the row-level trigger present and in its origin state, the new trigger absent, exactly 30 triggers, the function present), the rows counted and checksummed, the three
   statements (`CREATE TRIGGER`, `ENABLE ALWAYS` twice), postconditions (both triggers `A`, the new one statement-level, `BEFORE`, `TRUNCATE`; 31 triggers; **the same number of rows and the same checksum; the privileges of
   `hr_app` on `"AuditLog"` unchanged**). Nothing in it reads a row's content except to checksum it, and it writes, deletes or truncates no row.
5. **Verification on the live database with non-destructive queries only**: 31 triggers; `AuditLog_append_only` (row, `BEFORE`, `DELETE`+`UPDATE`) and `AuditLog_no_truncate` (statement, `BEFORE`, `TRUNCATE`) both `enabled = 'A'`, the
   same function; 57 rows with the checksum they had before; `hr_app` `SELECT` and `INSERT` only, owner of nothing, none of the powerful role attributes; the structure digests **identical to the rehearsed copy**; the only digest that
   changed against the backup is the triggers' (30 to 31).
6. **The structure snapshot** `prisma/schema.sql` was regenerated from the live database (the diff is the header line and the two trigger lines), `prisma/schema.prisma` and `prisma/db-roles.sql` comments were brought equal, and
   [`AUDITLOG-APPLIED-CHANGES.sql`](AUDITLOG-APPLIED-CHANGES.sql) records the SQL (documentation, not a migration: its preconditions refuse a database that already has the change).

There is no alternative migration system and no new runner: the change is one psql script, as before.

## 6. What this does not protect: the residual

Said plainly, because a trigger is not a lock:

* **The owner and any superuser can switch the protection off on purpose**: `ALTER TABLE "AuditLog" DISABLE TRIGGER …`, `DROP TRIGGER`, `DROP TABLE`. A test asserts it (inside rolled-back transactions, named
  *RESIDUAL: the table owner can deliberately switch the protection off (documented limitation)*): after disabling a trigger the owner can truncate, delete or rewrite the trail. **No PostgreSQL privilege or trigger can stop
  the role that owns the table**, and a superuser bypasses privilege checks entirely. Here the owner **is** a superuser, so there is no weaker "owner but not superuser" tier to rely on.
* `ENABLE ALWAYS` closes **one** bypass (`session_replication_role = replica`). It does not stop `DISABLE TRIGGER`.
* **Not covered, and not tested**: `pg_restore --disable-triggers` on a data-only restore (a superuser tool that disables triggers by design), event triggers, file-level or replication access to the data directory, a restore of
  an older backup over the database, and anything that happens outside SQL.
* The protection is **against accident** (a stray `TRUNCATE`, a `CASCADE`, a test script pointed at the wrong database), **against every other role**, and **against the cascade and replica-role routes**. It is a strong
  reason for a deliberate act to be needed; it is **not** tamper-proof evidence against a hostile owner.
* **Only `"AuditLog"` has a `TRUNCATE` trigger** (the only one in `prisma/schema.sql`). The other append-only tables, `"ManagerAssignmentHistory"` and `"EmployeeUnitHistory"`, refuse `UPDATE` and `DELETE` for the owner by trigger and
  `TRUNCATE` by **privilege** for the application role, but the owner's `TRUNCATE` of them (and of `"Attendance"` and every other table) is **not intercepted**; this was not measured on the live database, it follows from the
  snapshot. A `TRUNCATE ... CASCADE` from `"User"`, `"OrgUnit"` or `"Organization"` **is** refused as a whole, because `"AuditLog"` is in its cascade set. Extending the same trigger to the two history tables is one statement each
  and is a decision for the owner (it was outside this phase, which was about the audit trail).
* Rows can still be **added**: the trail is append-only, not signed. An application bug or a compromised application credential can write misleading rows (`INSERT` is what the application needs).

## 7. Test fixtures and how the suite empties the trail

The harness used to empty its disposable schemas with `TRUNCATE "AuditLog", … CASCADE` as the owner, which the new trigger refuses (as it must). A fixture that has to start from nothing now calls
**`h.truncateTables(list, { restartIdentity })`** (`tests/support/db.js`): in **one transaction** it switches **only `AuditLog_no_truncate`** off (when it exists), runs the `TRUNCATE … CASCADE`, and turns it back on with
`ENABLE ALWAYS`; if the `TRUNCATE` fails the transaction rolls back and the trigger is untouched. `h.reset()` uses it. The ten cleanups that were direct `TRUNCATE` statements (nine files under `tests/database/` and one inside a
test body) were changed to the helper; **no assertion changed**. A test that asserts the *refusal* runs `TRUNCATE` itself, as the role under test. The helper only ever touches a **test schema** (the connection's `search_path`),
never `hrms-system-db`.

This is also the shape of the owner's deliberate bypass: an operator who must empty the trail of a **throw-away** database does the same three steps (`DISABLE TRIGGER`, `TRUNCATE`, `ENABLE ALWAYS TRIGGER`) knowingly. It is not a
procedure for `hrms-system-db`.

Two existing tests that pinned the **old state** were updated to the new facts (nothing weakened): `tests/database/restricted-role` (the trigger's `enabled` is `'A'`, no longer `'O'`; the new trigger's definition; the
application role cannot disable or drop either trigger) and `tests/integration/database.integration` (31 triggers).

## 8. Recommendations (decisions for the owner, not implemented)

None of these is required by the approved decisions; each changes how the database is operated, so they are yours.

1. **Do not use the superuser for day-to-day work.** Create a non-superuser **owner** role for the tables and for routine administration and keep `postgres` for emergencies. It does not stop an owner from disabling a trigger, but it
   removes `session_replication_role`, `pg_restore --disable-triggers` and privilege bypass from everyday reach, and it makes the trigger's `ENABLE ALWAYS` meaningful. (A change of ownership of every object is a deployment change
   of its own and was not made here.)
2. **Restrict who holds the owner and superuser credentials**, and keep `MIGRATE_DATABASE_URL` out of any process that does not need it (nothing in `src`, `prisma` or `scripts` reads it today).
3. **Ship the audit rows or the database log off the database** (log shipping, `pgaudit`, WAL archiving to storage the database's own administrators cannot rewrite). Only a copy the owner cannot reach is evidence against the owner.
4. **Keep verified backups** and test a restore (this work did for the change it made).
5. **An event trigger** that blocks `DROP TABLE` or `DISABLE TRIGGER` on `"AuditLog"` was considered and **not** built: it is database-level (it would have to be created per database, not per test schema, so the harness could not
   build it with the snapshot), it cannot see the target of a `ddl_command_start` command without extra machinery, and a superuser can disable an event trigger. It would raise the cost of the deliberate act, not remove it.

## 9. Tests

`tests/security/audit-log-protection.integration.test.js` (30 tests, real roles: the owner, `h.runtimeClient`, `h.integrityClient`):

| Section | What it proves |
|---|---|
| 1 | every route to emptying or rewriting the trail is refused `42501` for each role, with nothing changed: `TRUNCATE` (plain, `ONLY`, `RESTART IDENTITY`, `CONTINUE IDENTITY CASCADE`, and the cascades from `"User"`, `"OrgUnit"`, `"Organization"`, alone and combined), `DELETE` (all rows, one, `USING`, `MERGE`), `UPDATE` (every column, `INSERT … ON CONFLICT DO UPDATE`, `MERGE`); in `session_replication_role = replica` the owner is refused too (a control shows an ordinary trigger *would* be skipped); a refused cascade is atomic; a table that does not reach the trail can still be truncated |
| 2 | rows written through the real API are byte-identical after every attempt; the trail keeps appending |
| 3 | the application role appends and reads; a failing audit write undoes the change and a failing change leaves no audit row; the audit reads that endpoints allow still work |
| 4 | the catalog: exactly the two triggers, both `A`, exact definitions, the same function, not `SECURITY DEFINER`; no rule, no policy; the privilege matrix for the application and integrity roles (table and column level); 16 DDL and role statements refused for them |
| 5 | **the residual**: the owner can disable or drop either trigger and then truncate, delete or rewrite, or drop the table, in rolled-back transactions; afterwards the data and the protection are back |
| 6 | `h.truncateTables` empties the trail and re-enables the trigger `ALWAYS`; a failure rolls back and leaves it `A` |
| 7 | a schema built from `prisma/schema.sql` contains both triggers, both `ENABLE ALWAYS` lines and the function; 31 triggers, 33 functions |

Sensitivity was checked by running the file against a simulated pre-change protection (a throw-away preload, nothing on disk): 14 of 30 failed without the truncate trigger and 9 without `ALWAYS`. The role-based tests for the
application and integrity roles pass in the old state, correctly: those roles were already refused by privilege. The older audit tests (`tests/audit/phase2-audit`, `phase10-audit`, `tests/subscriptions/audit`,
`tests/database/restricted-role`) still prove the application-role side and the row-level trigger. The exact counts of the full-suite runs are in the final report of the task.

## 10. See also

* [SECURITY-FINALIZATION.md](SECURITY-FINALIZATION.md): the rest of the security finalization (NUL-byte input, the approved decisions I1 to I6 at each layer, tenant isolation, the deviations that were found and fixed).
* [../prisma/db-roles.sql](../prisma/db-roles.sql): the privileges of the application role (the `"AuditLog"` row describes both triggers).
* [AUDITLOG-APPLIED-CHANGES.sql](AUDITLOG-APPLIED-CHANGES.sql): the SQL that was applied.
