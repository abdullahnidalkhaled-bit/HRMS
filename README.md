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
psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 \
     -v app_pw="$(openssl rand -base64 32)" -f prisma/db-roles.sql   # the restricted hr_app role; the password is generated
                                                                #  here, never stored in a file: put the same one in DATABASE_URL
node prisma/seed.js                                             # the first ADMIN, from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD
```

The seed applies the same rules as creating a user through the API: the e-mail is trimmed and lower-cased and the
password must meet the password policy (8 to 128 characters, at least one letter and one digit); a weak or
missing password stops it with an explanation. It never prints the password.

**Start it.**

```bash
npm start                  # node src/server.js: http://localhost:3000, probes: GET /health/live and GET /health/ready
```

Then use the [Postman collection](#postman) to try the API.

## Testing

| Command | What it runs | Needs |
|---|---|---|
| `npm test` | everything below | PostgreSQL (see next) |
| `npm run test:unit` | tests that need no database: configuration parsing and validation, token and password-hash logic, rate-limit logic, server timeouts and shutdown, the migration checker, `.env.example` / Postman / README / CI consistency | nothing |
| `npm run test:integration` | the real app on a real PostgreSQL: login, the authorization matrix, privilege escalation, the organization tree, attendance (check-in/out, concurrency, forgotten sessions, admin corrections, the cleanup job), JWT attacks, constraints | PostgreSQL |
| `npm run check:syntax` | parses every JavaScript file (there is no ESLint in this project) | nothing |
| `npm run audit:prod` | `npm audit --omit=dev` | network |

**The test database.** Integration tests never skip: with no reachable PostgreSQL they FAIL with instructions.

```bash
npm run db:test:up         # Docker: a disposable PostgreSQL 18 on 127.0.0.1:54329; the restricted role hr_test (password and database: hr_test)
                           #   and the superuser postgres (password hr_test) for the few tests that need it, see below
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

**Layout** (`tests/`): `auth/` (login, hashing and overload, password reset, forced password change), `authorization/`
(the matrix: every route x anonymous, EMPLOYEE, MANAGER, ADMIN), `users/` (privilege escalation, last administrator, seed),
`org-units/` (hierarchy, cycles, moves, role-specific tree and its cache), `attendance/` (check-in/out, forgotten sessions,
corrections, the database clock, company time zone and DST), `audit/` (same-transaction audit rows, redaction, append-only),
`database/` (migrations on a clean database and on an upgrade, protected indexes and constraints, case-insensitive unit
names, hierarchy lock, indexes, `db-roles.sql`, the migration checker), `operations/` (shutdown, probes, HTTPS, logging,
request ids, metrics), `performance/` (statements per request), `security/` (JWT claims and revocation, password hashing,
configuration, timeouts, rate limits, `.env.example`), `integration/` (project files), `support/` (helpers). Files ending in `.unit.test.js` need no database, `.integration.test.js` do.

No test is marked `todo` or skipped: the two known gaps that used to be listed (audit finding SEC-2: a token without
`exp` was accepted, tokens were not revoked on a password change) are fixed and tested.

### Tests that need administrative rights (`db-roles`, append-only audit trail)

Two test files must create **databases and roles**: `tests/database/db-roles.integration.test.js` runs the real
`prisma/db-roles.sql` against a temporary database and checks what the application role it creates may and may not do, and
`tests/audit/append-only.integration.test.js` creates two temporary roles. The ordinary `TEST_DATABASE_URL` role (which may only
use one test database) is **never elevated** for this: these tests use a second connection.

| Variable | Required | What |
|---|---|---|
| `TEST_DATABASE_URL` | for every integration test | the ordinary, restricted test connection (a database named `*_test`) |
| `TEST_ADMIN_DATABASE_URL` | for these two files | a **superuser** of a **disposable** PostgreSQL, on the same server as `TEST_DATABASE_URL`. Database: `postgres`, `template1` or `*_test` |
| `PSQL` | if `psql` is not on the `PATH` | the full path of the `psql` client |
| `ALLOW_REMOTE_TEST_DB` | only for a remote throw-away server | `true` |

Why a superuser: the test creates and drops its databases and roles, reads the stored password hash (`pg_authid`), and plays the
migration owner that runs `db-roles.sql`, which PostgreSQL 16 and later only lets a superuser run (even `ALTER ROLE ... NOSUPERUSER`
is refused otherwise). The administrator is **not** used to check application permissions: every "may it / may it not" assertion runs
as the temporary application role, which logs in with its own password. Without any of these variables the tests use the Docker
instance of `npm run db:test:up`, which has exactly these two roles: the superuser `postgres` (the administrator) and a **restricted**
`hr_test` (owner of its one database, no administrative attribute; `docker/postgres-test/01-roles.sql`). CI does the same and fails
the job if the administrator is not a superuser or the ordinary role is not restricted, so the suite never runs everything as a
superuser by accident. Both URLs must point to the same server (the helper refuses otherwise).

**Windows, Git Bash** (replace the passwords; use the PostgreSQL you can throw away, not your development database):

```bash
export PSQL='/c/Program Files/PostgreSQL/18/bin/psql.exe'
export TEST_DATABASE_URL='postgresql://hr_test:<hr_test password>@127.0.0.1:5432/hr_test'
export TEST_ADMIN_DATABASE_URL='postgresql://postgres:<postgres password>@127.0.0.1:5432/postgres'
npm test                                                  # everything
node --test tests/database/db-roles.integration.test.js   # only the role script (47 tests)
```

If the restricted role does not exist yet (run once as the superuser, with your own password):
`CREATE ROLE hr_test LOGIN PASSWORD '...'; CREATE DATABASE hr_test OWNER hr_test;`

**Safety.** Before anything is created the helper (`tests/support/admin.js`) refuses an unsafe target: a non-local host (unless
`ALLOW_REMOTE_TEST_DB=true`), a database containing `hr_system`, anything that looks like production, the very database named by
`DATABASE_URL` / `MIGRATE_DATABASE_URL`, and any database that is neither a maintenance database nor named `*_test`. Databases and
roles it creates have generated names (`hr_tmp_..._<pid>_<random>`) that are checked again before every `DROP`; only what the run itself
created is dropped (in `after` hooks, also when the setup fails halfway); every identifier is quoted; `psql` is started with an argument
array (no shell, so `C:\Program Files\...` works) and passwords reach it through `PGPASSWORD`, not the command line. A missing
`TEST_ADMIN_DATABASE_URL`, a `psql` that cannot be found or an administrator that is not a superuser **fails with instructions**; these
tests never skip silently. `psql` is looked up in `PSQL`, then on the `PATH` (the ubuntu runners of GitHub Actions have it).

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
  no `DROP`/`ALTER`/`CREATE`, no `DELETE` on `User` or `Attendance` (users are deactivated, not deleted), and only
  `SELECT` + `INSERT` on `AuditLog` (an append-only trail; a trigger refuses `UPDATE`/`DELETE` for everybody else too).

Setup: run the migrations first, then `prisma/db-roles.sql` as a **superuser** (normally `postgres`, which is also the owner; PostgreSQL 16 and later refuse the script to a role that only has `CREATEROLE`). **The password is not in the file**; it is passed
on the command line, so it is never committed:

```bash
psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -v app_pw="$(openssl rand -base64 32)" -f prisma/db-roles.sql
# optional: -v app_role=hr_app   -v db_name=hr_system
```

The script is safe to run again (that is how the password is rotated: run it with a new `app_pw`, then change `DATABASE_URL`).
It also:

- revokes `CREATE` on the `public` schema from everybody (`PUBLIC`), so no role can create objects there;
- sets limits on the role: `statement_timeout = 5s`, `lock_timeout = 3s`, `idle_in_transaction_session_timeout = 10s`;
- sets **default privileges** so that tables created by later migrations get `SELECT, INSERT, UPDATE` for `hr_app`
  automatically (grant `DELETE`, or restrict a table, explicitly in the migration that creates it), while `AuditLog` stays append-only;
- gives it no access to `_prisma_migrations` and no superuser, create-role or create-database rights.

**Connection settings** (in the `DATABASE_URL` query string): `sslmode=require` is **required in production** (the server
refuses to start without it unless `DATABASE_ALLOW_NO_TLS=true`, a visible decision for a database on the same host or a
private network). Size `connection_limit` as `(PostgreSQL max_connections - reserved) / application instances` and set
`pool_timeout`; see `.env.example`.

## Authentication and authorization (hand-written)

- **Passwords:** `crypto.scrypt` with a random 16-byte salt per password, compared with `timingSafeEqual`
  (details in [Password hashing](#password-hashing)).
- **Tokens:** HS256 JWT implemented with `crypto.createHmac` (`src/utils/token.js`).
  Only our own header is accepted (blocks `alg: none`), the signature is compared in constant time, and the claims are
  validated strictly (see [Tokens and revocation](#tokens-and-revocation)).
- **Authentication middleware:** verifies the token, then loads the user from the database on every request
  (one query, no cache), so deactivation, role changes and revocation take effect on the very next request.
- **Authorization:** role based (`ADMIN`, `MANAGER`, `EMPLOYEE`) via `authorize(...roles)`, plus resource-level
  checks in services (an employee only sees themselves, a manager only users inside their unit tree).
- **Login:** one generic error for wrong email or wrong password, a dummy hash is verified for unknown emails
  to keep response time similar, and login is rate limited in three layers (see [Rate limiting](#rate-limiting)).

### Tokens and revocation

A token carries `sub` (user id), `tv` (the user's **token version**), `iss`/`aud` (`JWT_ISSUER`/`JWT_AUDIENCE`: a token
of another environment is refused), `iat` and `exp`. A token without an integer `exp`, with a wrong issuer or audience,
or with an unexpected header is never valid.

Revocation: every request compares `tv` with `User.tokenVersion` in the database. The version is incremented **in the same
transaction** as the change that must end old sessions: a password change or reset, a role change, a deactivation, and
`POST /api/auth/logout`. All tokens of that user stop working at once (401 on the next request); other users are not
affected, and reactivating an account does not bring old tokens back. Logging out therefore ends the user's sessions on every device.

Key rotation (no downtime): put the **old** secret in `JWT_PREVIOUS_SECRETS`, the new one in `JWT_SECRET`, deploy.
New tokens use the new secret; tokens signed with a listed old secret still verify (and are still subject to `tv` and `exp`)
until they expire. Remove the old secret after `TOKEN_TTL_SECONDS`. The signature is compared against every key in
constant time. To end all sessions at once instead, replace `JWT_SECRET` without listing the old one.

### Password hashing

Hashes look like `scrypt$N$r$p$<salt hex>$<hash hex>`, so the cost can be raised later without breaking old hashes.
Passwords are Unicode-normalized (NFKC) before hashing, so the same visible password typed on two keyboards matches.

- **Old hashes** (`<salt>:<hash>`, from before this format) still verify, and are replaced by a new-format hash after the user
  logs in successfully; a hash whose parameters are below the current cost is upgraded the same way. A malformed or
  tampered stored hash makes the check return "wrong password" (it never throws, never allocates memory it was told to).
- **Cost:** `PASSWORD_SCRYPT_LOG2_N` (default 16: 64 MiB, a few hundred milliseconds). Choose the value for **your** server with
  `npm run bench:password`.
- **Overload protection:** scrypt runs on the libuv thread pool (4 threads shared with file and DNS work). At most
  `PASSWORD_HASH_CONCURRENCY` hashes run at once and at most `PASSWORD_HASH_QUEUE_LIMIT` wait; a request beyond that
  receives **503 `SERVICE_BUSY`** with `Retry-After` immediately instead of queuing without limit. The rate limiters
  (see [Rate limiting](#rate-limiting)) are the first line of defence; this is the second.

### Password reset

1. `POST /api/auth/forgot-password` `{ "email" }` always answers **202** with the same body, whether the e-mail exists, is
   inactive, or is unknown, and always takes at least `PASSWORD_RESET_MIN_RESPONSE_MS`, so neither the response nor its
   duration reveals whether an account exists. For a real, active account a random 256-bit token is created; **only its hash is
   stored** (so a database leak does not leak usable links); an older unused token of the same account is invalidated.
2. The link `PASSWORD_RESET_URL?token=…` is handed to the mail boundary `src/utils/mailer.js`. The token is **never returned
   by the API and never logged** (except by the development-only `MAIL_TRANSPORT=console`, which is refused in production).
3. `POST /api/auth/reset-password` `{ "token", "password" }` accepts a token **once**, for `PASSWORD_RESET_TTL_MINUTES`
   (default 30; measured on the application server's clock, so keep your servers on NTP). Any invalid, expired or already
   used token gets the same 400 `INVALID_RESET_TOKEN`.
   The new password must meet the password policy; success revokes **all** tokens of the user. Two simultaneous requests with
   the same token: exactly one succeeds.

Both endpoints have their own rate limits (`PASSWORD_RESET_LIMIT` per `PASSWORD_RESET_WINDOW_SECONDS`).

**There is no mail provider in this project.** With the default `MAIL_TRANSPORT=none` nothing is sent, so nobody receives a
link until you connect one. Connect it once at startup, for example in `src/server.js`:

```js
require("./utils/mailer").setTransport(async ({ to, subject, text }) => {
  await yourProvider.send({ to, subject, text }); // SES, SendGrid, SMTP...
});
```

**Administrator-set passwords.** When an ADMIN changes another user's password, that user's tokens are revoked and
`mustChangePassword` becomes true: after logging in, every endpoint except `GET /api/auth/me`, `POST /api/auth/logout`
and `PATCH /api/users/<own id>` (where they set their own password) answers 403 `PASSWORD_CHANGE_REQUIRED` until they
choose their own password. A password a user chooses themselves (or sets through a reset link) is final.

**Last administrator.** The system refuses (409 `LAST_ADMIN`) to deactivate or demote the last active ADMIN. The count and the change
happen under a PostgreSQL advisory lock, so two administrators removing each other at the same moment cannot leave the
system without one.

### Audit log

`AuditLog` records who changed what: user creation, role/status/organization changes, password changes and resets, session
revocation, organization-unit creation/rename/move/deletion, attendance corrections. A row is written **in the same
transaction** as the change: if either fails, neither exists. Each row has the actor, the affected user, the entity, the
action, `before`/`after` (only allow-listed fields; passwords, hashes and tokens are never stored), a reason where one is
required, and the `requestId` of the HTTP request (the `x-request-id` response header and the log lines carry the same id).
The table is append-only: `hr_app` has no `UPDATE`/`DELETE`/`TRUNCATE`, and a trigger refuses them for every other role.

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

## Operations: probes, HTTPS, shutdown, logs, metrics

**Health probes** (plain HTTP, no authentication, no rate limit, answered *before* the HTTPS enforcement because load
balancers probe over plain HTTP):

| Probe | Answers | Use it as |
|---|---|---|
| `GET /health/live` (and the older `GET /health`) | 200 `{"status":"ok"}` while the process runs | liveness: restart the container if it fails |
| `GET /health/ready` | 200 `{"status":"ready"}`; **503** if PostgreSQL does not answer within 3 s, or while the process is shutting down | readiness: take the instance out of rotation if it fails |

**HTTPS (production).** TLS ends at the reverse proxy; the app trusts `X-Forwarded-Proto` only as far as `TRUST_PROXY` says.
A request that arrives over plain HTTP has already sent its credentials in the clear, so the API **refuses** it with
**426 `HTTPS_REQUIRED`** (a redirect would make the client send them again); only page loads (`GET`/`HEAD` outside `/api`)
are redirected (308) to `https://PUBLIC_HOST`. Production sends `Strict-Transport-Security` (`max-age` =
`HSTS_MAX_AGE_SECONDS`, default 180 days, `includeSubDomains`; no `preload`: preloading is a decision to make deliberately for the whole domain).
Development sends no HSTS header.

**Graceful shutdown** (`SIGTERM`, `SIGINT`): the server stops accepting connections, `/health/ready` starts answering 503,
requests in flight finish, idle keep-alive connections are closed, Prisma is disconnected once, and the process exits **0**.
If that takes longer than `SHUTDOWN_TIMEOUT` (default 15 s; keep it below your orchestrator's grace period) the remaining
connections are cut and it exits **1**. An uncaught exception or unhandled rejection also starts a shutdown (exit 1) after
logging it: a process in an unknown state does not keep serving. `KEEP_ALIVE_TIMEOUT` (default 65 s) must be **longer** than
the idle timeout of the load balancer in front (an AWS ALB uses 60 s), or the balancer reuses a connection Node has just closed
and users see sporadic 502s. On Windows real signals cannot be delivered to a Node process, so the shutdown code is tested
through an injectable signal source rather than by sending signals.

**Logs** are JSON, one object per line, on stdout (`LOG_LEVEL`; silent in tests). Each request logs the method, the route
*pattern* (`/api/users/:id`, never the real URL), status, duration in ms, the request id, and the authenticated user id.
Query strings, headers and bodies are not logged; `authorization`, `cookie`, `password`, `token` and similar fields are redacted
as a second layer. Errors are logged by type, code and stack frames only: **a Prisma error message contains the query and
its arguments (e-mail addresses, names) and is never written to the log or the response.**

**Request ids.** Every response carries `x-request-id`. A well-formed id sent by a gateway (8 to 128 characters of
`A-Za-z0-9._-`) is kept, otherwise one is generated. The same id is in every log line of the request and in the audit rows it
writes, so a user's "request id: …" leads to everything that happened.

**Metrics.** `GET /metrics` (Prometheus text format) does not exist (404) unless `METRICS_TOKEN` is set, and then answers only
a caller that sends `Authorization: Bearer <METRICS_TOKEN>` (401 otherwise). Keep it on an internal network: over plain HTTP
the token is not encrypted. It exposes the default Node.js process metrics, `http_requests_total`,
`http_request_duration_seconds` and `http_errors_total` (labels: method, route pattern, status), `hr_database_up`,
`hr_shutting_down` and the password-hashing gauges (`hr_password_hash_active|queued|rejected`).

## Forgotten check-outs and attendance corrections

An employee who forgets to check out must not be locked out of attendance, and the system must not invent a 60 hour working day when they finally do.

**Rules** (the project has no shift or working-hours policy, so these two numbers are the policy; the defaults are an example that needs a business decision):

| Variable | Default | Meaning |
|---|---|---|
| `ATTENDANCE_STALE_AFTER_HOURS` | 16 | an open session this old (or older) is *forgotten* and no longer blocks a new check-in |
| `ATTENDANCE_AUTO_CLOSE_AFTER_HOURS` | 8 | the system closes a forgotten session at check-in + this many hours (never earlier than the check-in, never later than the moment it is closed). Must not exceed the stale threshold |

Both are whole hours between 1 and 720; anything else stops the startup.

- **Check-in** (`POST /api/attendance/check-in`): the normal case is a single `INSERT`; the partial unique index (one open session per employee) is the guard, so simultaneous check-ins of one employee are decided by the database: one wins, the others get `409 ALREADY_CHECKED_IN`. Only when the index refuses is the open session examined: one younger than the threshold stays a `409`; a forgotten one is closed (`checkOutAt` = check-in + 8 h, `autoClosed = true`, the original `checkInAt` untouched) and the new session is opened, in one transaction, so if anything fails nothing changes.
- **Check-out** (`POST /api/attendance/check-out`) on a forgotten session closes it the same way (`autoClosed = true`) instead of recording days of work.
- Responses and lists now show `autoClosed` (closed by the system) and `correctedAt` (touched by an admin). A normal check-out has both empty/false. The database also refuses an `autoClosed` session without a check-out.

### Time zone and clock

- **One clock: PostgreSQL's.** `checkInAt`, `checkOutAt` and the moment of a correction come from the database (`now()`), never from the Node.js process, so several app instances (or an instance whose clock was stepped) cannot produce a check-out earlier than its check-in, and the cutoffs of the forgotten-session rules use the same clock. The columns are `timestamp without time zone` holding **UTC**; the conversion is explicit (`now() AT TIME ZONE 'UTC'`), so it does not depend on the time zone setting of the database server or session. Keep the application servers on NTP anyway (token and reset-link expiry still use the application clock).
- **`workDate` is the calendar day in the company's time zone**, `COMPANY_TIMEZONE` (IANA name such as `Asia/Riyadh` or `America/New_York`; default `UTC`; an invalid name stops the startup). A check-in at 22:30 UTC belongs to the **next** day for `Asia/Riyadh` (UTC+3). Daylight saving time is handled by PostgreSQL's time zone database (`hr_work_date(timestamp, tz)`), so a 23-hour or 25-hour day is the right day. The server's own time zone is never used.
- **Changing `COMPANY_TIMEZONE` affects new sessions only.** Existing `workDate` values are history and are **not rewritten**; a report that spans the change sees both rules. It is a company-wide setting: per-employee or per-unit time zones are not implemented.
- The `from`/`to` filters of the list endpoints compare with `workDate` (a plain date, `YYYY-MM-DD`).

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

## Deploying schema changes

```bash
npx prisma migrate deploy      # as the owner (MIGRATE_DATABASE_URL)
```

Migrations are only ever **added**; an applied migration file is never edited. What the later ones do:

| Migration | Changes |
|---|---|
| `…105430_attendance_auto_close_and_audit_log` | `Attendance.autoClosed`, `Attendance.correctedAt`, the `AuditLog` table |
| `…121036_security_tokens_audit_and_password_reset` | `User.tokenVersion` (token revocation), `User.mustChangePassword`, the `PasswordResetToken` table, `AuditLog.requestId`, the append-only trigger and privileges of `AuditLog` |
| `…121119_orgunit_name_uniqueness_ci` | case-insensitive unique names of organization units (see below) |
| `…121332_attendance_user_indexes_and_work_date` | the attendance and user indexes (including `pg_trgm` search indexes) and the SQL function `hr_work_date` |

**Before deploying `…orgunit_name_uniqueness_ci`.** It makes sibling names unique ignoring case ("Sales" and "sales" under
the same parent are the same name). If such duplicates already exist the migration **stops with the list of them and
changes nothing**: nothing is renamed or deleted automatically. Rename the duplicates, then run `migrate deploy` again.
A migration that stopped is recorded as failed, and Prisma refuses to continue until you run
`npx prisma migrate resolve --rolled-back <migration folder name>` (this only fixes the bookkeeping).

**Every token issued before the deploy stops working** (tokens now carry a version and an issuer): users log in again.
Existing password hashes keep working and are upgraded to the new format at the user's next login.

`npm run check:migrations` is a static safety check for the migration files (destructive statements, changes to applied
migrations, the protected `Attendance_one_open_per_user` index and `CHECK` constraints); CI runs it on every pull request.
To compare a database with `schema.prisma`:
`npx prisma migrate diff --from-url "$MIGRATE_DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --script`.
Its only expected output is `DROP INDEX "User_email_trgm"` and `DROP INDEX "User_name_trgm"`: Prisma cannot describe
`pg_trgm` indexes, so they exist only in the migration SQL (the same is true of the partial indexes, which Prisma ignores).

## Endpoints

All routes except the public ones below require `Authorization: Bearer <token>`. Public: `POST /api/auth/login`,
`POST /api/auth/forgot-password`, `POST /api/auth/reset-password`, the probes `GET /health`, `GET /health/live`,
`GET /health/ready`, and `GET /metrics` (which has its own bearer token and exists only when `METRICS_TOKEN` is set).

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | /api/auth/login | public | Sign in, returns token and `user` (includes `mustChangePassword`) |
| GET | /api/auth/me | any | Current user |
| POST | /api/auth/logout | any | Revokes **all** tokens of the user (204) |
| POST | /api/auth/forgot-password | public | Sends a reset link; always answers 202, whether or not the e-mail exists |
| POST | /api/auth/reset-password | public | Sets a new password with the token of the link; revokes all tokens |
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
- UUID primary keys; unique email; sibling organization units cannot share a name **ignoring case** (two partial unique
  indexes on `lower(name)`: one per parent, one for root units, so `NULL` parents are covered too).
- All relations use `onDelete: Restrict`, so the database itself refuses to delete units with children or users,
  and users with attendance history. Users are deactivated, not deleted.
- Raw SQL added to the migration:
  - `UNIQUE INDEX ... ON "Attendance"("userId") WHERE "checkOutAt" IS NULL` -> only one open check-in per user,
    even under concurrent requests.
  - `CHECK ("checkOutAt" IS NULL OR "checkOutAt" >= "checkInAt")`, and `CHECK` that an auto-closed session has a check-out.
  - The case-insensitive organization-unit name indexes, the `pg_trgm` GIN indexes for the user search, the append-only
    trigger of `AuditLog` and the SQL function `hr_work_date`. Prisma cannot describe these; `schema.prisma` has comments
    pointing to the migrations, and `npm run check:migrations` refuses a migration that drops the protected ones.
- Indexes added for the real queries: `Attendance(userId, workDate)`, `Attendance(userId, checkInAt DESC)`,
  `Attendance(checkInAt DESC)`, `User(createdAt DESC)`, `AuditLog(requestId)`, and trigram indexes on `User(name)` and
  `User(email)` for the `search` filter (`ILIKE '%…%'`).
- **Hierarchy changes are serialized.** Creating, moving and deleting organization units takes one transaction-level
  advisory lock, so two administrators cannot each make a move that is valid alone and together creates a cycle.

## Edge cases handled

- **Users:** duplicate email (409), unknown org unit (400), non-admins cannot change role, email, status or unit,
  admin cannot change own role or deactivate self, the last active admin cannot be removed (409 `LAST_ADMIN`, race-safe),
  changing own password requires the current one, inactive users cannot log in and their tokens stop working, and a
  role change, a password change or a deactivation revokes the user's tokens at once.
- **Org units:** no self-parent, no cycles (recursive CTE over the subtree, serialized by an advisory lock so concurrent
  moves cannot create one), duplicate sibling names ignoring case (also for root units), delete blocked while the unit has
  children or users. `GET /api/org-units/tree` is computed **per role**: an EMPLOYEE gets only their own unit, a MANAGER
  only their subtree (a recursive query with `UNION`, which also terminates on bad data), an ADMIN the whole tree, cached for
  `ORG_TREE_CACHE_SECONDS` (default 30; cleared on this instance by any hierarchy change; other instances see a change after at most
  that many seconds). The cache holds only the administrator's view and is never used for other roles.
- **Attendance:** no second check-in while one is open, no check-out without check-in, race conditions covered
  by the partial unique index and a conditional update (check-in is one `INSERT`, check-out one `UPDATE … RETURNING`),
  timestamps from the database clock, `workDate` in the company time zone, date filters validated (real calendar dates, `from <= to`).

## Security measures

`helmet` (+ HSTS in production), HTTPS-only API in production (426), CORS, 10 kb body limit, layered rate limits (login: per IP, per IP + email, per account; password recovery has its own limits),
revocable, issuer/audience-bound tokens with key rotation, versioned scrypt hashes with bounded concurrency, an append-only audit trail with
request ids, least-privilege database roles with TLS, structured logs that never contain secrets or personal data, strict zod validation on every input
(unknown fields are rejected, which prevents mass assignment), UUID validation on path params,
Prisma parameterized queries (the one raw query uses a tagged template, so it is parameterized too),
password hashes never selected in responses, internal errors never leaked (single error format
`{ "error": { "code", "message", "details" } }`).

## Assumptions and known limitations

- Timestamps are stored as UTC in `timestamp without time zone` columns (a move to `timestamptz` is a separate, deliberate migration that was not combined with the clock fix). `workDate` follows the company time zone (`COMPANY_TIMEZONE`); there is one time zone per installation.
- HTTPS is not terminated by the app. In production it must run behind a TLS-terminating reverse proxy (e.g. Caddy or Nginx) with `NODE_ENV=production`, `PUBLIC_HOST`, `JWT_ISSUER` and `JWT_AUDIENCE` set; the app then trusts the proxy (`TRUST_PROXY`, see [Trusted proxies](#trusted-proxies)), answers the API over plain HTTP with 426 and redirects page loads to HTTPS (see [Operations](#operations-probes-https-shutdown-logs-metrics)).
- In production the rate limit counters need a shared store (`REDIS_URL`), or an explicit `RATE_LIMIT_STORE=memory` that is only correct for a single instance (see [Shared store](#shared-store)).
- The forgotten-session rules are the audit's example numbers (16 h / 8 h), not a company policy: confirm them (and whether night shifts or per-unit hours are needed). Only the check-out can be corrected; correcting a check-in, reopening a session or an audit of the automatic closures are not implemented.
- Tokens are revoked per **user** (all tokens at once), not individually: there is no "log out this device only".
- **Password reset needs a mail provider.** None is configured (`MAIL_TRANSPORT=none`), so no reset mail is sent until `setTransport` is connected (see [Password reset](#password-reset)).
- The administrator organization tree is cached per instance for up to `ORG_TREE_CACHE_SECONDS`: in a multi-instance deployment another instance can show a stale tree for that long. Set it to `0` to disable the cache.
- Metrics and the password-hashing gauges are per process; aggregate them in your monitoring system.
- The reset-token expiry and JWT expiry use the application clock (NTP), unlike attendance, which uses the database clock.
- Tests: see [Testing](#testing). Redis is covered only against a stand-in (point `TEST_REDIS_URL` at a Redis to run the same contract tests on it). Node 22 and 24 are exercised by CI only; development and the local verification used Node 26.
