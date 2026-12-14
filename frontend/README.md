# HRMS frontend

React single-page application for the HRMS backend (`../backend`). English and Arabic (full RTL), light and dark themes, responsive from
phone to desktop. It serves **several Organizations** (companies) in one installation, with four roles: **SUPER_ADMIN** (the platform: Organizations, their
administrators, the module catalog, plans and subscriptions; **nothing operational**), **ADMIN** (one Organization), **MANAGER** and **EMPLOYEE** (one unit of one Organization).

The backend is the source of truth: every feature maps to an endpoint that really exists (see
[`docs/API-INTEGRATION.md`](docs/API-INTEGRATION.md), which also lists the gaps that remain), and the
UI never decides what a role may do: it only offers what the backend would not refuse, and handles the answer when it does. What the backend cannot
do, and what the last stages of work decided, is in [`docs/IMPLEMENTATION-REPORT.md`](docs/IMPLEMENTATION-REPORT.md).

## Run it

```bash
# 1. backend (from ../backend): needs PostgreSQL, a .env and a SUPER_ADMIN, see backend/README.md
cd ../backend && npm start                  # http://localhost:3000

# 2. frontend
cd frontend
npm install
npm run dev                                 # http://localhost:5173  (proxies /api to the backend)
```

First use, end to end: sign in with the SUPER_ADMIN (created by the backend's bootstrap script, see `backend/README.md`) and create an Organization with its first
administrator. The Organization is **born in setup, without a unit**. Give it a plan and activate its modules from its page (the Attendance module is optional and off until then).
Then sign in as that administrator: they must choose a new password, and are then taken to a **first-unit page** where creating the root unit completes the setup and opens the rest of the application.

| Script | What it does |
|---|---|
| `npm run dev` | Vite dev server on :5173 with `/api` forwarded to the backend |
| `npm run build` | production build into `dist/` |
| `npm run preview` | serves `dist/` locally (same `/api` proxy) |
| `npm run lint` | ESLint (React hooks / compiler rules); must stay clean |
| `npm test` | Vitest: unit tests and integration tests of the real routes, pages and api client (see Tests) |

### Configuration (`.env.local`, all optional, see `.env.example`)

| Variable | Default | Meaning |
|---|---|---|
| `VITE_API_BASE_URL` | `/api` | Where the API is. Keep it same-origin when you can. |
| `VITE_DEV_PROXY_TARGET` | `http://localhost:3000` | Backend the dev/preview server forwards `/api` to |
| `VITE_COMPANY_TIMEZONE` | `UTC` | The installation's business time zone (`SystemConfiguration.businessTimeZone` of the backend, which the API does not publish). **Set it to the backend's zone before building.** Used only where there is no session to ask: the default "today" of a date filter and the dashboards' ranges, the greeting, and the "already recorded today" hint. **Every attendance time is shown in the zone of its own session** (`timeZoneSnapshot`), so a wrong value never changes what a record says. |

### Time zone and dates

The backend dates every attendance session in the installation's business time zone and stores that zone with the session. The frontend never uses the browser's zone for a business date:
a session's time of day is shown in **its own** zone (named), a work date is the stored calendar day, and the correction dialog reads and writes the check-out in the session's zone.
Only "today" has no session to ask, and comes from `VITE_COMPANY_TIMEZONE`. **Limitation:** the API does not publish the backend's zone, so if the variable is not set to it, a default date range or the "already recorded today" hint can be
off by a day around midnight. No record is affected; the backend decides every date. Details: [`docs/API-INTEGRATION.md#business-time-zone`](docs/API-INTEGRATION.md#business-time-zone).

### Deploying

Serve `dist/` from any static host **behind a reverse proxy that forwards `/api` to the backend on the same origin**, and
rewrite unknown paths to `index.html` (client-side routing). Same-origin matters: the backend sends `Retry-After` and
`x-request-id` as response headers, which a browser only exposes to cross-origin pages if the server lists them in
`Access-Control-Expose-Headers` (it does not). If you must use another origin, set `VITE_API_BASE_URL` and add the app's origin
to the backend `CORS_ORIGINS`; everything still works, but the login countdown after a 429 is replaced by the generic message.
`VITE_*` values are baked in at build time: change `.env.local`, then build again.

## What each role gets

| Role | Navigation |
|---|---|
| **SUPER_ADMIN** (platform) | Dashboard (Organizations and administrators), Organizations (list, setup state, create, details with subscription and modules), Administrators (the ADMIN accounts), Modules (catalog), Plans, Profile, Settings. No units, people, transfers or attendance. |
| **ADMIN** | Dashboard, Subscription (read-only), Users, Organization (unit tree), Team attendance (when the module is available), Profile, Settings. While the Organization is in setup: only the first-unit page. |
| **MANAGER** | Dashboard (team), Users (self, own subtree), Organization (own subtree), My attendance and Team attendance (when the module is available), Profile, Settings. May activate / deactivate employees of the subtree. |
| **EMPLOYEE** | Dashboard (personal), Organization (own unit), My attendance (when the module is available), Profile, Settings. |

## Architecture

```
src/
  services/     the only place that talks HTTP: apiClient.js (Axios, interceptors, ApiError) + one file per backend module
  features/     feature logic grouped by domain: hooks (TanStack Query), dialogs, tables, schemas, request-body builders
    auth/ users/ organizations/ org-units/ transfers/ attendance/ dashboard/ onboarding/ subscriptions/
  pages/        one component per route (lazy-loaded)
  layouts/      AppLayout (sidebar, topbar, drawer), AuthLayout, navigation.js
  components/   ui/ (shadcn/ui, RTL-adjusted)  common/ (DataTable, Field, States, RouteGuards, Pagination...)  charts/ (Recharts)
  contexts/     AuthContext (session + organization state), ThemeContext, LocaleContext
  hooks/        usePermissions, useListParams (filters in the URL), useDebounce, useNow...
  lib/          queryClient + query keys, i18n setup, session storage
  utils/        permissions (four roles), modules (optional module codes), dates (zones), format (Intl), errors, schemas (Zod), tree
  locales/      en.json, ar.json
  test/         the test harness: a fake HTTP backend, fixtures, render helpers (the tests of the app live next to the code, and in test/integration)
```

**Stack:** React 19, Vite, JavaScript, React Router, Tailwind CSS 4, shadcn/ui (Radix), Lucide, Axios, TanStack Query, React Hook
Form + Zod, Recharts, i18next; Vitest + Testing Library + jsdom for tests. Fonts (Inter, IBM Plex Sans Arabic) are bundled; nothing is loaded from a CDN.

### Decisions worth knowing

- **Session.** The backend issues one JWT and no refresh token, so the session simply ends at expiry (the UI signs out when
  `exp` passes and on any 401, and drops every cached query). The token lives in `localStorage` so reloads and new tabs keep working and a
  sign-out in one tab signs out all. Trade-off: script injection could read it; the backend's strict CSP and same-origin deployment are the
  mitigation. A password change, a role change or a deactivation (of the account **or of its Organization**) revokes the session on the backend.
  Passwords are never stored by the UI.
- **The session knows its organization's state.** `GET /auth/me` says whether the Organization's setup is complete and which optional modules are effectively available; the session keeps both and re-reads them
  after a refusal that comes from that state (`MODULE_NOT_AVAILABLE`, `ORGANIZATION_SETUP_REQUIRED`: once per refusal and state, never in a loop), when a tab becomes visible again (at most once a minute), and on demand ("Check again").
  When the state changes, cached server data is dropped. See [Session state](docs/API-INTEGRATION.md#session-state-and-the-gates-in-front-of-the-api).
- **Authorization.** `utils/permissions.js` mirrors the backend roles to hide navigation and actions; routes are guarded too. It is a UX layer:
  the backend answers 401/403/404 for anything not allowed, and every page has a state for each. **A 403 or 404 on a refresh replaces whatever was
  on screen**: data the backend now refuses is never left visible beside an error.
- **The platform identity has no operational side.** The SUPER_ADMIN's routes, navigation, dashboard, abilities **and requests** exclude everything the backend refuses it (units, employees, assignments, transfers, attendance):
  an integration test asserts that none of its screens makes such a request.
- **Setup first.** An ADMIN whose Organization has no unit is kept on `/setup`, outside the application layout (no navigation, no query the backend would refuse), from any route and on reload. The page creates the first (root) unit with
  exactly `{ name }`, then re-reads the session and **releases the gate only when the backend says the setup is complete**, never because the UI assumes it.
- **Optional modules are the backend's verdict.** Attendance appears only when `/auth/me.modules` lists it (entitled **and** activated). Without it the navigation item is hidden, the route shows an explanation with "Check again" and
  makes none of the page's requests, and dashboards leave their attendance widgets out. The UI never combines plan and activation itself.
- **Subscriptions: entitlement, activation and exception are different things.** A plan *entitles*; a platform administrator *activates* per Organization (assigning a plan activates nothing); an *exception* grants entitlement only. The
  SUPER_ADMIN manages all of it (Modules, Plans, and each Organization's page), with reasons where the backend requires them and the history of each change; an ADMIN has a read-only **Subscription** page.
- **Organizations.** Only a SUPER_ADMIN names an Organization, and only to create, rename, deactivate or subscribe it; the backend knows everybody else's. Nobody's unit tree is requested per Organization: an ADMIN gets their own, a MANAGER their subtree.
- **Units and people move through dedicated endpoints.** A transfer (`POST /users/:id/transfer`) and a manager assignment
  (`PUT /managers/:id/assignment`) record who, when and why; the user form never sends `orgUnitId` for an existing MANAGER or EMPLOYEE. Units are
  **deactivated, never deleted**, and only *active* children and *active* accounts block that.
- **Managers see a limited record of other managers** (`id, name, email, role, isActive`; the unit is *absent*, shown as "Unit not shown to you", never as "No unit"). A MANAGER may activate or deactivate an **employee** of their subtree
  (`PATCH /users/:id { isActive }`, with a confirmation), never delete and never touch another role.
- **Attendance.** Check-in belongs to MANAGER and EMPLOYEE only. One session is recorded per work date: once today's is closed the card says so
  instead of offering a check-in that would be refused. A session shows the unit it was **recorded in**, "Not recorded" when it has none, and never
  the employee's current unit. Times are in the session's own zone; the work date is the stored calendar day.
- **A voided check-out is not a check-out.** A check-out right after the check-in is voided by the backend. The UI reads `voided` first, shows no success, says so with the approved wording (the session was voided; one retry check-in is possible), and re-reads
  the attendance state. A manager's answer is `{ voided: true }` with no session fields. The `includeVoided` option is deliberately not used.
- **Server state** is only in TanStack Query; filters, page and sort live in the URL so views are shareable and the back button
  works. Mutations invalidate exactly the keys they affect (`lib/queryClient.js`).
- **i18n / RTL.** Every string is in `src/locales` (a test fails if a key used in the code is missing in either language). `<html dir>` follows the
  language; Radix primitives get the direction too. Layout uses logical properties and mirrors directional icons. Dates, e-mails and passwords stay
  left-to-right inside Arabic text. Digits are Western (0-9) in both languages.
- **Validation** mirrors the backend Zod rules (`utils/schemas.js`) with translated messages; server field errors are mapped back onto the form.
- **Charts** follow one rule set: single series, thin marks, hairline grid, labels only on the peak and latest value, a hover
  tooltip and a table-view twin for every chart.

## Tests

`npm test` runs Vitest (jsdom). The integration tests mount the **real routes** (`src/App.jsx`) with the real api client, services, hooks and pages;
only the network is replaced, by a fake HTTP backend plugged in as the adapter of the app's own axios instance (`src/test/fakeApi.js`; `src/test/subscriptionsApi.js` adds a stateful one for subscriptions), so interceptors,
error mapping, 401 handling and the forced-password-change flow run for real. Query values reach the handlers as strings, as on the wire; a literal route
beats a parameter route; the fixtures mirror the shapes the backend really sends. Counts of the last verified run are in the Stage B final report, not here.

| Area | File |
|---|---|
| role / ability model, the account policy the UI offers (SUPER_ADMIN is platform-only, MANAGER may set an employee's status) | `src/utils/permissions.test.js` |
| time zones, work dates, DST, the correction form's zone | `src/utils/dates.test.js` |
| error mapping, 403 reasons (role / setup / module), access errors, api client | `src/utils/errors.test.js` |
| request bodies and form schemas of users, the manager's status body `{ isActive }` | `src/features/users/payloads.test.js` |
| check-in state, voided check-out interpretation, recorded-unit display, summaries | `src/features/attendance/utils.test.js` |
| every translation key exists in both languages | `src/locales/locales.test.js` |
| four roles, navigation, route guards, expired / revoked sessions, forced password change | `src/test/integration/auth.test.jsx` |
| the session's organization state, re-reads, `usePermissions` | `src/test/integration/session-state.test.jsx` |
| the platform identity: dashboard, setup state, administrators, no operational request | `src/test/integration/platform-admin.test.jsx` |
| first-unit onboarding gate, released only on the backend's word | `src/test/integration/onboarding.test.jsx` |
| Organization management, isolation, setup state of an Organization | `src/test/integration/organizations.test.jsx` |
| unit structure, deactivation rule, managers of a unit | `src/test/integration/units.test.jsx` |
| accounts, transfers, manager assignments, histories, inactive accounts | `src/test/integration/people.test.jsx` |
| limited manager records, a manager's employee activation, tab-return refresh | `src/test/integration/manager-experience.test.jsx` |
| check-in / out, one session per day, history display, corrections, manager visibility | `src/test/integration/attendance.test.jsx` |
| voided check-out, the Attendance module not being available | `src/test/integration/attendance-module.test.jsx` |
| module catalog, plans, an Organization's subscription / modules / exceptions (platform) | `src/test/integration/subscriptions-platform.test.jsx` |
| an ADMIN's read-only subscription view, who may open the pages, Arabic | `src/test/integration/subscriptions-admin.test.jsx` |
| forgot / reset password, what a session leaves behind, loading and rate limiting, language and direction (RTL) | `src/test/integration/recovery-and-locale.test.jsx` |
| the harness itself, on the pre-Phase-6 behavior (the regression baseline) | `src/test/harness.test.jsx` |
