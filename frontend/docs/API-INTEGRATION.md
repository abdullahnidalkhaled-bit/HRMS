# API integration reference

Everything here was read from the backend source (`backend/src/**`, `backend/prisma/schema.prisma`, the backend README), spot-checked
against the code, and exercised by the integration tests (`src/test/integration`) and against the running API. The backend is the
single source of truth: if this file and the backend disagree, the backend wins. All calls live in `src/services/*.service.js`; no
component calls the API directly.

Base URL: `VITE_API_BASE_URL` (default `/api`, same origin; Vite forwards it to the backend in development).

## Conventions

| Topic | Contract |
|---|---|
| Auth | `Authorization: Bearer <JWT>` on everything except `login`, `forgot-password`, `reset-password`. One HS256 token, **no refresh token**. TTL = `TOKEN_TTL_SECONDS` (default 3600 s). |
| Revocation | A password change/reset, role change, deactivation (of the account **or its Organization**) or `POST /auth/logout` raises the user's `tokenVersion`: **every** token of that user stops working (next request → `401 UNAUTHENTICATED`). |
| Forced password change | While `mustChangePassword` is true (an administrator chose the password; every new ADMIN) only `GET /auth/me`, `POST /auth/logout` and `PATCH /users/<own id>` work; everything else answers `403 PASSWORD_CHANGE_REQUIRED`. |
| Error body | Always `{ error: { code, message, details?, requestId } }`. `code` is stable; `message` is English. `details` is an **array** only for `VALIDATION_ERROR` (`[{ field, message }]`); for other codes an object, or absent. 429/503 also send `Retry-After`. |
| Pagination | `?page` (≥1) and `?limit` (1–100, default 20; more than 100 is a 400, not clamped). Response `{ data: [...], meta: { page, limit, total, totalPages } }`. The org tree is the one list that is a bare array. |
| Validation | Zod, `.strict()` bodies: unknown fields are rejected (400 `VALIDATION_ERROR`). An optional `reason` is 3–500 characters after trimming, and an **empty string is a 400**: the UI leaves the field out instead. |
| Dates | `workDate` is a calendar day in the zone `timeZoneSnapshot`, serialized as an ISO midnight (use the first 10 characters; `details.workDate` of `ALREADY_RECORDED_FOR_DATE` is a bare `YYYY-MM-DD`). `checkInAt` / `checkOutAt` / history `effectiveAt` are UTC instants. `from` / `to` filters are `YYYY-MM-DD` compared with `workDate`. |
| Rate limits | Login: 3 layers (429 + `Retry-After`). Rest of the API: 300 req/min per user, 1000/min per IP. |

## Roles

`SUPER_ADMIN`, `ADMIN`, `MANAGER`, `EMPLOYEE`. The UI mirrors them in `src/utils/permissions.js` to decide what to **offer**; the backend
authorizes every request again and the UI handles its 401/403/404 wherever they can happen.

| | SUPER_ADMIN | ADMIN | MANAGER | EMPLOYEE |
|---|---|---|---|---|
| Belongs to | no Organization, no unit | one Organization, **no unit** | one Organization, one unit | one Organization, one unit |
| Organizations (list, create with first unit + first ADMIN, rename, deactivate / re-activate) | yes | no (403) | no | no |
| Users: list | everyone (or one `organizationId`) | own Organization | self + own unit tree | no (403) |
| Users: create | ADMIN, MANAGER, EMPLOYEE | MANAGER, EMPLOYEE | no | no |
| Users: edit / reset password / deactivate | all four roles | MANAGER, EMPLOYEE only (another administrator: 403) | no | no |
| Own name and password | yes | yes | yes | yes |
| Org tree | per Organization (`?organizationId=`) or all mixed | own Organization | own subtree | own unit |
| Create / rename / move / deactivate a unit | yes | own Organization | no | no |
| Assign a manager to a unit, manager history | yes | yes | no | no |
| Transfer an employee, employee transfer history | yes | yes | no | own history only |
| Check in / out | **no (403)** | **no (403)** | yes | yes |
| Team attendance | all (or one Organization) | own Organization | own sessions + sessions *recorded in* the current subtree | no (403) |
| Correct a check-out | any Organization | own Organization | no | no |

## Endpoints

### Authentication

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `POST /auth/login` | `{ email, password }` | `{ token, user: { id, name, email, role, mustChangePassword } }` (no `organizationId`, no unit) | 401 `INVALID_CREDENTIALS` (the same answer for a wrong password, an inactive account **and a deactivated Organization**), 429 (+`Retry-After`), 503 `SERVICE_BUSY` |
| `GET /auth/me` | – | `{ user: { id, role, orgUnitId\|null, isActive, mustChangePassword } }` (no name, no e-mail, **no Organization**) | 401 |
| `POST /auth/logout` | – | 204 (revokes all tokens of the user) | |
| `POST /auth/forgot-password` | `{ email }` | 202 `{ message }`, identical whether or not the account exists | 429 |
| `POST /auth/reset-password` | `{ token (20–200), password }` | `{ message }` | 400 `INVALID_RESET_TOKEN` |

### Organizations (SUPER_ADMIN only; every other role: 403)

`Organization = { id, name, isActive, createdAt, updatedAt }`. Nothing else: no counts, no unit list, no admin list.

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `GET /organizations` | `page, limit, isActive, search` | `{ data: Organization[], meta }` newest first | |
| `GET /organizations/:id` | – | `Organization` | 404 |
| `POST /organizations` | `{ name 2–100, unitName 1–100, admin: { name, email, password } }` | 201 `Organization & { unit: { id, name }, admin: User }` (the first ADMIN has `mustChangePassword: true`) | 409 `CONFLICT` (e-mail taken: nothing was created), 400 with `admin.email`… in `details` |
| `PATCH /organizations/:id` | `{ name?, isActive? }` (≥1) | `Organization` | 409 `ORGANIZATION_HAS_NO_ACTIVE_UNIT` (re-activation) |
| `DELETE /organizations/:id` | – | **200** `Organization` with `isActive: false` (not 204). The UI uses `PATCH { isActive }` for both directions. | |

Deactivating ends every session of the Organization (its people get 401, and cannot sign in) and blocks new attendance; nothing is deleted.

### Users

`User = { id, name, email, role, isActive, orgUnitId|null, mustChangePassword, createdAt, updatedAt }` + `organizationId` **only when the
caller is a SUPER_ADMIN**. No unit or Organization *name* is ever included: the UI joins `orgUnitId` against the org tree.

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `GET /users` | `page, limit, search, role, isActive ("true"/"false"), orgUnitId, organizationId` | `{ data: User[], meta }` newest first; inactive accounts included unless `isActive=true` | 403 for EMPLOYEE; 403 for an ADMIN naming another Organization |
| `GET /users/:id` | – | `User` | 404 (another Organization's account, same as unknown), 403 (same Organization, out of scope) |
| `POST /users` | `{ name, email, password, role?, orgUnitId?, organizationId? }` | 201 `User` | 409 `CONFLICT` (e-mail taken, globally unique), 400 `INVALID_ORG_UNIT`, 400 `INVALID_ORGANIZATION`, 403 (role not creatable by the caller) |
| `PATCH /users/:id` | any of `name, email, password, currentPassword, role, isActive, orgUnitId` (≥1) | `User` | 400 `INVALID_CURRENT_PASSWORD`, 400 `INVALID_OPERATION` (own role / status / unit), 403, 409 `LAST_ADMIN` / `LAST_SUPER_ADMIN` |
| `DELETE /users/:id` | – | **200** `User` with `isActive: false` (not 204) | 400 `INVALID_OPERATION` (self), 409 `LAST_ADMIN` |

Rules the UI follows: an ADMIN account has **no unit** (it carries `organizationId` on creation); a MANAGER / EMPLOYEE **must** have one;
the unit of an existing MANAGER / EMPLOYEE is **never** changed through `PATCH` by the UI (see transfers and assignments); re-activating an
account whose unit was deactivated needs a new `orgUnitId` in the same request; changing your own password revokes your token, so the UI
signs you out.

### Organizational units

There is **no list endpoint and no "include inactive"**: a deactivated unit is invisible to every route (the tree leaves it out with its
whole subtree, `GET /:id` is 404). Only history rows still carry its name.

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `GET /org-units/tree` | `organizationId?` | bare array `[{ id, name, parentId, children }]`, **active units only**, scoped by role. A SUPER_ADMIN without `organizationId` gets every Organization's roots mixed together with no label: the UI always names one when choosing where something goes. | 403 (an ADMIN naming another Organization) |
| `GET /org-units/:id` | – | `{ id, name, parentId, createdAt, updatedAt, parent: {id,name}\|null, _count: { children, users } }`. `_count.children` counts **active** children; `_count.users` counts **all** accounts, inactive ones included. | 404 (unknown, deactivated, other Organization), 403 outside scope |
| `GET /org-units/:id/managers` | `page, limit, isActive` | `{ data: [{ id, name, email, isActive }], meta }`, inactive included | 403 (EMPLOYEE) |
| `POST /org-units` | `{ name 1–100, parentId?, organizationId? }` | 201 unit | 409 `DUPLICATE_NAME`, 400 `INVALID_PARENT` / `INVALID_HIERARCHY` / `INVALID_ORGANIZATION` |
| `PATCH /org-units/:id` | `{ name?, parentId? (null = root) }` | unit | 400 `INVALID_HIERARCHY`, 409 `DUPLICATE_NAME` |
| `DELETE /org-units/:id` | – | **204. It deactivates.** | 409 `UNIT_NOT_EMPTY { details: { children, users } }` (ACTIVE children / ACTIVE accounts only), 409 `LAST_ORG_UNIT` |

`organizationId` on `POST /org-units` is for a SUPER_ADMIN creating a **root** unit; an ADMIN never sends it (naming another is 403).

### Manager assignments (SUPER_ADMIN, ADMIN)

| Method & path | Body | Response | Notable errors |
|---|---|---|---|
| `PUT /managers/:id/assignment` | `{ orgUnitId, reason? }` | **200** `{ changed, managerId, orgUnitId, assignment\|null }`; `changed: false` = already there, nothing written | 400 `NOT_A_MANAGER`, 409 `MANAGER_INACTIVE`, 400 `INVALID_OPERATION` (yourself), 400 `INVALID_ORG_UNIT`, 404 |
| `GET /managers/:id/assignments` | `page, limit` | `{ data: AssignmentRow[], meta }` newest first | 404 |

`AssignmentRow = { id, managerId, previousUnitId|null, newUnitId, effectiveAt, actorId|null, reason|null, createdAt, previousUnit: {id,name}|null, newUnit: {id,name} }`
(+ `organizationId` for a SUPER_ADMIN). `previousUnit` is null for a first assignment. Names are *current* names; a deactivated unit is still named.
`actorId` is **only an id**: the UI looks the name up and says "Not available" when the viewer cannot read that account.

### Employee transfers

| Method & path | Body | Response | Notable errors |
|---|---|---|---|
| `POST /users/:id/transfer` (SUPER_ADMIN, ADMIN) | `{ orgUnitId, reason? }` | **200** `{ changed, userId, orgUnitId, transfer\|null }` | 400 `NOT_AN_EMPLOYEE`, 409 `EMPLOYEE_INACTIVE`, 400 `INVALID_ORG_UNIT`, 404 |
| `GET /users/:id/transfers` (SUPER_ADMIN, ADMIN; an EMPLOYEE for themselves; **never** a MANAGER) | `page, limit` | `{ data: TransferRow[], meta }` newest first | 403, 404 |

`TransferRow = { id, userId, fromUnitId|null, toUnitId, effectiveAt, actorId|null, reason|null, createdAt, fromUnit|null, toUnit }`. Employees that
existed before the history started have **no baseline row**: their first recorded transfer is their first row, and an empty history is shown as such.

### Attendance

`Session = { id, userId, workDate, checkInAt, checkOutAt|null, autoClosed, correctedAt|null, orgUnitId|null, timeZoneSnapshot }`.
`orgUnitId` is the unit the employee was in **at check-in** (a snapshot); it is `null` for a session of the history and is never guessed.
`autoClosed`: the system closed a forgotten session (check-in + 8 h). `correctedAt`: an administrator corrected the check-out.

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `POST /attendance/check-in` (MANAGER, EMPLOYEE) | – | 201 `Session` | 409 `ALREADY_CHECKED_IN { checkInAt }`, 409 `ALREADY_RECORDED_FOR_DATE { workDate }` (one session per work date, even after check-out), 409 `CONFLICT { retryable }`, 403 `FORBIDDEN` (inactive account / unit / Organization, no unit; told apart **only by message**) |
| `POST /attendance/check-out` | – | `Session` (a forgotten one comes back `autoClosed: true`) | 409 `NOT_CHECKED_IN` |
| `GET /attendance/me` | `page, limit, from, to` | `{ data: Session[], meta }` newest first | 400 invalid dates / `from > to` |
| `GET /attendance` (SUPER_ADMIN, ADMIN, MANAGER) | `page, limit, from, to, userId, organizationId` | `{ data: (Session & { user: { id, name, orgUnitId } })[], meta }`. `user.orgUnitId` is the employee's **current** unit, not the session's. | 403 for EMPLOYEE / ADMIN naming another Organization |
| `PATCH /attendance/:id` (SUPER_ADMIN, ADMIN) | `{ checkOutAt: ISO-8601 with offset, reason 3–500 }` | `Session` (no `user`) | 400 `INVALID_ATTENDANCE_INTERVAL` (before check-in `{ checkInAt }` / future / over the next session `{ nextCheckInAt }`), 400 `VALIDATION_ERROR` "Nothing to update" (no field details), 404, 409 `CONFLICT` |

A MANAGER receives their own sessions plus the sessions **recorded in** their *current* subtree; a session without a recorded unit is not theirs
(it is visible to ADMIN / SUPER_ADMIN and to its employee). The UI adds nothing to what the backend returns.

## How the UI derives what the backend does not provide

| UI need | Derived from |
|---|---|
| "Can I check in?" | `GET /attendance/me?limit=1`: the newest session is the open one (a unique index allows only one). If it is **closed and its work date is today** (in *its own* zone) the day is recorded and no second check-in is offered; the backend is still the authority (`ALREADY_RECORDED_FOR_DATE`). |
| Counts (users, active, by role, Organizations) | `meta.total` of 1-row pages |
| Check-ins per day, present today, hours worked | `meta.total` / rows of `GET /attendance[/me]` in the range (up to 500 rows; flagged when truncated) |
| Name of a unit | `GET /org-units/tree` joined by id (only active units: otherwise "inactive or unavailable unit", never another name) |
| Name of an Organization (SUPER_ADMIN) | `GET /organizations` |
| Active members of a unit (what blocks a deactivation) | `meta.total` of `GET /users?orgUnitId=&isActive=true` (not `_count.users`) |
| Name of an actor in a history row | `GET /users/:actorId` (or "Not available") |
| Name / e-mail of the signed-in user | the login answer, then `GET /users/<own id>` |

## Error codes and where they surface

`src/utils/errors.js` maps `error.code` → translated text (`errors.*`), then HTTP status, and only then the server's English message.
Form-level codes are shown on the field (`CONFLICT` on the user form → e-mail taken, `DUPLICATE_NAME` → unit name, `INVALID_ORG_UNIT` →
unit, `INVALID_ATTENDANCE_INTERVAL` → check-out time, `admin.email`… → the nested admin fields). Session-level handling lives in
`services/apiClient.js` + `AuthContext`: 401 → session ended, sign-in with a notice and every cached query dropped;
`403 PASSWORD_CHANGE_REQUIRED` → forced password page; 403/404 on a page → "access denied" / "not found" **replacing** what was loaded
(a refused refresh never leaves old data on screen); network failure / gateway 5xx → "cannot reach the server" with retry; 429 → countdown.

## Contract mismatches found in Phase 6 (the frontend was written for the old backend; the backend was not changed)

| # | What the frontend assumed | What the backend does | Fixed in the UI |
|---|---|---|---|
| 1 | Three roles; "ADMIN may do everything" | Four roles; ADMIN is confined to one Organization, cannot create or manage other administrators, never checks in | role model, navigation, every action |
| 2 | A second check-in on the same day is possible after check-out | One session per work date: `ALREADY_RECORDED_FOR_DATE` | the card says the day is recorded; the error is explained |
| 3 | Any role may check in | ADMIN and SUPER_ADMIN get 403 | no controls, no `GET /attendance/me` for them |
| 4 | Times and "today" in a frontend constant zone | Each session carries `timeZoneSnapshot`; the work date is that zone's | every time is shown in its session's zone, with the zone named |
| 5 | The unit of a session = the employee's current unit (`user.orgUnitId`) | `Session.orgUnitId` is the unit recorded at check-in; `null` for history | a "Unit at check-in" column; "Not recorded" for `null`; the current unit is never substituted |
| 6 | A unit with `_count.users > 0` cannot be deleted | `DELETE` **deactivates**; only ACTIVE children / accounts block it (`_count.users` includes inactive ones) | "Deactivate", with the active count taken from the users list |
| 7 | `DELETE /users/:id` and organizations answer 204 | They answer 200 with the record | handled; not relied on |
| 8 | A user may be given any unit, or none | MANAGER / EMPLOYEE must have a unit, ADMIN none | the form requires / hides the unit by role |
| 9 | A unit is changed by editing the user | Dedicated endpoints record who / when / why | transfer and assignment dialogs; the edit form never sends `orgUnitId` |
| 10 | The org tree is one tree | For a SUPER_ADMIN it is every Organization's roots mixed | an Organization is chosen first; the tree is requested per Organization and cached per Organization |
| 11 | An optional reason can be sent empty | `""` is a 400 | an empty reason is left out of the body |
| 12 | `COMPANY_TIMEZONE` is a backend environment variable | It is `SystemConfiguration.businessTimeZone`, a database row, and the API does not publish it | `VITE_COMPANY_TIMEZONE` is only the fallback for "today"; see gaps |

## Gaps in the backend contract (reported, not fixed: this phase changes no backend rule)

1. **No audit-log read API.** Every attendance correction, transfer and assignment is written to the audit log, but no route reads it, so the UI
   cannot show *who corrected what and why*. It shows what the records themselves carry: `correctedAt` on a session, and `actorId` / `reason` /
   `effectiveAt` on the transfer and assignment histories.
2. **An ADMIN, MANAGER or EMPLOYEE cannot learn their own Organization's name or id** (`/auth/me` and the login answer omit it, and
   `/organizations` is SUPER_ADMIN only). The UI shows none for them.
3. **The business time zone is not exposed.** Sessions carry their own zone, but "today" for a default date range needs the current one:
   `VITE_COMPANY_TIMEZONE` (default `UTC`) must be set to `SystemConfiguration.businessTimeZone`. A mismatch only shifts a default range or the
   "already recorded today" hint; it never changes a record.
4. **The reasons of a 403 on check-in have no code** (inactive account, no unit, inactive unit, inactive Organization): they differ only by
   message, which the UI maps from the exact English strings (`features/attendance/errors.js`). A reason code in `details` would remove that coupling.
5. **Login cannot tell "your Organization was deactivated" from a wrong password**, and a live session of such an Organization is a plain 401:
   the UI says "your session has ended".
6. **Deactivated units cannot be listed**, so an account or a session that points at one shows "Inactive or unavailable unit".
7. **History rows carry only `actorId`**, no actor object.
8. `ipAddress` of the audit log (Phase 5) and the proxy-trust setting are untouched here, as instructed.
