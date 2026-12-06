# Mini HR System (REST API)

Back-end for a small HR system: users with hand-written authentication and authorization,
a hierarchy of organizational units, and attendance tracking.

**Stack:** Node.js, Express, PostgreSQL, Prisma 6.

## Prerequisites

| Tool | Version | Used for |
|---|---|---|
| Node.js | 22 or newer (`engines` in `package.json`; CI runs 22 and 24, development was done on 26) | the app and the tests (`node:test`) |
| npm | the one that comes with Node | `npm ci` installs exactly what `package-lock.json` says |
| PostgreSQL | 18 (the version the migrations and tests were verified with) | the database, in development and in the tests |
| Docker | optional | only to start the throw-away test database (`docker-compose.test.yml`); any PostgreSQL works instead |

## Installation

```bash
git clone <repository-url> hr && cd hr
npm ci                              # (npm install also works)
cp .env.example .env                # then edit .env, see below
```

**Configure `.env`.** `.env.example` documents every variable (what it is, its format and unit, its default,
whether it is required). The required ones are:

| Variable | What to put |
|---|---|
| `DATABASE_URL` | the connection the **running app** uses: the restricted role `hr_app` (read/write data, no `DROP`/`ALTER`, no `DELETE` on users and attendance) |
| `MIGRATE_DATABASE_URL` | the connection used **only by `prisma migrate`**: the database owner (e.g. `postgres`), because migrations create and alter tables. The running app never uses it. In a throw-away local setup both URLs may use the same user |
| `JWT_SECRET` | at least 32 random characters: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |

A missing or invalid required value stops the server at startup with a message that names it. Production also
needs `PUBLIC_HOST`, a real `JWT_SECRET` and a rate-limit store (see [Rate limiting](#rate-limiting)).

**Create the database.**

```bash
createdb -U postgres hr_system                                  # once, as the PostgreSQL superuser
npx prisma migrate deploy                                       # the tables, indexes and constraints (as MIGRATE_DATABASE_URL)
psql -U postgres -d hr_system -f prisma/db-roles.sql            # the restricted hr_app role (put your password in the file first,
                                                                #  and the same one in DATABASE_URL)
node prisma/seed.js                                             # the first ADMIN, from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD
```

**Start it.**

```bash
npm start                  # node src/server.js: http://localhost:3000, health check: GET /health
```

Then use the [Postman collection](#postman) to try the API.

## Testing

| Command | What it runs | Needs |
|---|---|---|
| `npm test` | everything below | PostgreSQL (see next) |
| `npm run test:unit` | tests that need no database: configuration parsing, rate-limit logic, server timeouts, the attendance policy, `.env.example` / Postman / README / CI consistency | nothing |
| `npm run test:integration` | the real app on a real PostgreSQL: login, the authorization matrix, privilege escalation, the organization tree, attendance (check-in/out, concurrency, forgotten sessions, admin corrections, the cleanup job), JWT attacks, constraints | PostgreSQL |
| `npm run check:syntax` | parses every JavaScript file (there is no ESLint in this project) | nothing |
| `npm run audit:prod` | `npm audit --omit=dev` | network |

**The test database.** Integration tests never skip: with no reachable PostgreSQL they FAIL with instructions.

```bash
npm run db:test:up         # Docker: a disposable PostgreSQL 18 on 127.0.0.1:54329 (user, password and database: hr_test)
npm test
npm run db:test:down       # remove it
```

Without Docker, point the tests at any PostgreSQL you can throw away:

```bash
TEST_DATABASE_URL=postgresql://postgres:secret@127.0.0.1:5432/hr_test npm test
```

Safety rules (the tests apply migrations and empty tables): the database name must end with `_test`, the host must
be local (`ALLOW_REMOTE_TEST_DB=true` overrides this for a remote throw-away database), and `.env` is never read by the
tests, so they cannot touch your development database. Every test file works in its **own PostgreSQL schema**, created
by the real migrations and dropped afterwards, so files run in parallel without touching each other's data.
`TEST_DATABASE_URL` and `ALLOW_REMOTE_TEST_DB` are shell variables, not `.env` entries.

**Layout** (`tests/`): `auth/` (login, login rate limit), `authorization/` (the matrix: every route x anonymous, EMPLOYEE,
MANAGER, ADMIN), `users/` (privilege escalation), `org-units/` (hierarchy, cycles, moves), `attendance/`,
`security/` (JWT, timeouts, rate limits, `.env.example`), `integration/` (database constraints and migrations, project
files), `support/` (helpers). Files ending in `.unit.test.js` need no database, `.integration.test.js` do.

Two tests are marked `todo` on purpose: they describe known gaps that are not fixed yet (audit finding SEC-2: a signed
token without `exp` is accepted, and tokens are not revoked on a password change). They are listed in the output but do
not fail the run; when the gap is fixed they start passing.

## Postman

Files: `postman/hr-system.postman_collection.json` (80 requests, each with tests) and `postman/hr-system.postman_environment.json`.

1. In Postman: **Import** both files.
2. Select the environment **HRMS (local)** (top right).
3. Check `baseUrl` (default `http://localhost:3000`) and make sure the API is running.
4. Make sure the admin was seeded (`node prisma/seed.js`) and that `adminEmail` / `adminPassword` in the environment
   are the `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` of your `.env` (the defaults match `.env.example`).
5. Run the collection with the **Collection Runner**, in order. Folder `0. Bootstrap` logs in as the seeded ADMIN,
   creates an organizational unit, a MANAGER and an EMPLOYEE for the run, and logs both in. The login scripts store
   the tokens in `adminToken`, `managerToken` and `employeeToken` (and `token`); they are never written in the files.
6. To try something by hand, run the Bootstrap folder once, then any request: each one already uses the token of the
   role named in its title. The `[404]` request is the only one that calls a route that does not exist.

The roles: ADMIN is the seeded account; MANAGER and EMPLOYEE are created by the Bootstrap folder with the passwords
`managerPassword` / `employeePassword` of the environment (placeholders: change them if you like). The collection can be
run again and again: every run uses its own names and e-mail addresses. From a terminal:
`npx newman run postman/hr-system.postman_collection.json -e postman/hr-system.postman_environment.json`.

## CI

`.github/workflows/ci.yml` runs on every pull request and on pushes to `main` and `develop`, with Node 22 and 24 and a
PostgreSQL 18 service container. The steps, in order, and any failing step fails the run:
`npm ci` -> `prisma validate` and `generate` -> `prisma migrate deploy` -> `npm test` -> `npm run check:syntax` ->
`npm audit --omit=dev`. Results are in the **Actions** tab of the repository and as the check on each pull request.
No repository secret is needed: the CI database credentials are throw-away values of the service container.

## Project structure

```
prisma/            schema, migrations, seed, db-roles.sql
tests/             automated tests (see "Testing")
postman/           Postman collection and environment
scripts/           check-syntax.js
.github/workflows/ CI
src/
  config/          env validation, Prisma client
  middlewares/     authenticate, authorize, validate, errorHandler
  modules/         auth | users | org-units | attendance
                   each: routes -> controller -> service (+ zod schemas)
  jobs/            scheduled housekeeping (close forgotten attendance sessions)
  utils/           password hashing, token, AppError, org tree helpers, pagination
```

Prisma is only called from services. Controllers only translate HTTP.

## Database users (least privilege)

Two PostgreSQL users are used:

- `postgres` (owner) runs migrations only, via `MIGRATE_DATABASE_URL` (Prisma `directUrl`).
- `hr_app` is what the running app connects with (`DATABASE_URL`). It can read and write data only:
  no `DROP`/`ALTER`, and no `DELETE` on `User` or `Attendance` (users are deactivated, not deleted), and only `SELECT` + `INSERT` on `AuditLog` (an append-only trail).

Setup: run the migrations first, then run `prisma/db-roles.sql` once as `postgres`.
After adding a new table in a later migration, grant `hr_app` access to it.

## Authentication and authorization (hand-written)

- **Passwords:** `crypto.scrypt` with a random 16-byte salt per password, compared with `timingSafeEqual`.
- **Tokens:** HS256 JWT implemented with `crypto.createHmac` (`src/utils/token.js`).
  Only our own header is accepted (blocks `alg: none`), signature is compared in constant time, `exp` is enforced.
- **Authentication middleware:** verifies the token, then loads the user from the database on every request,
  so deactivation and role changes take effect immediately.
- **Authorization:** role based (`ADMIN`, `MANAGER`, `EMPLOYEE`) via `authorize(...roles)`, plus resource-level
  checks in services (an employee only sees themselves, a manager only users inside their unit tree).
- **Login:** one generic error for wrong email or wrong password, a dummy hash is verified for unknown emails
  to keep response time similar, and login is rate limited in three layers (see [Rate limiting](#rate-limiting)).

## Rate limiting

`POST /api/auth/login` has three layers. They run in this order, and validation sits between the first two because the email must be trimmed and lower-cased before it is used as a key:

`ip limiter -> validate -> failure limiter -> account throttle -> controller`

| # | Layer | What it counts | Default | On excess |
|---|---|---|---|---|
| 1 | per IP | every login request from one address | 120 per 60 s | 429 |
| 2 | per IP + email | **failed** logins only (a success gives its hit back and clears the counter) | 5 per 15 min | 429 + `Retry-After` |
| 3 | per account, any address | every attempt on that email after the first `threshold` | 10 free attempts, then one probe per cooldown | 429 + `Retry-After` |

**Account throttle (layer 3).** It stops one account being attacked from many addresses. After 10 attempts without a success, only one attempt is let through per cooldown; the cooldown doubles each time: 30 s, 60 s, 120 s, 240 s, 480 s, then 900 s (15 min) at most. It is never permanent: once the attacks stop the counters are forgotten after `LOGIN_FAILURE_WINDOW_SECONDS + LOGIN_ACCOUNT_BACKOFF_MAX_SECONDS` (30 min by default). Refused requests are not counted, so hammering a throttled account does not make the cooldown longer.

**Not a lockout weapon.** An attacker could use layer 3 to keep a real employee out, so an address that logged in successfully for that account in the last 30 days (`LOGIN_TRUSTED_IP_DAYS`) is exempt from layer 3. The employee keeps working from the office or home network even while someone else is attacking their account. Layer 2 still applies to that address. An employee on a *new* network during an attack waits at most one cooldown (15 min worst case).

**What clients and attackers see.** Unknown emails, wrong passwords and deactivated users all get the same `401 INVALID_CREDENTIALS`. All counters key on the submitted email, whether or not it exists, so a 429 reveals nothing about the account. Layers 2 and 3 send no `RateLimit-*` headers and the response never contains a counter. Keys in the store hold an HMAC of the email, never the email itself.

**Rest of the API.** A coarse per-IP guard (`RATE_LIMIT_IP_PER_MINUTE`, default 1000, login excluded) runs before authentication and a per-user limit (`RATE_LIMIT_USER_PER_MINUTE`, default 300) right after it, so colleagues behind one office address do not share one budget.

### Configuration

All optional. Numbers accept underscores (`1_000`); an invalid value stops the startup.

| Variable | Default | Meaning |
|---|---|---|
| `LOGIN_IP_LIMIT` / `LOGIN_IP_WINDOW_SECONDS` | 120 / 60 | layer 1 |
| `LOGIN_FAILURE_LIMIT` / `LOGIN_FAILURE_WINDOW_SECONDS` | 5 / 900 | layer 2 |
| `LOGIN_ACCOUNT_THRESHOLD` | 10 | layer 3: attempts before the first cooldown |
| `LOGIN_ACCOUNT_BACKOFF_BASE_SECONDS` / `..._MAX_SECONDS` | 30 / 900 | layer 3: first and longest cooldown |
| `LOGIN_TRUSTED_IP_DAYS` | 30 | how long a successful login exempts an address from layer 3 |
| `LOGIN_RATE_LIMIT_FAIL_OPEN` | `false` | what login does when the store is down (see below) |
| `RATE_LIMIT_IP_PER_MINUTE` / `RATE_LIMIT_USER_PER_MINUTE` | 1000 / 300 | rest of the API |
| `RATE_LIMIT_STORE` | `redis` if `REDIS_URL` is set, else `memory` (not allowed unset in production) | where counters live |
| `REDIS_URL` | - | `redis://` or `rediss://` URL (keep it in the environment, never in git) |
| `TRUST_PROXY` | `1` in production, `false` otherwise | see below |

### Shared store

Counters must be shared by every instance, otherwise an attacker gets `N x limit` attempts by spreading requests over `N` instances, and every restart forgets everything.

- **Production:** set `REDIS_URL` (Redis 6.0 or newer; use `rediss://` over a network). The app **refuses to start** in production when neither `REDIS_URL` nor an explicit `RATE_LIMIT_STORE=memory` is set: there is no silent fallback.
- `RATE_LIMIT_STORE=memory` keeps counters inside the process. It is the default outside production and is fine for one instance, but it logs a warning in production because it is **not** shared and resets on restart.
- Expiry is handled with TTLs on every key, so nothing accumulates. Compound updates run in `MULTI/EXEC`, so they are atomic across instances.

**When the store is unreachable** (Redis down, timeout after 1 s, at most one retry):

- *Login fails closed* by default: it answers `503 SERVICE_UNAVAILABLE` (generic body, the cause only goes to the log). Brute-force protection is never silently switched off. Already issued tokens keep working. Set `LOGIN_RATE_LIMIT_FAIL_OPEN=true` if availability matters more than protection during an outage.
- The general limits (IP guard, per user) *fail open*: they log and let the request through, so a counter outage does not take the whole API down.
- A failure while clearing counters after a successful login is only logged; the login still succeeds.

### Trusted proxies

`req.ip` is the key of every IP based limit, and Express only derives it from `X-Forwarded-For` when told which proxies to believe:

| `TRUST_PROXY` | Use when |
|---|---|
| `1` (default in production) | one reverse proxy in front: Caddy, Nginx, or one load balancer |
| `2` (or more) | a chain, e.g. CDN -> load balancer -> app: the number of proxies between the internet and the app |
| `10.0.0.0/8, 192.168.1.5` | the proxies have known addresses (best option: spoofing is impossible even if the app port is reachable) |
| `false` | no proxy (default outside production) |

`true` is refused: it makes the app believe every `X-Forwarded-For` entry, so any client could choose its own IP.

Make sure the count is right, because a wrong value is a security bug in both directions: too low and every user appears as the proxy's IP (one shared budget for the whole company), too high and clients can forge their address. Then check these three things in the deployment:

1. The proxy **appends** the real client address (Nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` and `X-Forwarded-Proto $scheme`; Caddy's `reverse_proxy` does it by default).
2. With a hop count, the app port must only be reachable from the proxy (firewall / private network). Otherwise a client that connects directly is treated as the proxy and its header is believed. A list of proxy addresses removes this requirement.
3. Check what the app sees: log `req.ip` for one request from a known machine and compare.

## Forgotten check-outs and attendance corrections

An employee who forgets to check out must not be locked out of attendance, and the system must not invent a 60 hour working day when they finally do.

**Rules** (the project has no shift or working-hours policy, so these two numbers are the policy; the defaults are an example that needs a business decision):

| Variable | Default | Meaning |
|---|---|---|
| `ATTENDANCE_STALE_AFTER_HOURS` | 16 | an open session this old (or older) is *forgotten* and no longer blocks a new check-in |
| `ATTENDANCE_AUTO_CLOSE_AFTER_HOURS` | 8 | the system closes a forgotten session at check-in + this many hours (never earlier than the check-in, never later than the moment it is closed). Must not exceed the stale threshold |

Both are whole hours between 1 and 720; anything else stops the startup.

- **Check-in** (`POST /api/attendance/check-in`): one transaction. A session that is open but younger than the threshold still answers `409 ALREADY_CHECKED_IN`. A forgotten one is closed (`checkOutAt` = check-in + 8 h, `autoClosed = true`, the original `checkInAt` untouched) and the new session is opened. If anything fails, nothing changes. Simultaneous check-ins of one employee are decided by the partial unique index: one wins, the others get `409`.
- **Check-out** (`POST /api/attendance/check-out`) on a forgotten session closes it the same way (`autoClosed = true`) instead of recording days of work.
- Responses and lists now show `autoClosed` (closed by the system) and `correctedAt` (touched by an admin). A normal check-out has both empty/false. The database also refuses an `autoClosed` session without a check-out.

### Admin correction: `PATCH /api/attendance/:id` (ADMIN only)

```http
PATCH /api/attendance/6c1f0a52-8f0e-4a39-bd1b-2d3a5c7e9f10
Authorization: Bearer <admin token>
Content-Type: application/json

{ "checkOutAt": "2026-12-04T17:30:00Z", "reason": "Forgot to check out, confirmed by the team lead" }
```

| Field | Rules |
|---|---|
| `checkOutAt` | required, ISO 8601 **with** an offset (`Z` or `+03:00`); not before the session's check-in, not in the future, not after the employee's next check-in |
| `reason` | required, 3 to 500 characters after trimming |

Unknown fields are refused (`checkInAt` and `userId` cannot be changed through this route). Success: `200` with the session (`id, userId, workDate, checkInAt, checkOutAt, autoClosed: false, correctedAt`). Errors use the usual format: `400 VALIDATION_ERROR` (shape, missing reason, "Nothing to update"), `400 INVALID_ATTENDANCE_INTERVAL` (before check-in, in the future, overlapping the next session), `401`, `403 FORBIDDEN` (EMPLOYEE and MANAGER, including for their own record), `404 NOT_FOUND`, `409 CONFLICT` (the record changed since it was read, reload and retry).

Every successful correction writes an `AuditLog` row **in the same transaction**: `actorId` (the admin), `subjectUserId` (the employee), `entity = "Attendance"`, `entityId`, `action = "ATTENDANCE_CORRECTED"`, `before` and `after` (`checkInAt, checkOutAt, autoClosed, correctedAt`), `reason`, `createdAt`. If the log cannot be written the correction is not applied. Two admins editing the same record cannot overwrite each other: the update is a compare-and-swap on the values that were read, and the loser gets `409`.

### Scheduled cleanup

```bash
npm run attendance:close-stale        # = node src/jobs/closeStaleAttendance.js
```

Closes every forgotten session nobody has checked in over, with the same rule as above, and prints one JSON line (`found`, `closed`, `skipped`, `locked`). Exit code `0` = done (or another run was busy), `1` = failed (the error is printed as JSON on stderr).

- **Run it from ONE scheduler**, never from every app instance: cron, a systemd timer or a Kubernetes `CronJob`, e.g. every 15 minutes. The app deliberately has no built-in timer.
- It needs the app's environment (`DATABASE_URL` with the `hr_app` role, `JWT_SECRET`, ...). `hr_app` already has the `UPDATE` right it needs.
- It is safe to run twice or next to live traffic: each update is conditional ("still open"), a transaction-level advisory lock lets one run work at a time, and a failure rolls the whole run back (the next run repeats it).
- The job is housekeeping. Correctness does not depend on it, because a forgotten session never blocks a check-in anyway.

### Deploying the schema change

```bash
npx prisma migrate deploy      # as the owner: adds Attendance.autoClosed, Attendance.correctedAt, the AuditLog table
```

Existing rows get `autoClosed = false` and `correctedAt = NULL`. The migration also grants `hr_app` `SELECT, INSERT` on `AuditLog` when that role exists (`prisma/db-roles.sql` has the same line for fresh setups).

## Endpoints

All routes except `POST /api/auth/login` and `GET /health` require `Authorization: Bearer <token>`.

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | /api/auth/login | public | Sign in, returns token |
| GET | /api/auth/me | any | Current user |
| POST | /api/users | ADMIN | Create user |
| GET | /api/users | ADMIN, MANAGER (own tree) | List, filters: `orgUnitId, role, isActive, search, page, limit` |
| GET | /api/users/:id | self, MANAGER (own tree), ADMIN | Get one |
| PATCH | /api/users/:id | ADMIN (all fields), self (name, password) | Update |
| DELETE | /api/users/:id | ADMIN | Deactivate (soft delete) |
| POST | /api/org-units | ADMIN | Create unit (`parentId` optional) |
| GET | /api/org-units/tree | any (scoped) | Nested tree |
| GET | /api/org-units/:id | any (scoped) | One unit with counts |
| PATCH | /api/org-units/:id | ADMIN | Rename or move |
| DELETE | /api/org-units/:id | ADMIN | Delete empty unit |
| POST | /api/attendance/check-in | any | Start a work session |
| POST | /api/attendance/check-out | any | End the open session |
| GET | /api/attendance/me | any | Own records, filters `from, to` (YYYY-MM-DD) |
| GET | /api/attendance | ADMIN, MANAGER (own tree) | Team records, filters `from, to, userId` |
| PATCH | /api/attendance/:id | ADMIN | Correct a session's check-out, with a mandatory reason (audited) |

## Database design

- `User` -> optional `OrgUnit`; `OrgUnit` -> optional parent (self relation); `Attendance` -> `User`.
- UUID primary keys; unique email; unique `(parentId, name)` for sibling names.
- All relations use `onDelete: Restrict`, so the database itself refuses to delete units with children or users,
  and users with attendance history. Users are deactivated, not deleted.
- Raw SQL added to the migration:
  - `UNIQUE INDEX ... ON "Attendance"("userId") WHERE "checkOutAt" IS NULL` -> only one open check-in per user,
    even under concurrent requests.
  - `CHECK ("checkOutAt" IS NULL OR "checkOutAt" >= "checkInAt")`.

## Edge cases handled

- **Users:** duplicate email (409), unknown org unit (400), non-admins cannot change role, email, status or unit,
  admin cannot change own role or deactivate self, changing own password requires the current one,
  inactive users cannot log in and their tokens stop working.
- **Org units:** no self-parent, no cycles (recursive CTE over the subtree), duplicate sibling names
  (also for root units), delete blocked while the unit has children or users.
- **Attendance:** no second check-in while one is open, no check-out without check-in, race conditions covered
  by the partial unique index and a conditional update, date filters validated (real calendar dates, `from <= to`).

## Security measures

`helmet`, CORS, 10 kb body limit, layered rate limits (login: per IP, per IP + email, per account), strict zod validation on every input
(unknown fields are rejected, which prevents mass assignment), UUID validation on path params,
Prisma parameterized queries (the one raw query uses a tagged template, so it is parameterized too),
password hashes never selected in responses, internal errors never leaked (single error format
`{ "error": { "code", "message", "details" } }`).

## Assumptions and known limitations

- Work date and timestamps are UTC.
- HTTPS is not terminated by the app. In production it must run behind a TLS-terminating reverse proxy (e.g. Caddy or Nginx) with `NODE_ENV=production` and `PUBLIC_HOST` set; the app then trusts the proxy (`TRUST_PROXY`, see [Trusted proxies](#trusted-proxies)) and redirects any plain HTTP request to HTTPS.
- In production the rate limit counters need a shared store (`REDIS_URL`), or an explicit `RATE_LIMIT_STORE=memory` that is only correct for a single instance (see [Shared store](#shared-store)).
- The forgotten-session rules are the audit's example numbers (16 h / 8 h), not a company policy: confirm them (and whether night shifts or per-unit hours are needed). Only the check-out can be corrected; correcting a check-in, reopening a session or an audit of the automatic closures are not implemented.
- Tokens are not revocable individually (short TTL, plus the per-request user check covers deactivation).
- Two concurrent moves of org units could theoretically create a cycle; a serializable transaction would be the next step.
- Tests: see [Testing](#testing). They cover the authorization matrix, privilege escalation, the organization hierarchy, attendance concurrency, JWT attacks, the server timeouts and the rate limiting. Not covered: the password-reset flow (it does not exist), the `hr_app` privileges (the tests run as the database owner), and Redis against a real Redis server (the shared store is tested against a stand-in; point `TEST_REDIS_URL` at a Redis to run the same contract tests on it).
