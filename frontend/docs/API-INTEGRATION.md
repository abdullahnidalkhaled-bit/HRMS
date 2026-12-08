# API integration reference

Everything here was read from the backend source (`backend/src/**`, `backend/prisma/schema.prisma`, the Postman collection,
the README) and confirmed against the running API. The backend is the single source of truth: if this file and the backend
disagree, the backend wins. All calls live in `src/services/*.service.js`; no component calls the API directly.

Base URL: `VITE_API_BASE_URL` (default `/api`, same origin; Vite forwards it to the backend in development).

## Conventions

| Topic | Contract |
|---|---|
| Auth | `Authorization: Bearer <JWT>` on everything except `login`, `forgot-password`, `reset-password`. One HS256 token, **no refresh token**. TTL = `TOKEN_TTL_SECONDS` (default 3600 s). |
| Revocation | A password change/reset, role change, deactivation or `POST /auth/logout` raises the user's `tokenVersion`: **every** token of that user stops working (next request → 401). |
| Forced password change | While `mustChangePassword` is true (an admin chose the password) only `GET /auth/me`, `POST /auth/logout` and `PATCH /users/<own id>` work; everything else answers `403 PASSWORD_CHANGE_REQUIRED`. |
| Error body | Always `{ error: { code, message, details?, requestId } }`. `code` is stable; `message` is English. 429/503 also send `Retry-After`. |
| Pagination | `?page` (≥1) and `?limit` (1–100, default 20). Response `{ data: [...], meta: { page, limit, total, totalPages } }`. |
| Validation | Zod, `.strict()` bodies: unknown fields are rejected (400 `VALIDATION_ERROR`, `details: [{ field, message }]`). |
| Dates | `workDate` is a calendar day in the **company** time zone, serialized as an ISO midnight (use the first 10 characters). `checkInAt` / `checkOutAt` are UTC instants. `from` / `to` filters are `YYYY-MM-DD` compared with `workDate`. |
| Rate limits | Login: 3 layers (429 + `Retry-After`). Rest of the API: 300 req/min per user, 1000/min per IP. |

## Roles (from `authorize(...)` and the service checks)

`ADMIN`, `MANAGER`, `EMPLOYEE` are the only roles. The UI mirrors them in `src/utils/permissions.js` for navigation and
actions only; the backend authorizes every request again.

| Capability | ADMIN | MANAGER | EMPLOYEE |
|---|:-:|:-:|:-:|
| List users | all | own unit tree + self | no (403) |
| View a user | any | in own tree, or self | self |
| Create / edit any field / reset password / (de)activate user | yes | no | no |
| Edit own name and password | yes | yes | yes |
| Org tree / unit details | whole tree | own subtree | own unit only |
| Create / rename / move / delete unit | yes | no | no |
| Check in / out, own history | yes | yes | yes |
| Team attendance list | all | own tree + self | no (403) |
| Correct a check-out | yes | no | no |

## Endpoints used (20 of 20)

### Authentication

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `POST /auth/login` | `{ email, password }` | `{ token, user: { id, name, email, role, mustChangePassword } }` | 401 `INVALID_CREDENTIALS`, 429 `TOO_MANY_REQUESTS` (+`Retry-After`), 503 `SERVICE_BUSY` |
| `GET /auth/me` | – | `{ user: { id, role, orgUnitId, isActive, mustChangePassword } }` (no name / email) | 401 |
| `POST /auth/logout` | – | 204 (revokes all tokens of the user) | |
| `POST /auth/forgot-password` | `{ email }` | 202 `{ message }`, identical whether or not the account exists | 429 |
| `POST /auth/reset-password` | `{ token (20–200), password }` | `{ message }` | 400 `INVALID_RESET_TOKEN` |

### Users

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `GET /users` | `page, limit, search, role, isActive (true/false), orgUnitId` | `{ data: User[], meta }` newest first | 403 for EMPLOYEE |
| `GET /users/:id` | – | `User` | 403, 404 |
| `POST /users` | `{ name 2–100, email, password, role?, orgUnitId? }` | 201 `User` | 409 `CONFLICT` (e-mail taken), 400 `INVALID_ORG_UNIT` |
| `PATCH /users/:id` | any of `name, email, password, currentPassword, role, isActive, orgUnitId` (≥1) | `User` | 400 `INVALID_CURRENT_PASSWORD`, 400 `INVALID_OPERATION` (admin changing own role/status), 409 `LAST_ADMIN`, 403 |
| `DELETE /users/:id` | – | `User` (deactivated; soft delete) | 400 `INVALID_OPERATION` (self), 409 `LAST_ADMIN` |

`User = { id, name, email, role, isActive, orgUnitId|null, mustChangePassword, createdAt, updatedAt }`.
Non-admins may only send `name` and `password` (+ `currentPassword`, required when changing your own password).
Password policy: 8–128 characters, at least one `A–Z`/`a–z` letter and one digit.

### Organizational units

| Method & path | Body | Response | Notable errors |
|---|---|---|---|
| `GET /org-units/tree` | – | bare array `[{ id, name, parentId, children: [...] }]`, scoped by role | |
| `GET /org-units/:id` | – | `{ id, name, parentId, createdAt, updatedAt, parent: {id,name}\|null, _count: { children, users } }` | 403 outside scope |
| `POST /org-units` | `{ name 1–100, parentId? }` | 201 unit | 409 `DUPLICATE_NAME` (case-insensitive, per level), 400 `INVALID_PARENT` |
| `PATCH /org-units/:id` | `{ name?, parentId? (null = top level) }` | unit | 400 `INVALID_HIERARCHY` (self / descendant as parent), 409 `DUPLICATE_NAME` |
| `DELETE /org-units/:id` | – | 204 | 409 `UNIT_NOT_EMPTY` `{ details: { children, users } }` |

### Attendance

| Method & path | Body / query | Response | Notable errors |
|---|---|---|---|
| `POST /attendance/check-in` | – | 201 `Session` | 409 `ALREADY_CHECKED_IN` `{ details: { checkInAt } }` |
| `POST /attendance/check-out` | – | `Session` | 409 `NOT_CHECKED_IN` |
| `GET /attendance/me` | `page, limit, from, to` | `{ data: Session[], meta }` newest first | 400 invalid dates / `from > to` |
| `GET /attendance` | `page, limit, from, to, userId` | `{ data: (Session & { user: { id, name, orgUnitId } })[], meta }` | 403 for EMPLOYEE |
| `PATCH /attendance/:id` | `{ checkOutAt: ISO-8601 with offset, reason 3–500 }` | `Session` | 400 `INVALID_ATTENDANCE_INTERVAL` (before check-in / in the future / overlaps next session), 409 `CONFLICT` |

`Session = { id, userId, workDate, checkInAt, checkOutAt|null, autoClosed, correctedAt|null }`.
At most one open session per user. A session open longer than `ATTENDANCE_STALE_AFTER_HOURS` is closed by the system
(`autoClosed: true`) on the next check-in/out or by the cleanup job.

## How the UI derives what the backend does not provide

The backend has no statistics, "current status", unit-name or counting endpoints. The UI computes them from real list data and
says so when the figure is partial:

| UI need | Derived from |
|---|---|
| "Am I checked in?" | `GET /attendance/me?limit=1`: the newest session is the open one (a unique index allows only one) |
| Counts (users, active, by role) | `meta.total` of 1-row pages of `GET /users` with filters |
| Check-ins per day (7-day chart) | `meta.total` of 1-row `GET /attendance?from=d&to=d` per day |
| Present today / checked in now | `GET /attendance` for yesterday–today, up to 5 pages × 100 rows; flagged `≥` / "partial" beyond that |
| Hours worked, days worked, averages | closed sessions of `GET /attendance[/me]` in the range (up to 500 rows); flagged when truncated |
| Org unit name of a user / session | `GET /org-units/tree` (the user's own scope), joined by id on the client |
| Members of a unit | `GET /users?orgUnitId=` (ADMIN / MANAGER only) |
| Name / e-mail of the signed-in user | the login answer, then `GET /users/<own id>` (blocked by the backend while `mustChangePassword`) |

## Error codes and where they surface

`src/utils/errors.js` maps `error.code` → translated text (`errors.*` in `src/locales/*.json`), then HTTP status, and only then the
server's English message. Form-level codes are shown on the field: `CONFLICT` (user form) → e-mail taken, `DUPLICATE_NAME` →
unit name, `INVALID_HIERARCHY` / `INVALID_PARENT` → parent unit, `INVALID_CURRENT_PASSWORD` → current password,
`INVALID_ATTENDANCE_INTERVAL` → check-out time. Session-level handling lives in `services/apiClient.js` + `AuthContext`:
401 → session ended and sign-in with a notice; `403 PASSWORD_CHANGE_REQUIRED` → forced password page; 403 elsewhere → "access
denied" state; network failure / gateway 5xx → "cannot reach the server" with retry; 429 → `Retry-After` countdown on login.
