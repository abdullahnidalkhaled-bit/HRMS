# Attendance: business logic, authorization and database integrity (reference)

Backend and database only. Everything here was checked against the code (`src/modules/attendance/*`, `src/utils/permissions.js`, `src/utils/modules.js`, `src/utils/toAppError.js`, `src/utils/audit.js`,
`src/middlewares/requireModule.js`), against `prisma/schema.prisma`, `prisma/schema.sql` and `prisma/db-roles.sql`, against the SQL that was applied to `hrms-system-db`
([`ATTENDANCE-APPLIED-CHANGES.sql`](ATTENDANCE-APPLIED-CHANGES.sql), the fourth change, on top of [`PHASE-10-APPLIED-CHANGES.sql`](PHASE-10-APPLIED-CHANGES.sql) and its two successors) and against the tests under
`tests/attendance/` and `tests/database/`. Where an older document ([the README, Phase 5 and Phase 10](../README.md), [PHASE-10-AUTHORIZATION-AND-DATABASE.md](PHASE-10-AUTHORIZATION-AND-DATABASE.md)) says something
different about attendance, **this file wins** (the statements affected there are marked *Superseded*). The later security finalization (the audit trail's `TRUNCATE` protection, NUL-byte input, the verification of I1 to I6)
is in [SECURITY-FINALIZATION.md](SECURITY-FINALIZATION.md) and [AUDIT-PROTECTION.md](AUDIT-PROTECTION.md); it changed no attendance rule.

Contents: [1 Scope](#1-overview-and-scope) · [2 Rules and lifecycle](#2-business-rules-and-the-session-lifecycle) · [3 Accidental check-out, retry, void](#3-the-accidental-check-out-the-retry-and-the-void) ·
[4 Corrections](#4-corrections) · [5 Work date and time](#5-work-date-time-zone-and-clock) · [6 Authorization](#6-authorization-and-tenant-isolation) · [7 Modules](#7-module-enforcement) ·
[8 Database](#8-database-constraints-indexes-and-triggers) · [9 Concurrency](#9-transactions-and-concurrency) · [10 Audit](#10-audit) · [11 API](#11-api-reference) ·
[12 Contract changes](#12-api-contract-changes-that-affect-the-future-frontend) · [13 Limitations](#13-known-limitations) · [14 Tests](#14-test-coverage)

## 1. Overview and scope

Attendance records **work sessions**: a MANAGER or an EMPLOYEE checks in and out for themselves; an ADMIN reads the attendance of the Organization and corrects a session's check-out; a MANAGER reads their own and their
team's. Every time comes from the database clock, every day is computed by the database in the company's time zone, and PostgreSQL repeats every rule that matters so that it holds for any writer, not only for the service.

| In scope (this document) | Not in scope |
|---|---|
| The five endpoints under `/api/attendance` (section 11), their rules, authorization, module gate, audit, concurrency | **The frontend and the Postman collection**: neither was changed by this work (section 12 lists what the frontend must do) |
| The database objects of `"Attendance"` and the configuration it reads (`"SystemConfiguration"`) | **ADMIN recovery** (a temporary password for a locked-out ADMIN): explicitly deferred, not implemented |
| The cleanup job `npm run attendance:close-stale` | **Aggregations**: there are **none**. The API computes no hours, no totals, no averages. The only number it computes is `meta.total`, a count of the same rows the page is cut from. Any "worked hours" figure is the client's own calculation over `checkInAt` / `checkOutAt` |
| | Subscriptions and modules themselves: see [SUBSCRIPTIONS-AND-MODULES.md](SUBSCRIPTIONS-AND-MODULES.md); attendance is only their reference consumer |

## 2. Business rules and the session lifecycle

### The rules

1. **Who records.** Only a MANAGER or an EMPLOYEE, **for themselves**. `POST /check-in` and `POST /check-out` take no user id; a body or query that names a user, a time, a day, a zone, a unit, an Organization or a void is ignored
   (nothing is validated and nothing is believed). An ADMIN and a SUPER_ADMIN do not check in or out: `403 FORBIDDEN`.
2. **One open session per user.** A second check-in while one is open is `409 ALREADY_CHECKED_IN`.
3. **One session per user and work date**, open or closed, forgotten or not, *except a voided one* (section 3): a second check-in on the same work date is `409 ALREADY_RECORDED_FOR_DATE`.
4. **Time is the database's.** The client sends no time. See section 5.
5. **A forgotten session** (open for at least **16 hours**, inclusive) no longer blocks a check-in and is **closed by the system at exactly check-in + 8 hours** (`autoClosed = true`), never stretched to "now". Both numbers
   are the defaults of `ATTENDANCE_STALE_AFTER_HOURS` (16) and `ATTENDANCE_AUTO_CLOSE_AFTER_HOURS` (8): whole hours from 1 to 720, the second not larger than the first, anything else stops the startup. They live in
   `src/modules/attendance/attendance.rules.js` as two SQL fragments (`isStaleAt`, `autoCheckOutAt`) shared by the check-in, the check-out and the cleanup job, so the three cannot disagree. The closing instant is
   `GREATEST(checkInAt, LEAST(checkInAt + 8 h, now))`: never before the check-in, never after the moment of closing. Who closes it first wins; the others find nothing to do: the **next check-in** of that employee, their
   **check-out**, or the **cleanup job**. The 16 h / 8 h pair is an example from the audit that needs a business decision (night shifts, per-unit hours); it is not a company policy.
6. **A short session is accidental** and voided by its own check-out (section 3). The threshold is `SystemConfiguration."accidentalCheckoutSeconds"`: default **10**, CHECK **1 to 60**, **inclusive to the millisecond**
   (10.000 s is voided, 10.001 s is an ordinary session). It is changed only by the owner role, with one statement, and applies to the next check-out:
   `UPDATE "SystemConfiguration" SET "accidentalCheckoutSeconds" = 15;`. The application role can only read it.
7. **A session is never deleted** (the application role has no DELETE on `"Attendance"`; a voided session is undeletable for every role) and its owner, Organization, unit snapshot, check-in, work date and zone never change.
8. **The sessions of one user never overlap**: `[checkInAt, checkOutAt)`, an open session running to infinity; back to back (check-out = next check-in) is fine (section 8).
9. **A correction** changes only the check-out and only an ADMIN makes it (section 4).

### Session states

A session is one row. Its state is read from four columns:

| State | `checkOutAt` | `autoClosed` | `correctedAt` | `voidedAt` / `voidReason` | Counts in lists and totals |
|---|---|---|---|---|---|
| **Open** | NULL | false | NULL | NULL | yes (listed with `checkOutAt: null`) |
| **Closed** (normal check-out) | set, >= `checkInAt` | false | NULL | NULL | yes |
| **Auto-closed** (forgotten) | check-in + 8 h (clamped) | **true** | NULL | NULL | yes |
| **Corrected** (an ADMIN set the check-out) | set | false | set | NULL | yes |
| **Voided** (accidental check-out) | set | false | NULL | set / `ACCIDENTAL_CHECK_OUT` | **no**, unless asked for by who may see it |

The database refuses every other combination (`Attendance_auto_closed_has_checkout`, `Attendance_void_columns_together`, `Attendance_void_is_a_plain_closed_session`: a voided row is closed, not auto-closed, not corrected and not
a legacy row).

### Transitions

| From | Event | To | Who | Details |
|---|---|---|---|---|
| (nothing) | check-in | Open | the employee, for themselves | one `INSERT` with the snapshot (Organization, unit, zone) and the work date; audited `ATTENDANCE_CHECKED_IN` |
| Open, younger than 16 h | check-in again | (refused) | | `409 ALREADY_CHECKED_IN`, `details.checkInAt` |
| Open | check-out, longer than the threshold | Closed | the employee | `checkOutAt = now` (clamped to be >= `checkInAt`); audited `ATTENDANCE_CHECKED_OUT` |
| Open | check-out, within the threshold | **Voided** | the employee | only if the session is not forgotten, not legacy, and the user has **no voided session yet for this work date**; audited `ATTENDANCE_VOIDED` |
| Open, 16 h or older | the employee's next check-in, their check-out, or the cleanup job | Auto-closed | the system | `checkOutAt = check-in + 8 h` (clamped), `autoClosed = true`; audited `ATTENDANCE_AUTO_CLOSED` (no actor). A check-out of a forgotten session answers `200` with `autoClosed: true` and `voided: false`; it is never voided. After an automatic closure at a check-in, the INSERT is tried again: if the work date already has its session (the closed one itself, when it began today) the answer is `409 ALREADY_RECORDED_FOR_DATE`, **and the closure stays committed** |
| Open, Closed, Auto-closed, Corrected | correction | Corrected (closed) | an ADMIN of the Organization | section 4; audited `ATTENDANCE_CORRECTED` |
| Voided | anything | (refused) | | correction `409 ATTENDANCE_VOIDED`; the database refuses any change and any delete for every role |
| Closed (no voided session on that date) | check-in, same work date | (refused) | | `409 ALREADY_RECORDED_FOR_DATE`, `details.workDate` |
| Voided (on that date) | check-in, same work date | Open | the employee | **the retry**: allowed once per work date (section 3) |

## 3. The accidental check-out, the retry and the void

A session that its **own** employee closes within the threshold is **voided by that very check-out**: the same `UPDATE` that sets `checkOutAt` sets `voidedAt` (the database now) and `voidReason = 'ACCIDENTAL_CHECK_OUT'`.
The decision is taken **inside the check-out statement** (one CTE that locks the open row `FOR UPDATE`, computes the close time, the "forgotten" flag and the "void" flag, then updates), never by a failed insert and a fallback:
a failed statement ends a PostgreSQL transaction. The comparison is made on the value the row will hold, rounded to milliseconds as the `timestamp(3)` column stores it.

**Void behaviour**

- The row is **kept as an audit record** and is **excluded from every list, total and calculation** by the server (`voidedAt IS NULL` in the `where` of the page and of the count; `meta.total` is of the same set). Who may ask
  for it is section 6.
- It is **immutable** and **never deleted**: `UPDATE` and `DELETE` are refused for every role including the owner (trigger `Attendance_void_guard`: `UPDATE` -> `Attendance_void_is_immutable`, `DELETE` ->
  `Attendance_void_is_permanent`, both SQLSTATE `23514`). The trigger is row-level: a `TRUNCATE` or a `DROP` by the table owner is a privileged maintenance act that it does not intercept. *Update 2026-12-14:* this is still true of `"Attendance"` (no `TRUNCATE` trigger exists on it); only `"AuditLog"` got a statement-level `BEFORE TRUNCATE` trigger, see [AUDIT-PROTECTION.md](AUDIT-PROTECTION.md).
  A session is never **created** voided (`Attendance_void_only_at_check_out`), and a void is only accepted as the check-out of an open session that is not auto-closed, not corrected and no longer than the threshold
  (`Attendance_void_only_accidental`).
- **There is one reason code**, `ACCIDENTAL_CHECK_OUT` (CHECK `Attendance_void_reason_check`). A correction never voids, never grants a retry and never makes a second session for a day.
- A voided session is **not a session** for the other rules: it does not count for one-session-per-work-date, it does not overlap anything, it is not "the next session" of a correction, and an `ALREADY_RECORDED_FOR_DATE`
  answer never mentions it.

**The retry policy: one void, so one retry, per user and work date**

1. First check-in of the day, closed within the threshold: voided. The employee is free to check in again.
2. The retry (a second session of that work date) is accepted because the voided session does not count for `Attendance_one_session_per_workdate`.
3. If the retry is **also** closed within the threshold it is an **ordinary closed session**: the void flag requires "no voided session yet for this user and work date" (and the unique index
   `Attendance_one_void_per_workdate` makes a second voided session impossible for any writer).
4. A **third** check-in on that work date is `409 ALREADY_RECORDED_FOR_DATE`, like any second session of a day.

Two simultaneous retries: one `201`, the other `409`. A check-in at the same moment as the accidental check-out: `201` (after the void) or `409 ALREADY_CHECKED_IN`, never two open sessions or two voids (section 9).

## 4. Corrections

`PATCH /api/attendance/:id` with `{ "checkOutAt": "<ISO 8601 with an offset>", "reason": "<3 to 500 characters after trimming>" }` and nothing else (unknown fields are `400 VALIDATION_ERROR`).

| Rule | Behaviour |
|---|---|
| Who | **ADMIN only**, for sessions **recorded in their own Organization** (the Organization the session was recorded in, `Attendance.organizationId`). Not a SUPER_ADMIN, a MANAGER or an EMPLOYEE, not even for their own session: `403 FORBIDDEN` at the route |
| Another Organization's session | `404 NOT_FOUND`, the same answer as an unknown id, and audited as `ATTENDANCE_CORRECTION_DENIED` (reason `CROSS_ORGANIZATION`): ids of other Organizations cannot be probed |
| Voided session | `409 ATTENDANCE_VOIDED` (the database refuses it too). Checked before anything about the new value |
| Lower bound | `checkOutAt >= checkInAt`, else `400 INVALID_ATTENDANCE_INTERVAL`, `details.checkInAt` |
| Upper bound | `checkOutAt <= now` (the database clock at that moment), else `400 INVALID_ATTENDANCE_INTERVAL`. A correction never reaches into the future |
| No overlap | `checkOutAt` must not be after the check-in of the user's **next** non-voided session, else `400 INVALID_ATTENDANCE_INTERVAL`, `details.nextCheckInAt`. The service looks only at what is **committed**; a session that commits in between is caught by the exclusion constraint (section 8) and answered the **same** `400 INVALID_ATTENDANCE_INTERVAL` (without `details`), never with the database's text |
| Nothing to change | the same time as the current check-out of a session that is **not** auto-closed: `400 VALIDATION_ERROR` ("Nothing to update"). Confirming an automatic closure with the same time **is** a real correction (it marks it verified) |
| An open session | an ADMIN may close it with a correction (reason and audit included) |
| Effect | `checkOutAt` is set, `autoClosed` becomes `false`, `correctedAt` is the database clock. Owner, Organization, unit, check-in, work date and zone are untouched: the application role has no `UPDATE` privilege on them and the database refuses it for every other role |
| Compare-and-swap | the update is conditional on the `checkOutAt`, `autoClosed` and `correctedAt` that were read: two administrators (or an administrator and the employee, or the cleanup job) changing one session cannot overwrite each other unnoticed. The one that lost gets `409 CONFLICT` and must reload |
| Audit | `ATTENDANCE_CORRECTED` with `before`, `after` and the `reason`, written **in the same transaction**: if the audit row cannot be written the correction is not applied |

Checks run in this order: the session exists (`404`) -> may this ADMIN touch it (`404`, audited) -> is the module available (`403 MODULE_NOT_AVAILABLE`, audited) -> voided (`409`) -> then, **inside the transaction, under the
Organization's row lock**, the module again, the session again, the policy again, the bounds, the overlap, "nothing to update", and the update.

## 5. Work date, time zone and clock

- **One clock: PostgreSQL's.** `checkInAt`, `checkOutAt`, `voidedAt` and `correctedAt` come from the database, never from Node.js and never from the request. The columns are `timestamp(3) without time zone` holding **UTC**; the
  conversion is explicit (`now() AT TIME ZONE 'UTC'`), so it does not depend on the time zone of the server or the session. The session times of check-in and check-out are `now()`, which is the **start of the transaction**
  (see limitation 1 in section 13); the audit row's `createdAt` and the upper bound of a correction use `clock_timestamp()`, the real time of the call. In JSON every instant is an ISO 8601 UTC string (`...Z`).
- **`workDate` is the calendar date of `checkInAt` in the business time zone.** The zone is **data of the database**, the single row `SystemConfiguration."businessTimeZone"` (an IANA name known to PostgreSQL; seeded `UTC`;
  the application role can read it and never change it; the owner changes it with `UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Asia/Riyadh';`). The check-in is one statement that reads the zone, computes the work date with
  the SQL function `hr_work_date(timestamp, tz)` = `((t AT TIME ZONE 'UTC') AT TIME ZONE tz)::date`, and stores both the date and the zone (`timeZoneSnapshot`) with the session. Daylight saving time is PostgreSQL's.
- **The database repeats it for every writer** (trigger `Attendance_work_date_consistency`): on INSERT, `timeZoneSnapshot` must be the business zone and `workDate` must equal `hr_work_date(checkInAt, zone)`; on UPDATE,
  `workDate`, `checkInAt` and `timeZoneSnapshot` can never change (`Attendance_date_columns_are_final`).
- **A session that crosses midnight keeps the work date of its check-in.** So does an automatic closure whose check-in + 8 h falls on the next calendar day: closing changes no date.
- **Changing the zone affects new sessions only.** Existing sessions are history; they keep their date and zone and cannot be re-dated even by the owner. A report spanning a change sees both rules.
- **`from` / `to`** (`YYYY-MM-DD`, real calendar dates, `from <= to`, else `400 VALIDATION_ERROR`) filter on the **stored `workDate`**, both bounds **inclusive**.
- `workDate` is a date: in JSON it is the ISO string of that date at 00:00:00.000Z (the tests read its first ten characters); the `details.workDate` of `ALREADY_RECORDED_FOR_DATE` is `YYYY-MM-DD`.
- **The snapshot.** A session also records the Organization (`organizationId`) and the unit the employee belonged to at that moment (`orgUnitId`). A session checked in **before** `SystemConfiguration.attendanceSnapshotsSince`
  (the cutover of Phase 5: every historical row) may have no unit and never gets one; every later one must have a complete, current, active snapshot (section 8).

## 6. Authorization and tenant isolation

### The matrix

The gates run in this order, and a role is always judged **before** the module and before validation: `authenticate` (`401 UNAUTHENTICATED`; `403 PASSWORD_CHANGE_REQUIRED`; `403 ORGANIZATION_SETUP_REQUIRED`) ->
the per-user rate limit (`429 TOO_MANY_REQUESTS`) -> `authorize(roles)` (`403 FORBIDDEN`) -> `requireModule(ATTENDANCE)` (`403 MODULE_NOT_AVAILABLE`) -> `validate` (`400 VALIDATION_ERROR`) -> controller -> service.

| Endpoint | anonymous / bad token | SUPER_ADMIN | ADMIN | MANAGER | EMPLOYEE |
|---|---|---|---|---|---|
| `POST /check-in` | 401 | **403** | **403** | yes, for themselves | yes, for themselves |
| `POST /check-out` | 401 | **403** | **403** | yes; a voided check-out answers only `{ voided: true }` | yes; a voided check-out answers the session, `voided`, `voidedAt`, `voidReason` |
| `GET /me` | 401 | **403** | **403** (no attendance of their own) | their own sessions; **never a voided one**, `includeVoided` ignored | their own; their **own voided** ones with `includeVoided=true` |
| `GET /` | 401 | **403** | every session of their Organization; **voided ones with `includeVoided=true`**; may narrow with `userId` | their **own** sessions + sessions of **EMPLOYEES** recorded in the units of their **current subtree**; never another manager's, never a voided one (own included), `includeVoided` ignored | **403** |
| `PATCH /:id` | 401 | **403** | yes, in their own Organization; another Organization's session `404`; voided `409` | **403** | **403** |

- **SUPER_ADMIN is a platform identity** with no Organization: it has no access to any Organization's attendance at all. `permissions.organizationScope(SUPER_ADMIN)` throws `403`, so no query is ever built for it and an
  empty filter that could mean "everything" does not exist.
- **Voided visibility** is one function, `permissions.voidedAttendanceVisibility(actor)`: ADMIN -> `"organization"`, EMPLOYEE -> `"own"`, MANAGER -> `null` (interpretation **I2**, constant `MANAGER_SEES_VOIDED_ATTENDANCE = false`),
  anyone else -> `null`. `includeVoided=true` is honoured only when the viewer's scope matches the endpoint (`organization` for `GET /`, `own` for `GET /me`); otherwise it is **silently ignored** (no error, no voided row,
  no hint that one exists: the answer of a manager with and without the parameter is identical).
- **I1 (manager scope).** The manager's team list is their own sessions plus the sessions of users whose **current role is EMPLOYEE** and which were **recorded in a unit of the manager's current subtree** (the snapshot
  `orgUnitId`, `MANAGER_TEAM_ATTENDANCE_ROLES = [EMPLOYEE]`). A session without a unit snapshot (history) is never a manager's. A transfer moves nothing: the old manager keeps the past, the new one gets only what is recorded
  after. Filtering by `userId` can only narrow the set.
- **I6** (a manager sees the *account information* of the other managers of their own unit and of the units below it) concerns `/api/users`, never attendance.
- Nobody records, closes, corrects or reads attendance "as" someone else: the operations take the authenticated user, and nothing in a body, a query or the URL is believed about who the caller is or which Organization they
  act in.

### Tenant isolation, at three levels

| Level | How |
|---|---|
| **Route** | the role lists above; the Organization comes from the **database user** that `authenticate` loads on every request (role, Organization, unit, status), never from the token or the request |
| **Service** | `permissions.organizationScope(actor)` (the caller's own Organization, a SUPER_ADMIN refused); `organizationId` in a query is accepted for compatibility and must equal the caller's own, else `403 FORBIDDEN` (`GET /` only: `GET /me` ignores it); `assertSameOrganization` for a correction (`404`); the module is asked about the caller's Organization |
| **Database query** | every list `where` carries `organizationId = the caller's Organization` AND-ed with the filters, the manager's subtree condition and the voided condition; the page and the count use the **same** `where`. `userId` of another Organization therefore returns nothing. Sessions are judged by the Organization they were **recorded in** |

## 7. Module enforcement

Attendance is an **optional module** (`ATTENDANCE`). It is available to an Organization only when `organization_module_effective(org, 'ATTENDANCE')` is true: entitled (active plan with the module, or an exception) **and**
activated by a SUPER_ADMIN, in an active Organization with an ACTIVE subscription (details: [SUBSCRIPTIONS-AND-MODULES.md](SUBSCRIPTIONS-AND-MODULES.md)). The decision is PostgreSQL's; nothing in JavaScript re-implements it.

| Layer | What |
|---|---|
| **Route** | `requireModule(ATTENDANCE)` on all five routes, after `authorize`: `403 MODULE_NOT_AVAILABLE`, **historical reads included** (the data is kept, only access stops) |
| **Service / transaction** | every service asks again: check-in inside the transaction, under the Organization row `FOR SHARE` taken together with the unit (`lockedScope`); check-out and correction inside the transaction after `SELECT ... FROM "Organization" ... FOR SHARE`. The subscription and module administration locks the same row `FOR NO KEY UPDATE`, so a change in flight is waited for and an operation never runs on a stale answer. The two list services ask again too (without a lock: a read takes none) |
| **Database** | trigger `Attendance_new_session_module_enabled` (BEFORE INSERT): a **new** session (check-in at or after the cutover) needs the module effective, SQLSTATE `23514` |

- **Fails closed.** If the lookup itself fails, the failure is logged without the SQL and the answer is a generic `500 MODULE_CHECK_FAILED`; a lookup that returns anything but `true` is "not available". Access is never granted
  on an error.
- **A refusal inside a service is audited** as `*_DENIED` with reason `MODULE_NOT_AVAILABLE` (reachable only by a direct service call or a race with the change); the refusal at the route is not (section 10).
- **Not gated:** the cleanup job `attendance:close-stale` (it is not a request: an Organization whose module is off still has its forgotten sessions closed; it never touches a voided session) and the **core capabilities**
  (accounts, units, manager assignments, transfers and their histories), which are not modules (decision I5).
- Deactivating the module deletes and changes nothing: the sessions stay, and reappear when the module is available again.

## 8. Database constraints, indexes and triggers

All of it is in `prisma/schema.sql` (the snapshot) and live in `hrms-system-db`. **Authoritative** says which layer decides the rule; the other layer, where there is one, repeats or explains it. SQLSTATE: `23505` unique,
`23P01` exclusion, `23514` check or trigger, `42501` privilege.

### Table `"Attendance"`

Columns: `id`, `userId`, `workDate` (date), `checkInAt`, `checkOutAt`, `createdAt`, `autoClosed`, `correctedAt`, `organizationId` (NOT NULL), `orgUnitId`, `timeZoneSnapshot` (NOT NULL), `legacyMultiSessionExempt`,
`voidedAt`, `voidReason`.

| Object | Kind | Rule | Authoritative |
|---|---|---|---|
| `Attendance_one_open_per_user` | unique partial index `("userId") WHERE "checkOutAt" IS NULL` | one open session per user | **database** (the service explains it: `ALREADY_CHECKED_IN`) |
| `Attendance_one_session_per_workdate` | unique partial index `("userId","workDate") WHERE NOT "legacyMultiSessionExempt" AND "voidedAt" IS NULL` | one non-voided session per user and work date | **database** (`ALREADY_RECORDED_FOR_DATE`) |
| `Attendance_one_void_per_workdate` | unique partial index `("userId","workDate") WHERE "voidedAt" IS NOT NULL` | at most one voided session per user and work date = one retry | **database**; the service also tests it in the check-out, so a second short session is ordinary instead of failing |
| **`Attendance_no_overlap`** (new) | exclusion constraint `EXCLUDE USING gist ("userId" WITH =, tsrange("checkInAt", COALESCE("checkOutAt",'infinity'),'[)') WITH &&) WHERE ("voidedAt" IS NULL AND NOT "legacyMultiSessionExempt")`, needs the extension **`btree_gist`** | the sessions of one user that count never overlap; an open session runs to infinity; back to back is allowed; a zero-length session overlaps nothing | **database**. The correction service pre-checks it only to give a precise `400` |
| `Attendance_checkout_after_checkin` | CHECK | `checkOutAt IS NULL OR checkOutAt >= checkInAt` | **database** (the check-out clamps with `GREATEST` so it can never violate it) |
| `Attendance_auto_closed_has_checkout` | CHECK | an auto-closed session has a check-out | database |
| `Attendance_void_columns_together` / `Attendance_void_reason_check` / `Attendance_void_is_a_plain_closed_session` | CHECKs | both void columns or neither; the only reason is `ACCIDENTAL_CHECK_OUT`; a voided row is closed, not auto-closed, not corrected, not legacy | database |
| `Attendance_userId_fkey`, `Attendance_organizationId_fkey` | FKs, `ON DELETE RESTRICT` | a session belongs to a user and an Organization that exist; history is never orphaned | database |
| `Attendance_unit_same_organization_fkey` | composite FK `("orgUnitId","organizationId") -> "OrgUnit"("id","organizationId")` | the snapshot unit is in the snapshot Organization | database |
| `Attendance_work_date_consistency` -> `attendance_work_date_matches_check_in` | trigger, BEFORE INSERT OR UPDATE OF `workDate`, `checkInAt`, `timeZoneSnapshot` | the zone is the business zone, `workDate` = date of `checkInAt` in it, and the three never change afterwards | **database** (the service computes the same values with the same function) |
| `Attendance_snapshot_guard` -> `attendance_snapshot_guard` | trigger, BEFORE INSERT | the Organization is the employee's (always); for a new session (at or after the cutover): role MANAGER or EMPLOYEE, active account, a unit that is the employee's **current** unit, active unit, active Organization (`Attendance_snapshot_organization`, `_new_session_member_role`, `_new_session_active_employee`, `_new_session_unit`, `_snapshot_is_current_assignment`, `_new_session_active_unit`, `_new_session_active_organization`) | database; the service decides the same on rows it **locked** and audits the refusal |
| `Attendance_snapshot_is_immutable` | trigger, BEFORE UPDATE OF `userId`, `organizationId`, `orgUnitId` | never change (unless a maintenance operation declares `SET LOCAL hr.allow_attendance_snapshot_change = 'on'`) | database + the missing column privilege |
| `Attendance_new_session_module_enabled` -> `attendance_module_guard` | trigger, BEFORE INSERT | a new session needs the module effective | database + route + service (section 7) |
| `Attendance_void_guard` -> `attendance_void_guard` | trigger, BEFORE INSERT OR UPDATE OR DELETE | never created voided; a voided row is immutable and undeletable; a void only as the check-out of an open, not auto-closed, not corrected session within the threshold | **database** for what a void may be; the **service** decides *when* to void (the database never forces a void: it only refuses an illegitimate one) |
| `Attendance_legacy_exemption_guard` -> `attendance_legacy_exemption_is_closed` | trigger, BEFORE INSERT OR UPDATE OF `legacyMultiSessionExempt` | the legacy marker is never set on a new row and never changed (`42501`) | database |
| indexes `Attendance_checkInAt_idx`, `_userId_checkInAt_idx`, `_userId_workDate_idx`, `_organizationId_checkInAt_idx`, `_orgUnitId_checkInAt_idx` | btree | the list queries (newest first; one user; one user and day; an Organization; a unit) | |

`SystemConfiguration`: `businessTimeZone` (trigger `SystemConfiguration_guard`: a valid zone, the row never deleted), `attendanceSnapshotsSince` (the cutover), `accidentalCheckoutSeconds` (default 10, CHECK 1 to 60,
`SystemConfiguration_accidental_checkout_range`), the singleton CHECK `id = 1`. SQL functions: `hr_work_date`, `organization_module_effective`, `organization_module_entitled`.

**Privileges of the application role** (`prisma/db-roles.sql`): `"Attendance"`: SELECT, INSERT and UPDATE on **five columns only** (`checkOutAt`, `autoClosed`, `correctedAt`, `voidedAt`, `voidReason`); no DELETE, no
TRUNCATE. `"SystemConfiguration"`: SELECT only.

### `Attendance_no_overlap`, the fourth live change

- **Why.** Until this change only the correction service looked at it, so a race between a correction and a check-in, or any writer that skipped the service, could store two overlapping sessions. A session is the range
  `[checkInAt, checkOutAt)`.
- **What it adds, honestly.** `Attendance_one_session_per_workdate` already refuses two sessions of **one** work date, so an overlap needs sessions of **different** work dates: a session that crosses midnight, or a
  correction that stretches a session into the next day's. That, and any writer that bypasses the service, is what the constraint protects.
- **Exempt rows.** Voided sessions and `legacyMultiSessionExempt` rows do not take part (the historical duplicate days could not be accepted).
- **How it was applied.** Directly, by the owner role, in one transaction with preconditions (the intended database, the extension available, the 30 known triggers, no overlapping rows exist) and postconditions (constraint
  present, session count unchanged); the SQL is recorded in [`ATTENDANCE-APPLIED-CHANGES.sql`](ATTENDANCE-APPLIED-CHANGES.sql) (documentation, not a migration: its preconditions refuse a database that already has the
  change). Totals after it: 30 triggers, 33 functions, 15 tables, extensions `pg_trgm` and `btree_gist`. `prisma/schema.sql` carries `CREATE EXTENSION IF NOT EXISTS btree_gist` and the constraint;
  `prisma/schema.prisma` describes it in comments only (Prisma cannot express exclusion constraints).
- **What the application answers.** A **check-in** uses `INSERT ... ON CONFLICT DO NOTHING` without a target, which also absorbs an exclusion violation: the refusal is explained as `ALREADY_CHECKED_IN`,
  `ALREADY_RECORDED_FOR_DATE` or, when neither fits (an overlap), `409 CONFLICT` with `details.retryable: true`. A **correction** answers `400 INVALID_ATTENDANCE_INTERVAL`. Any other `23P01` reaching `toAppError` is
  `409 CONFLICT` ("The operation conflicts with an existing record"), never a `500` and never the database's text.
- **Tests and the extension.** `tests/support/db.js` creates extensions first, under a cross-process lock (`CREATE EXTENSION IF NOT EXISTS` raced between parallel test files on a database that lacked it).

## 9. Transactions and concurrency

The decisions are made by PostgreSQL, not by a read followed by a write.

| Operation | Lock order and statements |
|---|---|
| **Check-in** | one transaction: `User` row `FOR SHARE` -> unit and Organization `FOR SHARE` (one statement) -> business zone read -> module re-check -> `INSERT ... ON CONFLICT DO NOTHING` -> (if no row: close a forgotten session with one conditional `UPDATE`, audit it, insert again) -> audit row. A transfer or a deactivation waits for it, or it waits for them, so the snapshot written is the assignment as it was when the locks were taken. A refusal that follows an automatic closure is returned as a value so the transaction **commits** the closure, then thrown |
| **Check-out** | one transaction: Organization `FOR SHARE` -> module re-check -> one CTE that locks the open row `FOR UPDATE` and an `UPDATE ... RETURNING` -> audit row. A second check-out of the same session waits for the row lock, finds it closed and changes nothing (`409 NOT_CHECKED_IN`) |
| **Correction** | lookup and policy outside the transaction (no lock) -> transaction: Organization `FOR SHARE` -> re-read -> bounds -> overlap look -> compare-and-swap `updateMany` -> audit row |
| **Cleanup job** | one transaction; the advisory lock `pg_try_advisory_xact_lock(71540201, hashtext(current_schema()))` (one run at a time per installation; the others report `locked`); batches of 500 selected `FOR UPDATE SKIP LOCKED` and closed by one `UPDATE`; audit rows from what the `UPDATE` returned |
| **Module / subscription administration** | Organization `FOR NO KEY UPDATE`: conflicts with the `FOR SHARE` of the three operations above, so each pair is serialized |
| **Lists** | **no row lock**. The page and its total are read in **one read-only `REPEATABLE READ` transaction** (`prisma.$transaction([findMany, count], { isolationLevel: RepeatableRead })`): the two statements see exactly the same committed state, so a page never holds more rows than `meta.total` and the total never lags a concurrent write. The order is **`checkInAt` desc, then `id` desc**: sessions that share a check-in instant still have one place in the order, so the pages partition the set (no repeated row, no skipped row) |

- **Conditional statements.** Every update is conditional ("still open", "still the value that was read"), so a session is closed at most once and **audited exactly once**, whoever gets there first (the employee, a
  correction, the cleanup job).
- **REPEATABLE READ is used here only for reads.** The README's rule that the Organization and unit checks need READ COMMITTED concerns **writes** (units, Organizations); a read-only transaction takes no row lock and
  triggers none of those checks. Everything else in the project runs at READ COMMITTED.
- **Deadlocks and serialization failures** (`40P01`, `40001`) are answered `409 CONFLICT` with `details.retryable: true`; a lock wait beyond the role's `lock_timeout` (3 s) is `503`. There is no automatic retry.
- **Scenarios proved by tests** (`tests/attendance/attendance-concurrency.integration.test.js`, real HTTP, one connection per request, repeated rounds with random jitter, invariants checked after every round):
  (a) two or more check-ins at once: exactly one `201`, the others `409 ALREADY_CHECKED_IN`; (b) two or more check-outs at once (ordinary and accidental): one `200`, the others `409 NOT_CHECKED_IN`, closed or voided
  exactly once, one audit row; (c) a check-in at the moment of the check-out of the previous work date's session: never an overlap, never two open sessions; (d) the accidental check-out at the same moment as the retry;
  (e) two retries after a void, the second short session ordinary, the third check-in `409 ALREADY_RECORDED_FOR_DATE`; (f) a correction against the employee's check-out, against a check-in (the previous session stretched toward
  now: never an overlap), against another correction (both `200` one after the other, or one `409 CONFLICT`; the last audit row is the stored value); (g) every operation against a SUPER_ADMIN switching the module off
  (committed before the change, or `403 MODULE_NOT_AVAILABLE`, nothing half done); (h) the lists read continuously while sessions change (always `200`, ordered, no duplicate, nobody else's session, no voided row for who may
  not see one, a page never larger than its own `meta.total`). The invariants: at most one open session per user; no overlap; no negative duration; one non-voided and at most one voided session per user and work date; a
  voided session closed and never corrected; every API-made session has exactly one `ATTENDANCE_CHECKED_IN` and exactly one closing event; the `ATTENDANCE_VOIDED` events and the voided sessions are the same set.

## 10. Audit

Every audit row is written by `utils/audit.js` **in the same transaction as the operation** (`tx.auditLog.create`): it exists if and only if the operation does. A row that cannot be written undoes the operation (tested with
revoked privileges and with a failing trigger). `AuditLog` is append-only (a trigger refuses UPDATE and DELETE for everybody; the application role has no UPDATE, DELETE or TRUNCATE). Rows carry the actor, the Organization
of the session, the entity (`Attendance`) and its id, the subject employee, `before` / `after` (an allow-list: `workDate`, `checkInAt`, `checkOutAt`, `autoClosed`, `correctedAt`, `orgUnitId`, `timeZoneSnapshot` and, for a
voided session, `voidedAt`, `voidReason`), a reason, the request id and the address of the connection. No password, hash or token can enter a row.

| Action | Written when | Actor | before -> after / reason |
|---|---|---|---|
| `ATTENDANCE_CHECKED_IN` | a session is recorded | the employee | none -> the session |
| `ATTENDANCE_CHECKED_OUT` | a normal check-out | the employee | open -> closed |
| `ATTENDANCE_VOIDED` | an accidental check-out (written **instead of** `CHECKED_OUT`, one event) | the employee | open -> closed + `voidedAt`, `voidReason`; reason `ACCIDENTAL_CHECK_OUT` |
| `ATTENDANCE_AUTO_CLOSED` | a forgotten session is closed, once per closure | **none (the system)**; the employee is the subject | open -> closed, `autoClosed`; the reason says when it was found: at the employee's next check-in, at their check-out, or by the cleanup job |
| `ATTENDANCE_CORRECTED` | a correction | the ADMIN | before -> after, with the reason |
| `ATTENDANCE_CHECK_IN_DENIED`, `ATTENDANCE_CHECK_OUT_DENIED` | the **policy** refuses inside the service: a role that got past the route (`NOT_A_MEMBER`), an inactive account, unit or Organization (`INACTIVE_ACCOUNT`, `INACTIVE_UNIT`, `INACTIVE_ORGANIZATION`), no unit (`NO_UNIT`), the module (`MODULE_NOT_AVAILABLE`) | the one who tried | entity `User`, `entityId` = the caller; **only the name of the rule** is stored, nothing of the request |
| `ATTENDANCE_CORRECTION_DENIED` | a caller who is not an ADMIN of the session's Organization (`NOT_AN_ORGANIZATION_ADMIN`, `CROSS_ORGANIZATION`) or a module that is not available | the one who tried | entity `Attendance`, `entityId` = the session |

**What is not audited (on purpose):** refusals by the **route** (a role the route does not allow, a module that is not available at the route, an invalid request), because they carry no decision about a record and would let
anyone fill the table; **refusals of reads** (a `403` on a list, a `organizationId` of another Organization); business refusals that are an answer and not a decision of the policy (`409 ALREADY_CHECKED_IN`,
`ALREADY_RECORDED_FOR_DATE`, `NOT_CHECKED_IN`, `ATTENDANCE_VOIDED`, the bounds of a correction); a `404` for an unknown id. Reads write nothing.

`createdAt` of an audit row is the database `clock_timestamp()` read after the change succeeded, so a correction that waited for another administrator's lock is always logged after the one it waited for.

## 11. API reference

Base path `/api/attendance`; all routes need `Authorization: Bearer <token>`. Errors have the one shape `{ "error": { "code", "message", "details"?, "requestId" } }`. **A session**, as the API shows it:
`{ id, userId, workDate, checkInAt, checkOutAt, autoClosed, correctedAt, orgUnitId, timeZoneSnapshot }` (`orgUnitId` is the unit the session was **recorded** in: `null` for history; the Organization is never returned).

### `POST /check-in` (MANAGER, EMPLOYEE)

No body (anything sent is ignored). `201` with the new session: `checkOutAt: null`, `autoClosed: false`, `correctedAt: null`.

| Status | Code | When |
|---|---|---|
| 409 | `ALREADY_CHECKED_IN` | an open session exists (younger than 16 h); `details: { checkInAt }` |
| 409 | `ALREADY_RECORDED_FOR_DATE` | the work date already has its (non-voided) session, closed or not; `details: { workDate: "YYYY-MM-DD" }`. Also after a forgotten session of today was closed by this very request (the closure stays) |
| 409 | `CONFLICT` | a concurrent request or an overlap refused the insert and no other reason fits; `details: { retryable: true }`. Also a deadlock or serialization failure |
| 403 | `FORBIDDEN` | ADMIN or SUPER_ADMIN (route); inactive account, unit or Organization; no unit (audited as `*_DENIED`) |
| 403 | `MODULE_NOT_AVAILABLE` | the module is not available (route; again in the service) |
| 500 | `MODULE_CHECK_FAILED` | the availability could not be determined: fails closed |
| 401 / 403 / 429 | `UNAUTHENTICATED` / `PASSWORD_CHANGE_REQUIRED`, `ORGANIZATION_SETUP_REQUIRED` / `TOO_MANY_REQUESTS` | the common gates |

### `POST /check-out` (MANAGER, EMPLOYEE)

No body. `200`, one of three shapes:

| Case | Body |
|---|---|
| Normal (also the check-out of a forgotten session, which has `autoClosed: true`) | the session + `voided: false` |
| Accidental, **EMPLOYEE** | the session + `voided: true`, `voidedAt`, `voidReason: "ACCIDENTAL_CHECK_OUT"` |
| Accidental, **MANAGER** (I2) | **only `{ "voided": true }`**: no id, no time, nothing of a session that for them does not exist |

Errors: `409 NOT_CHECKED_IN` (no open session, or it was closed meanwhile), `403 FORBIDDEN`, `403 MODULE_NOT_AVAILABLE`, `500 MODULE_CHECK_FAILED`, `409 CONFLICT` (`retryable`, deadlock), `401`, `403 PASSWORD_CHANGE_REQUIRED` /
`ORGANIZATION_SETUP_REQUIRED`, `429`.

### `GET /me` (MANAGER, EMPLOYEE) and `GET /` (ADMIN, MANAGER)

Query (all optional, unknown parameters are dropped): `page` (>= 1, default 1), `limit` (1 to 100, default 20), `from`, `to` (`YYYY-MM-DD`, inclusive, on `workDate`), `userId` (uuid; `GET /` only: `/me` ignores it),
`organizationId` (uuid; `GET /` only; must be the caller's own, else `403`), `includeVoided` (`true` / `false`; honoured only as in section 6).

`200` `{ "data": [session, ...], "meta": { "page", "limit", "total", "totalPages" } }`, newest check-in first (`checkInAt` desc, `id` desc). `GET /` rows also carry `user: { id, name, orgUnitId }` (the employee's name and their
**current** unit; `orgUnitId` of the session is the recorded one). When voided sessions are included, **every** row carries `voidedAt` and `voidReason` (null for the others); otherwise those keys never appear. A page past
the end is an empty `data` with the same `meta.total`. An open session is listed with `checkOutAt: null`.

Errors: `400 VALIDATION_ERROR` (bad number, date, uuid, `from` after `to`; `details` lists `field` and `message`), `403 FORBIDDEN` (role; `organizationId` of another Organization; SUPER_ADMIN), `403 MODULE_NOT_AVAILABLE`,
`500 MODULE_CHECK_FAILED`, `401`, `403 PASSWORD_CHANGE_REQUIRED` / `ORGANIZATION_SETUP_REQUIRED`, `429`.

### `PATCH /:id` (ADMIN)

Body `{ checkOutAt, reason }` (section 4). `200` with the corrected session (no voided fields). Errors:

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | not a uuid; missing or unknown field; `checkOutAt` without an offset; a reason shorter than 3 or longer than 500; "Nothing to update" |
| 400 | `INVALID_ATTENDANCE_INTERVAL` | before the check-in (`details.checkInAt`), in the future, or overlapping the next session (`details.nextCheckInAt`, or none when the database caught a race) |
| 403 | `FORBIDDEN` / `MODULE_NOT_AVAILABLE` | not an ADMIN (route); the module |
| 404 | `NOT_FOUND` | unknown id, or another Organization's session (audited) |
| 409 | `ATTENDANCE_VOIDED` | the session is voided |
| 409 | `CONFLICT` | the record changed since it was read (compare-and-swap lost); reload and retry |

## 12. API contract changes that affect the future frontend

The frontend and the Postman collection were **not** modified by this work. What they must know:

**(a) A MANAGER whose check-out is voided now receives only `{ "voided": true }`.** Before, the answer also carried the voided session's `id`, times and zone, which contradicted I2 (a manager sees no voided session, their
own included). An EMPLOYEE still receives the session plus `voided: true`, `voidedAt` and `voidReason`; a normal check-out (any role) still receives the session plus `voided: false`. The screen must branch on `voided`
**before** reading any other field, and a manager's screen must not expect an `id` in that case. *Supersedes README Phase 10 and PHASE-10-AUTHORIZATION-AND-DATABASE.md ("the session plus `voided`").*

**(b) List ordering and consistency.** Lists are ordered by `checkInAt` desc, **then `id` desc** (before: `checkInAt` only, so sessions with the same check-in instant could repeat or vanish across pages), and a page and its
`meta.total` are read in **one snapshot** (before: two independent reads run in parallel, so a page could momentarily hold more rows than `total` while sessions were being written). Consequences for a client: paging through a list yields every session exactly once; `total` is
never smaller than the rows already received; a session created while paging may still appear at the top of a later request, as with any live list.

**(c) Overlap errors.** A correction that would overlap the next session answers `400 INVALID_ATTENDANCE_INTERVAL` **also when the overlap is created by a race** (before: only the service's own look at committed rows
existed, so a race could store the overlap; now the database refuses it and the service translates the refusal). Any other
exclusion violation (`23P01`) reaching the error layer answers `409 CONFLICT` ("The operation conflicts with an existing record"). A check-in refused by an overlap answers `409 CONFLICT` with `details.retryable: true`.

Nothing else in the shape of a request or a response changed: the endpoints, query parameters, status codes, error codes and the session fields are as before.

## 13. Known limitations

1. **Times are the transaction-start clock.** `now()` is fixed when the transaction begins, so a check-out that waited for a lock (for example behind a module change that held the Organization row) records the instant it
   **started**, not the instant it was granted; this can move the 10 s accidental-checkout boundary marginally for a request that waited. The check-out never records a time before the check-in (it is clamped).
2. **The application credential can insert a back-dated session.** `hr_app` has `INSERT` on `"Attendance"`; the database checks that the work date matches the check-in and that the snapshot is current, but has **no check
   that a new session's `checkInAt` is "now"**. Code outside this service, or a compromised application credential, could therefore write a session with another time. The service never does.
3. **No database trigger demands an audit row.** The guarantee that every change has its audit row is the atomic service transaction plus the append-only `AuditLog`; a writer that bypasses the service can change a session
   without an audit row.
4. **The owner role could TRUNCATE `AuditLog`** (the trigger refused UPDATE and DELETE, and the application role has no privilege, but TRUNCATE by the table owner was not blocked). *Resolved on 2026-12-14 for every role except
   the owner* (the fifth database change: a statement-level `BEFORE TRUNCATE` trigger, and both audit triggers `ENABLE ALWAYS`): see [AUDIT-PROTECTION.md](AUDIT-PROTECTION.md). The owner, a superuser, can still switch the protection off
   on purpose, and `"Attendance"` itself still has no `TRUNCATE` trigger.
5. **Manager visibility uses the employee's current role.** A session is a manager's team session when its employee's **current** role is EMPLOYEE and the session's recorded unit is in the manager's current subtree: an
   employee promoted to MANAGER disappears (past sessions included) from their old manager's list, and a demoted manager's old sessions appear in it.
6. **The service's overlap check is stricter than the database** for `legacyMultiSessionExempt` rows: a correction looks at the next non-voided session including legacy extra sessions, while the exclusion constraint
   ignores them.
7. **The `NO_UNIT` branches of the check-in are unreachable with real data** (an active MANAGER or EMPLOYEE always has a unit: the CHECK `User_role_organization_unit_check`, and the composite foreign key): they are the
   policy repeating what the database guarantees.
8. **Module gate on reads takes no lock.** A list read that passed the gate just before a SUPER_ADMIN deactivates the module may complete: a read changes nothing. Writes are gated under the Organization row lock.
9. **Other list endpoints still read the page and the total as two statements** (for example `GET /api/users`). Only the attendance lists were changed.
10. **Read refusals and route refusals are not audited** (section 10).
11. **The 16 h / 8 h numbers and the 10 s threshold (range 1 to 60) are not company policy**; the stale and auto-close hours are environment variables, the threshold a database value.
12. Still open from earlier phases and unchanged: ADMIN recovery (deferred), the frontend and Postman not updated. *Update 2026-12-14:* the decisions I1 to I6 are **approved** and were verified across the backend, and the NUL-byte `500`
    is fixed (a `400`): see [SECURITY-FINALIZATION.md](SECURITY-FINALIZATION.md).

## 14. Test coverage

The exact counts and results change with every run and are in the final report of the task; the files are the stable reference. All integration tests build their schema from `prisma/schema.sql` (README, "Testing") and
never touch `hrms-system-db`.

| File | Covers |
|---|---|
| `tests/attendance/attendance-rules.unit.test.js` | **no database**: the request schemas, the forgotten-session policy and its two numbers, the default threshold (exactly 10, range 1 to 60, asserted from the two schema files), what a check-out answers to whom (`presentCheckOut` with the voided visibility), the mapping of thrown errors (`23P01` -> `409 CONFLICT`, deadlock -> retryable, lock timeout -> `503`), the error codes the service contains |
| `tests/attendance/attendance-authorization-matrix.integration.test.js` | every identity (anonymous, bad token, SUPER_ADMIN, ADMIN, MANAGER, EMPLOYEE, and an ADMIN / MANAGER / EMPLOYEE of another Organization) against every endpoint, with exact status and code; refused cells prove nothing changed; the same decisions asked of the service directly (audited as `*_DENIED`); the order of the gates; no id in a body or query is believed |
| `tests/attendance/attendance-reads.integration.test.js` | voided sessions never leak (byte-identical manager answers with and without `includeVoided`), every list walked page by page against an oracle (no gap, no duplicate, order, `total`, `totalPages`), manager scope (I1) and transfers, tenant isolation at route, service and query level, work date and time rules, from/to |
| `tests/attendance/attendance-concurrency.integration.test.js` | scenarios (a) to (h) of section 9 with invariants checked after every round |
| `tests/attendance/attendance-corrections-rules.integration.test.js` | every boundary of a correction (check-in, now, the next session incl. open and voided), the reason, what a correction does and can never do, voided final for everybody, the one audit row, a failing audit write undoing the correction, the columns the application role cannot touch |
| `tests/attendance/attendance-corrections.integration.test.js` | the correction contract, refusals, who may, immutability of identity fields, compare-and-swap between administrators, one-session-per-day intact |
| `tests/attendance/accidental-checkout.integration.test.js` | the void through the API, the retry rules, visibility per role, `includeVoided`, correction refused, audit |
| `tests/attendance/attendance-audit.integration.test.js` | every audit event, the denials, atomicity with revoked privileges and failing triggers, the address, no secrets, append-only |
| `tests/attendance/attendance-cleanup.integration.test.js` | the forgotten-session boundaries (16 h inclusive, check-in + 8 h), the cleanup job (repeated, concurrent, as a script), midnight crossings, an Organization's deactivation preserving attendance |
| `tests/attendance/attendance-snapshots.integration.test.js`, `attendance-visibility.integration.test.js`, `attendance-permissions.integration.test.js` | the snapshot at check-in, who may record, inactive scope, one session per work date, who sees which session, ADMIN / SUPER_ADMIN refused |
| `tests/attendance/attendance.integration.test.js`, `one-session-per-workdate`, `business-time-zone`, `work-date-consistency` | the basic flows, the work date rule, the business zone read from the database, DST and midnight |
| `tests/database/attendance-no-overlap.integration.test.js` | the exclusion constraint by direct SQL with the owner and the restricted application role: back to back, open session to infinity, zero length, voided and legacy exempt, a correction stretching into the next session, `INSERT ... ON CONFLICT DO NOTHING`, and what the API answers |
| `tests/database/attendance-void.integration.test.js` | the void by SQL: the exact boundary (10.000 / 10.001 s) and its range, what can and cannot be voided, immutability and permanence, the two partial unique indexes, privileges |
| `tests/database/attendance-snapshot-integrity.integration.test.js` | the snapshot guard, the cutover to the millisecond, immutability, the column-level privilege, DST and midnight zones |
| `tests/subscriptions/enforcement.integration.test.js` | the module gate at route, service and trigger for every attendance route, fail-closed behaviour, core capabilities not gated |

`tests/attendance/attendance-support.js` is a helper (`ageOpenSession`: make an open session old enough that its check-out is not accidental; `ordinarySession`: build an ordinary closed one), not a test
file. The integration files need `TEST_DATABASE_URL` as described in the README ("Testing"); the whole suite is `npm test`.
