# HRMS frontend

React single-page application for the HRMS backend (`../backend`). English and Arabic (full RTL), light and dark themes, responsive from
phone to desktop. It serves **several Organizations** (companies) in one installation, with four roles: **SUPER_ADMIN** (the whole
installation), **ADMIN** (one Organization), **MANAGER** and **EMPLOYEE** (one unit of one Organization).

The backend is the source of truth: every feature maps to an endpoint that really exists (see
[`docs/API-INTEGRATION.md`](docs/API-INTEGRATION.md), which also lists every contract mismatch that was found and the gaps that remain), and the
UI never decides what a role may do: it only offers what the backend would not refuse, and handles the answer when it does. What the backend cannot
do is listed in [`docs/IMPLEMENTATION-REPORT.md`](docs/IMPLEMENTATION-REPORT.md).

## Run it

```bash
# 1. backend (from ../backend): needs PostgreSQL, a .env and a SUPER_ADMIN, see backend/README.md
cd ../backend && npm start                  # http://localhost:3000

# 2. frontend
cd frontend
npm install
npm run dev                                 # http://localhost:5173  (proxies /api to the backend)
```

Sign in with a SUPER_ADMIN (created by the backend's bootstrap script, see `backend/README.md`), create an Organization (it comes with its first unit
and its first administrator), and sign in as that administrator, who must choose a new password first.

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
| `VITE_COMPANY_TIMEZONE` | `UTC` | The installation's business time zone (`SystemConfiguration.businessTimeZone` of the backend, which the API does not publish). Only used where there is no session to ask: the default "today" of a date filter and the "already recorded today" hint. **Every attendance time is shown in the zone of its own session** (`timeZoneSnapshot`), so a wrong value never changes what a record says. |

### Deploying

Serve `dist/` from any static host **behind a reverse proxy that forwards `/api` to the backend on the same origin**, and
rewrite unknown paths to `index.html` (client-side routing). Same-origin matters: the backend sends `Retry-After` and
`x-request-id` as response headers, which a browser only exposes to cross-origin pages if the server lists them in
`Access-Control-Expose-Headers` (it does not). If you must use another origin, set `VITE_API_BASE_URL` and add the app's origin
to the backend `CORS_ORIGINS`; everything still works, but the login countdown after a 429 is replaced by the generic message.

## Architecture

```
src/
  services/     the only place that talks HTTP: apiClient.js (Axios, interceptors, ApiError) + one file per backend module
  features/     feature logic grouped by domain: hooks (TanStack Query), dialogs, tables, schemas, request-body builders
    auth/ users/ organizations/ org-units/ transfers/ attendance/ dashboard/
  pages/        one component per route (lazy-loaded)
  layouts/      AppLayout (sidebar, topbar, drawer), AuthLayout, navigation.js
  components/   ui/ (shadcn/ui, RTL-adjusted)  common/ (DataTable, Field, States, Pagination...)  charts/ (Recharts)
  contexts/     AuthContext, ThemeContext, LocaleContext
  hooks/        usePermissions, useListParams (filters in the URL), useDebounce, useNow...
  lib/          queryClient + query keys, i18n setup, session storage
  utils/        permissions (four roles), dates (zones), format (Intl), errors, schemas (Zod), tree
  locales/      en.json, ar.json
  test/         the test harness: a fake HTTP backend, fixtures, render helpers (no test of the app lives here)
```

**Stack:** React 19, Vite, JavaScript, React Router, Tailwind CSS 4, shadcn/ui (Radix), Lucide, Axios, TanStack Query, React Hook
Form + Zod, Recharts, i18next; Vitest + Testing Library + jsdom for tests. Fonts (Inter, IBM Plex Sans Arabic) are bundled; nothing is loaded from a CDN.

### Decisions worth knowing

- **Session.** The backend issues one JWT and no refresh token, so the session simply ends at expiry (the UI signs out when
  `exp` passes and on any 401, and drops every cached query). The token lives in `localStorage` so reloads and new tabs keep working and a
  sign-out in one tab signs out all. Trade-off: script injection could read it; the backend's strict CSP and same-origin deployment are the
  mitigation. A password change, a role change or a deactivation (of the account **or of its Organization**) revokes the session on the backend.
  Passwords are never stored by the UI.
- **Authorization.** `utils/permissions.js` mirrors the backend roles to hide navigation and actions; routes are guarded too. It is a UX layer:
  the backend answers 401/403/404 for anything not allowed, and every page has a state for each. **A 403 or 404 on a refresh replaces whatever was
  on screen**: data the backend now refuses is never left visible beside an error.
- **Organizations.** Only a SUPER_ADMIN chooses an Organization; the backend knows everybody else's. A SUPER_ADMIN's unit tree is requested **per
  Organization** (the unscoped answer mixes every Organization's roots) and cached per Organization. An ADMIN's requests never name an Organization.
- **Units and people move through dedicated endpoints.** A transfer (`POST /users/:id/transfer`) and a manager assignment
  (`PUT /managers/:id/assignment`) record who, when and why; the user form never sends `orgUnitId` for an existing MANAGER or EMPLOYEE. Units are
  **deactivated, never deleted**, and only *active* children and *active* accounts block that.
- **Attendance.** Check-in belongs to MANAGER and EMPLOYEE only. One session is recorded per work date: once today's is closed the card says so
  instead of offering a check-in that would be refused. A session shows the unit it was **recorded in**, "Not recorded" when it has none, and never
  the employee's current unit. Times are in the session's own zone; the work date is the stored calendar day.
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
only the network is replaced, by a fake HTTP backend plugged in as the adapter of the app's own axios instance (`src/test/fakeApi.js`), so interceptors,
error mapping, 401 handling and the forced-password-change flow run for real. Query values reach the handlers as strings, as on the wire; a literal route
beats a parameter route; the fixtures mirror the shapes the backend really sends.

| Area | File |
|---|---|
| role / ability model, the account policy the UI offers | `src/utils/permissions.test.js` |
| time zones, work dates, DST, the correction form's zone | `src/utils/dates.test.js` |
| error mapping, 403 reasons, access errors, api client | `src/utils/errors.test.js` |
| request bodies and form schemas of users | `src/features/users/payloads.test.js` |
| check-in state, recorded-unit display, summaries | `src/features/attendance/utils.test.js` |
| every translation key exists in both languages | `src/locales/locales.test.js` |
| four roles, navigation, route guards, expired / revoked sessions, forced password change | `src/test/integration/auth.test.jsx` |
| Organization management, isolation, per-Organization scope | `src/test/integration/organizations.test.jsx` |
| unit structure, deactivation rule, managers of a unit | `src/test/integration/units.test.jsx` |
| accounts, transfers, manager assignments, histories, inactive accounts | `src/test/integration/people.test.jsx` |
| check-in / out, one session per day, history display, corrections, manager visibility | `src/test/integration/attendance.test.jsx` |
| the harness itself, on the pre-Phase-6 behavior (the regression baseline) | `src/test/harness.test.jsx` |
