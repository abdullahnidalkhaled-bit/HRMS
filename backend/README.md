# Mini HR System (REST API)

Back-end for a small HR system: users with hand-written authentication and authorization,
a hierarchy of organizational units, and attendance tracking.

**Stack:** Node.js, Express, PostgreSQL, Prisma 6.

## Prerequisites

| Tool | Version | Used for |
|---|---|---|
| Node.js | 22 or newer (`engines` in `package.json`; development was done on 26) | the app |
| npm | the one that comes with Node | `npm ci` installs exactly what `package-lock.json` says |
| PostgreSQL | 19 (the development database, and the version every migration and test of Phase 1 was verified with: 19.0). PostgreSQL 18 was named here before and is **not** tested: no Docker, CI or deployment file declares it any more, so it is not a supported target | the database |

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
| `DATABASE_URL` | the connection the **running app** uses (a `postgresql://` URL): the **restricted application role** (`hr_app`), see [Database roles](#database-roles) |
| `MIGRATE_DATABASE_URL` | the connection used **only by `prisma migrate` and the grants script**: the database owner (e.g. `postgres`), because migrations create and alter tables. The running app never uses it. The two URLs must use two different roles in any real deployment |
| `JWT_SECRET` | at least 32 random characters: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |

A missing or invalid required value stops the server at startup with a message that names it.

**Create the database.**

```bash
createdb -U postgres hr_system                                  # once, as the PostgreSQL superuser
# once: the application role (see "Database roles" below), then, after EVERY migrate deploy:
npx prisma migrate deploy                                       # the tables, indexes and constraints (as MIGRATE_DATABASE_URL)
npx prisma db execute --file prisma/db-roles.sql                # the privileges of the application role (as MIGRATE_DATABASE_URL)
node prisma/seed.js                                             # the first ADMIN, from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD
```

### Database roles

Two roles with two different jobs, never one role for both:

| Role | Purpose | Owns | Privileges |
|---|---|---|---|
| **migration role** (`MIGRATE_DATABASE_URL`, e.g. `postgres`) | runs `prisma migrate deploy` and `prisma/db-roles.sql` | the tables, functions and triggers | everything it needs for DDL; not used by the running app |
| **application role** (`DATABASE_URL`, `hr_app`) | runs every request, the seed and the cleanup job | **nothing** | only the table privileges below; no DDL, no `_prisma_migrations`, not a superuser, no `CREATEDB` / `CREATEROLE` / `REPLICATION` / `BYPASSRLS` |

The application role is created **once** by an administrator, with a password that is never written in a file:

```sql
CREATE ROLE hr_app LOGIN PASSWORD '<a long random password>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
```

`prisma/db-roles.sql` then gives it exactly the privileges of this model, takes away everything else (also what default privileges or an
earlier setup left behind), and **verifies** the effective result before it finishes (it fails, changing nothing, if the role is
powerful, owns objects, or has any privilege that is not listed). It is safe to run again, and it must be run again after every
migration that adds a table: nothing depends on `ALTER DEFAULT PRIVILEGES`, so a new table is invisible to the application until the
model says otherwise. For another role name: `PGOPTIONS="-c hr.app_role=my_role" psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/db-roles.sql`.

| Table | Privileges of the application role | Why |
|---|---|---|
| `User` | SELECT, INSERT, UPDATE | users are deactivated, never deleted |
| `OrgUnit` | SELECT, INSERT, UPDATE | units are **deactivated, never deleted**: `DELETE /api/org-units/:id` is an UPDATE of `isActive`. **No DELETE** (withdrawn by the final correction): no runtime operation deletes a unit |
| `Organization` | SELECT, INSERT | INSERT: the first-run seed and later Organization creation. **No UPDATE**: nothing in the application updates an Organization, and the "at least one (active) unit" triggers take no row lock on it (they take one advisory lock and only read; a column-level UPDATE would have sufficed for a row lock, which was measured). A later phase that renames, deactivates or reactivates Organizations adds UPDATE. Never DELETE: Organizations are deactivated |
| `SystemConfiguration` | SELECT | the business time zone: read by the attendance service, compared with every new session by the database; **changed only by the migration role** |
| `Attendance` | SELECT, INSERT, UPDATE | attendance history is never deleted |
| `AuditLog` | **SELECT, INSERT only** | append-only: **no UPDATE, no DELETE, no TRUNCATE**. The trigger `AuditLog_append_only` refuses them for everybody as well; privilege rule and trigger are two independent layers |
| `PasswordResetToken` | SELECT, INSERT, UPDATE, DELETE | created, marked used, cleaned up |
| `_prisma_migrations` and anything else | nothing | the app never reads or writes the migration history |

Role timeouts, set for this database only (`ALTER ROLE … IN DATABASE`, so they never follow the role elsewhere): `statement_timeout`
5 s (the cleanup job works in batches of 500 because of it; also Prisma's own transaction limit), `lock_timeout` 3 s (a lock wait is
normally milliseconds; a longer one means a stuck holder and failing fast is better), `idle_in_transaction_session_timeout` 10 s
(Prisma's limit is 5 s). They guard against accidents: a session can still `SET` its own value, so they are not a security boundary.
The migration role has no timeout. The migration `runtime_role_privileges` additionally fixes `Organization`, `AuditLog` and
`_prisma_migrations` for `hr_app` during a plain `migrate deploy`.

The seed applies the same rules as creating a user through the API: the e-mail is trimmed and lower-cased and the
password must meet the password policy (8 to 128 characters, at least one letter and one digit); a weak or
missing password stops it with an explanation. It never prints the password.

**Start it.**

```bash
npm start                  # node src/server.js: http://localhost:3000
```

Then use the [Postman collection](#postman) to try the API.

## Postman

Files: `postman/hr-system.postman_collection.json` (85 requests, each with tests) and `postman/hr-system.postman_environment.json`.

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


## Project structure

```
prisma/            schema, migrations, seed
postman/           Postman collection and environment
src/
  config/          env validation, Prisma client
  middlewares/     authenticate, authorize, validate, errorHandler
  modules/         auth | users | org-units | attendance
                   each: routes -> controller -> service (+ zod schemas)
  jobs/            housekeeping (close forgotten attendance sessions)
  utils/           password hashing, token, AppError, org tree helpers, pagination
```

Prisma is only called from services. Controllers only translate HTTP.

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

Key rotation (no downtime): put the **old** secret in `JWT_PREVIOUS_SECRETS`, the new one in `JWT_SECRET` and restart the app.
New tokens use the new secret; tokens signed with a listed old secret still verify (and are still subject to `tv` and `exp`)
until they expire. Remove the old secret after `TOKEN_TTL_SECONDS`. The signature is compared against every key in
constant time. To end all sessions at once instead, replace `JWT_SECRET` without listing the old one.

### Password hashing

Hashes look like `scrypt$N$r$p$<salt hex>$<hash hex>`, so the cost can be raised later without breaking old hashes.
Passwords are Unicode-normalized (NFKC) before hashing, so the same visible password typed on two keyboards matches.

- **Old hashes** (`<salt>:<hash>`, from before this format) still verify, and are replaced by a new-format hash after the user
  logs in successfully; a hash whose parameters are below the current cost is upgraded the same way. A malformed or
  tampered stored hash makes the check return "wrong password" (it never throws, never allocates memory it was told to).
- **Cost:** `PASSWORD_SCRYPT_LOG2_N` (default 16: 64 MiB, a few hundred milliseconds). Each step up doubles the time and the memory of one hash.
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
   by the API and never logged** (except by the development-only `MAIL_TRANSPORT=console`).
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
The table is append-only: a database trigger refuses `UPDATE` and `DELETE` on it.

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

The counters live in the memory of the process, so they are forgotten when it restarts.

### Configuration

All optional. Numbers accept underscores (`1_000`); an invalid value stops the startup.

| Variable | Default | Meaning |
|---|---|---|
| `LOGIN_IP_LIMIT` / `LOGIN_IP_WINDOW_SECONDS` | 120 / 60 | layer 1 |
| `LOGIN_FAILURE_LIMIT` / `LOGIN_FAILURE_WINDOW_SECONDS` | 5 / 900 | layer 2 |
| `LOGIN_ACCOUNT_THRESHOLD` | 10 | layer 3: attempts before the first cooldown |
| `LOGIN_ACCOUNT_BACKOFF_BASE_SECONDS` / `..._MAX_SECONDS` | 30 / 900 | layer 3: first and longest cooldown |
| `LOGIN_TRUSTED_IP_DAYS` | 30 | how long a successful login exempts an address from layer 3 |
| `RATE_LIMIT_IP_PER_MINUTE` / `RATE_LIMIT_USER_PER_MINUTE` | 1000 / 300 | rest of the API |

## Logging and request ids

**Logs** are JSON, one object per line, on stdout (`LOG_LEVEL`). Each request logs the method, the path (without its
query string), status, duration in ms, the request id, and the authenticated user id.
Query strings, headers and bodies are not logged; `authorization`, `cookie`, `password`, `token` and similar fields are redacted
as a second layer. Errors are logged by type, code and stack frames only: **a Prisma error message contains the query and
its arguments (e-mail addresses, names) and is never written to the log or the response.**

**Fatal errors.** An error that escapes every handler (an exception thrown from a timer or an event callback, a rejected promise nobody
awaited, an invalid configuration while the server starts) ends the process with exit code `1` after **one** JSON line: `level` 60,
`origin`, and the error's type, code and stack frames, never its message (a configuration error also says what is wrong). The process never
carries on after such an error, because its state is unknown, and nothing is awaited on the way out: PostgreSQL rolls back the transactions
that were open. The line goes to stdout for the server and to stderr for the jobs. Nothing restarts the server by itself: run it under a
process supervisor. `npm test` checks this behavior (`src/utils/processGuards.js`).

**Request ids.** Every response carries `x-request-id`. A well-formed id sent by a gateway (8 to 128 characters of
`A-Za-z0-9._-`) is kept, otherwise one is generated. The same id is in every log line of the request and in the audit rows it
writes, so a user's "request id: …" leads to everything that happened.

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
- **`workDate` is the calendar day in the company's time zone, which is a row of the database**: `SystemConfiguration.businessTimeZone` (an IANA name such as `Asia/Riyadh` or `America/New_York`; default `UTC`). The attendance service reads it in the same `INSERT` that stores the session and stores it with the session (`timeZoneSnapshot`); the database refuses any session whose snapshot is not that zone or whose `workDate` is not the date of `checkInAt` in it, **whoever writes it**. The application role can read the row and cannot change it. `COMPANY_TIMEZONE` of earlier versions is no longer read (the server warns while it is set). A check-in at 22:30 UTC belongs to the **next** day for `Asia/Riyadh` (UTC+3). Daylight saving time is handled by PostgreSQL's time zone database (`hr_work_date(timestamp, tz)`), so a 23-hour or 25-hour day is a real day.
- **Changing the business time zone affects new sessions only.** It is done by the migration role, deliberately, with one statement (`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Asia/Riyadh';`: the name is checked against PostgreSQL's list of zones; a second row is impossible and the row cannot be deleted). Existing sessions are history: their `workDate`, `checkInAt` and `timeZoneSnapshot` are **final**, so they are not rewritten and cannot be re-dated into the new zone even by direct SQL; a report that spans the change sees both rules. **A new installation whose company is not on UTC must make this change before the first check-in** (until then a check-in in the wrong zone is refused, never recorded): the migration starts the row at the zone of the newest existing session, or `UTC` when there is none. It is a company-wide setting: per-employee or per-unit time zones are not implemented.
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

### Cleanup job

```bash
npm run attendance:close-stale        # = node src/jobs/closeStaleAttendance.js
```

Closes every forgotten session nobody has checked in over, with the same rule as above, and prints one JSON line (`found`, `closed`, `skipped`, `locked`). Exit code `0` = done (or another run was busy), `1` = failed (the error is printed as JSON on stderr).

- Run it whenever you like; the app has no built-in timer. It needs the app's environment (`DATABASE_URL`, `JWT_SECRET`, ...).
- It is safe to run twice or next to live traffic: each update is conditional ("still open"), a transaction-level advisory lock lets one run work at a time, and a failure rolls the whole run back (the next run repeats it).
- The job is housekeeping. Correctness does not depend on it, because a forgotten session never blocks a check-in anyway.

## Database migrations

```bash
npx prisma migrate dev         # while you change schema.prisma: creates and applies a new migration
npx prisma migrate deploy      # applies the existing migrations to a database (as MIGRATE_DATABASE_URL)
```

Migrations are only ever **added**; an applied migration file is never edited.

`…orgunit_name_uniqueness_ci` makes sibling organization-unit names unique ignoring case ("Sales" and "sales" under the
same parent are the same name). If such duplicates already exist the migration **stops with the list of them and changes
nothing**: nothing is renamed or deleted automatically. Rename the duplicates, run
`npx prisma migrate resolve --rolled-back <migration folder name>` (Prisma records a stopped migration as failed and
refuses to continue until then; this only fixes the bookkeeping), and run `migrate deploy` again.

To compare a database with `schema.prisma`:
`npx prisma migrate diff --from-url "$MIGRATE_DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --script`.
Its only expected output is five statements, each for an object Prisma cannot describe, so it exists only in the migration SQL:
`DROP INDEX "User_email_trgm"` and `DROP INDEX "User_name_trgm"` (`pg_trgm` indexes) and `DROP CONSTRAINT` for the three
composite same-organization foreign keys (`OrgUnit_parent_same_organization_fkey`, `User_unit_same_organization_fkey`,
`Attendance_unit_same_organization_fkey`). Partial indexes, CHECK constraints and triggers are ignored by Prisma. Never apply that
output: it would remove those objects. (Checked on a scratch schema with all 11 migrations applied.)

### Phase 1: multi-organization foundation (migrations `20261209090000` to `20261209090500`)

Six migrations, applied in order by `prisma migrate deploy`; the five earlier ones are untouched (their SHA-256 hashes are
asserted in `tests/database/migration-safety.unit.test.js`). Each one is built to be safe on an installation that already has data:

| Migration | What it does |
|---|---|
| `…super_admin_role_enum` | adds `SUPER_ADMIN` to the `Role` enum, alone in its migration because PostgreSQL cannot use a new enum value in the transaction that adds it |
| `…organization_model_and_backfill` | creates `Organization`; adds nullable `organizationId` to `User`, `OrgUnit` and `AuditLog`; creates ONE "Default Organization" (only if users or units exist) and assigns every existing user and unit to it. `AuditLog` is not rewritten |
| `…organization_referential_integrity` | `OrgUnit.organizationId` NOT NULL; foreign keys; composite foreign keys so a unit's parent and a user's unit are in the user's/unit's own Organization; root-unit names unique per Organization (replaces the global root-name index) |
| `…user_role_organization_checks` | CHECK `User_role_organization_unit_check`: `SUPER_ADMIN` has no Organization and no unit; `ADMIN` has an Organization and no unit; an active `MANAGER`/`EMPLOYEE` has an Organization and a unit. An **inactive** `MANAGER`/`EMPLOYEE` without a unit stays valid (the legacy accounts); no placeholder unit is invented |
| `…organization_requires_unit` | deferred constraint triggers: every Organization has at least one unit, checked at commit, safe under concurrent deletions |
| `…attendance_snapshots_and_one_session_per_workdate` | adds `organizationId`, `orgUnitId` (unknown for history, so NULL) and `timeZoneSnapshot` to `Attendance`; checks that the stored history is consistent with UTC, then writes `'UTC'` (evidence, not proof: see [Assumptions](#assumptions-and-known-limitations)); keeps **every** duplicated row and marks all but the earliest of each user-day as `legacyMultiSessionExempt`; a partial unique index then allows one non-exempt session per user per work date; a trigger forbids setting or changing the marker afterwards |

**The migrations fail closed.** Where an existing installation cannot be converted without guessing (users but no unit; two
root units with the same name in one Organization; a role/unit combination the new CHECK would reject; a time zone other than
UTC), the migration stops with a message that contains counts but no names or e-mail addresses, and changes nothing. Fix the
data, run `npx prisma migrate resolve --rolled-back <migration folder name>`, and deploy again.

### Phase 1 remediation (migrations `20261209120000` to `20261209140000`)

Six further forward-only migrations (three, then the two of the closure, then the one of the final correction). The six above are untouched: a test seals the SHA-256 of their **executable SQL** (only comments
may be corrected, and the header of the last one was, to state the historical time zone accurately).

| Migration | What it does |
|---|---|
| `…active_unit_invariant` | **an ACTIVE Organization always has at least one ACTIVE unit**, on top of "every Organization has at least one unit row". Two more deferred constraint triggers (`Organization_requires_unit_active`, `OrgUnit_organization_keeps_unit_active`) refuse, at commit: an active Organization without an active unit (creating or **re-activating** one); deactivating, deleting or moving the last active unit of an active Organization. An **inactive** Organization may have no active unit; deactivating an Organization does **not** deactivate its units. The first version of its locking (a row lock per Organization) is replaced by the single gate of `organization_check_gate`, below |
| `…attendance_work_date_consistency` | `Attendance.timeZoneSnapshot` becomes NOT NULL and a trigger makes the database refuse any row whose `workDate` is not the date of `checkInAt` in the zone of `timeZoneSnapshot` (`hr_work_date`). Without it the unique index on (`userId`, `workDate`) could be dodged by giving a second session of the day another `workDate`. The attendance service now writes the zone with every new session (the only change to the service). No historical value is read or changed |
| `…runtime_role_privileges` | for `hr_app`, if it exists: exactly SELECT, INSERT on `AuditLog` (the development database had UPDATE and DELETE), SELECT/INSERT/UPDATE on `Organization` (UPDATE is withdrawn again by `organization_check_gate`), nothing on `_prisma_migrations`. The complete model is `prisma/db-roles.sql` |
| `…business_time_zone` | the business time zone becomes **data of the database**: a one-row table `SystemConfiguration` (a singleton by a CHECK and the primary key, never deletable, its zone name validated against `pg_timezone_names`), readable but not changeable by the application role. The attendance trigger now requires `timeZoneSnapshot` = that zone and `workDate` = `hr_work_date(checkInAt, that zone)`, and makes `workDate`, `checkInAt` and `timeZoneSnapshot` of an existing session **final**. The service reads the zone from the table in the same `INSERT`. Initial value: the zone of the newest session, else `UTC`. Replaces `COMPANY_TIMEZONE` |
| `…organization_check_gate` | **one lock order** for the unit/Organization checks: they take a single advisory transaction lock (`pg_advisory_xact_lock(71540, hashtext(schema of the table))`, through `organization_check_gate`) and only read while they hold it, instead of one row lock per Organization. They cannot deadlock with each other, however many Organizations a transaction touches, and the application role no longer needs UPDATE on `Organization` (withdrawn). The gate refuses to run under REPEATABLE READ (`0A000`). Unchanged column values take no lock |
| `…orgunit_names_among_active_units` | **units are deactivated, never deleted** (final correction): the two unit-name indexes become partial, over ACTIVE units only (`OrgUnit_org_root_name_active_ci`, `OrgUnit_sibling_name_active_ci`: the name of a deactivated unit is free again, as the name of a deleted one was; among active units nothing changed), created before the old ones are dropped. And `DELETE` on `OrgUnit` is withdrawn from `hr_app`. No data is touched |

The integrity migrations check the data first and stop, with counts only, if an active Organization has no active unit or an
Attendance row has no snapshot. Recovery notes are in each file.

### Organizational units are deactivated, never deleted

The approved architecture says units are **deactivated**, never physically deleted: users, attendance sessions and the audit trail keep
pointing at them for ever. The endpoint `DELETE /api/org-units/:id` was the one place that still deleted a row; it no longer does.

| | Before | Now |
|---|---|---|
| what it does | `DELETE FROM "OrgUnit"` | `UPDATE "OrgUnit" SET "isActive" = false`: the row, its parent, its name, its users, sessions and audit rows are untouched |
| success | `204`, the unit is gone | `204`, the unit is **gone from the API**: not in the tree, `GET /:id` is `404`, it cannot be renamed, moved, used as a parent or given users (`404` / `400 INVALID_PARENT` / `400 INVALID_ORG_UNIT`), and its name is free again |
| unit with users, or with ACTIVE child units | `409 UNIT_NOT_EMPTY` with `details: { children, users }` | the same (children counts the active ones). **Employees are never moved automatically**: moving them is an explicit operation of a later phase |
| the last unit of an Organization | `409 LAST_ORG_UNIT` | the same, and an ACTIVE Organization also keeps one ACTIVE unit (`409 LAST_ORG_UNIT`, the database refuses it too, `23514`) |
| unknown id | `404` | `404` (also for a unit that is already deactivated) |
| audit | `ORG_UNIT_DELETED` | `ORG_UNIT_DEACTIVATED`, with `isActive` true before and false after |
| database | the application role could `DELETE` | it cannot (`42501`); the foreign keys (`ON DELETE RESTRICT`) remain the owner's last line of defence |

A later phase may add listing and re-activating deactivated units and may improve the unit API; it **must not bring physical deletion back
as the normal operation**. A test fails if `src/` ever deletes from `OrgUnit`. Re-activating a unit whose name an active sibling took
meanwhile is refused (`23505`) by the name index. The privilege is the only barrier against a physical delete by the owner or a
superuser: that is a deliberate act of a privileged role, as for the audit trigger.

### Concurrency, isolation and deadlocks

- **Supported isolation level: READ COMMITTED**, PostgreSQL's default and the only one the project uses (nothing sets another). The unit and
  Organization checks run at COMMIT and rely on every statement of the check seeing the newest commit; they wait for each other at the gate.
- **REPEATABLE READ is NOT supported, and the database enforces it**: a snapshot cannot contain the commit it waited for, so two transactions
  would both pass (measured: an active Organization was left with no active unit). A REPEATABLE READ transaction that deletes, deactivates or
  moves a unit, or re-activates an Organization, is refused with SQLSTATE `0A000`; changes that need no check (rename, create, activate) are not.
  **SERIALIZABLE is not part of the design either**; in the measured race PostgreSQL aborts the second transaction with `40001` and the
  invariant holds, but nothing more is claimed.
- **Lock order.** The checks take ONE lock, the advisory transaction lock `(71540, hashtext(schema of the table))`, and only READ while they
  hold it (MVCC reads never wait for a row lock): a transaction that holds it is never waiting for anything, so no circle can form among the
  checks, whatever the number of Organizations and transactions. The application's own advisory locks (hierarchy, administrators) are taken
  BEFORE it and never after. It is held until the transaction ends, so the next transaction in the queue judges a state that contains the
  commit before it. Operations that need no check (create, rename, activate a unit, deactivate an Organization) take no lock.
- **What can still deadlock** (and is not new): two transactions that take the row locks of their OWN statements in opposite orders (for
  example both update the same two units in opposite orders), and a transaction that runs the checks early with `SET CONSTRAINTS … IMMEDIATE`
  and then keeps writing while another one waits for the gate. PostgreSQL's deadlock detector aborts one of them, **SQLSTATE `40P01`**, and the
  invariant stays intact. Other SQLSTATEs an aborted transaction can show: `23514` (the invariant refused the change), `55P03` (a wait outlasted
  the role's `lock_timeout` of 3 s), `57014` (`statement_timeout`), `40001` (only if someone uses SERIALIZABLE), `0A000` (REPEATABLE READ).
- **How the application answers.** `toAppError` (the error layer) turns a deadlock or serialization failure - of a model call or a raw
  statement - into **409 `CONFLICT` with `details.retryable: true`**, and a lock-wait timeout into **503**; nothing of the PostgreSQL message is
  passed on. The transaction was rolled back completely. **There is no automatic retry**: the client is told that it may retry, the server never
  does. A framework for retrying was not added: no operation of Phase 1 needs one (the only multi-Organization operation, moving a unit, is
  serialized by the application's hierarchy lock before it reaches the database), and the checks themselves cannot deadlock.
  (Before this correction a deadlock of a model call was a generic 500: Prisma gives that error no code, so the `P2034` branch never fired.)
- What the tests show, with real transactions on separate connections: three and four concurrent deactivations commit exactly as many as
  the invariant allows; 36 transactions moving units in a cycle between three Organizations, 60 with two moves each in opposing orders, and
  100 random mixed ones: no deadlock, no violation (a measured result, not a proof for every possible workload).

**Before migrating a real database:** take a backup, rehearse on a restored copy
(`pg_dump -Fc` → create a `*_test` database → `pg_restore` → `prisma migrate deploy` there, then `db-roles.sql`), and only then run
`npx prisma migrate deploy` and `npx prisma db execute --file prisma/db-roles.sql` on the real one. Migrating `hr_system` is a
separate, deliberate step: the tests never touch it.

## Testing

```bash
npm test          # node --test: unit tests, process-guard tests and the integration tests
```

The integration tests run the real Express app (called with built-in `fetch`), the real Prisma client and a real PostgreSQL, with the
real migrations applied by `prisma migrate deploy`. They need a database that **may be thrown away**:

```bash
createdb -U postgres hr_test                                                      # once
export TEST_DATABASE_URL='postgresql://postgres:<password>@127.0.0.1:5433/hr_test'   # the MIGRATION role (port: your server's)
npm test
```

`TEST_DATABASE_URL` is always explicit (there is no default) and is refused unless: its database name ends with `_test`; its host is
local (`ALLOW_REMOTE_TEST_DB=true` overrides this, for a throw-away server only); and it is not the database in `DATABASE_URL` or
`MIGRATE_DATABASE_URL`. Each test file works in its own PostgreSQL schema, created by the migrations and dropped afterwards, so files
run in parallel and nothing outside those schemas is touched. The role needs to create schemas and the `pg_trgm` extension. Without
the variable, or without a reachable database, the integration tests **fail with instructions**; they are never skipped silently.
Credentials are never printed.

**Two roles, as in a deployment.** `TEST_DATABASE_URL` is the *migration* role: it owns the tables, applies the migrations and builds
the fixtures. The application under test (the Express app, the seed script in a child process) connects as a **restricted application
role** that receives its privileges from the real `prisma/db-roles.sql`; a superuser, or the migration role itself, is never accepted
for it, and the harness refuses to start if it is powerful. Which role:

- **Nothing to configure** (the default): the harness creates a **temporary** role `hr_it_<random>` (needs `CREATEROLE`, which the
  development superuser has) with a random password that is never printed or logged by the harness, valid for two hours, and drops it
  (with its privileges) when the test file ends. It holds no privilege in any other database.
- **An existing restricted role** (when the migration role has no `CREATEROLE`, or you prefer a fixed role): create it once, in the
  disposable test database only, and give its URL in `TEST_APP_DATABASE_URL` in your shell. It must name the same test database and a
  different user; the harness grants it the model of `db-roles.sql` in each test schema and never alters the role itself:

  ```sql
  CREATE ROLE hr_test_app LOGIN PASSWORD '<password you choose, kept in your shell, not in a file>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ```
  ```bash
  export TEST_APP_DATABASE_URL='postgresql://hr_test_app:<password>@127.0.0.1:5433/hr_test'
  ```

**PostgreSQL version.** The primary, verified target is **PostgreSQL 19**. Each run states the version it really used (`SELECT version()`):
`node --test tests/database/restricted-role.integration.test.js` prints it, with the migration role and the application role, as test
diagnostics. PostgreSQL 18 is not tested and not claimed.

| Area | Files |
|---|---|
| process-level error handling | `tests/process-guards.test.js` |
| the harness and its safety rules | `tests/integration/` |
| migrations: safety scanner, fail-closed, a legacy installation upgraded without losing a value, Organization integrity, "an Organization has a unit" and "an active Organization has an active unit" (including real concurrent transactions on separate connections), unit-name uniqueness | `tests/database/` |
| the restricted application role: the permission model table by table, AuditLog denied by privilege **and** by trigger (told apart), no DDL, no migration metadata; the grants script and its fail-closed checks | `tests/database/restricted-role…`, `tests/database/db-roles-script…` |
| N-way concurrency and lock ordering of the unit/Organization checks (3 and 4 concurrent transactions, cyclic and multi-move transfers between overlapping Organizations, random mixes, deadlock SQLSTATEs and their answer by the error layer), and the isolation levels | `tests/database/organization-lock-ordering…` |
| attendance, incl. one session per work date, the authoritative business time zone (the application role cannot change it; a correct date for another zone is refused), the `workDate` rule (time zone boundaries, DST, concurrency) and the service reading the zone from the database | `tests/attendance/` |
| roles, last administrator, privilege escalation, the role/unit rule | `tests/users/` |
| units, hierarchy, tree and cache, Organization rules | `tests/org-units/` |
| every route against anonymous / EMPLOYEE / MANAGER / ADMIN | `tests/authorization/` |

## Endpoints

All routes except the public ones below require `Authorization: Bearer <token>`. Public: `POST /api/auth/login`,
`POST /api/auth/forgot-password` and `POST /api/auth/reset-password`.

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
| DELETE | /api/org-units/:id | ADMIN | **Deactivate** an empty unit (204). The row is never deleted; to the API the unit is gone (see [Organizational units are deactivated](#organizational-units-are-deactivated-never-deleted)) |
| POST | /api/attendance/check-in | any | Start a work session |
| POST | /api/attendance/check-out | any | End the open session |
| GET | /api/attendance/me | any | Own records, filters `from, to` (YYYY-MM-DD) |
| GET | /api/attendance | ADMIN, MANAGER (own tree) | Team records, filters `from, to, userId` |
| PATCH | /api/attendance/:id | ADMIN | Correct a session's check-out, with a mandatory reason (audited) |

## Database design

- `Organization` -> its `OrgUnit`s and `User`s; `User` -> optional `OrgUnit`; `OrgUnit` -> optional parent (self relation);
  `Attendance` -> `User`. Every `OrgUnit` has an `organizationId` (NOT NULL); a user has one unless they are a `SUPER_ADMIN`.
  Composite foreign keys `(parentId, organizationId)` and `(orgUnitId, organizationId)` make it impossible to nest a unit under
  a unit of another Organization or to put a user in a unit of another Organization, whatever the application does.
- Role rules, enforced by the CHECK `User_role_organization_unit_check`: `SUPER_ADMIN` has no Organization and no unit; `ADMIN` has
  an Organization and no unit; an active `MANAGER` or `EMPLOYEE` has an Organization and a unit. (An inactive legacy
  `MANAGER`/`EMPLOYEE` without a unit is still valid.) `Organization.isActive` and `OrgUnit.isActive` exist; nothing reads them yet.
- **Every Organization has at least one unit row**, and **an ACTIVE Organization has at least one ACTIVE unit**: deferred constraint
  triggers check both at commit. Creating an Organization and its first unit in one transaction works; deleting, deactivating or
  moving the last (active) unit fails, also under concurrency (the triggers lock the Organization row first). An inactive
  Organization may have no active unit (deactivating it does not touch its units), and it can be **re-activated only while it has an
  active unit**. Deactivating a unit does not transfer its employees: that is an explicit operation of a later phase.
- `Attendance` keeps `organizationId`, `orgUnitId` and `timeZoneSnapshot` as written at check-in time. For history they are
  `NULL` / `NULL` / `UTC`: the unit at the time is not known and is not guessed. `legacyMultiSessionExempt` marks the old duplicate
  rows. **`workDate` is always the date of `checkInAt` in the zone of `timeZoneSnapshot`**: the trigger
  `Attendance_work_date_consistency` refuses an insert or a change of these three columns that breaks it, so the one-session-per-day
  index cannot be dodged with a wrong `workDate`. The snapshot must BE the business time zone of the installation, which is a row of the database (`SystemConfiguration`) that the application role cannot change; once written, `workDate`, `checkInAt` and `timeZoneSnapshot` of a session are final.
- UUID primary keys; unique email; sibling organization units cannot share a name **ignoring case** (two partial unique
  indexes on `lower(name)`: one per parent, one for root units **per Organization**, so `NULL` parents are covered too). They are
  over ACTIVE units only: the name of a deactivated unit is free.
- All relations use `onDelete: Restrict`, so the database itself refuses to delete units with children or users,
  and users with attendance history. Users and units are deactivated, not deleted (the application role cannot delete a unit).
- Raw SQL added to the migration:
  - `UNIQUE INDEX ... ON "Attendance"("userId") WHERE "checkOutAt" IS NULL` -> only one open check-in per user,
    even under concurrent requests.
  - `UNIQUE INDEX "Attendance_one_session_per_workdate" ON "Attendance"("userId", "workDate") WHERE NOT "legacyMultiSessionExempt"`
    -> one session per user per work date for every new row; the old duplicates are exempt, not deleted.
  - `CHECK ("checkOutAt" IS NULL OR "checkOutAt" >= "checkInAt")`, and `CHECK` that an auto-closed session has a check-out.
  - The case-insensitive organization-unit name indexes, the `pg_trgm` GIN indexes for the user search, the append-only
    trigger of `AuditLog`, the SQL function `hr_work_date`, the composite same-organization foreign keys, the role/organization
    CHECK, the "an Organization keeps a unit" constraint triggers and the attendance legacy-exemption guard. Prisma cannot
    describe these; `schema.prisma` has comments pointing to the migrations.
- Indexes added for the real queries: `Attendance(userId, workDate)`, `Attendance(userId, checkInAt DESC)`,
  `Attendance(checkInAt DESC)`, `User(createdAt DESC)`, `AuditLog(requestId)`, and trigram indexes on `User(name)` and
  `User(email)` for the `search` filter (`ILIKE '%…%'`).
- **Hierarchy changes are serialized.** Creating, moving and deleting organization units takes one transaction-level
  advisory lock, so two administrators cannot each make a move that is valid alone and together creates a cycle.

## Edge cases handled

- **Users:** an `ADMIN` has no unit and an active `MANAGER` or `EMPLOYEE` has one: anything else is a 400 `INVALID_ORG_UNIT`
  (also for a unit of another Organization). A role change that crosses that line names the unit in the same request (promote to
  `ADMIN` with `orgUnitId: null`; demote with the new unit). An inactive legacy account without a unit can be edited, but not
  re-activated until it has a unit. A new user belongs to the Organization of their unit (an `ADMIN`, to the installation's).
  Duplicate email (409), unknown org unit (400), non-admins cannot change role, email, status or unit,
  admin cannot change own role or deactivate self, the last active admin cannot be removed (409 `LAST_ADMIN`, race-safe),
  changing own password requires the current one, inactive users cannot log in and their tokens stop working, and a
  role change, a password change or a deactivation revokes the user's tokens at once.
- **Org units:** a unit belongs to the Organization of its parent (a root, to the installation's); moving a unit under a unit of
  another Organization is a 400 `INVALID_HIERARCHY`; deleting the last unit of an Organization, or the last **active** unit of an
  active Organization, is a 409 `LAST_ORG_UNIT`.
  No self-parent, no cycles (recursive CTE over the subtree, serialized by an advisory lock so concurrent
  moves cannot create one), duplicate sibling names ignoring case (also for root units, per Organization), delete (= deactivate, see above) blocked while the unit has
  active children or users. `GET /api/org-units/tree` is computed **per role**: an EMPLOYEE gets only their own unit, a MANAGER
  only their subtree (a recursive query with `UNION`, which also terminates on bad data), an ADMIN the whole tree, cached for
  `ORG_TREE_CACHE_SECONDS` (default 30; cleared on this instance by any hierarchy change; other instances see a change after at most
  that many seconds). The cache holds only the administrator's view and is never used for other roles.
- **Attendance:** one session per user per work date: after a check-out, a second check-in the same day is refused (409
  `ALREADY_CHECKED_IN`, the code the service uses for any unique violation; a dedicated answer is planned with the attendance
  rework). No second check-in while one is open, no check-out without check-in, race conditions covered
  by the partial unique index and a conditional update (check-in is one `INSERT`, check-out one `UPDATE … RETURNING`),
  timestamps from the database clock, `workDate` in the company time zone, date filters validated (real calendar dates, `from <= to`).

## Security measures

`helmet` (default headers, no HSTS), CORS, 10 kb body limit, layered rate limits (login: per IP, per IP + email, per account; password recovery has its own limits),
revocable, issuer/audience-bound tokens with key rotation, versioned scrypt hashes with bounded concurrency, an append-only audit trail with
request ids, structured logs that never contain secrets or personal data, strict zod validation on every input
(unknown fields are rejected, which prevents mass assignment), UUID validation on path params,
Prisma parameterized queries (the one raw query uses a tagged template, so it is parameterized too),
password hashes never selected in responses, internal errors never leaked (single error format
`{ "error": { "code", "message", "details" } }`).

## Assumptions and known limitations

- Timestamps are stored as UTC in `timestamp without time zone` columns (a move to `timestamptz` is a separate, deliberate migration that was not combined with the clock fix). `workDate` follows the company time zone (`COMPANY_TIMEZONE`); there is one time zone per installation.
- **Historical time zone.** The 28 sessions that existed before Phase 1 carry `timeZoneSnapshot = 'UTC'`. *Historical UTC is strongly supported by the available source code, configuration, and data evidence, but cannot be conclusively proven for every historical record.* The evidence: the first versions of the attendance service computed the work date with `startOfUtcDay()` (explicit UTC, not the server's zone: the development server's zone is `Asia/Damascus`); the later database function defaults to `COMPANY_TIMEZONE = UTC`, which the installation's `.env` also states, unchanged since before the last 24 sessions were written; and every stored `workDate` is the UTC date of its check-in. What it cannot show: the process environment at the moment of each write is not recorded, and these values cannot tell UTC from a zone between UTC+0 and UTC+3 (no check-in fell between 21:00 and 23:59 UTC). The migration therefore verifies only *consistency with UTC*. No historical value was recalculated or rewritten, and none will be without an explicit decision.
- **The business zone is changed by the owner, with one statement.** Nothing in the database stops a privileged role (the owner, a superuser) from disabling a trigger, truncating `SystemConfiguration` or changing the zone: that is a deliberate act of the privileged role, like dropping the audit trigger, and visible in the database log. The application role cannot do any of it. Sessions written before a change keep their zone and are final.
- **READ COMMITTED is required** by the Organization triggers (see "Concurrency, isolation and deadlocks"). REPEATABLE READ is refused by the database; SERIALIZABLE is unsupported. There is no automatic retry of a deadlock victim: it is answered as a retryable 409.
- The forgotten-session rules are the audit's example numbers (16 h / 8 h), not a company policy: confirm them (and whether night shifts or per-unit hours are needed). Only the check-out can be corrected; correcting a check-in, reopening a session or an audit of the automatic closures are not implemented.
- **One Organization per installation, for now.** The database supports several Organizations, but there is no API to create one yet:
  root units and `ADMIN` accounts are created in "the" Organization of the installation (`src/utils/organization.js`). If a second
  one is added by hand, creating a root unit or an `ADMIN` answers 500 until the multi-organization API exists.
- The frontend and Postman collection still show the old behaviour of a second check-in on the same day (a second session): the
  API now answers 409. Nothing else in the request or response shapes changed (no `organizationId` is exposed).
- Tokens are revoked per **user** (all tokens at once), not individually: there is no "log out this device only".
- **Password reset needs a mail provider.** None is configured (`MAIL_TRANSPORT=none`), so no reset mail is sent until `setTransport` is connected (see [Password reset](#password-reset)).
- The administrator organization tree is cached per instance for up to `ORG_TREE_CACHE_SECONDS`: in a multi-instance deployment another instance can show a stale tree for that long. Set it to `0` to disable the cache.
- The reset-token expiry and JWT expiry use the application clock (NTP), unlike attendance, which uses the database clock.

