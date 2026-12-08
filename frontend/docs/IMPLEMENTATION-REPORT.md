# Implementation report

Scope: the HRMS frontend in `frontend/`, integrated with the existing, unmodified backend in `backend/`.

## 1. Implemented modules

| Module | What is there |
|---|---|
| **Authentication** | Sign-in (show/hide password, validation, loading, rate-limit countdown from `Retry-After`), sign-out (revokes all sessions server-side), session restore on reload, expiry handling, cross-tab sign-out, protected routes, **forced password change** (`mustChangePassword`), **forgot / reset password** (link or typed reset code). |
| **Dashboard** | Role-aware. ADMIN/MANAGER: users, active/inactive, units, present today, checked in now, check-ins for the last 7 days, active users by role, who is working now, own check-in card. EMPLOYEE: own check-in card, hours/days/average/sessions for 7 days, hours-per-day chart, own unit, recent sessions. Every chart has a table view. |
| **Users** | List with debounced search, role / status / unit filters, pagination (state in the URL); details page with attendance history; create, edit (name, e-mail, role, unit, status), reset password, deactivate / reactivate with confirmation. Self-edit restrictions from the backend are reflected (own role/status locked, no self-deactivation). |
| **Organization** | Searchable, collapsible hierarchy; unit details (parent, sub-units, direct members, counts); create, add sub-unit, rename / move (cycle-proof parent choices), delete with confirmation and the "not empty" rule explained. |
| **Attendance** | My attendance: live check-in/out card, date-range filter with presets, totals, history. Team attendance (ADMIN/MANAGER): date range, employee search picker, totals, history, and the ADMIN **check-out correction** with mandatory reason. Auto-closed and corrected sessions are flagged. |
| **Profile & Settings** | Edit own name, change password (signs out, as the backend revokes the session), language, theme (light / dark / system), session expiry, company time zone. |
| **Shell & system** | Collapsible sidebar, mobile drawer, topbar with breadcrumb, language, theme and user menu; role-aware navigation; 403 / 404 / crash / offline states; toasts; skeletons; confirmation dialogs (no `alert` / `confirm`). |
| **i18n** | English and Arabic (about 400 strings each), full RTL, bundled fonts, translated validation and error messages (mapped from the backend's error `code`). |

## 2. Backend APIs integrated

All 20 documented endpoints are used, with the exact contracts (details in [`API-INTEGRATION.md`](API-INTEGRATION.md)):
`POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/forgot-password`, `POST /auth/reset-password`;
`GET|POST /users`, `GET|PATCH|DELETE /users/:id`; `GET /org-units/tree`, `POST /org-units`, `GET|PATCH|DELETE /org-units/:id`;
`POST /attendance/check-in`, `POST /attendance/check-out`, `GET /attendance/me`, `GET /attendance`, `PATCH /attendance/:id`.

## 3. Not implemented because the backend does not support it

Nothing below is simulated or mocked; the UI simply does not offer it.

| Requested / expected | Why it is absent |
|---|---|
| **Audit log page** | The `AuditLog` table is written on every sensitive change, but **no route exposes it** (`app.js` mounts only auth, users, org-units, attendance). Needs a read-only `GET /api/audit-logs` (ADMIN) with filters. |
| Notifications, global search | No endpoint exists. |
| Dashboard statistics endpoint | None exists, so figures are derived from list endpoints (see below). A single `GET /api/dashboard` would replace the ~15 requests a load makes today. |
| Token refresh | The backend issues one JWT with no refresh token: the session ends at `TOKEN_TTL_SECONDS` (1 h by default). |
| Password reset e-mails | The endpoints work, but `MAIL_TRANSPORT=none` and no provider is connected, so no link is delivered until an operator connects one (the UI is ready). |
| Hard-deleting users, editing a check-in, reopening a session | Backend only deactivates users and only corrects the check-out. |
| Filter attendance by unit or "open now"; sort users | Not supported by the list endpoints. |
| Self-service e-mail change | Backend allows `email` for ADMIN only. |

Backend observations (reported, not fixed): `/auth/me` returns no name or e-mail; user and attendance rows carry unit ids but no unit
names; `409 CONFLICT` is used both for "e-mail already taken" and for concurrent-edit conflicts, so the user form assumes the
former; the CORS configuration does not expose `Retry-After` / `x-request-id` (see README, Deploying).

## 4. Known frontend limitations

- **Derived figures are bounded.** Summaries read at most 500 attendance rows per range (5 pages of 100); beyond that the UI shows
  `≥` / a "partial data" note instead of a wrong exact number. "Checked in now" looks at sessions of yesterday and today.
- **Time zone** must be set in `VITE_COMPANY_TIMEZONE` to match the backend (the API does not publish it). Default `UTC`.
- The token is in `localStorage` (no refresh token exists to pair with a cookie); see README for the trade-off.
- Native date inputs follow the operating system's date format.
- The dashboard issues ~15 small requests per load (cached 30 s) because of the missing statistics endpoint.
- **No automated test suite is committed.** Verification was a scripted browser run against the real API (below); those scripts are
  not part of the repository.
- Main JS chunk is 716 kB (228 kB gzip); the charts library loads only with the dashboard (433 kB, 123 kB gzip).

## 5. Build and verification results

- `npm run build`: succeeds. `npm run lint` (React hooks rules): **0 errors, 0 warnings**.
- Translation check: 355 keys used in code, **0 missing** in `en.json` and `ar.json` (Arabic has 8 extra keys: the additional plural forms Arabic needs).
- Browser verification against the running backend (Chrome, real API, seeded admin plus created manager and employee accounts):
  - Sign-in, wrong credentials, validation, sign-out, token revoked after password change, invalid/expired token → "session ended",
    cross-tab sign-out, forced password change (redirect lock, wrong temporary password, success), forgot/reset password pages.
  - Users: create (+ weak password, duplicate e-mail → 409), search + filters in the URL, edit, reset password, deactivate, reactivate,
    self-row restrictions, details page. Organization: create, duplicate name (409), sub-unit, rename, parent choices exclude own
    subtree, delete via confirmation, delete blocked while occupied. Attendance: check-in, live timer, check-out, team list, correction
    (success, overlap error, client-side validation), date range ordering.
  - Roles: EMPLOYEE (no Users / Team attendance, route guards, backend 403 shown as "access denied", own-unit view) and MANAGER
    (scoped lists, no write actions anywhere).
  - Failure simulation: 429 with `Retry-After`, connection refused, gateway 503, mid-session 401 / 403 / `PASSWORD_CHANGE_REQUIRED`.
  - Layout: 7 routes × (desktop, tablet, phone) × (English, Arabic) × (light, dark): `dir` switches, the sidebar moves to the right
    in Arabic, **no horizontal overflow anywhere**, tables become cards on phones, the drawer closes on navigation.
- Test data created through the UI/API carried a `QA` prefix. Org units were deleted afterwards; users cannot be deleted by this API,
  so **6 `QA …` users remain, deactivated**, plus a few short admin attendance sessions (one corrected, visible in the audit table).

## 6. Backend protection

- Every file I wrote is under `frontend/` (and a scratch folder outside the repository for test scripts). I did not edit, create,
  delete, install, migrate or seed anything in `backend/`; the only interaction was starting `node src/server.js` and calling its HTTP
  API as the frontend does. I stopped that process afterwards.
- While I worked, the repository was reorganised by its owner: commit `0ff4ed9 "create folder Backend"` (04:02) moved the backend into
  `backend/` and includes four small hardening edits (`server.js` startup errors, `errorHandler.js`, `toAppError.js`, `logger.js`).
  Those are not mine; they do not change the HTTP contract this frontend relies on (the new mapping returns `503 SERVICE_UNAVAILABLE`,
  a code already handled).
- Final check: outside `frontend/`, the working tree is identical to commit `0ff4ed9`; the only untracked path is `frontend/`.
  Nothing in `frontend/` has been committed.
