# Implementation report

Scope: the HRMS frontend in `frontend/`, integrated with the completed backend (multi-Organization, four roles, attendance snapshots, Phases 1-5).
The first version of this frontend was built against the original single-company, three-role backend; **Phase 6** aligned it with the real API.
The backend was **not changed** in Phase 6 (`git diff -- backend` is empty). Every contract mismatch found is in
[`API-INTEGRATION.md`](API-INTEGRATION.md#contract-mismatches-found-in-phase-6-the-frontend-was-written-for-the-old-backend-the-backend-was-not-changed).

## 1. Implemented modules

| Module | What is there |
|---|---|
| **Authentication** | Sign-in, sign-out (revokes all sessions server-side), session restore, expiry, cross-tab sign-out, protected routes, **forced password change**, forgot / reset password, rate-limit countdown. An ended session (401) drops every cached query. |
| **Roles and navigation** | SUPER_ADMIN, ADMIN, MANAGER, EMPLOYEE. Navigation and route guards follow `utils/permissions.js`; the backend remains the authority and every 401/403/404 has a state. |
| **Organizations** (SUPER_ADMIN) | List (search, status), create with its **first unit and first administrator in one request**, rename, deactivate / re-activate (the backend's refusals are shown as they are), details page with its administrators and links scoped to it. Inactive Organizations are marked wherever a SUPER_ADMIN looks at them. |
| **Org structure** | Hierarchy tree, unit details, create / rename / move, **deactivate** (never delete). A SUPER_ADMIN chooses the Organization first. Deactivation is blocked only by *active* sub-units and *active* accounts, with the exact counts; inactive former employees do not block it. Managers of a unit; assign a manager. |
| **Users** | List (search, role / status / unit / Organization filters, URL state), details, create (roles offered by actor, unit required for MANAGER / EMPLOYEE, none for ADMIN, Organization for a SUPER_ADMIN's ADMIN), edit (name, e-mail, MANAGER <-> EMPLOYEE), reset password, deactivate / re-activate (asks for an active unit when the old one was deactivated). An ADMIN is offered nothing to do to another administrator. |
| **Transfers and manager assignments** | Dedicated flows (`POST /users/:id/transfer`, `PUT /managers/:id/assignment`), `changed: false` reported as "nothing changed", empty reason left out, histories with when / from -> to / by / why, first placement and unknown actors shown honestly. The edit form never sends a unit. |
| **Attendance** | Check-in / out for MANAGER and EMPLOYEE only; one session per work date (the card says the day is recorded); history with the unit **recorded at check-in** (or "Not recorded"), the session's own time zone, auto-closed and corrected markers; team view with Organization filter; correction dialog for SUPER_ADMIN / ADMIN (reason required, time read in the session's zone, every backend refusal explained). |
| **Dashboard** | Role-aware: system-wide for a SUPER_ADMIN (with an Organizations figure), company-wide for an ADMIN, team for a MANAGER, personal for an EMPLOYEE. No check-in card for an ADMIN or SUPER_ADMIN. |
| **Profile, Settings, shell, i18n** | As before; Arabic and English (548 / 556 strings; Arabic has the extra plural forms), full RTL. |

## 2. Backend APIs integrated

29 requests across 7 service files, all matching a route the backend mounts (a script diffed every `api.<method>(path)` of the services against the routers
mounted in `backend/src/app.js`: **0 without a match**). The one backend route the UI does not call is `DELETE /organizations/:id` (it uses
`PATCH { isActive }` both ways). Details: [`API-INTEGRATION.md`](API-INTEGRATION.md).

## 3. Not implemented because the backend does not support it

| Requested / expected | Why it is absent |
|---|---|
| **Audit log page** | No route reads the `AuditLog` (it is only written). So the UI cannot show *who corrected what and why*; it shows `correctedAt` on a session and the `actorId` / `reason` / `effectiveAt` of the transfer and assignment histories. Needs a read-only audit endpoint, which this phase does not add. |
| Name of one's own Organization (ADMIN, MANAGER, EMPLOYEE) | `/auth/me` and the login answer omit it and `/organizations` is SUPER_ADMIN only. |
| Listing or reading deactivated units | Every route hides them; history rows still name them. The UI says "Inactive or unavailable unit" and invents nothing. |
| The business time zone | The API does not publish it (`SystemConfiguration.businessTimeZone`). Sessions carry their own zone; `VITE_COMPANY_TIMEZONE` only drives the default "today". |
| Granting / removing the ADMIN role by editing an account | The backend allows it with a coupled unit change; not offered (an administrator is created, or deactivated). |
| Notifications, global search, statistics endpoint, token refresh, password-reset e-mails, hard deletes | As before: no endpoint / no mail provider. |

Backend observations (reported, not fixed): the reasons of a check-in `403` differ only by message (mapped from the exact English strings in
`features/attendance/errors.js`); login cannot tell a deactivated Organization from a wrong password; history rows carry only `actorId`;
`ipAddress` and the proxy-trust setting of the audit log were left alone, as instructed.

## 4. Known frontend limitations

- Derived figures are bounded (at most 500 attendance rows per range; `≥` / "partial data" beyond that); the dashboard still issues many small
  requests because there is no statistics endpoint.
- "Today" in a date filter and the "already recorded today" hint use `VITE_COMPANY_TIMEZONE`; if it differs from the installation's zone a default
  range or the hint can be off by a day. The record itself is never affected: each session is shown in its own zone and the backend decides.
- Names of the actor of a history row cost one `GET /users/:id` each (cached); an actor the viewer cannot read is shown as "Not available".
- The token is in `localStorage` (no refresh token exists to pair with a cookie); see README for the trade-off.
- Main JS chunk 721 kB (the charts library loads only with the dashboard).

## 5. Verification results (Phase 6, all observed)

- `npm run lint`: **0 errors, 0 warnings**. `npm run build`: succeeds (3275 modules).
- `npm test` (Vitest + Testing Library): **12 files, 212 tests, all pass.** The suite did not exist before; it adds the harness itself (a fake HTTP backend under the
  app's real axios client, so the real interceptors, routes, hooks and pages run) and a regression baseline on the pre-Phase-6 behavior. No existing test
  was removed or weakened (there were none).
- **Mutation check of the tests: 21 deliberate breakages of the UI's rules, 21 caught** (an ADMIN allowed to check in, Organizations open to an ADMIN, a generic unit
  update instead of a transfer, an empty reason sent, deactivation blocked by inactive accounts, the current unit shown for an unrecorded session, a second
  check-in offered, times in the wrong zone, the work date re-read in the browser's zone, the correction reason optional, a MANAGER offered corrections, an
  unguarded `/organizations` route, stale data kept after a 403, an ADMIN naming an Organization, a root unit without its Organization, an unscoped tree cache,
  and others). Every mutated file was restored and hash-verified.
- Translation coverage: **508 keys** used in the code (including keys built at run time), 0 missing in either language; Arabic keeps every placeholder.
- **Real browser, real backend** (installed Chrome driven by playwright-core, through Vite, against the real Express app with all migrations and the restricted
  application role on a disposable schema of the disposable test database): **54 steps, 0 failures** across the four roles. Highlights: check-in then the day
  is recorded and a second session is refused by the backend (`ALREADY_RECORDED_FOR_DATE`); the history shows "Not recorded" for a session with no unit and
  never the current unit; a MANAGER does not receive the no-unit session while an ADMIN does; correction saved with the snapshot intact; transfer, role change
  and manager assignment through the dedicated endpoints, each with its history row and actor; a unit with active members blocked and one with only a former
  employee deactivated; another Organization's account, unit and session unreachable (404 / 403); a SUPER_ADMIN creating an Organization whose first
  administrator is forced to change the password; per-Organization trees; deactivating an Organization ends its administrator's session on their next request
  and blocks sign-in while history stays reviewable; re-activation restores it; Arabic switches to RTL; no horizontal overflow at 390 px on four pages.
  The only API responses of 400 or more were the deliberate refusals (no 5xx); the only console errors were the browser's own lines for those responses
  (no page errors, no React warnings).
- Not exercised in a browser: the forgot / reset password pages (unchanged; mail is not configured), the 429 countdown (covered by a test), and every
  combination of language x theme x viewport (RTL and a phone width were checked).

## 6. What was and was not touched

- Only `frontend/` changed (`git diff -- backend` is empty; nothing under `backend/` was edited, installed, migrated or seeded). Dev dependencies were
  added for the tests (`vitest`, `jsdom`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom`); nothing else.
- The real `hr_system` database was never connected to by the application, the tests or the browser runs. The runs used the backend's own test harness on a
  disposable schema of `hr_test`; it and its temporary roles were removed afterwards (a first run that was killed hard left one schema and one role,
  which were dropped explicitly), and `hr_system` was re-read at the end: still 5 migrations, identical fingerprints.
- Nothing was committed, stashed or reset.
