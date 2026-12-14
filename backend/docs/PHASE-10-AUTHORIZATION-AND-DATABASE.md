# Phase 10: authorization, onboarding, subscriptions and the accidental check-out

Reference of what Phase 10 changed in the backend and in the database `hrms-system-db`. It is written from the code and the database as they are after the change; the README has the shorter version and the history of the
earlier phases. Test results are **not** repeated here (they change with every run); what was tested and how the harness changed is in [Tests](#tests).

Contents: [Summary](#summary) · [Permission matrix](#permission-matrix) · [Authorization architecture](#authorization-architecture) · [Tenant isolation](#tenant-isolation-and-status-codes) ·
[Manager hierarchy](#manager-hierarchy-authorization) · [Onboarding](#onboarding) · [Subscriptions and modules](#subscriptions-and-modules) · [Accidental check-out](#accidental-check-out) ·
[Endpoint changes](#endpoint-changes) · [Database objects](#database-objects-added-or-changed) · [Backfills](#backfills-and-reference-data) · [Privileges](#privileges) · [Audit](#audit) ·
[How it was applied and verified](#how-it-was-applied-and-verified) · [Tests](#tests) · [Open decisions](#open-decisions) · [Not done](#deliberately-not-done)

> **Subscriptions and modules were completed afterwards** (the subscription management work: status columns, the entitlement function, plan updates, subscription suspension, history, the ADMIN read route). The reference for that area is
> [SUBSCRIPTIONS-AND-MODULES.md](SUBSCRIPTIONS-AND-MODULES.md); **where this document differs on subscriptions, plans, modules or exceptions, that document wins** (the statements affected below are marked *Superseded*).

> **Attendance was reviewed afterwards** (the attendance business logic work, a fourth change to the database: the non-overlap exclusion constraint, a tighter check-out answer for a manager, consistent list reads). The reference
> for attendance is [ATTENDANCE.md](ATTENDANCE.md); **where this document differs on attendance, that document wins**. The statements affected below are marked *Superseded by ATTENDANCE.md*.

> **The security finalization came afterwards** (the audit trail's `TRUNCATE` protection, the NUL-byte guard, the verification of the approved decisions I1 to I6 at every layer). The reference is
> [SECURITY-FINALIZATION.md](SECURITY-FINALIZATION.md) and [AUDIT-PROTECTION.md](AUDIT-PROTECTION.md); **where this document differs on those topics, those documents win** (the statements affected below are marked *Update 2026-12-14*).
> In particular: I1 to I6 are **approved**; a manager sees the **other managers of their own unit and of the units below it** as `id, name, email, role, isActive` only, and no manager outside that subtree (*Update, Stage B, 2026-12-14: an earlier reading showed every manager of the Organization*); the NUL-byte `500` is a `400`; the owner's `TRUNCATE` of
> `"AuditLog"` is refused (the owner can still switch the trigger off on purpose).

## Summary

1. **The SUPER_ADMIN is a platform identity.** It creates Organizations and their ADMIN accounts, manages ADMIN accounts, subscription plans, optional modules and exceptions. It has no access to any Organization's
   units, people, managers or attendance, does not check in or out, and cannot create units. `permissions.organizationScope(SUPER_ADMIN)` throws a 403: an empty filter that could mean "everything" does not exist.
2. **Onboarding.** An Organization is created *in setup* with its first ADMIN and no unit; the ADMIN changes the password and creates a root unit, which completes the setup; nothing else works for the Organization before that, and
   PostgreSQL backs the rule.
3. **Subscriptions and modules.** Six tables; `ATTENDANCE` is the only optional module; *activated* and *entitled* are separate facts; every attendance route (historical reads included) is `403 MODULE_NOT_AVAILABLE` when the
   module is not available. *Superseded in part by [SUBSCRIPTIONS-AND-MODULES.md](SUBSCRIPTIONS-AND-MODULES.md): plans are no longer fixed, activation requires entitlement, a subscription can be suspended, and the
   entitlement now also depends on the state of the Organization, the module and the subscription.*
4. **The accidental check-out.** A session closed by its own check-out within a configurable threshold (default 10 s, inclusive, to the millisecond) is voided: kept as an audit record, excluded from every list and calculation,
   immutable and undeletable; one retry per user and work date.
5. **The manager** may activate and deactivate the EMPLOYEES of their unit subtree (`PATCH /api/users/:id` with only `isActive`), decided inside one transaction under locks; sees the account information of the other managers of their own unit and of the units below it (decision I6; *the first Phase 10 reading, every manager of the Organization, was corrected on 2026-12-14*).
6. The database was changed **directly** (no Prisma migrations: they were retired by the owner), after a verified backup, in one transaction with preconditions and postconditions; `schema.prisma`, `db-roles.sql` and the new
   structure snapshot `prisma/schema.sql` were brought equal to it.

## Permission matrix

| | SUPER_ADMIN | ADMIN | MANAGER | EMPLOYEE |
|---|---|---|---|---|
| **identity** | platform: no Organization, no unit | one Organization, no unit | one Organization, one unit | one Organization, one unit |
| Organizations (`/api/organizations`: create, read, rename, deactivate, re-activate) | yes | no | no | no |
| subscription plans, an Organization's plan, modules, exceptions | yes | no | no | no |
| create an ADMIN (names the Organization) | yes | no | no | no |
| create a MANAGER or EMPLOYEE | no | yes (own Organization) | no | no |
| change, deactivate, re-activate an ADMIN | yes (any Organization; last-ADMIN protected) | no | no | no |
| change, deactivate, re-activate a MANAGER | no (404) | yes (own Organization) | no | no |
| change, deactivate, re-activate an EMPLOYEE | no (404) | yes (own Organization) | **yes, `{ isActive }` only, in their unit subtree** | no |
| change a role | no | MANAGER <-> EMPLOYEE only | no | no |
| units and subunits: create, rename, move, deactivate | **no** | yes (the first root unit completes the onboarding) | no | no |
| manager assignments, employee transfers | **no** | yes | no | no |
| assignment / transfer histories | **no** | yes | no | transfer history: own only |
| read users | the ADMIN accounts | all of their Organization | themselves, the unit subtree (the other managers in it as account information only) | themselves |
| read the unit tree / a unit | **no** | yes | their subtree | their unit |
| read attendance of others (`GET /api/attendance`) | **no** | all of their Organization, voided with `includeVoided=true` | their own + their subtree's EMPLOYEES' (I1); never voided (I2) | no |
| read own attendance (`GET /api/attendance/me`) | **no** | **no** | yes; never voided (I2) | yes; own voided with `includeVoided=true` |
| correct attendance | **no** | yes (never a voided session) | no | no |
| check in, check out | **no** | **no** | yes | yes |
| own name and password | yes | yes | yes | yes |
| own role, status, unit, Organization | never | never | never | never |

The same facts, as the routes enforce them first (the service then decides what the role may do *to whom*):

| Router | Roles allowed through |
|---|---|
| `/api/organizations` (CRUD) | SUPER_ADMIN |
| `/api/subscription-plans`, `/api/organizations/:id/subscription`, `.../modules...` | SUPER_ADMIN |
| `POST /api/users`, `DELETE /api/users/:id` | SUPER_ADMIN, ADMIN |
| `GET /api/users` | SUPER_ADMIN, ADMIN, MANAGER |
| `GET /api/users/:id`, `PATCH /api/users/:id` | every authenticated role (the service decides) |
| `POST /api/users/:id/transfer` | ADMIN |
| `GET /api/users/:id/transfers` | ADMIN, EMPLOYEE (own only, decided by the service) |
| `/api/managers/...` | ADMIN |
| `GET /api/org-units/tree`, `GET /api/org-units/:id` | ADMIN, MANAGER, EMPLOYEE |
| `GET /api/org-units/:id/managers` | ADMIN, MANAGER |
| `POST`, `PATCH`, `DELETE /api/org-units...` | ADMIN |
| `POST /api/attendance/check-in`, `/check-out`, `GET /api/attendance/me` | MANAGER, EMPLOYEE |
| `GET /api/attendance` | ADMIN, MANAGER |
| `PATCH /api/attendance/:id` | ADMIN |

## Authorization architecture

`Router -> authenticate / authorize / requireModule -> Controller -> Service -> permissions.js -> Database`

- **Routes** define the endpoint, apply `authenticate`, the role list (`authorize(...)`), the module gate (`requireModule`) and request validation (strict zod schemas), and delegate to the controller.
- **`authenticate`** loads the caller from the database on every request in **one SQL statement** (the user and, by a LEFT JOIN, the Organization): role, Organization, unit, status, token version, `mustChangePassword`,
  `setupCompletedAt`. A user of a deactivated Organization is "not found" (401). Then two gates, in this order: `PASSWORD_CHANGE_REQUIRED`, then `ORGANIZATION_SETUP_REQUIRED` (below). Nothing about role or Organization comes
  from the token or the request.
- **Controllers** translate HTTP; they decide nothing and never touch the database.
- **Services** carry out the operation: resource-level authorization (they call the policy), organization and hierarchy scoping, transactions and locks, the audit rows (in the same transaction).
- **`src/utils/permissions.js`** is the one place where rules about *who may do what to whom, where* live. Its surface:

  | Function / constant | Meaning |
  |---|---|
  | `organizationScope(actor)` | `{ organizationId }` of the caller; **throws 403 `PLATFORM_IDENTITY` for a SUPER_ADMIN** (and `NO_ORGANIZATION` for an actor without one) |
  | `resolveOrganization(actor, requested)` | the caller's own Organization; a different requested one is `403 CROSS_ORGANIZATION` |
  | `assertSameOrganization(actor, resourceOrg, message)` | another Organization's resource is `404` (the answer for an id that was never used) |
  | `assertPlatformAdmin`, `assertOrganizationAdmin` | the two administrator kinds |
  | `assertCanCreateRole`, `assertCanManageAccount`, `assertCanChangeRole` | account lifecycle (`CREATABLE_ROLES`, `MANAGEABLE_ROLES` tables) |
  | `assertManagerMayChangeStatusOf(actor, target, data)` | the manager's narrow right (shape and kind of account; the scope is decided in the transaction) |
  | `assertCanAssignManager`, `assertCanTransferEmployee`, `assertCanReadTransfers` | assignments and transfers |
  | `assertCanRecordAttendance`, `assertCanCorrectAttendance`, `assertCanListTeamAttendance`, `voidedAttendanceVisibility` | attendance |
  | `MANAGER_TEAM_ATTENDANCE_ROLES`, `MANAGER_MANAGEABLE_ROLES` (exported; `MANAGER_SEES_ALL_MANAGERS` was removed on 2026-12-14: I6 is the manager's subtree, not a switch); `MANAGER_SEES_VOIDED_ATTENDANCE` (used by `voidedAttendanceVisibility`, not exported) | the isolated interpretations (see [Open decisions](#open-decisions)) |

  `ADMIN_ROLES` and `isAdministrator` (which lumped SUPER_ADMIN and ADMIN together) no longer exist: a call site that still used them would fail loudly, not silently keep a cross-tenant reach.
  A refusal that is a **decision of the policy** carries an `auditReason` and is written to the audit trail (`USER_UPDATE_DENIED`, `ATTENDANCE_CHECK_IN_DENIED`, ...).
- **PostgreSQL** repeats what must hold for every writer: the role/Organization/unit CHECK, the same-Organization foreign keys, the last-ADMIN triggers, the onboarding triggers, the module trigger for new sessions, the void
  guard, the append-only history and audit tables, and a least-privilege application role.

## Tenant isolation and status codes

- The Organization is always the one of the authenticated database user. A client-supplied `organizationId` is never proof of access: where it is accepted at all (the attendance list query, `POST /api/users` by an ADMIN) it
  must equal the caller's own (`403` otherwise); `POST /api/org-units` and `GET /api/org-units/tree` no longer take it. *Update 2026-12-14:* `PATCH /api/users/:id` by an EMPLOYEE answers `403` for an id that does not
  exist, as it does for one that exists in another Organization (it was `404`, an existence probe): [SECURITY-FINALIZATION.md, section 5](SECURITY-FINALIZATION.md#5-tenant-isolation-and-the-403--404-policy).
- **401** missing, invalid, expired or revoked token, inactive account, deactivated Organization. **403** a role that may not do it, a rule of the policy, a gate (`PASSWORD_CHANGE_REQUIRED`,
  `ORGANIZATION_SETUP_REQUIRED`, `MODULE_NOT_AVAILABLE`). **404** a resource of another Organization (and, for the SUPER_ADMIN, an operational account). Error messages never carry data of another tenant.
- The SUPER_ADMIN never inherits a tenant scope: `organizationScope`, `computeVisibleUnitIds` and every operational service refuse it with 403.

## Manager hierarchy authorization

A manager's reads use the **current** hierarchy on every request (subtree of their unit; no sibling, no parent, no other branch, no other Organization). Their one write on someone else, the activation or deactivation of an
EMPLOYEE, is decided in `changeEmployeeStatusAsManager` (`src/modules/users/users.service.js`), **inside one transaction**, with locks taken in a fixed order:

1. the hierarchy advisory lock `71540210`, **shared** (every move, creation and deactivation of a unit takes it exclusively: none runs meanwhile);
2. the employee's unit row `FOR SHARE` (the pair of the lock a unit's deactivation takes);
3. the manager's own row `FOR SHARE` (a promotion, demotion, deactivation or move of the manager waits);
4. the employee's row `FOR NO KEY UPDATE` (a transfer, a role change or another status change of the employee waits);

then everything is **re-read after the locks**: the manager is still an active MANAGER; the Organization is the one of the manager's *row*; the target is an EMPLOYEE of that Organization still in the locked unit; the subtree is
computed now with `getSubtreeIds(manager's current unit, tx)` and must contain the target's unit; only then is it checked that the unit is **active** (for an activation and a deactivation alike: `400 INVALID_ORG_UNIT`, audit
reason `UNIT_INACTIVE`; a manager is never told the state of a unit that is not theirs). Then: no change means nothing written and nothing audited; a deactivation raises `tokenVersion` (sessions end); one audit row
`USER_ACTIVATED` / `USER_DEACTIVATED` with the manager as actor, in the same transaction. Every refusal is audited (`USER_UPDATE_DENIED`, reasons `NOT_A_MANAGER`, `SELF_MODIFICATION`, `PRIVILEGE_ESCALATION` for another field,
`NOT_A_MANAGEABLE_ROLE`, `OUTSIDE_MANAGEMENT_SCOPE`, `UNIT_INACTIVE`; `404` for another Organization).

Unit-first-then-account is the lock order of every operation that puts an account into a unit, so none of them can wait for another in a circle.

## Onboarding

| Step | Who / what | Effect |
|---|---|---|
| 1 | SUPER_ADMIN: `POST /api/organizations` `{ name, admin: { name, email, password } }` | one transaction: `Organization` with `setupCompletedAt = NULL` (written explicitly), the first ADMIN with `mustChangePassword`, audit `ORGANIZATION_CREATED` + `USER_CREATED`. **No unit.** `unitName` is a 400 (strict schema) |
| 2 | the ADMIN logs in and replaces the password | `PATCH /api/users/<own id>` with `currentPassword` and `password` |
| 3 | the ADMIN creates the first unit | `POST /api/org-units { name }`: only a **root** unit while the setup is pending (`409 ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT` for a `parentId`). Under the hierarchy lock the Organization row is locked, the unit created and `setupCompletedAt` set by a guarded `UPDATE ... WHERE "setupCompletedAt" IS NULL` (exactly once, also for two concurrent requests); audit `ORGANIZATION_SETUP_COMPLETED` |

**The gate** (`authenticate`): while `setupCompletedAt` is NULL, **every** request of the Organization's people is `403 ORGANIZATION_SETUP_REQUIRED` except `GET /api/auth/me`, `POST /api/auth/logout`,
`PATCH /api/users/<own id>`, `GET /api/org-units/tree` and `POST /api/org-units`. The list is compared with the exact path (a different spelling is refused: it fails closed). The password-change gate runs first.

**Database.** `Organization."setupCompletedAt" timestamp(3)`, `DEFAULT CURRENT_TIMESTAMP`: a writer that does not mention the column (a fixture, hand-written SQL) creates an *operational* Organization, which must have its unit by
commit, as before; only `POST /api/organizations` writes NULL. Triggers: `Organization_setup_is_one_way` (BEFORE UPDATE OF `setupCompletedAt`: once set it never changes or clears),
`Organization_setup_requires_active_unit` (deferred, takes the unit-check gate lock: completing needs an **active** unit), `User_member_requires_operational_organization` (BEFORE INSERT/UPDATE OF role, organizationId: no
MANAGER or EMPLOYEE in an Organization in setup). The four functions behind "an Organization keeps a unit" and "an active Organization keeps an active unit" were made **state-based**: they protect an Organization whose setup is
complete (same messages, same SQLSTATE `23514`, same constraint names). An Organization in setup may be deactivated and re-activated without a unit; re-activating a *completed* one still needs an active unit.

## Subscriptions and modules

Only `ATTENDANCE` is optional. **Core capabilities** - accounts, organization units, manager assignments, and the employee transfers and the histories that belong to them (I5) - are always available and are *constants of the
design*, not rows. An Organization may have **no plan**.

> **Superseded by [SUBSCRIPTIONS-AND-MODULES.md](SUBSCRIPTIONS-AND-MODULES.md).** What follows is the current state in summary; the reference has every column, trigger, endpoint, error code and the decisions.

### Tables

| Table | Columns (besides `id`, `createdAt`, `updatedAt`) | Notes |
|---|---|---|
| `Module` | `code` (unique, `^[A-Z][A-Z0-9_]{1,63}$`, **stable**), `name`, `description`, `isActive` | the catalog; a release adds a row (no INSERT for the application role); a SUPER_ADMIN renames, describes, offers or withdraws it |
| `SubscriptionPlan` | `code` (unique, same format, **stable**), `name`, `description`, `isActive` | created and **changed** by a SUPER_ADMIN (*no longer fixed*); an inactive plan cannot be assigned; never deleted |
| `PlanModule` | `planId`, `moduleId` (primary key of both), `isActive` | which modules a plan includes; an entitlement is **switched** on and off, never deleted |
| `OrganizationSubscription` | `organizationId` (unique), `planId` (nullable), `status` (`ACTIVE` / `SUSPENDED`), `assignedAt`, `assignedById`, `statusChangedAt`, `statusChangedById` | at most one row per Organization; `planId` NULL = no plan; no expiry, no renewal |
| `OrganizationModule` | `organizationId`, `moduleId` (unique together), `isEnabled`, `activatedAt`, `changedById` | the **activation**, by a SUPER_ADMIN alone and only while the Organization is entitled; kept when the entitlement is lost |
| `OrganizationModuleException` | `organizationId`, `moduleId`, `reason` (3-500), `grantedById`, `revokedAt`, `revokedById`, `revokeReason` | an explicit **entitlement**; a row per grant, never deleted, revoked once (partial unique index `OrganizationModuleException_one_active`; trigger `OrganizationModuleException_guard`) |

### The rule

Two SQL functions are the only definition. `organization_module_entitled(org, code)` is true when the Organization is active, the module is active, the Organization has a subscription that is `ACTIVE` **and has a plan**, and
(the plan includes the module through an **active** `PlanModule`, **or** an active exception grants it). `organization_module_effective(org, code)` = entitled **and** activated (`OrganizationModule.isEnabled`).
*Superseded:* the first version read "activated and (the plan includes it or an exception grants it)" and ignored the state of the Organization, the module and the subscription, and an exception granted access with no
subscription at all; the precedence and a truth table are in [SUBSCRIPTIONS-AND-MODULES.md, section 3](SUBSCRIPTIONS-AND-MODULES.md#3-effective-entitlement-the-one-calculation).
The API uses it through `src/utils/modules.js` (`isModuleEffective`, `isModuleEntitled`, `moduleStates`, `effectiveModuleCodes`, `assertModuleAvailable`); the database repeats it for a new attendance session
(`Attendance_new_session_module_enabled`, BEFORE INSERT, only for a session at or after the snapshot cutover) and the entitlement for an activation (`OrganizationModule_activation_requires_entitlement`). Consequences, each by design:

- assigning a plan **activates nothing** (I4); an exception **entitles but does not activate**; **activating** a module needs the entitlement (`409` with the reason) and deactivating is always allowed;
- a plan that drops `ATTENDANCE`, a suspended subscription, a withdrawn module or a revoked exception makes it unavailable **immediately**; the activation row is untouched and the module is available again as soon as the entitlement returns;
- an unavailable module blocks **every** operation of its routes, historical reads included (`403 MODULE_NOT_AVAILABLE`, after the role check so a caller who may not use a route is told so, not about modules); the data is never
  deleted; `closeStaleSessions` (the cleanup job) is not a request and is not gated;
- `GET /api/auth/me` carries `user.organization.setupComplete` and `user.modules` for the interface; every operation re-checks on the server;
- the check-in, check-out and correction re-check the module **inside their transaction**, under the Organization row lock; the lookup **fails closed** (`500 MODULE_CHECK_FAILED`, never access); the trigger is the last line.

### Endpoints

All SUPER_ADMIN only (and audited in the same transaction), except the last row. The request bodies, response shapes, errors and audit actions of every one are in
[SUBSCRIPTIONS-AND-MODULES.md, section 5](SUBSCRIPTIONS-AND-MODULES.md#5-api-reference).

| Method, path | What |
|---|---|
| `GET /api/modules`, `GET` / `PATCH /api/modules/:code` | the module catalog (no creation; the code never changes) |
| `GET` / `POST /api/subscription-plans`, `GET` / `PATCH /api/subscription-plans/:id` | plans; create, rename, offer or withdraw (*superseded: a plan used to be fixed*) |
| `PUT /api/subscription-plans/:id/modules/:code` | switch one entitlement of a plan on or off |
| `GET` / `PUT` / `PATCH /api/organizations/:id/subscription` | the subscription; assign, change or remove the plan; suspend or reactivate |
| `GET /api/organizations/:id/subscription/history` | the audit trail of the subscription |
| `GET /api/organizations/:id/modules`, `PUT …/modules/:code` | each module's state; activate (needs entitlement) or deactivate |
| `GET …/modules/:code/history`, `GET …/modules/:code/exceptions` | the activation history; the exceptions, history included |
| `POST` / `DELETE …/modules/:code/exception` | grant / revoke an exception `{ reason }` (a JSON body on `DELETE`, on purpose) |
| `GET /api/subscription` (**ADMIN**, own Organization) | read only: plan, status and each module's `entitled` / `enabled` / `effective`; nothing else |

Lock order of these operations: the Organization rows (ascending id), then the plan, then the module, then the dependent rows. The routers are mounted before the Organizations router and carry their own `authenticate`, rate limit and `authorize`.

## Accidental check-out

| Item | Value |
|---|---|
| Threshold | `SystemConfiguration."accidentalCheckoutSeconds"`, integer, default **10**, CHECK **1 to 60**. Changed only by the owner role: `UPDATE "SystemConfiguration" SET "accidentalCheckoutSeconds" = 15;` |
| Void columns | `Attendance."voidedAt" timestamp(3)`, `"voidReason" text` (only the code `ACCIDENTAL_CHECK_OUT`; both NULL or both set) |
| Boundary | inclusive, millisecond precision: a session of **10.000 s is voided, 10.001 s is an ordinary session** (the check-out value is rounded exactly as the `timestamp(3)` column stores it, then compared) |
| Who | only the session's own employee, by their own check-out (`POST /api/attendance/check-out`) |

**Where the decision is taken.** Inside the check-out statement (one CTE that locks the open row `FOR UPDATE`, computes the close time, the "stale" flag and the "void" flag, followed by the `UPDATE`), not by a failed insert and
a fallback (a failed statement aborts a PostgreSQL transaction). "Void" requires: not a forgotten session, not a legacy-exempt one, within the threshold, and **no voided session yet for that user and work date**. PostgreSQL
enforces the rest for every writer:

- `Attendance_one_session_per_workdate` now excludes voided rows (`WHERE NOT "legacyMultiSessionExempt" AND "voidedAt" IS NULL`) and `Attendance_one_void_per_workdate` (unique, `WHERE "voidedAt" IS NOT NULL`) allows **one**
  voided session per user and work date: one retry. The second short session is an ordinary closed session; a third check-in is `409 ALREADY_RECORDED_FOR_DATE`; the one-open-session index is unchanged.
- CHECKs: `Attendance_void_columns_together`, `Attendance_void_reason_check`, `Attendance_void_is_a_plain_closed_session` (a voided row is closed, not auto-closed, not corrected, not legacy-exempt).
- Trigger `Attendance_void_guard` (BEFORE INSERT OR UPDATE OR DELETE): a session is **never created voided** (INSERT), a voided session is **immutable** and **cannot be deleted**; a void is only accepted when it is the check-out of an open session that is not auto-closed, not corrected and
  no longer than the threshold. The application role has no DELETE privilege on `Attendance` and UPDATE only on five columns.
- A voided session is **never corrected** (`409 ATTENDANCE_VOIDED`, the database refuses it as well) and never touched by the cleanup job (it is closed already).

**Visibility.** A voided session is excluded **server-side** from every list, count and total by default (`meta.total` is of the same set). `includeVoided=true` is honoured only for an ADMIN in `GET /api/attendance` (all voided
sessions of the Organization) and for an EMPLOYEE in `GET /api/attendance/me` (their own); for a MANAGER (own sessions included, I2) and everybody else it is ignored. The check-out response is the session plus `voided: true|false`;
`voidedAt` and `voidReason` appear in it only for a role allowed to see voided sessions. *Superseded by [ATTENDANCE.md](ATTENDANCE.md#12-api-contract-changes-that-affect-the-future-frontend): a MANAGER whose check-out is voided now
receives **only `{ "voided": true }`** (no id, no times: for a manager a voided session does not exist, I2); an EMPLOYEE still receives the session plus `voided: true`, `voidedAt` and `voidReason`.*
Audit: `ATTENDANCE_VOIDED` (reason `ACCIDENTAL_CHECK_OUT`) instead of `ATTENDANCE_CHECKED_OUT`.

## Endpoint changes

| Endpoint | Before Phase 10 | Now |
|---|---|---|
| `POST /api/organizations` | `{ name, unitName, admin }`; created Organization + first unit + first ADMIN | `{ name, admin }`; Organization **in setup** + first ADMIN; `unitName` is 400 |
| `GET /api/organizations` | `isActive`, `search` | also `setupComplete=true\|false`; answers carry `setupCompletedAt`, `setupComplete` |
| `PATCH/DELETE /api/organizations/:id` | re-activation needed an active unit | needed only once the setup is complete |
| `POST /api/users` | SUPER_ADMIN created any role | SUPER_ADMIN creates **ADMIN** only; ADMIN creates MANAGER, EMPLOYEE |
| `GET /api/users` | SUPER_ADMIN: all users; manager: subtree | SUPER_ADMIN: ADMIN accounts only; manager: subtree (the other managers in it as account information only) |
| `GET /api/users/:id` | SUPER_ADMIN: any | SUPER_ADMIN: ADMIN / SUPER_ADMIN accounts only (else 404); manager: another manager of their subtree as a limited view; a manager outside it is `403` |
| `PATCH /api/users/:id` | SUPER_ADMIN: any account and role | SUPER_ADMIN: ADMIN accounts, no role change; **manager: `{ isActive }` for an employee of their subtree** |
| `DELETE /api/users/:id` | SUPER_ADMIN: any | SUPER_ADMIN: ADMIN accounts; ADMIN: MANAGER, EMPLOYEE |
| `POST/PATCH/DELETE /api/org-units`, `GET /api/org-units/tree`, `GET /api/org-units/:id` | SUPER_ADMIN allowed (named `organizationId`) | SUPER_ADMIN **403**; `organizationId` removed; first root unit completes the setup |
| `GET /api/org-units/:id/managers`, `/api/managers/...`, `POST/GET /api/users/:id/transfer(s)` | SUPER_ADMIN allowed | SUPER_ADMIN **403** |
| `GET /api/attendance` | SUPER_ADMIN: all; manager: own + any session recorded in the subtree | SUPER_ADMIN **403**; manager: own + **EMPLOYEES'** sessions in the subtree; `includeVoided` (ADMIN) |
| `GET /api/attendance/me` | every role | MANAGER, EMPLOYEE only; `includeVoided` (EMPLOYEE) |
| `POST /api/attendance/check-out` | `{ session }` | the session plus `voided`. *Superseded by [ATTENDANCE.md](ATTENDANCE.md#12-api-contract-changes-that-affect-the-future-frontend): for a voided check-out a MANAGER receives only `{ voided: true }`, an EMPLOYEE the session plus `voided`, `voidedAt`, `voidReason`* |
| `PATCH /api/attendance/:id` | SUPER_ADMIN and ADMIN | ADMIN only; `409 ATTENDANCE_VOIDED` for a voided session |
| every attendance route | always available | `403 MODULE_NOT_AVAILABLE` when the module is not available |
| `GET /api/auth/me` | `user` | `user` plus `organization: { setupComplete }` (null for SUPER_ADMIN) and `modules: [codes]` |
| all routes of an Organization in setup | n/a | `403 ORGANIZATION_SETUP_REQUIRED` except the five listed under [Onboarding](#onboarding) |
| new | | `/api/subscription-plans`, `/api/organizations/:id/subscription`, `.../modules`, `.../modules/:code`, `.../modules/:code/exception`; and, with the subscription management work, `/api/modules`, `/api/subscription-plans/:id` (+ `/modules/:code`), `…/subscription/history`, `…/modules/:code/history`, `…/modules/:code/exceptions` and the ADMIN's `GET /api/subscription` (see [SUBSCRIPTIONS-AND-MODULES.md](SUBSCRIPTIONS-AND-MODULES.md#5-api-reference)) |

## Database objects added or changed

**Tables (6 new):** `Module`, `SubscriptionPlan`, `PlanModule`, `OrganizationSubscription`, `OrganizationModule`, `OrganizationModuleException` (columns above; every foreign key `ON DELETE RESTRICT ON UPDATE CASCADE`).

**Columns (4 new):** `Organization.setupCompletedAt`, `Attendance.voidedAt`, `Attendance.voidReason`, `SystemConfiguration.accidentalCheckoutSeconds`.

**Functions changed (4, same names, same messages, same SQLSTATE and constraint names, now state-based):** `organization_requires_unit`, `organization_requires_active_unit`, `organization_keeps_unit`,
`organization_keeps_active_unit`: each protects an Organization **whose setup is complete** (it reads the current `setupCompletedAt`; an Organization that is gone in the transaction, or still in setup, is not checked).

**Functions added (7):** `organization_setup_is_one_way`, `organization_setup_requires_active_unit`, `user_member_requires_operational_organization`, `organization_module_exception_guard`, `organization_module_effective`,
`attendance_module_guard`, `attendance_void_guard`.

**Triggers added (6):**

| Trigger | On | When | Rule |
|---|---|---|---|
| `Organization_setup_is_one_way` | `Organization` | BEFORE UPDATE OF `setupCompletedAt`, when it changes | a completed setup never changes or clears |
| `Organization_setup_requires_active_unit` | `Organization` | AFTER UPDATE OF `setupCompletedAt` (NULL to a value), **deferred** | an active unit must exist at commit (takes the unit-check gate lock) |
| `User_member_requires_operational_organization` | `User` | BEFORE INSERT / UPDATE OF role, organizationId, for MANAGER and EMPLOYEE | not in an Organization in setup |
| `OrganizationModuleException_guard` | `OrganizationModuleException` | BEFORE UPDATE OR DELETE | never deleted; revoked once, nothing else changes |
| `Attendance_new_session_module_enabled` | `Attendance` | BEFORE INSERT | a new session needs the module to be available |
| `Attendance_void_guard` | `Attendance` | BEFORE INSERT OR UPDATE OR DELETE | no session is created voided; voided rows immutable and permanent; a void only as described |

**Indexes:** `Attendance_one_session_per_workdate` **replaced** (dropped and re-created in the same transaction, now also `AND "voidedAt" IS NULL`); new partial unique `Attendance_one_void_per_workdate` and
`OrganizationModuleException_one_active`; the ordinary and unique indexes of the new tables (`Module_code_key`, `SubscriptionPlan_code_key`, `OrganizationSubscription_organizationId_key`,
`OrganizationModule_organizationId_moduleId_key`, and the foreign-key indexes).

**CHECKs added:** `Module_code_format_check`, `SubscriptionPlan_code_format_check`, `OrganizationModuleException_reason_check`, `OrganizationModuleException_revocation_check`, `Attendance_void_columns_together`,
`Attendance_void_reason_check`, `Attendance_void_is_a_plain_closed_session`, `SystemConfiguration_accidental_checkout_range`.

**Totals on `hrms-system-db` after the change:** 15 tables, 29 functions, 26 triggers (20 + 6), 62 indexes, 169 constraints. Nothing was dropped except the one index re-created above; no constraint, trigger or function was removed.

**Third change (subscription management, [`SUBSCRIPTIONS-APPLIED-CHANGES.sql`](SUBSCRIPTIONS-APPLIED-CHANGES.sql)):** the columns `Module.isActive`, `SubscriptionPlan.isActive`, `PlanModule.isActive` / `updatedAt`, `OrganizationSubscription.status` /
`assignedAt` / `assignedById` / `statusChangedAt` / `statusChangedById`, `OrganizationModule.activatedAt` / `changedById`; the function `organization_module_entitled`, and `organization_module_effective` redefined as entitled AND activated; the functions
`catalog_code_is_stable`, `organization_subscription_requires_active_plan`, `organization_module_activation_requires_entitlement` and the triggers `Module_code_is_stable`, `SubscriptionPlan_code_is_stable`,
`OrganizationSubscription_plan_must_be_active`, `OrganizationModule_activation_requires_entitlement`; the CHECKs `OrganizationSubscription_status_check` and `OrganizationModule_activated_has_time`. Totals after it: **30 triggers, 33 functions, 65 indexes,
180 constraints.** Backfills: the existing subscription `status = ACTIVE`, `assignedAt = createdAt`; the existing activation `activatedAt = createdAt`. Nothing was dropped.
`schema.prisma` describes the new tables, columns and relations; what Prisma cannot express is listed in the notes at its end. `prisma migrate diff` against the database prints exactly the eleven known statements
(nine composite same-Organization foreign keys and two `pg_trgm` indexes) and nothing new.

**Fourth change (attendance review, [`ATTENDANCE-APPLIED-CHANGES.sql`](ATTENDANCE-APPLIED-CHANGES.sql)):** the extension `btree_gist` and the exclusion constraint **`Attendance_no_overlap`**
(`EXCLUDE USING gist ("userId" WITH =, tsrange("checkInAt", COALESCE("checkOutAt", 'infinity'), '[)') WITH &&) WHERE ("voidedAt" IS NULL AND NOT "legacyMultiSessionExempt")`): the sessions of one user that count never
overlap. No table, column, trigger or function of the application's own was added (30 triggers and 33 functions stand); one more index (the constraint's) and one more constraint than the totals above. The privileges of the
application role did not change. *Superseded by [ATTENDANCE.md, section 8](ATTENDANCE.md#8-database-constraints-indexes-and-triggers):* the list of objects of `"Attendance"` there is the complete one.

## Backfills and reference data

| What | Result on `hrms-system-db` |
|---|---|
| `Organization.setupCompletedAt = createdAt` for every existing Organization | the one existing Organization (`Qanater`) is complete: nobody was locked out |
| `Module` `ATTENDANCE`; plan `LEGACY_FULL` including it | seeded (and in `prisma/schema.sql`) |
| `OrganizationSubscription` to `LEGACY_FULL` and `OrganizationModule` `ATTENDANCE` enabled, for each existing Organization | done; `organization_module_effective` is true for it, so its attendance kept working |
| `SystemConfiguration.accidentalCheckoutSeconds` | default 10 on the existing row |
| attendance rows | none changed, none voided; the audit rows (57 at the time) and the history tables untouched (row counts identical before and after) |

A new Organization created through the API has **no plan and nothing activated**: a SUPER_ADMIN assigns a plan and activates `ATTENDANCE` (the seed `prisma/seed.js` gives the installation's first Organization the legacy plan and the
module, because it is a first-run installation that must work out of the box).

## Privileges

`prisma/db-roles.sql` (run after the change, as the owner role) gives the application role exactly this, and verifies every table and column:

| Table | Application role |
|---|---|
| `User` | SELECT, INSERT, UPDATE |
| `Organization` | SELECT, INSERT, UPDATE |
| `OrgUnit` | SELECT, INSERT, UPDATE on `name`, `parentId`, `isActive`, `updatedAt` |
| `Attendance` | SELECT, INSERT, UPDATE on `checkOutAt`, `autoClosed`, `correctedAt`, **`voidedAt`, `voidReason`** |
| `Module` | **SELECT, UPDATE** on `name`, `description`, `isActive`, `updatedAt` (no INSERT) |
| `SubscriptionPlan` | **SELECT, INSERT, UPDATE** on `name`, `description`, `isActive`, `updatedAt` |
| `PlanModule` | **SELECT, INSERT, UPDATE** on `isActive`, `updatedAt` |
| `OrganizationSubscription` | **SELECT, INSERT, UPDATE** on `planId`, `status`, `assignedAt`, `assignedById`, `statusChangedAt`, `statusChangedById`, `updatedAt` |
| `OrganizationModule` | **SELECT, INSERT, UPDATE** on `isEnabled`, `activatedAt`, `changedById`, `updatedAt` |
| `OrganizationModuleException` | **SELECT, INSERT, UPDATE** on `revokedAt`, `revokedById`, `revokeReason` |
| `SystemConfiguration` | SELECT |
| `AuditLog`, `ManagerAssignmentHistory`, `EmployeeUnitHistory` | SELECT, INSERT (append-only) |
| `PasswordResetToken` | SELECT, INSERT, UPDATE, DELETE |

Verified on the live database: **no DELETE on any table except `PasswordResetToken`**, no TRUNCATE, no object owned by the role, no CREATE on the schema. The trigger functions run as the invoker, so they need nothing beyond the
privileges above. Not changed on purpose (see [Open decisions](#open-decisions)): the table-level UPDATE of the role on `User` and `Organization`.

## Audit

Every sensitive operation writes its row in the same transaction; the table stays append-only; no password, hash, token or credential is ever recorded (an allow-list per entity plus a deny pattern for secret-like names).

| Action | Entity | When |
|---|---|---|
| `ORGANIZATION_SETUP_COMPLETED` | `Organization` | the first root unit completed the setup (`after.setupCompletedAt`) |
| `ORGANIZATION_CREATED`, `USER_CREATED` | | an Organization created with its first ADMIN (the initial `ORG_UNIT_CREATED` of Phase 2 is gone: there is no unit) |
| `USER_ACTIVATED`, `USER_DEACTIVATED` | `User` | also by a manager for an employee of their subtree (the manager is the actor) |
| `USER_UPDATE_DENIED` (+ reasons) | `User` | a refused manager status change and the other refusals of the policy |
| `ATTENDANCE_VOIDED` | `Attendance` | an accidental check-out (instead of `ATTENDANCE_CHECKED_OUT`) |
| `SUBSCRIPTION_PLAN_CREATED`, `_UPDATED`, `_ACTIVATED`, `_DEACTIVATED`, `_MODULE_ADDED`, `_MODULE_REMOVED` | `SubscriptionPlan` | a plan created, changed, offered / withdrawn, an entitlement switched (no Organization) |
| `MODULE_UPDATED`, `MODULE_CATALOG_ACTIVATED`, `MODULE_CATALOG_DEACTIVATED` | `Module` | the catalog changed (no Organization) |
| `ORGANIZATION_SUBSCRIPTION_ASSIGNED`, `_CHANGED`, `_REMOVED`, `_SUSPENDED`, `_REACTIVATED` | `OrganizationSubscription` | first assignment / change / removal of the plan, suspension and reactivation (`planCode`, `status`; the reason for a status change) |
| `ORGANIZATION_MODULE_ENABLED`, `ORGANIZATION_MODULE_DISABLED` | `OrganizationModule` | activation changes (`moduleCode`, `isEnabled`) |
| `MODULE_EXCEPTION_GRANTED`, `MODULE_EXCEPTION_REVOKED` | `OrganizationModuleException` | an exception granted / revoked (with the reason) |
| `*_DENIED` (`SUBSCRIPTION_CHANGE_DENIED`, `ORGANIZATION_MODULE_CHANGE_DENIED`, ... and the attendance ones, including the check-in refused for `MODULE_NOT_AVAILABLE`) | | the policy refused |

## How it was applied and verified

*The subscription management change was applied the same way (verified backup, restored copy, rehearsal with a truth-table of 56 checks, one transaction with preconditions and postconditions, privileges, `prisma migrate diff`): see [SUBSCRIPTIONS-AND-MODULES.md, section 11](SUBSCRIPTIONS-AND-MODULES.md#11-database-integrity-rules-and-the-record-of-what-was-applied). The steps below are those of the first change.*

The SQL that was applied is recorded in [`PHASE-10-APPLIED-CHANGES.sql`](PHASE-10-APPLIED-CHANGES.sql) and, for the second change (the guard of the voided session also judges an INSERT: found by the database tests, which showed that a closed voided row of any length could be inserted directly, even by the application role), [`PHASE-10-APPLIED-CHANGES-2-VOID-INSERT-GUARD.sql`](PHASE-10-APPLIED-CHANGES-2-VOID-INSERT-GUARD.sql): documentation, not a migration (its preconditions refuse a database that already has the change).

Done on 2026-12-14, on `hrms-system-db` (PostgreSQL 19.0, `localhost:5433`, owner role):

1. **Backup.** `pg_dump -Fc` (client 19) and the roles without passwords, kept in a private folder on the owner's machine (it contains password hashes); restored into a scratch database and compared with the live
   database: identical row counts and identical numbers of triggers, functions, indexes and constraints.
2. **Rehearsal** of the change script on that restored copy, then **49 behaviour checks** in SQL, in a transaction rolled back: the onboarding triggers (including the fail-closed default and the one-way completion), the
   module truth table (plan without the module, exception that entitles but does not activate, revocation once, no delete), the void boundary at 10.000 s and 10.001 s, immutability, the retry, the second short session, the
   third refused, the threshold range, and the module trigger for new sessions. All passed.
3. **Application to the live database** in **one transaction** with preconditions (the intended database, the 20 known triggers, none of the change applied yet, every Organization has a unit) and postconditions (no Organization
   left in setup by the backfill, every existing Organization still has attendance available, the seed rows, no voided row, 26 triggers, the partial indexes present). Row counts unchanged afterwards; structure digests of columns,
   constraints, indexes, triggers and function bodies **identical** to the rehearsed copy.
4. **Privileges** (`db-roles.sql`) run on the copy and then on the live database; the model verified as above.
5. **Prisma**: `prisma validate`, `prisma generate`, and `prisma migrate diff` (read-only): exactly the eleven known statements.
6. The tests build their schemas from `prisma/schema.sql` (see [Tests](#tests)). The results of the test runs are in the final report of the task.

## Tests

The integration tests build every test schema from `prisma/schema.sql` (see the README, "Testing"); nothing about them touches `hrms-system-db`. What changed in the test code for Phase 10:

- **Harness** (`tests/support/db.js`): `buildSchema` replaces the migration step. It splits `prisma/schema.sql` into statements (`splitStatements`, aware of quoted strings, comments and dollar-quoted function bodies) and runs them in **one
  transaction** with `SET LOCAL check_function_bodies = false` (the dump defines the SQL function `organization_module_effective` before the tables it reads). New fixtures: `createOrganization` now also gives the Organization the plan
  `LEGACY_FULL` with `ATTENDANCE` activated (`{ modules: false }` for none), `createPendingOrganization` (in setup, no unit, no plan), `grantModules`. `failure()` also reads a SQLSTATE out of the text of a Prisma "unknown request" error
  (a trigger's refusal through the model API), so a test can assert `23514` whichever API raised it.
- **Removed** (they tested the retired Prisma migration history and cannot run without it): `tests/database/baseline-adoption`, `baseline-equivalence`, `baseline-fail-closed`, `legacy-upgrade`, `migration-fail-closed`,
  `migration-baseline.unit`, `migration-safety.unit` (all `*.integration.test.js` or `*.unit.test.js`), and the support modules `tests/support/legacy.js` and `tests/support/catalog.js` that only they used.
- **Reworked**: `tests/database/db-roles-script` now tests the privilege model of `prisma/db-roles.sql` table by table (column-level UPDATE, append-only tables, no DELETE anywhere but `PasswordResetToken`, fail-closed behaviour);
  `tests/integration/database` checks the built schema (15 tables; 29 functions and 26 triggers at the time of Phase 10, **33 and 30** since the subscription management change; the reference rows); `restricted-role` enumerates the new tables and grants.
- **Updated** to the new rules, keeping the intent and the strength of each assertion: the role x route matrix (`tests/authorization/matrix`), roles and escalation, tenant isolation, service-level policy tests, the audit tests, the users,
  organizations, units, managers, employee-transfer and attendance suites. Where a test proved that a SUPER_ADMIN could do an operational thing, it now proves the 403 / 404 **and** the same scenario with an ADMIN.
- **Added**: `tests/organizations/subscriptions-modules` (plans, assignment that activates nothing, activation, the effective truth table, exceptions, a plan that drops `ATTENDANCE`, every attendance route and historical reads
  blocked, data kept, the cleanup job not gated, audit) and `tests/attendance/accidental-checkout` (the void through the API, the retry rules, visibility per role, `includeVoided`, correction refused, audit). The rest of the new
  behaviour is covered inside the suites of the area it belongs to: the manager's status change, the platform identity's exclusion and tenant isolation (`tests/authorization/roles`, `matrix`, `organization-isolation`,
  `service-level`), the onboarding gate (`tests/organizations/organizations`), the audit of refusals (`tests/audit`), and the presence, privileges and one-way / append-only behaviour of the new database objects
  (`tests/database/restricted-role`). At the time of writing the new triggers are otherwise exercised through the API suites and by the 49 SQL behaviour checks of the rehearsal (above); dedicated SQL-level suites for the onboarding,
  void and module triggers belong in `tests/database/`, and the final report of the task says which of them exist. The exact list and the results of the runs change with every run, so the directories are the stable reference.
  *Since then:* `tests/database/attendance-void`, `attendance-no-overlap` and the attendance files of `tests/attendance/` cover the void, the non-overlap rule, the authorization matrix, the reads, the corrections and the
  concurrency of attendance; they are listed in [ATTENDANCE.md, section 14](ATTENDANCE.md#14-test-coverage).
- **Subscription and module management** has its own suites (`tests/subscriptions/`, `tests/database/module-integrity` and `subscription-integrity`, the updated `tests/organizations/subscriptions-modules`); they supersede the description of
  `subscriptions-modules` above. The files and what each covers are listed in [SUBSCRIPTIONS-AND-MODULES.md, section 13](SUBSCRIPTIONS-AND-MODULES.md#13-test-coverage); the numbers are in the final report.
- **The 10.000 s / 10.001 s boundary** cannot be pinned through the API (the clock is the database's), so the exact points are checked in SQL against the `Attendance` table: an open session with `checkInAt = T` accepts a void at
  `T + 10.000 s` and refuses it at `T + 10.001 s` (`Attendance_void_only_accidental`), and the same two points move with the threshold. That was done in the rehearsal on the restored copy (checks 3.02 and 3.05 of the 49); the API test
  (`tests/attendance/accidental-checkout`) uses coarse points (a session aged 3 s is voided, one aged 30 s is not) and names `tests/database/attendance-void` as the place of the permanent SQL-level version.
- **Known and unchanged**: three tests are marked `todo` in the whole suite. Two (`tests/users/hostile-input`) describe a behaviour that should hold but does not: a NUL byte in a text field (a search, a name) answers `500`
  instead of `400` (a Phase 7 finding, severity Low, not part of this task). The third (`tests/process-guards`) needs a test database and is older than Phase 10. *Update 2026-12-14: the two NUL-byte tests are ordinary passing tests now (the finding is fixed); only the `process-guards` `todo` remains.*

## Open decisions

*The decisions of subscription and module management (an inactive plan is grandfathered; an exception needs a subscription with a plan; suspension is the only non-active state; no module creation through the API; history is the audit
trail; activation requires entitlement) are in [SUBSCRIPTIONS-AND-MODULES.md, section 12](SUBSCRIPTIONS-AND-MODULES.md#12-decisions-taken-and-decisions-that-are-yours), each with the one change that flips it.*

None of these was settled by guessing: each is implemented as the approved text reads, isolated, and listed with the change that would flip it.

| Id | Question | Implemented as | The change that flips it |
|---|---|---|---|
| I1 | Manager team attendance scope | the manager's own sessions + the sessions of **EMPLOYEES** recorded in their current subtree | `MANAGER_TEAM_ATTENDANCE_ROLES = [EMPLOYEE]` in `src/utils/permissions.js`: add `MANAGER` to include other managers' sessions in the subtree |
| I2 | Manager access to voided sessions | **none**, their own included (an ADMIN sees all, an EMPLOYEE their own); a manager's own voided check-out answers only `{ voided: true }` ([ATTENDANCE.md](ATTENDANCE.md#12-api-contract-changes-that-affect-the-future-frontend)) | `MANAGER_SEES_VOIDED_ATTENDANCE = false` in `permissions.js` (`voidedAttendanceVisibility`): `true` shows a manager their **own** voided sessions with `includeVoided=true` and gives them the full session in the check-out answer, as for an EMPLOYEE |
| I3 | Does ADMIN activation/deactivation cover ADMIN accounts? | **no**: only MANAGER and EMPLOYEE; ADMIN accounts only by the SUPER_ADMIN | `MANAGEABLE_ROLES[ADMIN]` (and `CREATABLE_ROLES[ADMIN]`) in `permissions.js`; the last-ADMIN protection already holds |
| I4 | Is module activation separate from plan assignment? | **yes**: assigning a plan activates nothing; a SUPER_ADMIN activates | a code change in `setSubscription` (create/enable `OrganizationModule` rows for the plan's modules); the database already keeps the two apart |
| I5 | Are transfers and the assignment/transfer histories core capabilities? | **yes**: not module-gated | add a module for them and `requireModule(code)` on those routers; today there is none and `Module` has only `ATTENDANCE` |
| I6 | Which other managers' account information may a manager see? | the managers of the manager's **own unit** (the unit of their authenticated account; managers of the same unit see one another) and of **every unit below it**: `id, name, email, role, isActive` only; not their unit, not their attendance. A manager of an ancestor, a sibling, another branch or another Organization is not seen (absent from the list and its total; `GET /api/users/:id` is `403`). *Update 2026-12-14 (Stage B): the Phase 10 reading was every manager of the Organization; the owner's latest decision is the subtree, and the constant `MANAGER_SEES_ALL_MANAGERS` that implemented the wider reading was removed. Managers left in a deactivated unit of the subtree stay listed (approved; see [SECURITY-FINALIZATION.md](SECURITY-FINALIZATION.md#7-deviations-found-and-fixed), D5).* | no constant: the scope is `getVisibleUnitIds` (`src/utils/orgTree.js`), shared by every manager-facing read; widening it is a code change in `listUsers` and `assertCanView` |

Other open points:

- **Temporary password for ADMIN recovery: not implemented.** The approved text names a one-time temporary password for the SUPER_ADMIN to issue (never stored in plain text, a forced change at the next login). The task said not to
  invent it where the requirement is insufficient. What exists is unchanged: an administrator-set password with `mustChangePassword`. Needed first: its **lifetime and consumption** (valid until changed? expiring? consumed by the first
  login?), its **generation** (CSPRNG, length, alphabet) and the **shape of the route** (an organization-scoped `POST /api/organizations/:id/admins/:userId/temporary-password`, or a field of `PATCH /api/users/:id`). `temporaryPassword`
  would also have to be added to the log redaction list before it exists.
- **Shape of the ADMIN-management API.** The SUPER_ADMIN manages ADMIN accounts through the existing `/api/users` routes restricted to ADMIN accounts (create, list, read, `PATCH`, `DELETE`). A dedicated
  `/api/organizations/:id/admins` family is the alternative.
- **The 1 to 60 second range of the threshold** is a technical guard chosen here (the approved text does not give a range): change the CHECK `SystemConfiguration_accidental_checkout_range` to move it.
- **Core capabilities are constants, not rows.** A catalog row with an `isCore` flag is the alternative.
- **Least privilege.** The application role still has table-level UPDATE on `User` and `Organization` (the new `setupCompletedAt` is protected by its trigger, not by a column privilege). Column-level UPDATE on both would narrow
  it further; it was left as it was.
- **A NUL byte in a text field still answers `500`.** PostgreSQL text cannot hold it; the request reaches the database and fails there (the generic error, no leak). A Phase 7 finding of severity Low, unchanged by this task
  (the tests that describe the right behaviour, `400`, are marked `todo`). A `refine` on the shared string schemas would close it. *Update 2026-12-14: **fixed**. A guard (`middlewares/rejectNulBytes.js`) answers `400 VALIDATION_ERROR`
  before authentication and `toAppError` maps SQLSTATE `22021` / `22P05` to the same `400`; the two `todo` tests are ordinary tests now: [SECURITY-FINALIZATION.md, section 3](SECURITY-FINALIZATION.md#3-nul-byte-input).*
- **The frontend and the Postman collection were not updated.** The SUPER_ADMIN screens that list units, employees or attendance, the "first unit" field of the organization dialog, the manager's status control and the
  onboarding step are the follow-up; the backend now answers 403 / 400 where the old screens expected data.

## Deliberately not done

- A replacement migration system, runner, history table or deployment architecture (out of scope; the owner removed the migrations).
- A framework change; Redis; Docker.
- Frontend work; unapproved business features (expiry or renewal of plans, a temporary-password mechanism, per-unit time zones, re-activation of a deactivated unit).
- Any deletion of business data: nothing was dropped, truncated or rewritten (the existing rows are untouched; the voided-session mechanism deletes nothing).
