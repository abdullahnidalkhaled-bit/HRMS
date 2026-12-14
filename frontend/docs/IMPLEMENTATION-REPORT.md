# Implementation report

Scope: the HRMS frontend in `frontend/`, integrated with the finalized backend (multi-Organization, four roles, attendance snapshots, optional modules and subscriptions).
The first version of this frontend was built against the original single-company, three-role backend; **Phase 6** aligned it with the multi-Organization API; **Stage B** (2026-12-14) aligned it with the backend as finalized.
Only `frontend/` changed in both; the backend was not edited. The contract is in [`API-INTEGRATION.md`](API-INTEGRATION.md). The exact commands, counts and exit codes of the last verification belong to the **Stage B final report**, not to this file.

## 1. Implemented modules

| Module | What is there |
|---|---|
| **Authentication and session** | Sign-in, sign-out (revokes all sessions server-side), session restore, expiry, cross-tab sign-out, protected routes, **forced password change**, forgot / reset password, rate-limit countdown. An ended session (401) drops every cached query. The session also carries the **organization's state** from `GET /auth/me` (setup complete, available modules) and re-reads it after a refusal that comes from that state, when a tab returns, and on demand. |
| **Roles and navigation** | SUPER_ADMIN (platform identity), ADMIN, MANAGER, EMPLOYEE. Navigation and route guards follow `utils/permissions.js`; the backend remains the authority and every 401/403/404 has a state. The SUPER_ADMIN has no operational ability, route, navigation item, dashboard widget or request. |
| **Platform (SUPER_ADMIN)** | A platform dashboard (Organizations, in-setup Organizations, administrators; every figure the `meta.total` of a real list); Organizations (list with search, status and **setup** filters; create with its **first administrator only**; rename; deactivate / re-activate; details with its administrators and its subscription); the **Administrators** list (the ADMIN accounts, create / edit / deactivate); the module **catalog** (edit, activate / withdraw); **plans** (create, edit, include / exclude modules). |
| **Subscriptions and modules** | Per Organization (SUPER_ADMIN): assign or remove a plan (activates nothing), suspend / resume with a reason, activate / deactivate a module, grant / revoke an **exception** with a reason, with histories. Entitled, activated, exception and effective are shown as four different things. An ADMIN has a read-only **Subscription** page (`GET /subscription`). |
| **First-unit onboarding (ADMIN)** | An ADMIN whose Organization has no unit is kept on `/setup` (outside the application layout): the one form creates the root unit (`{ name }`), the session is re-read, and the gate opens only when the backend says the setup is complete ("Check again" when it still says pending). |
| **Org structure** | Hierarchy tree of the user's own Organization (an ADMIN's whole tree, a MANAGER's subtree, an EMPLOYEE's unit), unit details, create / rename / move / **deactivate** (never delete; ADMIN only). Deactivation is blocked only by *active* sub-units and *active* accounts, with the exact counts; inactive former members do not block it. |
| **Users** | List (search, role / status / unit filters, URL state), details, create (roles offered by actor: an ADMIN creates MANAGER / EMPLOYEE with a unit; a SUPER_ADMIN creates ADMIN accounts with an Organization), edit (name, e-mail, MANAGER <-> EMPLOYEE, password reset), activate / deactivate. A **MANAGER** sees themselves and their subtree (other managers as a *limited record*, unit shown as "Unit not shown to you") and activates / deactivates **employees** of the subtree with `PATCH { isActive }`, behind a confirmation. |
| **Transfers and manager assignments** | Dedicated flows (`POST /users/:id/transfer`, `PUT /managers/:id/assignment`; ADMIN), `changed: false` reported as "nothing changed", empty reason left out, histories with when / from -> to / by / why, first placement and unknown actor shown as such. |
| **Attendance** | Needs the Attendance module (otherwise an explanation, no requests). Check-in / out for MANAGER and EMPLOYEE only; one session per work date (the card says the day is recorded); a **voided check-out** is never shown as a success; history with the unit **recorded at check-in** (or "Not recorded"), the session's own time zone, auto-closed and corrected markers; team attendance for an ADMIN (the Organization) and a MANAGER (own sessions and employees recorded in the subtree); corrections by an ADMIN with a mandatory reason. |
| **Dashboard** | Role-aware: platform for a SUPER_ADMIN, company-wide for an ADMIN, team for a MANAGER, personal for an EMPLOYEE. No check-in card for an ADMIN or SUPER_ADMIN; attendance widgets only while the module is available. |
| **Profile, Settings, shell, i18n** | Arabic and English (a test fails if a key used in the code is missing in either language; Arabic has the extra plural forms), full RTL, light and dark themes. |

## 2. Backend APIs integrated

**46 distinct requests across 9 service files**, each matching a route the backend declares: a script diffed every `api.<method>(path)` of `src/services/*.service.js` against the routes of `backend/src/modules/**/*.routes.js`
(**0 without a match**). The backend routes the UI does not call are `DELETE /organizations/:id` (it uses `PATCH { isActive }` both ways), `GET /modules/:code` and `GET /subscription-plans/:id` (the lists carry what is shown). Details: [`API-INTEGRATION.md`](API-INTEGRATION.md).

## 3. Not implemented

| Requested / expected | Why it is absent |
|---|---|
| **Audit log page** | No route reads the `AuditLog` (it is only written). The UI shows what the records carry: `correctedAt` on a session, `actorId` / `reason` / `effectiveAt` of the transfer and assignment histories, actor and reason of the subscription histories. Needs a read endpoint. |
| Name of one's own Organization (ADMIN, MANAGER, EMPLOYEE) | `/auth/me` carries only `organization.setupComplete` and `/organizations` is SUPER_ADMIN only. |
| Listing or reading deactivated units | Every route hides them; history rows still name them. The UI says "Inactive or unavailable unit" and invents nothing. |
| The business time zone | The API does not publish it. Sessions carry their own zone; `VITE_COMPANY_TIMEZONE` only drives "today" (see [Business time zone](API-INTEGRATION.md#business-time-zone)). |
| **Voided sessions in any list** (`includeVoided`) | An owner decision: the parameter exists in the backend and is deliberately not used; nobody sees a voided session in the UI. |
| **ADMIN recovery** (an Organization whose administrators are all unavailable) | Deferred by the owner; not implemented. |
| Creating modules | Not an API operation: releases manage the catalog; the UI edits and withdraws them. |
| Granting / removing the ADMIN role by editing an account | The backend allows it with a coupled unit change; not offered (an administrator is created, or deactivated). |
| Notifications, global search, statistics endpoint, token refresh, password-reset e-mails, hard deletes | No endpoint / no mail provider. |

Backend observations (reported, not fixed): the reasons of a check-in `403` differ only by message (mapped from the exact English strings in `features/attendance/errors.js`); login cannot tell a deactivated Organization from a wrong password;
history rows carry only `actorId`; the ADMIN view of `GET /subscription` lists withdrawn catalog modules without a `catalogActive` flag; `MODULE_CHECK_FAILED` is a 500.

## 4. Known frontend limitations

- Derived figures are bounded (at most 500 attendance rows per range; `≥` / "partial data" beyond that); the dashboards still issue many small
  requests because there is no statistics endpoint.
- "Today" in a date filter, the dashboards' ranges, the greeting and the "already recorded today" hint use `VITE_COMPANY_TIMEZONE`; if it differs from the installation's zone they can be off by a day around midnight. The record itself is never affected: each session is shown in its own zone and the backend decides.
- Names of the actor of a history row cost one `GET /users/:id` each (cached) for somebody who may read other people's records; an actor the viewer cannot read, and every actor for an EMPLOYEE (who may read only their own record, so the lookup is not even made), is shown as "Not available".
- The token is in `localStorage` (no refresh token exists to pair with a cookie); see README for the trade-off.
- The session's organization state is re-read on a refusal, on demand and when a tab returns (at most once a minute). A change made elsewhere (a module switched on or off by the platform administrator, the user's own unit changed by an ADMIN) therefore reaches an open tab at the next of those, not instantly.
- The first-unit page has no branch for a role other than ADMIN: the backend's rules make a non-ADMIN in a pending Organization unreachable, and if it happened the backend would refuse the form with 403. Two sessions creating the first unit were exercised in a real browser against the real backend (final verification): in ONE browser a stale tab is released by itself (the session is shared through `localStorage`); on a second browser or device, a duplicate name (`409 DUPLICATE_NAME`) makes the form re-read `GET /auth/me`, which releases it because the backend says the setup is complete. Two simultaneous creations with different names both succeed and leave two root units: the backend does not prevent that (see gap 11 in `API-INTEGRATION.md`).
- The ADMIN's Subscription page lists every module the backend returns, withdrawn ones included (they show as not entitled), because the view carries no catalog flag.
- The Stage B screens were exercised in a real Chrome against the real backend (final verification, see section 5), in English and Arabic at desktop, tablet and phone widths. What that run found and left as it is, because it is a design decision and not a defect of behavior: the light theme's teal and 12px status pills are below 4.5:1 contrast (3.25 to 4.49); a Latin name truncated inside Arabic text loses its beginning instead of its end; on a phone the SUPER_ADMIN's per-organization modules table scrolls sideways (the ADMIN's view uses cards); the catalog page always shows its note about modules that are not offered; an empty list's pager says "0-0 of 0"; the login rate-limit message counts raw seconds.
- The test backend of the Vitest suite is a fake HTTP backend that mirrors the contract; it is not the backend, and no suite in `frontend/` talks to a real server. The contract in [`API-INTEGRATION.md`](API-INTEGRATION.md) was read from the backend source and the services' routes were diffed against it; the real-backend and real-browser verification described in section 5 ran from scripts kept outside the repository, against a disposable database.

## 5. Verification

`npm run lint`, `npm test` (Vitest + Testing Library, jsdom) and `npm run build` are the three gates. **The counts and exit codes of the last runs, including the two consecutive full-suite runs, are in the Stage B final report** (this file does not copy them, so it cannot go stale).
What the suite covers is in the README's Tests table; the test harness runs the app's real routes, hooks, pages and axios client against a fake HTTP backend, so interceptors, error mapping, 401 handling, the forced-password-change flow and the
session-state re-reads run for real. Translation coverage is a test (every key used in the code exists in both languages, and Arabic keeps every placeholder).

Phase 6 (the earlier stage) was additionally verified in a real browser against the real backend and with a mutation check of the tests; that evidence belongs to the old contract and is not repeated here.
The final verification of Stage B repeated that against the CURRENT contract: the real Express backend on a dedicated, disposable PostgreSQL database (built from `prisma/schema.sql` and `prisma/db-roles.sql`, dropped afterwards), driven over HTTP and by a real Chrome. It covered sign-in and `/auth/me` for all four roles, the platform-only SUPER_ADMIN, organization setup and the pending gate, a manager's own-unit-and-descendants scope, an employee's limits, plans, entitlement versus activation versus exception, suspension, attendance with the voided check-out and its single retry, server-side user pagination and its newest-first order, and the first-unit race. Its results are in the final verification report, not copied here. Stage B did not weaken a test
for a behavior that still exists; a test was changed or removed only where the behavior itself changed under an owner decision or ceased to be reachable (a SUPER_ADMIN creating an employee, a manager's offer of an employee's status, a session-state case made unreachable by the setup gate), and the Stage B final report lists each such case.

## 6. What was and was not touched

- Only `frontend/` changed (nothing under `backend/` was edited, installed, migrated or seeded; the final report carries the evidence). No dependency was added in Stage B. Nothing was committed, stashed or reset.
- `vite build` writes the git-ignored `dist/`, and Vitest the git-ignored `node_modules/.vite`; nothing else is generated.

## Decisions of Stage B

The owner decided, and the frontend implements:

1. **The SUPER_ADMIN is the platform identity.** It manages Organizations, administrator accounts, the module catalog, plans, an Organization's subscription, module activation and exceptions. Every operational affordance (employee management, unit trees,
   assignments, transfers and histories, attendance and corrections, manager and employee dashboards) was removed from its routes, navigation, dashboard, abilities, page actions **and data fetching**.
2. **A pending Organization's ADMIN is sent to first-unit creation** and kept off ordinary pages until the backend confirms the setup is complete (never a client-side assumption).
3. **Subscription UI:** SUPER_ADMIN manages, ADMIN reads. Entitlement, activation and exception are shown apart; effective = entitled AND activated; assigning a plan does not activate; an exception grants entitlement only.
4. **A voided check-out is not a success.** `voided` is read first; the owner's wording is shown verbatim, *"Your checkout was cancelled because it occurred shortly after check-in. Your attendance session was voided. You can check in again once."* (with the approved Arabic text); a manager's answer is `{ voided: true }`; the attendance state is re-read. `includeVoided` is **not** added.
   *History:* the first approved wording said the work session "is still available", which contradicted the backend (it closes and voids that session and allows one retry check-in for the work date). The owner replaced it; the text now matches the backend, and the separate "one retry" line the UI used to add next to it was removed because the approved sentence says it.
5. **A MANAGER may activate / deactivate employees of their subtree** with `PATCH /users/:id { isActive }` (never `DELETE`), only for eligible EMPLOYEE rows, with confirmation; 403 / 404 / validation errors are handled and the lists reload.
6. **`VITE_COMPANY_TIMEZONE` stays**; date and time handling is preserved (a session in its own zone, a work date as its stored day, never the browser's zone for a business date); the setting and its limitation are documented in the README and in `API-INTEGRATION.md`.

An earlier owner decision the UI also follows: a MANAGER sees other managers only in their own unit subtree and only as a limited record (the backend omits the unit; the UI says "Unit not shown to you", never "No unit").
