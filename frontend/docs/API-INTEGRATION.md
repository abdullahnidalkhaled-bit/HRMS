# API integration reference

Everything here was read from the backend source (`backend/src/**`, `backend/prisma/schema.sql`, the backend README), spot-checked
against the code, and exercised by the integration tests (`src/test/integration`). The backend is the
single source of truth: if this file and the backend disagree, the backend wins. All calls live in `src/services/*.service.js`; no
component calls the API directly. The services' header comments carry the same contract in more detail, next to the code that uses it.

Base URL: `VITE_API_BASE_URL` (default `/api`, same origin; Vite forwards it to the backend in development).

**Coverage.** The services make 46 distinct requests; a script that diffs every `api.<method>(path)` of `src/services/*.service.js` against the routes
declared in `backend/src/modules/**/*.routes.js` finds **0 requests without a backend route**. The backend routes the UI does not call:
`DELETE /organizations/:id` (the UI uses `PATCH { isActive }` in both directions), `GET /modules/:code` and `GET /subscription-plans/:id` (the lists carry everything shown).

## Conventions

| Topic | Contract |
|---|---|
| Auth | `Authorization: Bearer <JWT>` on everything except `login`, `forgot-password`, `reset-password`. One HS256 token, **no refresh token**. TTL = `TOKEN_TTL_SECONDS` (default 3600 s). |
| Revocation | A password change/reset, role change, deactivation (of the account **or its Organization**) or `POST /auth/logout` raises the user's `tokenVersion`: **every** token of that user stops working (next request → `401 UNAUTHENTICATED`). |
| Forced password change | While `mustChangePassword` is true (an administrator chose the password; every new ADMIN) only `GET /auth/me`, `POST /auth/logout` and `PATCH /users/<own id>` work; everything else answers `403 PASSWORD_CHANGE_REQUIRED`. |
| Organization in setup | While the user's Organization has no unit yet (`organization.setupComplete === false`) only `GET /auth/me`, `GET /org-units/tree` (empty), `POST /auth/logout`, `POST /org-units` (a **root** unit only: `409 ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT` otherwise) and `PATCH /users/<own id>` work; everything else answers `403 ORGANIZATION_SETUP_REQUIRED`. Creating the first unit completes the setup. |
| Optional modules | Attendance is an optional module. For an Organization that does not have it **effectively available** (entitled **and** activated) every attendance route answers `403 MODULE_NOT_AVAILABLE`, historical reads included; the role is checked first (a role that may not use the route is told `403 FORBIDDEN`). `500 MODULE_CHECK_FAILED` when availability could not be determined (the backend fails closed). |
| Error body | Always `{ error: { code, message, details?, requestId } }`. `code` is stable; `message` is English. `details` is an **array** only for `VALIDATION_ERROR` (`[{ field, message }]`); for other codes an object, or absent. 429/503 also send `Retry-After`. |
| Pagination | `?page` (≥1) and `?limit` (1–100, default 20; more than 100 is a 400, not clamped). Response `{ data: [...], meta: { page, limit, total, totalPages } }`. The org tree is the one list that is a bare array; the module catalog is `{ data }` without `meta`. |
| Validation | Zod, `.strict()` bodies: unknown fields are rejected (400 `VALIDATION_ERROR`). An optional `reason` is 3–500 characters after trimming, and an **empty string is a 400**: the UI leaves the field out instead. A NUL character anywhere in the path, query or body is a 400 before authentication. |
| Dates | `workDate` is a calendar day in the zone `timeZoneSnapshot`, serialized as an ISO midnight (use the first 10 characters; `details.workDate` of `ALREADY_RECORDED_FOR_DATE` is a bare `YYYY-MM-DD`). `checkInAt` / `checkOutAt` / history `effectiveAt` are UTC instants. `from` / `to` filters are `YYYY-MM-DD` compared with `workDate`. See [Business time zone](#business-time-zone). |
| Rate limits | Login: 3 layers (429 + `Retry-After`). Rest of the API: 300 req/min per user, 1000/min per IP. |

## Roles

`SUPER_ADMIN`, `ADMIN`, `MANAGER`, `EMPLOYEE`. The UI mirrors them in `src/utils/permissions.js` to decide what to **offer**; the backend
authorizes every request again and the UI handles its 401/403/404 wherever they can happen.

**The SUPER_ADMIN is the platform identity.** It belongs to no Organization and has nothing operational: no people other than the administrators it creates, no unit
tree, no assignments or transfers, no attendance, no manager or employee dashboard. The backend answers **403** to every such request, so the UI neither offers nor sends them (no route, no
navigation item, no dashboard widget, no query).

| | SUPER_ADMIN | ADMIN | MANAGER | EMPLOYEE |
|---|---|---|---|---|
| Belongs to | no Organization, no unit | one Organization, **no unit** | one Organization, one unit | one Organization, one unit |
| Organizations (list, create with its first ADMIN, rename, deactivate / re-activate) | yes | no (403) | no | no |
| Module catalog, subscription plans, an Organization's subscription, module activation, exceptions, their histories | **manage** | no (403) | no | no |
| Own Organization's plan and modules (`GET /subscription`) | no | **read-only** | no | no |
| Users: list | **the ADMIN accounts only** (or those of one `organizationId`) | own Organization | self + own unit and the units below it (other managers as a limited record) | no (403) |
| Users: create | ADMIN accounts only | MANAGER, EMPLOYEE | no | no |
| Users: edit / reset password / deactivate | ADMIN accounts | MANAGER, EMPLOYEE only (another administrator: 403) | **activate / deactivate an EMPLOYEE** of their subtree (`PATCH { isActive }` and nothing else) | no |
| Own name and password | yes | yes | yes | yes |
| Org tree, unit details | **no (403)** | own Organization | own subtree | own unit |
| Create / rename / move / deactivate a unit | no | yes | no | no |
| Managers of a unit (list) | no | yes | their subtree | no |
| Assign a manager to a unit, manager history | no | yes | no | no |
| Transfer an employee | no | yes | no | no |
| Employee transfer history | no | yes | no | own history only |
| Check in / out, own attendance history (needs the Attendance module) | **no (403)** | **no (403)** | yes | yes |
| Team attendance (needs the Attendance module) | no (403) | own Organization | own sessions + sessions of EMPLOYEES *recorded in* the current subtree | no (403) |
| Correct a check-out | no | yes | no | no |
| Dashboard | platform (Organizations, administrators) | company | team | personal |

## Session state and the gates in front of the API

`GET /auth/me` is the session's source of truth and is read after sign-in, after a reload, when the state may have changed, and when a tab becomes visible again:

```
{ user: { id, role, orgUnitId|null, isActive, mustChangePassword,
          organization: { setupComplete } | null,      // null for the platform identity (SUPER_ADMIN)
          modules: ["ATTENDANCE", ...] } }              // the OPTIONAL modules effectively available (entitled AND activated), sorted; [] for the platform identity
```

The user object kept by the session is the login answer merged with this one (`name` and `e-mail` come from the login answer; `/auth/me` has neither).

| State | What the UI does | Where |
|---|---|---|
| `mustChangePassword` | everything redirects to `/change-password` until it is done | `RequireAuth` |
| `organization.setupComplete === false` (not for a SUPER_ADMIN) | everything redirects to `/setup`, **outside the application layout**: no navigation, no dashboard, no request the backend would refuse. The form sends `POST /org-units` with exactly `{ name }` (a root unit). The gate opens **only when `/auth/me` says the setup is complete**: after the unit is created the session is re-read, and when the answer still says pending the page offers "Check again" instead of assuming. | `RequireAuth`, `pages/OnboardingPage.jsx` |
| Attendance module not in `modules` | the navigation items are hidden and the routes show an explanation with "Check again" instead of the page; none of the page's requests is made; dashboards leave their attendance widgets out | `RequireModule`, `layouts/navigation.js` |
| The backend refuses with `MODULE_NOT_AVAILABLE` or `ORGANIZATION_SETUP_REQUIRED` | the session is stale: `/auth/me` is re-read **once** for that refusal and that state (the same refusal under the same state does not loop) | `services/apiClient.js` → `onSessionStale`, `AuthContext` |
| The tab becomes visible again | the session is re-read, at most once a minute | `AuthContext` |
| `setupComplete`, `modules` or `orgUnitId` differ between two answers | cached server state is stale: inactive queries are dropped, active ones reload | `AuthContext.refreshSession` |

Role checks run before these gates in the backend, so a role that may not use a page is told "not allowed" and never learns about modules.

## Endpoints

### Authentication

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `POST /auth/login` | `{ email, password }` | `{ token, user: { id, name, email, role, mustChangePassword } }` (no unit, no Organization, no modules) | 401 `INVALID_CREDENTIALS` (the same answer for a wrong password, an inactive account **and a deactivated Organization**), 429 (+`Retry-After`), 503 `SERVICE_BUSY` |
| `GET /auth/me` | – | the object above | 401 |
| `POST /auth/logout` | – | 204 (revokes all tokens of the user) | |
| `POST /auth/forgot-password` | `{ email }` | 202 `{ message }`, identical whether or not the account exists | 429 |
| `POST /auth/reset-password` | `{ token (20–200), password }` | `{ message }` | 400 `INVALID_RESET_TOKEN` |

### Organizations (SUPER_ADMIN only; every other role: 403)

`Organization = { id, name, isActive, setupCompletedAt|null, setupComplete, createdAt, updatedAt }`. Nothing else: no counts, no unit list, no admin list.
`setupComplete: false` means the Organization is **in setup**: it has its first ADMIN and no unit.

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `GET /organizations` | `page, limit, isActive, search, setupComplete ("true"/"false")` | `{ data: Organization[], meta }` newest first | |
| `GET /organizations/:id` | – | `Organization` | 404 |
| `POST /organizations` | `{ name 2–100, admin: { name 2–100, email, password } }` (strict: a `unitName` is a 400) | 201 `Organization & { admin: User }` (the first ADMIN has `mustChangePassword: true` and no unit) | 409 `CONFLICT` (e-mail taken: nothing was created), 400 with `admin.email`… in `details` |
| `PATCH /organizations/:id` | `{ name?, isActive? }` (≥1) | `Organization` | 409 `ORGANIZATION_HAS_NO_ACTIVE_UNIT` (re-activation) |
| `DELETE /organizations/:id` | – | **200** `Organization` with `isActive: false` (not 204). **Not used**: the UI uses `PATCH { isActive }` for both directions. | |

The Organization is **born in setup, without a unit**: its first ADMIN signs in, chooses a new password, and creates the first unit (see [Session state](#session-state-and-the-gates-in-front-of-the-api)).
Deactivating ends every session of the Organization (its people get 401, and cannot sign in) and blocks new attendance; nothing is deleted.

### Subscriptions and modules (SUPER_ADMIN manages; an ADMIN reads their own)

The backend decides what is *available*; the UI shows its verdicts next to the facts that explain them, and keeps three things apart:

| Concept | Meaning | Who changes it |
|---|---|---|
| **Entitled** | the plan includes the module (or an **active exception** does), the subscription is `ACTIVE` and has a plan, the Organization and the module are active | the plan, the exception, the subscription status |
| **Activated** (`enabled`) | the platform administrator switched the module on for the Organization. **Assigning a plan never activates anything.** | `PUT /organizations/:id/modules/:code` |
| **Exception** | an entitlement granted to one Organization with a reason. It grants **entitlement only**, never activation; it does nothing while the subscription is suspended or has no plan. | `POST` / `DELETE …/exception` |
| **Effective** | **entitled AND activated**: the only meaning of "available", and what `/auth/me.modules` lists | derived |

`module = { id, code, name, description|null, isActive, createdAt, updatedAt }`;
`plan = { id, code, name, description|null, isActive, moduleCodes, entitlements: [{ code, isActive }], createdAt, updatedAt }`;
`moduleState = { code, name, catalogActive, planIncludes, activeException: { id, reason, createdAt, grantedBy: { id, name } } | null, entitled, enabled, activatedAt|null, effective }`;
`subscription = { plan: { id, code, name, isActive, moduleCodes } | null, status: "ACTIVE" | "SUSPENDED" | null, assignedAt|null, assignedBy, statusChangedAt|null, statusChangedBy, modules: [moduleState] }`
(an Organization without a subscription answers **200** with `plan: null, status: null`).

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `GET /modules` | – | `{ data: module[] }` | |
| `PATCH /modules/:code` | `{ name?, description? \| null, isActive? }` (strict, ≥1) | `module` (modules are not created through the API: releases manage the catalog; an inactive module is available to nobody, at once) | 404 |
| `GET /subscription-plans` | `page, limit, isActive` | `{ data: plan[], meta }` | |
| `POST /subscription-plans` | `{ code ^[A-Z][A-Z0-9_]{1,63}$, name, description?, moduleCodes }` (strict) | 201 `plan` | 409 `PLAN_CODE_EXISTS`, 400 `INVALID_MODULE`, 409 `MODULE_INACTIVE` |
| `PATCH /subscription-plans/:id` | `{ name?, description? \| null, isActive? }` (strict, ≥1) | `plan` (an inactive plan cannot be assigned; Organizations already on it keep their entitlements) | 404 |
| `PUT /subscription-plans/:id/modules/:code` | `{ isIncluded }` | `plan` (switched on / off, never deleted; effective at once for every Organization on the plan, their activations untouched) | 409 `MODULE_INACTIVE` |
| `GET /organizations/:id/subscription` | – | `subscription` | 404 |
| `PUT /organizations/:id/subscription` | `{ planId: uuid \| null }` (the key is required) | `subscription`. **Activates no module.** | 409 `PLAN_INACTIVE`, 404 |
| `PATCH /organizations/:id/subscription` | `{ status: "ACTIVE" \| "SUSPENDED", reason 3–500 }` | `subscription`. SUSPENDED makes every optional module unavailable at once (exceptions do not override it); nothing is deleted. | 404 (no subscription) |
| `GET /organizations/:id/subscription/history` | `page, limit` | `{ data: [{ id, action, actor, before, after, reason, createdAt }], meta }` newest first | |
| `GET /organizations/:id/modules` | – | `{ data: moduleState[] }` (every catalog module) | |
| `PUT /organizations/:id/modules/:code` | `{ isEnabled }` | `moduleState`. Deactivating is always allowed; activating needs the entitlement. | 409 `MODULE_NOT_ENTITLED`, `SUBSCRIPTION_REQUIRED`, `SUBSCRIPTION_SUSPENDED`, `MODULE_INACTIVE`, `ORGANIZATION_INACTIVE` |
| `GET /organizations/:id/modules/:code/history` | `page, limit` | `{ data: row[], meta }` (activations and deactivations) | |
| `GET /organizations/:id/modules/:code/exceptions` | `status ("active" \| "all"), page, limit` | `{ data: [{ id, moduleCode, reason, grantedBy, createdAt, revokedAt, revokedBy, revokeReason }], meta }` | |
| `POST /organizations/:id/modules/:code/exception` | `{ reason 3–500 }` | 201 `{ id, moduleCode, reason, createdAt }` | 409 `MODULE_INACTIVE`, `MODULE_EXCEPTION_EXISTS` |
| `DELETE /organizations/:id/modules/:code/exception` | `{ reason 3–500 }` **as a JSON body** (axios `data`) | `{ id, moduleCode, reason, createdAt, revokedAt, revokeReason }` | 404 (no active exception) |
| `GET /subscription` (**ADMIN only**) | – | `{ plan: { code, name, moduleCodes } \| null, status, assignedAt, modules: [{ code, name, entitled, enabled, effective }] }` for the caller's own Organization. No ids, no exception reasons, no names of whoever changed something. | 403 for every other role |

`GET /subscription` lists **every module of the catalog**, including ones the platform has withdrawn (the ADMIN view has no `catalogActive` flag): such a module simply shows as not entitled.

### Users

`User = { id, name, email, role, isActive, orgUnitId|null, mustChangePassword, createdAt, updatedAt }` + `organizationId` **only when the
caller is a SUPER_ADMIN**. No unit or Organization *name* is ever included: the UI joins `orgUnitId` against the org tree.

**A limited record.** A MANAGER sees *another* manager of their own unit subtree as `{ id, name, email, role, isActive }`: **no** `orgUnitId`, `createdAt`, `updatedAt` or `mustChangePassword`.
The fields are *absent*, not `null`: the UI shows "Unit not shown to you" (never "No unit") and does not guess. A manager outside that scope is not in the rows or in `meta.total`, and
`GET /users/:id` for one is 403.

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `GET /users` | `page, limit, search, role, isActive ("true"/"false"), orgUnitId, organizationId` | `{ data: User[], meta }` ordered `createdAt DESC, id DESC` (pages never repeat or skip an account); inactive accounts included unless `isActive=true`. **SUPER_ADMIN: the ADMIN accounts only.** | 403 for EMPLOYEE; 403 for an ADMIN naming another Organization |
| `GET /users/:id` | – | `User` | 404 (another Organization's account, an operational account asked by a SUPER_ADMIN: same as unknown), 403 (same Organization, out of scope) |
| `POST /users` | `{ name, email, password, role?, orgUnitId?, organizationId? }` | 201 `User` | 409 `CONFLICT` (e-mail taken, globally unique), 400 `INVALID_ORG_UNIT`, 400 `INVALID_ORGANIZATION`, 403 (role not creatable by the caller) |
| `PATCH /users/:id` | any of `name, email, password, currentPassword, role, isActive, orgUnitId` (≥1) | `User` | 400 `INVALID_CURRENT_PASSWORD`, 400 `INVALID_OPERATION` (own role / status / unit), 403, 409 `LAST_ADMIN` / `LAST_SUPER_ADMIN` |
| `DELETE /users/:id` | – | **200** `User` with `isActive: false` (not 204) | 400 `INVALID_OPERATION` (self), 409 `LAST_ADMIN` |

Rules the UI follows:
- A SUPER_ADMIN creates **ADMIN accounts only** (with an `organizationId` and no unit); an ADMIN creates MANAGER and EMPLOYEE accounts (a unit is required); nobody creates a SUPER_ADMIN.
- The unit of an existing MANAGER / EMPLOYEE is **never** changed through `PATCH` by the UI (see transfers and assignments); re-activating an account whose unit was deactivated needs a new `orgUnitId` in the same request (an administrator's act).
- **A MANAGER activates or deactivates an EMPLOYEE of their subtree with `PATCH /users/:id` and the body `{ isActive }` and nothing else** (never `DELETE`, which is for administrators). The action is offered only for EMPLOYEE rows the manager's subtree contains, behind a confirmation;
  403 (the employee left the subtree, or the account is not an employee) and 404 are handled by reloading the lists, and the `INVALID_ORG_UNIT` of re-activating an employee whose unit is gone says to ask an administrator.
- Changing your own password revokes your token, so the UI signs you out.

### Organizational units

The units belong to **one Organization** and are the business of its ADMIN. The platform identity has none: **every route here answers a SUPER_ADMIN 403**. There is **no list endpoint and no "include inactive"**: a deactivated unit is invisible to every route (the tree leaves it out with its
whole subtree, `GET /:id` is 404). Only history rows still carry its name.

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `GET /org-units/tree` (ADMIN, MANAGER, EMPLOYEE) | **none**: the query is strict, any parameter is a 400; the Organization is the caller's own | bare array `[{ id, name, parentId, children }]`, **active units only**: an ADMIN's whole Organization, a MANAGER's own subtree, an EMPLOYEE's own unit. Readable (empty) while the Organization is in setup. | 403 for SUPER_ADMIN |
| `GET /org-units/:id` (ADMIN, MANAGER, EMPLOYEE) | – | `{ id, name, parentId, createdAt, updatedAt, parent: {id,name}\|null, _count: { children, users } }`. `_count.children` counts **active** children; `_count.users` counts **all** accounts, inactive ones included. | 404 (unknown, deactivated, other Organization), 403 outside scope |
| `GET /org-units/:id/managers` (ADMIN, MANAGER in their subtree) | `page, limit, isActive` | `{ data: [{ id, name, email, isActive }], meta }`, inactive included | 403 (EMPLOYEE) |
| `POST /org-units` (ADMIN) | `{ name 1–100, parentId? }` (strict: no `organizationId`) | 201 unit | 409 `DUPLICATE_NAME`, 400 `INVALID_PARENT` / `INVALID_HIERARCHY`; **in setup: only a root unit** (409 `ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT`) |
| `PATCH /org-units/:id` (ADMIN) | `{ name?, parentId? (null = root) }` | unit | 400 `INVALID_HIERARCHY`, 409 `DUPLICATE_NAME` |
| `DELETE /org-units/:id` (ADMIN) | – | **204. It deactivates.** | 409 `UNIT_NOT_EMPTY { details: { children, users } }` (ACTIVE children / ACTIVE accounts only), 409 `LAST_ORG_UNIT` |

### Manager assignments (ADMIN only)

| Method & path | Body | Response | Notable errors |
|---|---|---|---|
| `PUT /managers/:id/assignment` | `{ orgUnitId, reason? }` | **200** `{ changed, managerId, orgUnitId, assignment\|null }`; `changed: false` = already there, nothing written | 400 `NOT_A_MANAGER`, 409 `MANAGER_INACTIVE`, 400 `INVALID_OPERATION` (yourself), 400 `INVALID_ORG_UNIT`, 404 |
| `GET /managers/:id/assignments` | `page, limit` | `{ data: AssignmentRow[], meta }` newest first | 404 |

`AssignmentRow = { id, managerId, previousUnitId|null, newUnitId, effectiveAt, actorId|null, reason|null, createdAt, previousUnit: {id,name}|null, newUnit: {id,name} }`.
`previousUnit` is null for a first assignment. Names are *current* names; a deactivated unit is still named.
`actorId` is **only an id**: the UI looks the name up and says "Not available" when the viewer cannot read that account.

### Employee transfers

| Method & path | Body | Response | Notable errors |
|---|---|---|---|
| `POST /users/:id/transfer` (ADMIN) | `{ orgUnitId, reason? }` | **200** `{ changed, userId, orgUnitId, transfer\|null }` | 400 `NOT_AN_EMPLOYEE`, 409 `EMPLOYEE_INACTIVE`, 400 `INVALID_ORG_UNIT`, 404 |
| `GET /users/:id/transfers` (ADMIN; an EMPLOYEE for themselves; **never** a MANAGER or a SUPER_ADMIN) | `page, limit` | `{ data: TransferRow[], meta }` newest first | 403, 404 |

`TransferRow = { id, userId, fromUnitId|null, toUnitId, effectiveAt, actorId|null, reason|null, createdAt, fromUnit|null, toUnit }`. Employees that
existed before the history started have **no baseline row**: their first recorded transfer is their first row, and an empty history is shown as such.

### Attendance (MANAGER, EMPLOYEE; team views ADMIN, MANAGER) — needs the Attendance module

Every route answers `403 MODULE_NOT_AVAILABLE` while the Organization does not have the module (see [Conventions](#conventions)); a SUPER_ADMIN gets 403 on all of them.

`Session = { id, userId, workDate, checkInAt, checkOutAt|null, autoClosed, correctedAt|null, orgUnitId|null, timeZoneSnapshot }`.
`orgUnitId` is the unit the employee was in **at check-in** (a snapshot); it is `null` for a session of the history and is never guessed.
`autoClosed`: the system closed a forgotten session (check-in + 8 h). `correctedAt`: an administrator corrected the check-out.

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `POST /attendance/check-in` (MANAGER, EMPLOYEE) | – | 201 `Session` | 409 `ALREADY_CHECKED_IN { checkInAt }`, 409 `ALREADY_RECORDED_FOR_DATE { workDate }` (one session per work date, even after check-out; the one exception is the retry after a voided check-out), 409 `CONFLICT { retryable }`, 403 `FORBIDDEN` (inactive account / unit / Organization, no unit; told apart **only by message**), 403 `MODULE_NOT_AVAILABLE` |
| `POST /attendance/check-out` | – | see **voided check-out** below | 409 `NOT_CHECKED_IN` |
| `GET /attendance/me` (MANAGER, EMPLOYEE) | `page, limit, from, to` | `{ data: Session[], meta }` newest first; voided sessions are never in it | 400 invalid dates / `from > to` |
| `GET /attendance` (ADMIN, MANAGER) | `page, limit, from, to, userId` (`organizationId` is accepted by the backend but never sent by the UI) | `{ data: (Session & { user: { id, name, orgUnitId } })[], meta }`. `user.orgUnitId` is the employee's **current** unit, not the session's. | 403 for EMPLOYEE |
| `PATCH /attendance/:id` (ADMIN) | `{ checkOutAt: ISO-8601 with offset, reason 3–500 }` | `Session` (no `user`) | 400 `INVALID_ATTENDANCE_INTERVAL` (before check-in `{ checkInAt }` / future / over the next session `{ nextCheckInAt }`), 400 `VALIDATION_ERROR` "Nothing to update" (no field details), 404, 409 `CONFLICT`, 409 `ATTENDANCE_VOIDED` (a voided session is final) |

A MANAGER receives their own sessions plus the sessions of **employees recorded in** their *current* subtree (never another manager's); a session without a recorded unit is not theirs
(it is visible to an ADMIN and to its employee). The UI adds nothing to what the backend returns.

**A voided check-out is not a check-out.** A check-out within the accidental threshold after the check-in (10 seconds, a backend setting) is **voided** by the backend, which closes and keeps that session for audit (never in a list) and allows **one retry check-in** for that work date. The answer depends on the role:

| Caller | Answer |
|---|---|
| ordinary check-out | the closed `Session` with `voided: false` (a forgotten session comes back with `autoClosed: true`) |
| EMPLOYEE, voided | the session plus `{ voided: true, voidedAt, voidReason }` |
| MANAGER, voided | exactly `{ voided: true }`: **no session fields** |

`features/attendance/utils.js › interpretCheckOut` reads `voided` **first**, so a shape without session fields cannot break the caller. A voided answer is never shown as a success: the card shows a warning, then a notice (dismissible) with the approved text,
*"Your checkout was cancelled because it occurred shortly after check-in. Your attendance session was voided. You can check in again once."* (the approved Arabic text is `attendance.voided.message` in `ar.json`). That one sentence carries the retry rule, which is the backend's: only the first accidental session of a work date is voided, and one retry check-in follows; a second short session is an ordinary closed one. The session is never described as still open or available. The attendance state is then re-read.
The backend's `includeVoided` list parameter exists; **the application deliberately does not use it** (an owner decision, deferred).

## How the UI derives what the backend does not provide

| UI need | Derived from |
|---|---|
| "Can I check in?" | `GET /attendance/me?limit=1`: the newest session is the open one (a unique index allows only one). If it is **closed and its work date is today** (in *its own* zone) the day is recorded and no second check-in is offered; the backend is still the authority (`ALREADY_RECORDED_FOR_DATE`). |
| Whether an optional module is available | `modules` of `GET /auth/me` (the backend's verdict; the UI never combines plan and activation itself) |
| Counts (users, active, by role) | `meta.total` of 1-row pages |
| The platform dashboard (SUPER_ADMIN) | `meta.total` of `GET /organizations` (all / `isActive` / `setupComplete=false`) and of `GET /users?role=ADMIN` (all / active): the platform identity has nothing else to count |
| Check-ins per day, present today, hours worked | `meta.total` / rows of `GET /attendance[/me]` in the range (up to 500 rows; flagged when truncated), only while the Attendance module is available |
| Name of a unit | `GET /org-units/tree` (the caller's own: an ADMIN's tree, a MANAGER's subtree) joined by id (only active units: otherwise "inactive or unavailable unit", never another name; an absent `orgUnitId` is "Unit not shown to you") |
| Name of an Organization (SUPER_ADMIN) | `GET /organizations` |
| Active members of a unit (what blocks a deactivation) | `meta.total` of `GET /users?orgUnitId=&isActive=true` (not `_count.users`) |
| Name of an actor in a history row | `GET /users/:actorId` (or "Not available") |
| Name / e-mail of the signed-in user | the login answer, then `GET /users/<own id>` on the profile page |

## Business time zone

The backend dates every attendance session in the installation's business time zone (`SystemConfiguration.businessTimeZone`, a database row) and stores that zone **with the session** (`timeZoneSnapshot`). **The API does not publish it**, so the frontend keeps one setting:
`VITE_COMPANY_TIMEZONE` (an IANA name, default `UTC`).

| What | Zone used |
|---|---|
| The time of day of a session, the correction dialog's check-out time | **the session's own** `timeZoneSnapshot` (a session recorded before the zone was changed keeps the zone it was dated in), with the zone named |
| A work date | the stored calendar day, taken from the first 10 characters; never `new Date(workDate)` in the browser's zone |
| "Today" of a date filter, the dashboards' ranges, the greeting, the "already recorded today" hint | `VITE_COMPANY_TIMEZONE` (there is no session to ask) |

Never the browser's zone for a business date. **Limitation:** when `VITE_COMPANY_TIMEZONE` differs from `SystemConfiguration.businessTimeZone` a default range or the hint can be off by a day around midnight. **A record is never affected**: each is shown in its own zone and the backend decides every date.
The Settings page shows the configured value. Set it in `.env.local` (see `.env.example`) before building; a value that is not a valid IANA name falls back to `UTC`.

## Error codes and where they surface

`src/utils/errors.js` maps `error.code` → translated text (`errors.*`, English and Arabic), then HTTP status, and only then the server's English message.
Form-level codes are shown on the field (`CONFLICT` on the user form → e-mail taken, `DUPLICATE_NAME` → unit name, `INVALID_ORG_UNIT` →
unit, `INVALID_ATTENDANCE_INTERVAL` → check-out time, `admin.email`… → the nested admin fields). Session-level handling lives in
`services/apiClient.js` + `AuthContext`: 401 → session ended, sign-in with a notice and every cached query dropped;
`403 PASSWORD_CHANGE_REQUIRED` → forced password page; 403/404 on a page → "access denied" / "not found" **replacing** what was loaded
(a refused refresh never leaves old data on screen); network failure / gateway 5xx → "cannot reach the server" with retry; 429 → countdown.

The codes of the organization's state and of subscriptions each have a translated text and are shown by whatever sent the request:

| Code | Status | Surfaces as |
|---|---|---|
| `ORGANIZATION_SETUP_REQUIRED` | 403 | the session is re-read; the user is sent to `/setup` once `/auth/me` says the setup is pending (`isForbidden` is false for it: it is not "your role may not") |
| `ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT` | 409 | the first-unit form (only a root unit may be created) |
| `MODULE_NOT_AVAILABLE` | 403 | the session is re-read; the page shows the module explanation (not "access denied") |
| `MODULE_CHECK_FAILED` | 500 | a retryable error: the module is **not** declared unavailable |
| `ORGANIZATION_INACTIVE`, `MODULE_NOT_ENTITLED`, `MODULE_EXCEPTION_EXISTS`, `SUBSCRIPTION_REQUIRED`, `SUBSCRIPTION_SUSPENDED` | 409 | the translated message of the dialog or toast of the action that sent the request (module table, exception dialog) |
| `PLAN_INACTIVE` | 409 | the assign-plan dialog's message |
| `PLAN_CODE_EXISTS` | 409 | the plan form, on the `code` field |
| `INVALID_MODULE` (400), `MODULE_INACTIVE` (409) | 400 / 409 | the plan form, on the modules field; `MODULE_INACTIVE` also as the message of the module / exception actions |
| `ATTENDANCE_VOIDED` | 409 | the correction dialog's generic message. Voided sessions are never listed, so the UI cannot normally offer a correction for one. |

## History: what Stage B changed

The first version of this frontend was written for the original single-company, three-role backend; Phase 6 aligned it with the multi-Organization backend (four roles, snapshots, one session per day);
**Stage B** (2026-12-14) aligned it with the backend as finalized: the platform-only SUPER_ADMIN, the setup gate, optional modules and subscriptions, the voided check-out, manager visibility.
The old contract statements this file used to carry (SUPER_ADMIN creating Organizations with a `unitName`, a SUPER_ADMIN seeing every Organization's units and attendance, `/auth/me` without `organization` and `modules`, an ADMIN or MANAGER
unable to touch an account's status, `organizationId` on the tree, a manager seeing every manager of the Organization) were **removed**, not kept as history; the backend's own docs describe the contract that applies.
The decisions behind it are in [`IMPLEMENTATION-REPORT.md`](IMPLEMENTATION-REPORT.md#decisions-of-stage-b).

## Gaps in the backend contract (reported, not fixed: the frontend work changes no backend rule)

1. **No audit-log read API.** Every attendance correction, transfer, assignment and subscription change is written to the audit log, but no route reads it, so the UI
   cannot show *who corrected what and why*. It shows what the records themselves carry: `correctedAt` on a session, `actorId` / `reason` /
   `effectiveAt` on the transfer and assignment histories, and the actor / reason of the subscription and module histories.
2. **An ADMIN, MANAGER or EMPLOYEE cannot learn their own Organization's name or id** (`/auth/me` carries only `organization.setupComplete`, and
   `/organizations` is SUPER_ADMIN only). The UI shows none for them.
3. **The business time zone is not exposed** (see [Business time zone](#business-time-zone)): `VITE_COMPANY_TIMEZONE` must be set to `SystemConfiguration.businessTimeZone`.
4. **The reasons of a 403 on check-in have no code in the response** (inactive account, no unit, inactive unit, inactive Organization): the backend records a reason in its audit log only, so they differ in the response
   only by message, which the UI maps from the exact English strings (`features/attendance/errors.js`). A reason code in `details` would remove that coupling.
5. **Login cannot tell "your Organization was deactivated" from a wrong password**, and a live session of such an Organization is a plain 401: the UI says "your session has ended".
6. **Deactivated units cannot be listed**, so an account or a session that points at one shows "Inactive or unavailable unit".
7. **History rows carry only `actorId`**, no actor object.
8. **`GET /subscription` (the ADMIN view) lists every catalog module, withdrawn ones included, without a `catalogActive` flag.** Verified against the real backend: while ATTENDANCE was withdrawn from the catalog the ADMIN's row was exactly
   `{ code, name, entitled: false, enabled: true, effective: false }`, the same as after a revoked exception or for a module that is not in the plan, whereas the SUPER_ADMIN's row (`GET /organizations/:id/modules`) said `catalogActive: false`.
   The ADMIN view therefore shows the three verdicts as sent (Entitled / Activated / Available) and never names a cause: it does not say "withdrawn", "not offered" or "inactive" for an ADMIN, because it cannot know.
9. **`includeVoided` is not used** (owner decision): voided sessions are not visible anywhere in the UI, so an administrator cannot see that an employee's check-out was voided.
10. **Recovering an Organization whose administrators are unavailable** (ADMIN recovery) is deferred by the owner and is not implemented here.
11. **Nothing serializes the first unit of an Organization.** Observed against the real backend: two sessions creating the first unit at the same moment with different names both get 201 and the Organization ends with two root units (the same name gives 201 and `409 DUPLICATE_NAME`).
    The UI neither prevents nor assumes anything: after a `DUPLICATE_NAME` the setup form re-reads `GET /auth/me` and leaves `/setup` only when the backend says `setupComplete` (a second tab of the same browser is released by the shared session).
