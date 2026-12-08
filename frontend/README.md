# HRMS frontend

React single-page application for the HRMS backend (`../backend`). Internal tool for **one company**: no tenants, no billing.
English and Arabic (full RTL), light and dark themes, responsive from phone to desktop.

The backend is read-only for this project: nothing here changes it, and every feature maps to an endpoint that really exists
(see [`docs/API-INTEGRATION.md`](docs/API-INTEGRATION.md)). What the backend cannot do is listed in
[`docs/IMPLEMENTATION-REPORT.md`](docs/IMPLEMENTATION-REPORT.md).

## Run it

```bash
# 1. backend (from ../backend): needs PostgreSQL, a .env and a seeded admin, see backend/README.md
cd ../backend && npm start                  # http://localhost:3000

# 2. frontend
cd frontend
npm install
npm run dev                                 # http://localhost:5173  (proxies /api to the backend)
```

Sign in with the seeded administrator (`SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` of the backend `.env`).

| Script | What it does |
|---|---|
| `npm run dev` | Vite dev server on :5173 with `/api` forwarded to the backend |
| `npm run build` | production build into `dist/` |
| `npm run preview` | serves `dist/` locally (same `/api` proxy) |
| `npm run lint` | ESLint (React hooks rules); must stay clean |

### Configuration (`.env.local`, all optional, see `.env.example`)

| Variable | Default | Meaning |
|---|---|---|
| `VITE_API_BASE_URL` | `/api` | Where the API is. Keep it same-origin when you can. |
| `VITE_DEV_PROXY_TARGET` | `http://localhost:3000` | Backend the dev/preview server forwards `/api` to |
| `VITE_COMPANY_TIMEZONE` | `UTC` | **Must equal the backend's `COMPANY_TIMEZONE`.** The backend assigns each attendance session to a calendar day in that zone; the UI shows times and computes "today" in it. |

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
  features/     feature logic grouped by domain: hooks (TanStack Query), dialogs, tables, schemas
    auth/ users/ org-units/ attendance/ dashboard/
  pages/        one component per route (lazy-loaded)
  layouts/      AppLayout (sidebar, topbar, drawer), AuthLayout, navigation.js
  components/   ui/ (shadcn/ui, RTL-adjusted)  common/ (DataTable, Field, States, Pagination...)  charts/ (Recharts)
  contexts/     AuthContext, ThemeContext, LocaleContext
  hooks/        usePermissions, useListParams (filters in the URL), useDebounce, useNow...
  lib/          queryClient + query keys, i18n setup, session storage
  utils/        permissions, dates (company time zone), format (Intl), errors, schemas (Zod), tree
  locales/      en.json, ar.json
```

**Stack:** React 19, Vite, JavaScript, React Router, Tailwind CSS 4, shadcn/ui (Radix), Lucide, Axios, TanStack Query, React Hook
Form + Zod, Recharts, i18next. Fonts (Inter, IBM Plex Sans Arabic) are bundled; nothing is loaded from a CDN.

### Decisions worth knowing

- **Session.** The backend issues one JWT and no refresh token, so the session simply ends at expiry (the UI signs out when
  `exp` passes and on any 401). The token lives in `localStorage` so reloads and new tabs keep working and a sign-out in one tab
  signs out all. Trade-off: script injection could read it; the backend's strict CSP and same-origin deployment are the
  mitigation. Changing your password revokes the session on the backend, so the UI signs you out and asks you to sign in again.
- **Authorization.** `utils/permissions.js` mirrors the backend roles to hide navigation and actions; routes are guarded too.
  It is a UX layer: the backend answers 403 for anything not allowed, and every page has an "access denied" state for that.
- **Server state** is only in TanStack Query; filters, page and sort live in the URL so views are shareable and the back button
  works. Mutations invalidate exactly the keys they affect (`lib/queryClient.js`).
- **i18n / RTL.** Every string is in `src/locales`. `<html dir>` follows the language; Radix primitives get the direction too.
  Layout uses logical properties (`ms-`, `ps-`, `start-`) and mirrors directional icons. Dates, e-mails and passwords stay
  left-to-right inside Arabic text. Digits are Western (0–9) in both languages. Charts stay left-to-right (time axes).
- **Validation** mirrors the backend Zod rules (`utils/schemas.js`) with translated messages; server field errors are mapped back
  onto the form as a safety net.
- **Charts** follow one rule set: single series, thin marks, hairline grid, labels only on the peak and latest value, a hover
  tooltip and a table-view twin for every chart.
