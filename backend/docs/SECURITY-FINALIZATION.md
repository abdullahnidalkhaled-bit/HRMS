# Backend security and authorization finalization (reference)

Backend and database only. Everything here was checked against the code (`src/app.js`, `src/middlewares/rejectNulBytes.js`, `src/utils/toAppError.js`, `src/modules/users/users.service.js`, `src/utils/organization.js`,
`src/utils/permissions.js`, the route files of every module), against `prisma/schema.sql`, `prisma/db-roles.sql` and the live database (read-only), and against the six new files under `tests/security/` and the tests they sit beside.
The AuditLog part has its own reference: [AUDIT-PROTECTION.md](AUDIT-PROTECTION.md). Where an older document ([the README](../README.md), [PHASE-10-AUTHORIZATION-AND-DATABASE.md](PHASE-10-AUTHORIZATION-AND-DATABASE.md),
[ATTENDANCE.md](ATTENDANCE.md), [SUBSCRIPTIONS-AND-MODULES.md](SUBSCRIPTIONS-AND-MODULES.md)) differs on one of the topics below, **this file wins**.

Contents: [1 Scope](#1-scope-and-result) · [2 Error responses](#2-error-responses) · [3 NUL bytes](#3-nul-byte-input) · [4 The decisions I1 to I6](#4-the-approved-decisions-i1-to-i6-at-every-layer) ·
[5 Tenant isolation](#5-tenant-isolation-and-the-403--404-policy) · [6 Attendance and subscriptions](#6-attendance-and-subscription-regression) · [7 Deviations fixed](#7-deviations-found-and-fixed) ·
[8 Open decisions](#8-open-decisions-and-observations) · [9 Contract changes](#9-api-contract-changes-for-the-future-frontend-and-postman) · [10 Test map](#10-security-regression-test-map) · [11 Limitations](#11-remaining-limitations)

## 1. Scope and result

This phase closed the security gaps that the Subscription and the Attendance reports left open, **without rebuilding** either subsystem.

| Objective | Result |
|---|---|
| The audit trail cannot be truncated by accident or by an unauthorized role | **Done for every role except the owner**; the owner (a superuser) can still switch the protection off on purpose: [AUDIT-PROTECTION.md](AUDIT-PROTECTION.md). One live database change (the fifth) |
| A NUL byte in input answers `400`, not `500` | **Done**: a guard before authentication plus a backstop in the error mapping ([section 3](#3-nul-byte-input)) |
| The approved decisions I1 to I6 are enforced across the layers | **Verified** at route, service and query level by three independent test files; **four deviations found and fixed (D1 to D4)** and the I6 scope corrected afterwards (**D5**) ([section 7](#7-deviations-found-and-fixed)) |
| Attendance and subscription authorization stays consistent | **Verified** ([section 6](#6-attendance-and-subscription-regression)) |
| Security regression tests | 164 new tests in six files ([section 10](#10-security-regression-test-map)); the full-suite totals are in the final report of the task |

Not in scope and **not done**: the frontend, the Postman collection (neither was changed), ADMIN recovery (deferred), a replacement migration system.

## 2. Error responses

There is **one** error envelope, written by `middlewares/errorHandler.js` from whatever `utils/toAppError.js` makes of the thrown value:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "Invalid input", "details": [ { "field": "name", "message": "..." } ], "requestId": "..." } }
```

Only text written by the application reaches the client. The message of a database, Prisma or parser error is **matched** (to choose a status) but **never copied**; a 5xx carries `INTERNAL_ERROR` / `Something went wrong` and the
`requestId` to quote.

| Status and code | Raised by |
|---|---|
| `400 VALIDATION_ERROR` | a zod schema (`middlewares/validate.js`); **a NUL character in the path, query or body (`middlewares/rejectNulBytes.js`, new)**; **the backstop for PostgreSQL SQLSTATE `22021` / `22P05` (`toAppError`, new)** |
| `400 INVALID_JSON`, `413 PAYLOAD_TOO_LARGE` | `express.json` (malformed body, more than 10 kb) |
| `401`, `403` (`FORBIDDEN`, `MODULE_NOT_AVAILABLE`, setup and password gates, the policy's refusals), `404 NOT_FOUND`, `429` | authentication, authorization and the rate limits, as documented before; unchanged |
| `409 CONFLICT` | a unique or foreign-key violation (`P2002`, `P2003`), an exclusion violation (`23P01`), a deadlock or serialization failure (retryable) |
| `503 SERVICE_UNAVAILABLE` | the database unreachable, a transaction timeout, the role's `lock_timeout` (`55P03`) |
| `500 INTERNAL_ERROR` | everything nobody classified; logged once with its class, never explained to the client |

**The order of the gates** for a request is: request id and log, `helmet`, `cors`, the per-IP limiter, `express.json`, **`rejectNulBytes`**, then the router: `authenticate` -> per-user limiter -> `authorize(role)` ->
`requireModule` (attendance only) -> `validate` -> controller -> service. Consequently a request carrying a NUL byte is answered `400` **before** it is authenticated or authorized: an anonymous caller and a caller of the wrong role get
the `400`, where the same request without the NUL gets `401` or `403`. This follows the existing precedent (a malformed JSON body is a `400` before authentication too) and costs nothing: the rejection reveals nothing about any
resource, and it happens before any query.

Database errors are **not** converted wholesale into client errors. The only new mapping is `22021` (`character_not_in_repertoire`, "invalid byte sequence for encoding UTF8: 0x00") and `22P05` (`untranslatable_character`, jsonb
cannot hold `\u0000`): both mean PostgreSQL refused **text it was given**, which only a client's value can cause. Every other SQLSTATE keeps its previous mapping, or the generic `500` (the tests assert that `22001`, `23514`
and `42P01` are *not* turned into a `400`).

## 3. NUL byte input

**Root cause.** Nothing in the application rejected U+0000. PostgreSQL `text` and `jsonb` cannot hold it, so the statement failed (`22021` for a text parameter, `22P05` for jsonb), `toAppError` had no mapping, and the
client received a generic `500` for its own invalid input (a Phase 7 finding, Low: no leak and no change of state, but the wrong status).

**The fix, in two layers.**

1. **The guard**, `src/middlewares/rejectNulBytes.js`, mounted in `src/app.js` right after `express.json`. It refuses, with `400 VALIDATION_ERROR` / `Invalid input`:
   * a percent-encoded NUL (`%00`, any case) in the raw **path** (that is where a path parameter such as `/api/users/%00` gets it; `%2500`, a literal percent sequence, is **not** a NUL and passes);
   * a NUL in any **query** key or value (arrays and nested values included);
   * a NUL in any **JSON body** key or value, at any nesting up to 32 levels (a NUL arrives as the escape `\u0000`, which `JSON.parse` turns into the character).
   The `details` list **every** offending field (at most 20) as `{ field, message: "must not contain a NUL (U+0000) character" }`: `field` is the dotted path the schemas use (`name`, `address.street`, `items.0`), `path` for the
   URL path, and a key that itself holds the NUL is reported by its parent (`address.<key>`, or `<key>` at the top). **The offending text is never echoed.** The input is **rejected, never silently cleaned**: changing what
   the caller sent would store something they did not send.
2. **The backstop**, `utils/toAppError.js`: SQLSTATE `22021` and `22P05` (from Prisma's `P2010` meta or the wrapped `PostgresError`) answer the same `400 VALIDATION_ERROR` / `Invalid input` with no database text. It matters
   only if a path reaches the database anyway; the guard already stops every client string there. The layers work independently: in a throw-away run with the guard replaced by a pass-through, the test that the Phase 7 finding is
   closed still passed on the backstop alone, while the guard-dependent tests (no database round trip, no audit row, the `400` for anonymous callers) failed, as they should.
3. **A claim of a token is not request input**: the guard cannot see the `sub` of a signed token, and the backstop (it maps by SQLSTATE, not by origin) would have called a NUL in it a `400 Invalid input` - the
   wrong class for a bad credential. `middlewares/authenticate.js` therefore refuses a token whose `sub` is not text, or holds a NUL, with the established `401 UNAUTHENTICATED` before any query (found by the
   full-suite run: the Phase 7 "KNOWN LIMIT" test for exactly this case, which had recorded the generic `500`, now asserts the `401`). Only a token signed with the secret can get that far.

**What is not touched**: valid Unicode (Arabic, Hebrew, CJK, emoji, combining marks, zero-width joiners, `U+FFFD`) and every other control character (`\u0001`, newlines): only U+0000 is refused. A literal backslash-u-0-0-0-0
typed as *text* is accepted. A body deeper than 32 levels is not walked by the guard (no schema accepts free-form nesting and the body is capped at 10 kb, so the strict schemas refuse such a body anyway: a real-app test pins a
40-level body to `400`). Headers cannot carry a NUL: Node refuses the request itself.

**Verified**: the two Phase 7 `todo` tests (`tests/users/hostile-input`: a NUL in a search; in a name) are now ordinary passing tests; the third test of that file was tightened from "400 or 500" to exactly `400`, and its
leak check was narrowed from the phrase `invalid input` (which now matches the application's own message) to PostgreSQL's wording `invalid input syntax`. The full matrix is `tests/security/nul-byte-input…` (24 tests: every
endpoint that takes a client string, every placement, authenticated, wrong-role and anonymous callers, no change in **any** table including `AuditLog`, the valid-input regressions, the real PostgreSQL errors through the real error handler)
and `tests/security/nul-byte-unit…` (26 tests, no database).

## 4. The approved decisions I1 to I6 at every layer

The six decisions are **approved**; this section records where each is enforced and which test proves it. "Route" is `authenticate` + `authorize(role)` (+ `requireModule`); "service" is the policy call
(`utils/permissions.js`) inside the service; "query" is the where-clause the page and its count share; "database" is a constraint, trigger or privilege.

| | Decision | Route | Service | Query | Database | Proved by |
|---|---|---|---|---|---|---|
| **I1** | A MANAGER sees their own attendance and the EMPLOYEES' of their unit subtree, **never another manager's** | `GET /api/attendance` `authorize(ADMIN, MANAGER)`; `GET /me` `authorize(MANAGER, EMPLOYEE)` | `listTeam`: scope from the actor's **current** subtree; `permissions.MANAGER_TEAM_ATTENDANCE_ROLES = [EMPLOYEE]` | `OR(own id, snapshot unit in the subtree AND user role EMPLOYEE) AND organizationId`; `userId`, `from`, `to`, paging only **narrow** it | the unit recorded on a session is immutable (`Attendance_snapshot_is_immutable`); there is no read-side database rule | `tests/security/i1-i2…` (29), `tests/attendance/attendance-reads`, `-visibility`, `-authorization-matrix` |
| **I2** | A MANAGER never sees a voided session, their own included: lists, counts, check-out answer, errors | same routes; `POST /check-out` `authorize(MANAGER, EMPLOYEE)` | `permissions.MANAGER_SEES_VOIDED_ATTENDANCE = false`; `voidedAttendanceVisibility` decides who may ask for them; `presentCheckOut` answers a manager's voided check-out with exactly `{ "voided": true }` | `voidedAt IS NULL` is part of the **one** where-clause of the page and of `meta.total`, whatever `includeVoided` says; a 409 body never names a voided session | a voided session is immutable and undeletable (`Attendance_void_guard`) | `tests/security/i1-i2…`, `tests/attendance/attendance-reads`, `accidental-checkout` |
| **I3** | An ADMIN manages **only MANAGER and EMPLOYEE** accounts; ADMIN accounts are the SUPER_ADMIN's | `POST /api/users`, `DELETE /api/users/:id` `authorize(SUPER_ADMIN, ADMIN)`; `PUT /api/managers/:id/assignment`, `POST /api/users/:id/transfer` `authorize(ADMIN)` | `assertCanCreateRole`, `assertCanManageAccount`, `assertCanChangeRole`, `authorizeUpdate` (taken **twice**, before and inside the transaction), every refusal audited | the target is looked up and judged on the row as it is **now** | the last active ADMIN of an Organization and the last active SUPER_ADMIN cannot be removed (`User_organization_keeps_admin`, `User_system_keeps_super_admin`). **ADMIN-versus-ADMIN is not enforceable in the database**: it does not know the acting administrator, and `hr_app` may `UPDATE` `"User"` | `tests/security/i3-i5-i6…` (25), `tests/users`, `tests/permissions`, `tests/authorization` |
| **I4** | Assigning a plan **never** activates a module | `PUT /api/organizations/:id/modules/:code` `authorize(SUPER_ADMIN)` is the **only** request path that activates | `setSubscription` writes no `OrganizationModule` row; activation re-checks the role and requires entitlement (clear 409 codes); the first-run seed activates only what the plan entitles ([D3](#7-deviations-found-and-fixed)) | n/a | `OrganizationModule_activation_requires_entitlement` refuses an activation without entitlement for every writer; the two verdict SQL functions are read-only | `tests/security/i4…` (30), `tests/subscriptions/*`, `tests/database/module-integrity` |
| **I5** | Transfers and their histories are **core**: no optional module gates them | `POST /api/users/:id/transfer` `authorize(ADMIN)`, `GET /:id/transfers` `authorize(ADMIN, EMPLOYEE)`, the manager assignment routes `authorize(ADMIN)`: **no `requireModule`** anywhere outside the attendance router | no `assertModuleAvailable` call in the transfer or assignment services (a source scan asserts it) | n/a | the module trigger exists only on `"Attendance"` | `tests/security/i3-i5-i6…`: identical answers in five module states (on, no subscription, plan without the module, suspended, deactivated), for every role |
| **I6** | A MANAGER sees **only `{ id, name, email, role, isActive }`** of the **other managers of their own unit and of the units below it**, and of no other manager | `GET /api/users` `authorize(SUPER_ADMIN, ADMIN, MANAGER)`; `GET /api/users/:id` is judged by the service | `assertCanView` (through `isInManagerSubtree`): a target outside the caller's subtree is `403`, another manager inside it is `limitedView` ([D1](#7-deviations-found-and-fixed), [D5](#7-deviations-found-and-fixed)); `listUsers` uses the same scope; there is no switch (`MANAGER_SEES_ALL_MANAGERS` was removed) | the list is `OR(self, unit in the subtree)` in the caller's Organization, shared by the page and `meta.total`; a unit filter outside the subtree reveals nothing | none (a read rule) | `tests/security/i3-i5-i6…`, `tests/managers/manager-visibility*`, and the Stage B hierarchy test (independent recursive-SQL oracle; see the final report) |

A decision that is enforced at one layer only says so in its row: the I3 "ADMIN versus ADMIN" rule lives in the route and the service (the policy is taken twice, and the services also refuse a forged actor), and the read rules of
I1, I2 and I6 live in the service and the query, because PostgreSQL has no notion of "who is asking".

## 5. Tenant isolation and the 403 / 404 policy

* **The Organization is the one of the authenticated user**, read from the database by `authenticate` on every request (`WHERE u.id = … AND (u.organizationId IS NULL OR o.isActive)`); claims inside a token (a role, an Organization)
  are **ignored** (a test forges them). A client-supplied `organizationId` is never evidence of access: where a route accepts it (the attendance list query, `POST /api/users` by an ADMIN) it must equal the caller's own, or the answer is
  `403`; `POST /api/org-units` and `GET /api/org-units/tree` do not take it. The SUPER_ADMIN has **no** tenant scope (`organizationScope` throws `403`), so an empty filter that could mean "everything" does not exist.
* **A resource of another Organization does not exist for the caller**: it answers the same `404 NOT_FOUND` as an id that never existed (users, units, sessions, the platform operations that name an Organization are the
  SUPER_ADMIN's explicit, separate operation).
* **What stays distinguishable, on purpose**: inside the caller's **own** Organization a resource the caller may not touch is a `403` (for example a manager reading an employee of another branch), which is the documented
  policy since Phase 1 and reveals nothing across tenants.
* **The one probe that existed was closed ([D2](#7-deviations-found-and-fixed))**: `PATCH /api/users/:id` by an EMPLOYEE answered `403` for a user id that exists in another Organization and `404` for an id that does not. It is now
  `403` for both. ADMIN, MANAGER and SUPER_ADMIN already answered both the same way.
* **Layers**: the three test files that verify I1 to I6 run the same fixtures at route level (HTTP), service level (the services called directly with real **and forged** actors) and query level (what the where-clause returns, a
  Prisma spy on the attendance queries), with two Organizations whose data look identical, so that a leak shows as a wrong id.
* **Services trust the actor they are given** (`authenticate` builds it from the database and nothing else can reach them over HTTP); a forged actor handed to a service directly is **believed**, and the tests pin only the guarantees
  that hold (Organizations never mix; a manager-role actor never receives other managers' sessions or voided sessions; `correctAttendance` answers `404` for a mismatched Organization).

## 6. Attendance and subscription regression

**Attendance** (the work is described in [ATTENDANCE.md](ATTENDANCE.md)): none of the changes of this phase alters an attendance rule or response (an attendance request with a NUL byte is now a `400` like every other request). Re-verified: check-in and check-out authorization, the voided-session rules and the one retry, corrections
(ADMIN only, own Organization), the team scope, tenant isolation, the module gate (route, service under the Organization row lock, trigger), the database overlap constraint `Attendance_no_overlap`, concurrency (no 5xx, no deadlock,
no duplicate or overlapping session in the repeated rounds) and audit atomicity. `tests/security/i1-i2…` adds what the attendance files did not: every non-attendance endpoint and response scanned for attendance data (about 600
responses byte-identical before and after attendance changes), the **audit rows** (the only readers of `"AuditLog"` are the SUPER_ADMIN's subscription and module history endpoints, filtered by entity, so the `ATTENDANCE_*`
rows are not reachable through any endpoint), forged actors and tokens, uniform answers, and races between a manager's scope changing and their reads.

**Subscription and module management** (the work is described in [SUBSCRIPTIONS-AND-MODULES.md](SUBSCRIPTIONS-AND-MODULES.md)): re-verified by `tests/security/i4…`: the management endpoints are SUPER_ADMIN only (every role and
anonymous, four target kinds); the ADMIN's only route is the read-only `GET /api/subscription`, which cannot be steered by header, query, array parameter or path and never mentions another Organization; mass assignment is refused
on every write endpoint (35 bodies, including `__proto__` and `constructor` keys); hostile and confused identifiers give `400` or `404`, never a `2xx` or a `500`; **plan assignment, change, removal, restore, suspension, reactivation,
exception grant and revoke, plan and catalog changes, and organization creation never change an `OrganizationModule` row** (compared field by field, `updatedAt` included); activation requires entitlement at route, service and database
level; an exception grants nothing without a subscription, with a suspended one, or for a withdrawn module; suspension makes every attendance endpoint `403 MODULE_NOT_AVAILABLE` while the core endpoints keep working; a failing
audit write undoes assignment, change, activation, suspension and exception grant and revoke; the Organization-row lock order shows no deadlock and no `500` in repeated concurrent rounds.

## 7. Deviations found and fixed

| | Found by | Deviation | Fix | Test |
|---|---|---|---|---|
| **D1** (I6, Medium) | the I3/I5/I6 verification | a MANAGER saw other MANAGERS **inside their own subtree** in full (`orgUnitId`, `createdAt`, `updatedAt`, `mustChangePassword`): `assertCanView` returned `"full"` for any unit of the subtree, `listUsers` limited only people outside it | `assertCanView` and `listUsers`: **every other manager**, in the subtree or not, is `limitedView` = `{ id, name, email, role, isActive }`; the caller and the **non-manager** people of the subtree stay full *(superseded by D5 for the managers outside the subtree: they are not shown at all)* | `tests/managers/manager-visibility-phase10` (three of its tests pinned the old reading and were **updated on purpose** to the approved text), `tests/security/i3-i5-i6…` |
| **D2** (Low) | the same | `PATCH /api/users/:id` by an EMPLOYEE: `403` for a real id of another Organization, `404` for an unknown id (an existence probe) | `updateUser`: for a caller who may neither administer accounts nor (as a manager) change an employee's status, an unknown id answers the same `403 FORBIDDEN` / `NOT_AN_ADMINISTRATOR` as a real one; **no audit row** for a subject that does not exist (the audit table has a foreign key to users) | `tests/security/i3-i5-i6…` ("uniform answers") |
| **D3** (Low, latent) | the I4 verification | `ensureInstallationOrganization` (the first-run seed, `src/utils/organization.js`) activated **every** module of the catalog; a catalog with a second module that `LEGACY_FULL` does not include would have crashed a fresh install against the entitlement trigger (not an I4 violation: the trigger stopped it) | the seed activates only the modules the plan entitles (`isActive`, with an active `PlanModule` of the plan), as the test fixtures already did | `tests/security/i4…` ("the first-run seed activates only what its plan entitles") |
| **D4** (Low) | the full-suite run after the NUL fix | a signed token whose `sub` holds a NUL byte: the generic `500` before (Phase 7 "known limit"), and a `400 Invalid input` with the new backstop alone - both wrong for a bad credential | `authenticate.js` refuses a `sub` that is not clean text with the `401` before any query | `tests/authentication/token-edge-cases` (the former "KNOWN LIMIT" test, now a plain-401 test) |
| **D5** (I6, Medium) | the Stage A investigation of the manager visibility scope, then Stage B | a MANAGER could list (`GET /api/users`) and read (`GET /api/users/:id`) **every** manager of the Organization - ancestors, siblings, other branches - as limited views, and `meta.total` counted them; the latest decision is the manager's own unit and the units below it only | `listUsers` puts `OR(self, unit in the subtree)` into the query (the page and `meta.total` follow it); `assertCanView` answers `403` for a target outside the subtree (`isInManagerSubtree`); `MANAGER_SEES_ALL_MANAGERS` removed (no switch); `listUnitManagers` unchanged in behaviour and response, its user query now also carries the Organization | the updated visibility suites (`tests/managers/manager-visibility*`, `tests/security/i3-i5-i6…`, `tests/authorization/*`) and a hierarchy test with an independent recursive-SQL oracle (names and counts: see the final report) |

**The five decisions approved for the Stage B correction (D5):** (1) a manager outside the caller's subtree, requested by id, is `403` (the existing refusal for a same-Organization account the caller may not see); (2) `GET /api/org-units/:id/managers` keeps its fields `id, name, email, isActive` (no `role`); (3) a manager's own unit is the unit of their authenticated `User.orgUnitId`, and the other managers assigned to it are visible to them; (4) managers assigned to **deactivated descendant units** stay visible through `GET /api/users` when they are otherwise inside the subtree - no new active-unit policy (the consequence is listed as O10); (5) `MANAGER_SEES_ALL_MANAGERS` is removed entirely.

Found and fixed earlier in this work, in the attendance review (details in [ATTENDANCE.md](ATTENDANCE.md)): a MANAGER's voided check-out answer carried the session (**I2**: now exactly `{ "voided": true }`); attendance lists were
not totally ordered and read the page and the total as two statements (now `checkInAt` desc, `id` desc, one snapshot); and no database rule refused overlapping sessions (`Attendance_no_overlap`).

## 8. Open decisions and observations

**For the owner** (nothing below was changed, except that O1 was resolved and O7 became obsolete in the Stage B correction):

| | What | Why it is yours |
|---|---|---|
| **O1** | *Resolved (Stage B, 2026-12-14).* `GET /api/org-units/:id/managers` answers a MANAGER with `{ id, name, email, isActive }` of the managers of the units of **their own subtree** | the latest decision makes exactly this the rule (a manager sees the managers of their own unit and the units below it): the route is unchanged in behaviour and response (no `role`; `403` outside the subtree, `404` for another Organization, an unknown or a deactivated unit); its user query now also carries the Organization |
| **O2** | `GET /api/users` is ordered by `createdAt` descending | a manager can infer the relative creation order of other managers (minor) |
| **O3** | the services trust the `actor` object they receive; `correctAttendance` looks the session up **before** the policy when called directly (a non-admin gets `403` for an existing session, `404` for an unknown one) | unreachable over HTTP: `authenticate` builds the actor from the database and the route's `authorize(ADMIN)` answers first; a hardening, not a leak |
| **O4** | I1 judges the employee by their **current** role | an employee promoted to MANAGER leaves their old manager's list (past sessions included); a demoted manager's old sessions appear in it |
| **O5** | the NUL guard walks 32 levels | deeper bodies are refused by the strict schemas; it only bounds a hostile shape |
| **O6** | the **timing** of `forgot-password` against account existence was not examined | the endpoint always answers 202; a timing channel, if any, was not measured |
| **O7** | *Obsolete (Stage B, 2026-12-14).* The constant `MANAGER_SEES_ALL_MANAGERS` no longer exists | it was removed: the list and the by-id read share one scope (the manager's subtree), so the two paths cannot disagree and there is no value anyone could flip |
| **O8** | AuditLog: use a non-superuser owner, restrict the credentials, ship the rows off the database, keep verified backups | [AUDIT-PROTECTION.md, section 8](AUDIT-PROTECTION.md#8-recommendations-decisions-for-the-owner-not-implemented) |
| **O9** | Only `"AuditLog"` has a `TRUNCATE` trigger: the owner's `TRUNCATE` of the other append-only tables (`"ManagerAssignmentHistory"`, `"EmployeeUnitHistory"`) and of `"Attendance"` is not intercepted (inferred from the snapshot, not measured live). The README used to say the history tables refuse `TRUNCATE` "for everybody, the owner included"; that was corrected | extending the same statement-level trigger to the two history tables is one statement each; outside the audit-trail scope of this phase |
| **O10** | managers assigned to a **deactivated** unit below the caller's own unit stay visible through `GET /api/users` (and `GET /api/users/:id`) as limited views, while `GET /api/org-units/:id/managers` answers `404` for a deactivated unit and the unit tree omits it | approved Stage B decision 4: the subtree is structural (`getSubtreeIds` keeps deactivated units) and no new active-unit filtering policy was introduced; only inactive manager accounts can remain in a deactivated unit (a unit with active users cannot be deactivated). A known inconsistency between the endpoints, documented rather than changed |

Still open from earlier phases and **unchanged**: ADMIN recovery (deferred, not implemented), the frontend and Postman (not updated: [section 9](#9-api-contract-changes-for-the-future-frontend-and-postman)), the 1 to 60 second
range of the accidental-checkout threshold, and the hardening left as found (`hr_app` has table-level `UPDATE` on `"User"` and `"Organization"`, which is why the ADMIN-versus-ADMIN rule cannot be a database rule).

## 9. API contract changes for the future frontend and Postman

The frontend and the Postman collection were **not** changed. What they must know:

1. **Any request with a NUL character (U+0000) in the path, the query or the body is `400 VALIDATION_ERROR`**, before `401` or `403`. A well-behaved client never sends one; a screen that echoes arbitrary pasted text should strip it.
2. **A MANAGER receives only `{ id, name, email, role, isActive }` for every other MANAGER of their own subtree, and no manager outside it**: `GET /api/users` no longer lists a manager of an ancestor unit, a sibling unit or another branch (and `meta.total` shrinks accordingly), and `GET /api/users/:id` of such a manager is `403` (it was `200`). A screen that showed a sub-manager's unit, creation date or
   password-change flag loses them, and a screen that offered every manager of the Organization (a contact list, a picker) loses the ones outside the subtree (an ADMIN still gets the full object; the caller's own object and the other people of the subtree are unchanged; `GET /api/org-units/:id/managers` is unchanged).
3. **`PATCH /api/users/:id` by an EMPLOYEE on an id that does not exist is now `403`** (it was `404`).
4. From the attendance review, unchanged here: a MANAGER's voided check-out answers `{ "voided": true }`; lists are ordered `checkInAt` desc, `id` desc; overlap errors ([ATTENDANCE.md, section 12](ATTENDANCE.md#12-api-contract-changes-that-affect-the-future-frontend)).

## 10. Security regression test map

164 new tests were added in six files under `tests/security/` by the security finalization (the Stage B correction, D5, updated some of them and added a hierarchy test: the **current counts and the totals of the full suite are in the final report of the task**):

| File | Tests | Covers |
|---|---|---|
| `audit-log-protection.integration.test.js` | 30 | the trail cannot be emptied or rewritten by any role without deliberately disabling a trigger; the owner's residual; the fixture helper; the catalog ([AUDIT-PROTECTION.md](AUDIT-PROTECTION.md)) |
| `nul-byte-unit.test.js` | 26 | the guard and the `toAppError` backstop, no database |
| `nul-byte-input.integration.test.js` | 24 | every endpoint and field that takes a client string, real PostgreSQL, no mutation, valid Unicode |
| `i1-i2-manager-attendance-visibility.integration.test.js` | 29 | I1 and I2 across the whole backend: leak scans, an independent oracle for 6 managers x 36 filters, query spies, forged actors and tokens, uniform answers, races |
| `i3-i5-i6-accounts-transfers-visibility.integration.test.js` | 25 | I3 at route, service and database; I5 in five module states; I6 exact key sets at every nesting level; the 403 / 404 uniformity |
| `i4-subscription-security-regression.integration.test.js` | 30 | I4 on every path that could activate a module; authorization, mass assignment, identifiers, atomicity and locking of the subscription subsystem |
| `manager-visibility-scope.integration.test.js` (Stage B, D5) | 32 | the manager visibility scope (D5): the managers of the own unit, a child and a deeper unit, and not those of an ancestor, a sibling, another branch or another Organization; pagination and `meta.total`; `403` by id; a moved manager; a deactivated descendant unit; the fields of `GET /api/org-units/:id/managers`; against an independent recursive-SQL oracle |

Existing tests changed **on purpose** (no assertion removed): `tests/users/hostile-input` (the two `todo` markers removed; the third test tightened to exactly `400`; its leak regex narrowed to PostgreSQL's wording),
`tests/managers/manager-visibility-phase10` (D1), `tests/database/restricted-role` and `tests/integration/database.integration` (the new trigger's state and the count of 31), and nine files under `tests/database/` whose
fixtures call `h.truncateTables` instead of a direct `TRUNCATE` (see [AUDIT-PROTECTION.md, section 7](AUDIT-PROTECTION.md#7-test-fixtures-and-how-the-suite-empties-the-trail)). The Stage B correction (D5) updated, on purpose and with no assertion weakened, the visibility tests that pinned the organization-wide reading (managers outside the subtree are now absent or `403`) and the policy unit test (the constant must not exist); the list is in the final report of the task.

## 11. Remaining limitations

* The AuditLog protection is **not** a guarantee against the owner or a superuser ([AUDIT-PROTECTION.md, section 6](AUDIT-PROTECTION.md#6-what-this-does-not-protect-the-residual)); the rows are append-only, not signed; and no other table has a `TRUNCATE` trigger (O9).
* **I3's ADMIN-versus-ADMIN rule has no database enforcement** (route and service only); the last-ADMIN and last-SUPER_ADMIN triggers back the rest.
* The read rules (I1, I2, I6) are enforced in the service and the query, not in PostgreSQL.
* The decisions O1 to O9 above are open; the services trust their actor object.
* The NUL guard runs before authentication, by design; it walks 32 levels.
* Other list endpoints (for example `GET /api/users`) still read the page and the total as two statements; only the attendance lists were changed.
* Unverified: the timing of `forgot-password`; `ETag`/`304` behaviour and `HEAD`/`OPTIONS`; responses of `POST`, `PATCH` and `DELETE` were not scanned for attendance data (only `GET` responses were).
* ADMIN recovery, the frontend and the Postman collection are, as before, not done.
