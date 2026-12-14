# Mini HR System (REST API)

Back-end for a small HR system: users with hand-written authentication and authorization,
a hierarchy of organizational units, and attendance tracking.

**Stack:** Node.js, Express, PostgreSQL, Prisma 6.

## Prerequisites

| Tool | Version | Used for |
|---|---|---|
| Node.js | 22 or newer (`engines` in `package.json`; development was done on 26) | the app |
| npm | the one that comes with Node | `npm ci` installs exactly what `package-lock.json` says |
| PostgreSQL | 19 (the development database, and the version the database changes and the tests were verified with: 19.0; use the version 19 client tools `psql`, `pg_dump`, `pg_restore` for it). PostgreSQL 18 is **not** tested: no Docker, CI or deployment file declares it, so it is not a supported target. A machine can have both servers running (18 on 5432, 19 on 5433): check the port in the URL | the database |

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
| `MIGRATE_DATABASE_URL` | the connection of the **database owner** (e.g. `postgres`), used **only** to change the database (the SQL of a schema change, `prisma/schema.sql`, the grants script) and by `prisma generate` / `prisma validate` tooling. The name is historical: there are no Prisma migrations any more (see [Database](#database)). The running app never uses it. The two URLs must use two different roles in any real deployment |
| `JWT_SECRET` | at least 32 random characters: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |

A missing or invalid required value stops the server at startup with a message that names it.

**Create the database.**

A **new, empty** database is built from the structure snapshot `prisma/schema.sql` (there is no migration history: see [Database](#database)). The existing database
`hrms-system-db` is already built and is changed directly by the owner, never rebuilt.

```bash
createdb -U postgres hrms-system-db                             # once, as the PostgreSQL superuser (in SQL the hyphens need quotes: CREATE DATABASE "hrms-system-db")
# once: the application role (see "Database roles" below), then, as the owner role (MIGRATE_DATABASE_URL):
PGOPTIONS="-c check_function_bodies=off" psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/schema.sql   # tables, indexes, constraints, functions, triggers, reference rows
psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/db-roles.sql  # the privileges of the application role: after EVERY change that adds a table or a column privilege
npx prisma generate                                             # the Prisma client (also run by npm install)
node prisma/seed.js                                             # LEGACY single-Organization installs only: the first ADMIN, from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD
npm run bootstrap:super-admin                                   # a NEW installation: the first SUPER_ADMIN, once (see "SUPER_ADMIN bootstrap")
```

(`psql` reads the URL as given; if your shell does not export `MIGRATE_DATABASE_URL`, paste the owner URL. `prisma/schema.sql` creates the objects in the schema of the connection, normally `public`.
`check_function_bodies=off` is needed because the dump defines the SQL function `organization_module_effective` before the tables it reads, exactly as any `pg_dump` restore does: without it the file stops at
that function with `relation "Module" does not exist`. In PowerShell: `$env:PGOPTIONS = "-c check_function_bodies=off"`. Checked on PostgreSQL 19: 15 tables, 29 functions, 26 triggers.)

### Database roles

Two roles with two different jobs, never one role for both:

| Role | Purpose | Owns | Privileges |
|---|---|---|---|
| **owner role** (`MIGRATE_DATABASE_URL`, e.g. `postgres`) | changes the database (the SQL of a schema change, `prisma/schema.sql`) and runs `prisma/db-roles.sql` | the tables, functions and triggers | everything it needs for DDL; not used by the running app |
| **application role** (`DATABASE_URL`, `hr_app`) | runs every request, the seed and the cleanup job | **nothing** | only the table privileges below; no DDL, not a superuser, no `CREATEDB` / `CREATEROLE` / `REPLICATION` / `BYPASSRLS` |

The application role is created **once** by an administrator, with a password that is never written in a file:

```sql
CREATE ROLE hr_app LOGIN PASSWORD '<a long random password>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
```

`prisma/db-roles.sql` then gives it exactly the privileges of this model, takes away everything else (also what default privileges or an
earlier setup left behind), and **verifies** the effective result before it finishes (it fails, changing nothing, if the role is
powerful, owns objects, or has any privilege that is not listed). It is safe to run again, and it must be run again after every
change that adds a table or a column privilege: nothing depends on `ALTER DEFAULT PRIVILEGES`, so a new table is invisible to the application until the
model says otherwise. For another role name: `PGOPTIONS="-c hr.app_role=my_role" psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/db-roles.sql`.
Since Phase 10 it also covers the six subscription and module tables (below; the subscription management change of 2026-12-14 widened the column-level UPDATE of five of them: [docs/SUBSCRIPTIONS-AND-MODULES.md](docs/SUBSCRIPTIONS-AND-MODULES.md#2-the-domain-model)).

| Table | Privileges of the application role | Why |
|---|---|---|
| `User` | SELECT, INSERT, UPDATE | users are deactivated, never deleted |
| `OrgUnit` | SELECT, INSERT, UPDATE **on four columns** | units are **deactivated, never deleted**: `DELETE /api/org-units/:id` is an UPDATE of `isActive`. **No DELETE** (withdrawn by the final correction): no runtime operation deletes a unit. **UPDATE is column-level since Phase 4**: `name`, `parentId`, `isActive`, `updatedAt` (rename, move, deactivate) - the application role can never change a unit's `organizationId`, `id` or `createdAt` (42501), see "A unit never changes Organization" |
| `EmployeeUnitHistory` | **SELECT, INSERT only** | Phase 4, the employee unit history: append-only exactly like `AuditLog` and `ManagerAssignmentHistory` (privilege rule **and** trigger `EmployeeUnitHistory_append_only`, both SQLSTATE `42501`). The rows are written by a trigger of `"User"` that runs **as the invoker**, which is why the application role needs INSERT |
| `Organization` | SELECT, INSERT, UPDATE | INSERT: `POST /api/organizations` and the first-run seed. UPDATE (Phase 2): a SUPER_ADMIN renames, deactivates and re-activates Organizations; since Phase 10 also the one-way completion of the setup (`setupCompletedAt`, by the first unit). The unit and administrator triggers need none of it (they take one advisory lock and only read). **Never DELETE**: an Organization is deactivated |
| `SystemConfiguration` | SELECT | the business time zone, the snapshot cutover and (Phase 10) the accidental check-out threshold: read by the attendance service, compared with every new session by the database; **changed only by the owner role** |
| `Attendance` | SELECT, INSERT, UPDATE **on five columns** | attendance history is never deleted. UPDATE is column-level: `checkOutAt`, `autoClosed`, `correctedAt` and, since Phase 10, `voidedAt`, `voidReason` (written only by the check-out that voids an accidental session). **No DELETE**: a voided session is an audit record |
| `Module` | SELECT, UPDATE **on four columns** | the catalog of optional modules (today `ATTENDANCE`). A release adds a row; the application never does (**no INSERT**). A SUPER_ADMIN changes `name`, `description`, `isActive`, `updatedAt`; the code never changes (trigger `Module_code_is_stable`). **No DELETE** |
| `SubscriptionPlan` | SELECT, INSERT, UPDATE **on four columns** | a SUPER_ADMIN creates plans and changes `name`, `description`, `isActive`, `updatedAt` (a plan is no longer fixed); the code never changes (trigger `SubscriptionPlan_code_is_stable`). **No DELETE** |
| `PlanModule` | SELECT, INSERT, UPDATE **on two columns** | an entitlement of a plan is switched on and off (`isActive`, `updatedAt`), never deleted: the pair stays unique |
| `OrganizationSubscription` | SELECT, INSERT, UPDATE **on seven columns** | the plan and the state of an Organization's subscription: `planId`, `status` (`ACTIVE` / `SUSPENDED`), `assignedAt`, `assignedById`, `statusChangedAt`, `statusChangedById`, `updatedAt`; never deleted (`planId` NULL = no plan) |
| `OrganizationModule` | SELECT, INSERT, UPDATE **on four columns** | whether a SUPER_ADMIN activated a module for an Organization: `isEnabled`, `activatedAt`, `changedById`, `updatedAt`; never deleted |
| `OrganizationModuleException` | SELECT, INSERT, UPDATE **on three columns** | Phase 10: a grant is a row that is **never deleted**; only `revokedAt`, `revokedById`, `revokeReason` are set, once (trigger `OrganizationModuleException_guard`) |
| `AuditLog` | **SELECT, INSERT only** | append-only: **no UPDATE, no DELETE, no TRUNCATE** for this role. Two triggers, both `ENABLE ALWAYS`, refuse them for everybody as well, **the owner included**: the row-level `AuditLog_append_only` (UPDATE, DELETE) and, since the fifth database change (2026-12-14), the statement-level `AuditLog_no_truncate` (TRUNCATE, also by `CASCADE` from `"User"`, `"OrgUnit"`, `"Organization"`); privilege rule and triggers are independent layers. *Before that change the owner could TRUNCATE the trail* (a row-level trigger never fires on TRUNCATE). What stays possible: the owner (a superuser) can switch the protection off **on purpose** (`DISABLE TRIGGER`, `DROP TRIGGER`, `DROP TABLE`): [docs/AUDIT-PROTECTION.md](docs/AUDIT-PROTECTION.md) |
| `ManagerAssignmentHistory` | **SELECT, INSERT only** | Phase 3, the manager assignment history: append-only exactly like `AuditLog` (privilege rule **and** trigger `ManagerAssignmentHistory_append_only`, both SQLSTATE `42501`). The rows are written by a trigger of `"User"` that runs **as the invoker**, which is why the application role needs INSERT |
| `PasswordResetToken` | SELECT, INSERT, UPDATE, DELETE | created, marked used, cleaned up |
| anything else (also `_prisma_migrations`, if a restored dump still has that table) | nothing | the app never reads or writes it |

Role timeouts, set for this database only (`ALTER ROLE … IN DATABASE`, so they never follow the role elsewhere): `statement_timeout`
5 s (the cleanup job works in batches of 500 because of it; also Prisma's own transaction limit), `lock_timeout` 3 s (a lock wait is
normally milliseconds; a longer one means a stuck holder and failing fast is better), `idle_in_transaction_session_timeout` 10 s
(Prisma's limit is 5 s). They guard against accidents: a session can still `SET` its own value, so they are not a security boundary.
The owner role has no timeout. Verified on the live database after Phase 10: `hr_app` has **no DELETE on any table except `PasswordResetToken`**, owns nothing, cannot create objects in the schema,
and UPDATE only on the columns listed above (`prisma/db-roles.sql` checks every column of every table).

The seed applies the same rules as creating a user through the API: the e-mail is trimmed and lower-cased and the
password must meet the password policy (8 to 128 characters, at least one letter and one digit); a weak or
missing password stops it with an explanation. It never prints the password.

**Start it.**

```bash
npm start                  # node src/server.js: http://localhost:3000
```

Then use the [Postman collection](#postman) to try the API.

## Postman

Files: `postman/hr-system.postman_collection.json` (143 requests, each with tests) and `postman/hr-system.postman_environment.json`.

> **Not updated for Phase 10.** The collection still reflects the Phase 5 rules: requests that act as a SUPER_ADMIN on units, employees or attendance, that create an Organization with `unitName`, or that expect an
> Organization to be usable right after creation (it is in setup until its ADMIN creates the first unit) now fail by design. Treat it as a record of the earlier API until it is revised.

Phase 5 added folder **9. Attendance rules, snapshots and corrections** and brought three requests of folder **4. Attendance** up to date with the approved rule *one session per work date*: the request that
expected a second session on the same day now expects `409 ALREADY_RECORDED_FOR_DATE`, "My records" expects the one session (with its unit and zone), and the administrator's correction closes an open
session of the MANAGER (a new request checks the manager in just before it). Folders 4, 7, 8 and 9 were run in that order against the real application (the test harness's app and database, through a small
runner that evaluates every request, pre-request script and test script: there is no Newman in this environment): 63 requests, 118 checks, all passed. Folders 0 to 3, 5 and 6 were not part of that run.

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
prisma/            schema.prisma (the model, kept equal to the database), schema.sql (pg_dump snapshot of the database structure), db-roles.sql (the privileges of
                   the application role), seed.js, bootstrap-super-admin.js. NO migrations: they were retired on purpose (see "Database")
docs/              PHASE-7-RELEASE-REPORT, PHASE-8-DATABASE-INITIALIZATION, PHASE-10-AUTHORIZATION-AND-DATABASE (reference of the Phase 10 changes),
                   PHASE-10-APPLIED-CHANGES.sql, PHASE-10-APPLIED-CHANGES-2-VOID-INSERT-GUARD.sql, SUBSCRIPTIONS-APPLIED-CHANGES.sql, ATTENDANCE-APPLIED-CHANGES.sql, AUDITLOG-APPLIED-CHANGES.sql (the records of the SQL applied to hrms-system-db: documentation, not a migration; each refuses a database that already has the change),
                   SUBSCRIPTIONS-AND-MODULES (the reference of subscription and module management),
                   ATTENDANCE (the reference of the attendance business logic: rules, lifecycle, authorization, database objects, concurrency, audit, API, contract changes, limitations),
                   AUDIT-PROTECTION (who can change the audit trail and what stops them; the fifth database change, AUDITLOG-APPLIED-CHANGES.sql, is its record),
                   SECURITY-FINALIZATION (NUL-byte input, the decisions I1 to I6 at every layer, tenant isolation, the deviations fixed, open decisions)
postman/           Postman collection and environment (not updated for Phase 10)
src/
  config/          env validation, Prisma client
  middlewares/     authenticate (incl. the password-change and onboarding gates), authorize, requireModule, validate, rejectNulBytes (a NUL character in the path, query or body is a 400, before authentication), errorHandler
  modules/         auth | users | org-units | organizations | manager-assignments | employee-transfers | attendance | subscriptions
                   each: routes -> controller -> service (+ zod schemas)
  jobs/            housekeeping (close forgotten attendance sessions; not gated by modules)
  utils/           permissions (THE authorization policy), modules (is an optional module available), audit, password hashing, token, AppError, org tree helpers, pagination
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
- **Authorization:** four roles (`SUPER_ADMIN`, `ADMIN`, `MANAGER`, `EMPLOYEE`). A route says WHICH ROLES may call it
  (`authorize(...roles)`); the rules about WHAT a role may do to WHOM and in WHICH ORGANIZATION live in one place,
  `src/utils/permissions.js`, and are applied by the services. Nothing the client says about who it is, or which Organization it acts in, is
  believed: both come from the database on every request. The layers are `Router -> authenticate / authorize / requireModule -> Controller -> Service -> permissions.js -> Database`
  (the controllers decide nothing and never touch the database; PostgreSQL repeats the rules that must hold for every writer). Since Phase 10 the SUPER_ADMIN is a **platform identity** with no
  access to any Organization's operational data. See [Roles, Organizations and account management](#roles-organizations-and-account-management-phase-2) and
  [docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md](docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md).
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

**Administrator-set passwords.** When an administrator (an ADMIN for a MANAGER or EMPLOYEE, a SUPER_ADMIN for an ADMIN) changes another user's password, that user's tokens are revoked and
`mustChangePassword` becomes true: after logging in, every endpoint except `GET /api/auth/me`, `POST /api/auth/logout`
and `PATCH /api/users/<own id>` (where they set their own password) answers 403 `PASSWORD_CHANGE_REQUIRED` until they
choose their own password. A password a user chooses themselves (or sets through a reset link) is final. The password is **chosen by the administrator who sets it**:
the system does not generate a one-time temporary password (an open decision, see [docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md](docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md#open-decisions)).

**Last administrator.** The system refuses (409 `LAST_ADMIN`) to deactivate or demote the last active ADMIN of an Organization. The count and the change
happen under a PostgreSQL advisory lock, so two removals at the same moment cannot leave the Organization without one (since Phase 10 only a SUPER_ADMIN removes an ADMIN).

### Audit log

`AuditLog` records who changed what: user creation, role/status/unit changes, password changes and resets, session
revocation, Organization creation/rename/deactivation, organization-unit creation/rename/move/deactivation, attendance corrections,
the SUPER_ADMIN bootstrap. A row is written **in the same transaction** as the change: if either fails, neither exists. Each row has the
actor, the affected user, the **Organization** it is about (NULL for what is in none: an action of or on a SUPER_ADMIN, the bootstrap, the
system), the entity, the action, `before`/`after` (only allow-listed fields; passwords, hashes and tokens are never stored), a reason where
one is required, and the `requestId` of the HTTP request (the `x-request-id` response header and the log lines carry the same id). Since
Phase 2 a **refused** privileged account operation is a row too (see [Audit, Phase 2](#audit-phase-2)).
The table is append-only: a database trigger refuses `UPDATE` and `DELETE` on it, and since the fifth database change (2026-12-14) a second one refuses `TRUNCATE` (both enabled for every session; the owner, a superuser, can still switch them off on purpose: [docs/AUDIT-PROTECTION.md](docs/AUDIT-PROTECTION.md)). Since Phase 5 the attendance events (check-in, check-out, automatic closure, correction and the refusals of the policy) are rows too, and every row written by a request records the `ipAddress` of its connection: see [Audit, Phase 5](#audit-phase-5). Phase 10 adds `ORGANIZATION_SETUP_COMPLETED`, `ATTENDANCE_VOIDED`, the subscription and
module events (`ORGANIZATION_SUBSCRIPTION_ASSIGNED` / `_CHANGED`, `ORGANIZATION_MODULE_ENABLED` / `_DISABLED`, `MODULE_EXCEPTION_GRANTED` / `_REVOKED`, `SUBSCRIPTION_PLAN_CREATED`) and the manager's
`USER_ACTIVATED` / `USER_DEACTIVATED`: see [docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md](docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md#audit).

## Roles, Organizations and account management (Phase 2)

### Roles and permissions

> **Superseded in Phase 10.** The table below is the permission matrix in force. The Phase 2 matrix gave the SUPER_ADMIN power over every Organization's units, people and attendance; that is
> withdrawn: the SUPER_ADMIN is a **platform identity** (no Organization, no unit, not an employee). The full reference, with the routes and the reasons, is
> [docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md](docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md).

| | SUPER_ADMIN | ADMIN | MANAGER | EMPLOYEE |
|---|---|---|---|---|
| belongs to | no Organization, no unit | one Organization, no unit | one Organization, one unit | one Organization, one unit |
| Organizations: create, view, rename, deactivate, re-activate (`/api/organizations`) | **yes** (a new one is born *in setup*, with no unit) | no (not even their own) | no | no |
| subscription plans, an Organization's plan, optional modules and exceptions (`/api/subscription-plans`, `/api/organizations/:id/subscription`, `/modules`) | **yes** | no | no | no |
| create an ADMIN account | **yes** (names the Organization) | **no** (403) | no | no |
| create a MANAGER / EMPLOYEE account | **no** | yes, in their Organization | no | no |
| create a SUPER_ADMIN | **nobody**: the bootstrap script only | no | no | no |
| change / deactivate / re-activate an ADMIN (also the last-ADMIN protection) | **yes**, any Organization | **no** (403) | no | no |
| change / deactivate a MANAGER or EMPLOYEE | **no** (404: it does not exist for the platform) | yes, in their Organization | **an EMPLOYEE of their unit subtree, `isActive` only** | no |
| change roles | no | MANAGER <-> EMPLOYEE only | no | no |
| transfer an EMPLOYEE to another unit (`POST /api/users/:id/transfer`, or a user update) | **no** | yes, in their own Organization | no | no |
| assign a MANAGER to a unit (`PUT /api/managers/:id/assignment`) | **no** | yes, in their own Organization | no | no |
| read a transfer or assignment history | **no** | their Organization's | **no** | their **own** transfer history only |
| units: create, rename, move, deactivate | **no** (403) | their Organization (the first root unit completes the onboarding) | no | no |
| read users | the **ADMIN accounts** only | their Organization | themselves, the non-manager people of their unit subtree, and the account information (`id, name, email, role, isActive`) of the other MANAGERS of their own unit and of the units below it - no manager outside that subtree (decision I6) | themselves |
| read the unit tree | **no** (403) | their Organization | their subtree | their unit |
| read team attendance (`GET /api/attendance`) | **no** (403) | their Organization (voided ones with `includeVoided=true`) | their own sessions + the sessions of the **EMPLOYEES** recorded in their current subtree | no |
| read own attendance (`GET /api/attendance/me`) | **no** (403) | **no** (403) | yes (never voided ones) | yes (their own voided ones with `includeVoided=true`) |
| correct attendance | **no** | their Organization | no | no |
| check in / check out | **no** (403) | **no** (403) | yes | yes |
| change own name / password | yes | yes | yes | yes |
| change own role, status, unit or Organization | **never** (400/403) | **never** | **never** | **never** |

Two things the table cannot say in a cell. `organizationScope(SUPER_ADMIN)` **throws** a 403: there is no filter that could mean "everything", so a query for the platform identity cannot be built by
mistake. And optional modules apply on top: while the Organization is being set up, or when the `ATTENDANCE` module is not available to it, the routes of the table answer 403 (see
[Onboarding](#onboarding-phase-10) and [Subscriptions and optional modules](#subscriptions-and-optional-modules-phase-10-completed-by-the-subscription-management-work)).

The role / Organization / unit rule of every account is enforced by PostgreSQL (`User_role_organization_unit_check`):
SUPER_ADMIN has neither, ADMIN an Organization and no unit, MANAGER and EMPLOYEE both (a legacy INACTIVE one without a unit is
tolerated, and cannot be re-activated without one; no placeholder unit is ever created).

### Organization isolation

`organizationId` comes from the database, never from the request: `authenticate` loads the caller's role, Organization and unit on every
request. Every operational query is scoped by `permissions.organizationScope(actor)`. Since Phase 10 **nobody** has an unrestricted scope: for a SUPER_ADMIN the function throws
`403`, so the platform identity can never read an Organization's units, people or attendance through an empty filter.

- **Another Organization's resource does not exist** for everybody: the answer is the **404** of an id that was never used
  (users, units, attendance), so ids cannot be probed. A resource of the caller's own Organization that is outside their unit subtree is a
  **403**, as it was in Phase 1. A role that may not call an endpoint at all is a 403 from the route.
- A request that **names** an Organization (`organizationId` in a body or a query) is checked against the caller's own: a different one is
  **403**; naming one's own is harmless. The only place where a SUPER_ADMIN names an Organization is the URL or body of a **platform** operation: the Organization of a new ADMIN
  (`POST /api/users`), `/api/organizations/:id/...`. A SUPER_ADMIN's `organizationId` filter on the user list narrows the ADMIN accounts it sees.
- **No account changes Organization**, through any endpoint: `organizationId` is not a field of an update (400 as an unknown field, together
  with any valid field sent next to it). A unit of another Organization is refused as "does not exist" for an ADMIN and with its reason
  for a SUPER_ADMIN.
- Mass assignment is closed: the request schemas are strict (`role`, `isActive` and `orgUnitId` are decided by the policy; `passwordHash`,
  `tokenVersion`, `id`, timestamps are never accepted), and the tree cache is kept per Organization.

### Authentication

Unchanged: scrypt, HS256 tokens revocable by `tokenVersion`, one query per request. Added: the people of a **deactivated Organization** are
treated as not found by `authenticate` (the same 401) and refused at login (`INVALID_CREDENTIALS`); deactivating the Organization also
revokes their sessions at once, nothing else of theirs is touched, and re-activating it brings them back (they log in again). An account
whose password was chosen by someone else (every ADMIN created by a SUPER_ADMIN, every password reset by an administrator, the bootstrap
SUPER_ADMIN) has `mustChangePassword`: until it is replaced the caller can only read `/api/auth/me`, log out, and change their own
password (`403 PASSWORD_CHANGE_REQUIRED` for everything else). `GET /api/auth/me` returns the same fields as before; the Organization **id** is not
among them. Since Phase 10 `user` also carries `organization: { setupComplete }` (`null` for a SUPER_ADMIN) and `modules` (the codes of the optional modules available to the
Organization, `[]` for a SUPER_ADMIN), for the interface's navigation only: every operation checks them again on the server.

### Account management

- **Create** (`POST /api/users`): the policy decides who may create the role (above), then the Organization (an ADMIN's own; a SUPER_ADMIN names
  it for an ADMIN account, which is the **only** account it creates), then the unit rules. Refusals write nothing.
- **Update** (`PATCH /api/users/:id`): administrators change name, e-mail, password, role (within the table above), status and unit of the
  accounts they manage; everybody changes their own name and password (the password needs the current one). The policy runs twice: before
  the slow work, and again inside the transaction on the row it reads, so a role changed in between cannot be used against the rule.
  **A MANAGER** may send `{ "isActive": true|false }` and nothing else for an EMPLOYEE of their unit subtree (Phase 10): any other field, another kind of account, an employee outside the subtree
  or in another unit branch, another manager, an ancestor, themselves, all refused (`403`, audited; `404` for another Organization); an employee whose unit is not active is `400 INVALID_ORG_UNIT`.
  The decision is taken inside one transaction under the hierarchy lock (shared), the unit's lock and the two accounts' row locks, with the subtree computed in that transaction, so a transfer or a
  unit move at the same moment cannot be used to reach someone outside the scope.
- **Deactivate / re-activate** (`DELETE` and `PATCH { isActive }`): sessions end at once; the row is never deleted; nothing else is touched.
  **Deactivating a manager never deactivates, moves or edits the employees of their unit.** Re-activating needs an active unit.
- **Roles**: a SUPER_ADMIN is never granted or removed through the API (403); an ADMIN cannot grant or remove ADMIN (403); since Phase 10 a SUPER_ADMIN changes **no** role either (an ADMIN account stays an
  ADMIN), so the only role change left is MANAGER <-> EMPLOYEE by an ADMIN, and demoting needs a unit.

### SUPER_ADMIN bootstrap

There is **no registration endpoint and no HTTP route that creates a SUPER_ADMIN**. The first one is made by an operator, on the server, once:

```bash
# 1. back up the database; use a database you may change (never as a rehearsal on production data)
# 2. give the credential in the environment of THIS command only (do not store the password in .env or in shell history)
BOOTSTRAP_SUPER_ADMIN_EMAIL='root@company.example' \
BOOTSTRAP_SUPER_ADMIN_PASSWORD='<one-time credential: 12+ characters, a letter and a digit>' \
BOOTSTRAP_SUPER_ADMIN_NAME='Super Administrator' \   # optional
npm run bootstrap:super-admin
# 3. log in with it: the account must replace the password before it can do anything (403 PASSWORD_CHANGE_REQUIRED)
# 4. unset the variable, and make sure it is in no file
```

| Variable | Meaning |
|---|---|
| `BOOTSTRAP_SUPER_ADMIN_EMAIL` | the account's e-mail address (validated and normalized like every other) |
| `BOOTSTRAP_SUPER_ADMIN_PASSWORD` | the **one-time credential**: the password policy of the system, and at least **12 characters**. Replaced by its owner at the first login |
| `BOOTSTRAP_SUPER_ADMIN_NAME` | optional, 2-100 characters (default "Super Administrator") |

Exit codes: **0** created; **1** failure, nothing created (missing or weak credential, e-mail already used by another account, database
unreachable); **2** a SUPER_ADMIN already exists, nothing changed.

Safeguards, each proven by a test (`tests/bootstrap`):
- **Once.** It refuses when ANY SUPER_ADMIN exists (even an inactive one), so it cannot add a second one or reset the first. The check and
  the insert are one transaction under one advisory lock: of several runs at the same moment - threads or processes - exactly one creates.
- **No secret anywhere.** The password is never printed, logged, returned, or written to the audit trail; the hash is not selected. An error
  names the rule, never the e-mail address or the password; an unexpected failure (a driver error that could quote the query) prints only its
  kind. The credential is not an HTTP input, so it cannot appear in a request log.
- **Uses the application role** (`DATABASE_URL`), like the seed: it needs only INSERT on `User` and `AuditLog`.
- It is **not** run by the server, by the seed, by a database change or by the tests against anything but a disposable `*_test` database; never run it
  against a production database without the owner's approval and a backup. Audited as `SUPER_ADMIN_BOOTSTRAPPED` (actor: the system).

An existing installation that has ADMIN accounts and no SUPER_ADMIN runs the bootstrap once, after its structure is current (the live `hrms-system-db` already has its SUPER_ADMIN).

### The last administrators

An Organization must always have an active ADMIN, and the system an active SUPER_ADMIN.
- **The API** (`409 LAST_ADMIN`, `409 LAST_SUPER_ADMIN`): every change that can remove an administrator - deactivation, role change - takes ONE
  advisory lock (the one of Phase 1), re-reads inside it, and checks that the actor is still an active SUPER_ADMIN and that another active ADMIN
  of THAT Organization remains. Two requests removing the last two cannot both succeed (the loser is a 409). Nobody removes themselves. The
  `LAST_SUPER_ADMIN` answer is defence in depth: the actor of a removal is an active SUPER_ADMIN other than the target, so it is reachable only
  when the actor was removed while waiting (a 401).
- **PostgreSQL** (triggers `User_organization_keeps_admin` and `User_system_keeps_super_admin`): two deferred constraint triggers refuse, at COMMIT and for every writer
  (SQLSTATE 23514), to leave an Organization without its last active ADMIN, or the system without its last active SUPER_ADMIN, by deactivation,
  role change, move to another Organization or deletion. They take the one gate lock of the unit checks first, so concurrent removals are
  serialized (the second waits, then fails); a REPEATABLE READ transaction is refused (0A000). They protect against LOSS: an Organization that
  has no administrator at all (created by SQL) is not touched, and a transaction may pass through a forbidden state (replace the ADMIN, then
  commit). The API closes that gap itself: `POST /api/organizations` creates the Organization (in setup) and its first ADMIN in one
  transaction (Phase 10; before it also created the first unit, see [Onboarding](#onboarding-phase-10)).

### Audit, Phase 2

Every operation above writes its row in its own transaction, with the actor, the Organization and `before`/`after`. Privileged accounts are
identified by the role in the row (`after.role = ADMIN`, `before.role = SUPER_ADMIN`); an action on a SUPER_ADMIN has a NULL Organization.
A **refused** decision of the policy is recorded as its own row, written on its own because the operation never began:

| action | when | `reason` (the rule that refused) |
|---|---|---|
| `USER_CREATE_DENIED` | creating a role the caller may not, or in another Organization | `PRIVILEGED_ACCOUNT_CREATION`, `ROLE_NOT_CREATABLE`, `CROSS_ORGANIZATION` |
| `USER_UPDATE_DENIED` | changing an account the caller may not, a forbidden role change, escalation, self-modification, and (Phase 10) a manager's refused status change | `PRIVILEGED_ACCOUNT`, `OPERATIONAL_ACCOUNT`, `CROSS_ORGANIZATION`, `ROLE_ELEVATION`, `SUPER_ADMIN_ROLE_IMMUTABLE`, `NOT_AN_ADMINISTRATOR`, `PRIVILEGE_ESCALATION`, `SELF_MODIFICATION`, `NOT_A_MANAGER`, `NOT_A_MANAGEABLE_ROLE`, `OUTSIDE_MANAGEMENT_SCOPE`, `UNIT_INACTIVE` |
| `USER_DEACTIVATE_DENIED` | deactivating an account the caller may not | `PRIVILEGED_ACCOUNT`, `CROSS_ORGANIZATION` |

The row has the actor, the Organization the attempt came from, the target as `entityId` and `subjectUserId`, and **nothing of the request** (no
body, so no password). Not audited, on purpose: a refusal by the route itself (a role that may not call the endpoint at all), invalid input (400),
and unauthenticated requests: they carry no decision about an account and would let anyone fill the table.

## Units, managers and the manager assignment history (Phase 3)

### The model

* Every Organization has its **own** unit hierarchy. A unit and its parent are always in the same Organization (composite foreign key), a unit
  is **never moved to another Organization** (the API has no way to say it: `organizationId` is not part of an update; see "Decisions" below),
  and a name is unique among the **active** siblings of one Organization, ignoring case. A unit is deactivated, never deleted (see the section
  below). A deactivation never moves or detaches anybody: it is refused while active users or active child units remain, and for the last
  active unit of an Organization.
* A **MANAGER belongs to exactly one unit** (the `orgUnitId` of the account) and **several managers may share it**. A manager sees the employees
  **and the other managers** of their unit and of every unit below it (`GET /api/users`, `GET /api/org-units/tree`, team attendance), nobody
  else. *(Superseded by the decision I6, verified on 2026-12-14: another manager is shown as account information only, `id, name, email, role, isActive`, those of the subtree included, and no manager outside the subtree is shown at all; their attendance is not shown either.)* A manager cannot manage accounts, roles, transfers or attendance corrections, cannot assign other managers, and cannot change their own
  unit (403). Deactivating a manager touches nobody else: their employees stay exactly as they were.
* An **ADMIN** manages the units and the manager assignments of their own Organization (another Organization's units and managers do not exist
  for them: 404, the answer for an unknown id). *Superseded in Phase 10:* a **SUPER_ADMIN** no longer does so in any Organization: units, assignments and transfers are the business of the Organization's
  ADMIN only (403 for the platform identity).
* A manager's view of **other managers** (decision I6, corrected on 2026-12-14; *this supersedes the Phase 10 wording "every MANAGER of the Organization ... whatever their unit"*): a manager sees the managers of their **own unit**
  (the unit of their authenticated account; several managers may share it and they see one another) and of **every unit below it**, and of nobody else, as account information only (`id, name, email, role, isActive`); their unit and
  their attendance stay hidden. A manager of an **ancestor** unit, of a **sibling** unit, of **another branch** or of **another Organization** is outside the scope: absent from `GET /api/users` (the scope is part of the database
  query, so the page and `meta.total` count only what the caller may see) and `403 FORBIDDEN` ("You are not allowed to view this user") for `GET /api/users/:id` (`404` for another Organization). There is no switch for it: the constant
  that used to widen it (`MANAGER_SEES_ALL_MANAGERS`) was removed. *Known consequence of the approved reading:* the subtree is structural, so a manager account left in a **deactivated** unit below the caller (only an inactive one can
  remain there: a unit with active users cannot be deactivated) is still listed by `GET /api/users`, while `GET /api/org-units/:id/managers` and the unit tree no longer show that unit.

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| PUT | `/api/managers/:id/assignment` | ADMIN (Phase 10: no longer SUPER_ADMIN) | Assign the manager to a unit: `{ "orgUnitId": "<uuid>", "reason": "3-500 characters, optional" }`. Any other field is a 400 (no `organizationId`, no actor, no date: they are read from the token and the database) |
| GET | `/api/managers/:id/assignments` | ADMIN | The manager's assignment history, newest first (`page`, `limit`). Kept after the manager is deactivated or demoted; empty for somebody who never was a manager |
| GET | `/api/org-units/:id/managers` | ADMIN, MANAGER (a unit of their own subtree) | The managers of one unit (`id, name, email, isActive`; `isActive`, `page`, `limit`) |

`PUT` answers `200` with `{ changed, managerId, orgUnitId, assignment }`: `changed: true` and the new history row, or `changed: false` and
`assignment: null` when the manager already is in that unit (**nothing is written**: no history row, no audit row). Refusals leave nothing behind:

| Status / code | When |
|---|---|
| 400 `INVALID_ORG_UNIT` | the unit does not exist or is deactivated. Another Organization's unit does not exist for an ADMIN |
| 400 `NOT_A_MANAGER` | the account is an EMPLOYEE, an ADMIN or a SUPER_ADMIN |
| 409 `MANAGER_INACTIVE` | the manager is deactivated. They are brought back **with a unit** by the ordinary re-activation (`PATCH /api/users/:id { "isActive": true, "orgUnitId": … }`), which is recorded in the history the same way |
| 400 `INVALID_OPERATION` | assigning oneself |
| 403 | a SUPER_ADMIN, a MANAGER or an EMPLOYEE |
| 404 | an unknown manager, or (ADMIN) a manager of another Organization; the attempt is audited as `MANAGER_ASSIGN_DENIED` |

### The history

`"ManagerAssignmentHistory"` records, for every manager: the **manager**, the **Organization**, the **previous unit** (NULL for the first
assignment), the **new unit**, the **effective moment**, the **actor** (NULL for the baseline and for a change made directly in SQL), the **reason**
(optional) and the creation time. Rules, enforced by PostgreSQL:

* **One row for every real change** of a manager's unit, whichever path made it: `PUT /api/managers/:id/assignment`, creating a MANAGER,
  promoting an EMPLOYEE, re-activating a manager with a unit, `PATCH /api/users/:id { orgUnitId }`, a script or a manual `UPDATE`. A trigger of
  `"User"` writes the row **in the same statement**, so a change cannot exist without its row, nor a row without its change. **No row** for a
  no-op (same unit), a rename, a deactivation, a demotion, or a change of an EMPLOYEE (their transfers are a later phase and a different history).
* The application tells the trigger who and why through two **transaction-local** settings (`hr.actor_id`, `hr.assignment_reason`, set with
  `set_config(…, true)`): they die with the transaction and never reach another request on a pooled connection.
* **Never overwritten, never deleted**: UPDATE and DELETE are refused for everybody, the owner included (SQLSTATE 42501, by trigger), and the
  application role has no UPDATE, DELETE or TRUNCATE privilege. *Correction (2026-12-14): this used to say that TRUNCATE is refused for everybody, the owner included; it is refused by **privilege** for the application role
  only. The table has no TRUNCATE trigger (only `"AuditLog"` has one), so the owner's TRUNCATE of it is not intercepted: [docs/AUDIT-PROTECTION.md](docs/AUDIT-PROTECTION.md#6-what-this-does-not-protect-the-residual).* Deactivating a manager, a unit or an Organization does not touch it (the foreign keys are RESTRICT).
* **Consistent**: a row must describe the manager's **current** unit, the previous unit of a row is the new unit of the manager's last row (no gaps,
  no forks), and a row takes effect strictly after the one before (`effectiveAt` is the database clock in UTC, moved forward by a microsecond
  if two changes of one manager fall into the same instant). The manager and both units must be in the row's Organization.
* **Atomic**: the unit, the history row and the audit row (`MANAGER_ASSIGNED` for the first assignment, `MANAGER_REASSIGNED` for a change; entity
  `ManagerAssignment`, `entityId` = the history row, `before`/`after` = `{ unitId }`, the actor, the Organization, the reason) are **one
  transaction**: when any of the three fails, none is kept.
* **Not the audit trail, not a transfer history**: the audit row says that somebody did it and points at the history row; the history says where the
  manager was and from when. Employee transfers are not recorded here.
* Existing managers got a **baseline** row when the history was introduced (it is labelled "Baseline: …" in the table). The assignments before that moment were never recorded and
  are not invented.

### Who sees what, historically

A manager's view is computed from the **current** hierarchy and the manager's **current** unit on every request (no cache, no data in the token):
after a reassignment or a unit move, the very next request with the same token shows the new scope. For **attendance history** a manager sees a
session when it belongs to them, or when the unit **recorded on the session** (the snapshot, which is never altered) is in their current subtree;
a session without a snapshot (every row recorded before the snapshots are written, which starts with Phase 5) counts as the unit its employee is
in now. So a manager keeps **no access to a unit they left**, and an employee's old sessions do not follow the employee to a new manager.

### Audit, Phase 3

| action | when |
|---|---|
| `ORG_UNIT_CREATED`, `ORG_UNIT_RENAMED`, `ORG_UNIT_MOVED`, `ORG_UNIT_DEACTIVATED` | a unit operation (a request that renames **and** moves writes two rows); `before` / `after` hold `name`, `parentId`, `isActive`; the Organization of the unit and the actor; same transaction as the change |
| `MANAGER_ASSIGNED`, `MANAGER_REASSIGNED` | the first assignment of a manager / a change of their unit (see above) |
| `MANAGER_ASSIGN_DENIED` | the policy refused an assignment (another Organization's manager or unit, somebody who is not an administrator, self-assignment); `reason` = the rule. Nothing of the request is stored |

No row holds a password, a token or a secret. The audit table is still append-only.

### Concurrency

All paths that put an account into a unit take the locks in one order: the **unit** row first (`FOR SHARE`; a deactivation takes `FOR NO KEY UPDATE`
on it, so the two exclude each other), then the **account** row (`FOR NO KEY UPDATE`; the trigger's guard takes the same lock before it reads the
manager's last row, so one manager's history is written one change at a time). Moves of units take the hierarchy advisory lock, which the
acyclic-hierarchy trigger takes too, so two moves that would together make a cycle (A under B, B under A) are serialized: one is applied, the other
is a clean 400, and no writer, API or not, can leave a cycle behind.

### Decisions and limits of Phase 3

* "A unit never changes Organization" was enforced by the API only (there is no field for it). **Resolved in Phase 4**: the application role has no UPDATE on
  that column, and every other role must declare a maintenance operation (see "A unit never changes Organization" below).
* The baseline row of an existing manager is dated at the moment the history was introduced, not at their real assignment (the real date is unknown).
* A manager's attendance history for a **former** unit is not available to them, by design; an ADMIN reads it.
* Employee transfers (history and workflow) are Phase 4 (below); the snapshot of the unit on attendance records is written from Phase 5.

## Employee transfers and the employee unit history (Phase 4)

### The rules

* An **EMPLOYEE belongs to exactly one Organization and exactly one unit** (`organizationId` and `orgUnitId` of the account). A transfer sets the unit - only
  to an **active unit of the employee's own Organization**: a request cannot change the Organization (there is no field for it), and a unit of another
  Organization is refused (it does not exist for an ADMIN).
* An **ADMIN** transfers the employees of their own Organization; a **MANAGER**, an **EMPLOYEE** and (since Phase 10, *superseding* the Phase 4 rule that let a SUPER_ADMIN transfer in any
  Organization) a **SUPER_ADMIN** never initiate or perform a transfer (403, whoever the employee is). The rules live in `src/utils/permissions.js` (`assertCanTransferEmployee`), nowhere else.
* Only an **active EMPLOYEE** is transferred (a manager's unit is changed by the manager assignment; an inactive employee is brought back by the ordinary
  re-activation). Nobody is ever moved implicitly: deactivating a unit never transfers or detaches anyone (it is refused while active users remain).
* A transfer to the unit the employee is already in is a **no-op**: nothing is written. Nothing is ever physically deleted.
* The caller cannot supply or override the actor, the moment (the database clock), the Organization or the source unit: the body has `orgUnitId` and an optional
  `reason`, and any other field is a 400.

### Endpoints

| Method | Path | Who | What |
|---|---|---|---|
| POST | `/api/users/:id/transfer` | ADMIN (Phase 10: no longer SUPER_ADMIN) | Transfer the employee: `{ "orgUnitId": "<uuid>", "reason": "3-500 characters, optional" }` |
| GET | `/api/users/:id/transfers` | ADMIN, and an EMPLOYEE for their **own** | The employee's transfer history, newest first (`page`, `limit`). A MANAGER and a SUPER_ADMIN have **no** access |

`PATCH /api/users/:id { "orgUnitId": ... }` keeps working as before and is recorded the same way (history row and `EMPLOYEE_TRANSFERRED`, beside its
`USER_ORG_UNIT_CHANGED`); the dedicated endpoint adds the reason and refuses what is not an employee transfer. `POST` answers `200` with
`{ changed, userId, orgUnitId, transfer }`: `changed: true` and the new history row, or `changed: false` and `transfer: null` for a no-op. Refusals leave nothing behind:

| Status / code | When |
|---|---|
| 400 `INVALID_ORG_UNIT` | the unit does not exist or is deactivated. Another Organization's unit does not exist for an ADMIN |
| 400 `NOT_AN_EMPLOYEE` | the account is a MANAGER, an ADMIN or a SUPER_ADMIN |
| 409 `EMPLOYEE_INACTIVE` | the employee is deactivated |
| 403 | a SUPER_ADMIN, a MANAGER or an EMPLOYEE |
| 404 | an unknown employee, or (ADMIN) an employee of another Organization; the attempt is audited as `EMPLOYEE_TRANSFER_DENIED` |

### The history

`"EmployeeUnitHistory"` records, for every employee: the **employee** (`userId`), the **Organization**, the **source unit** (`fromUnitId`, NULL for a first placement),
the **destination unit** (`toUnitId`), the **effective moment**, **who made the change** (`actorId`: the `changedBy` of the approved model, named like the same column of
`AuditLog` and `ManagerAssignmentHistory`), the **reason** (optional) and the creation time. It is a table of its own, **not** the manager assignment history and **not** the audit
trail. Rules, enforced by PostgreSQL:

* **One row for every real change** of an employee's unit, whichever path made it: `POST /api/users/:id/transfer`, creating an employee (the initial placement),
  `PATCH /api/users/:id { orgUnitId }`, a script or a manual `UPDATE`. A trigger of `"User"` writes the row **in the same statement**, so a change cannot exist without
  its row, nor a row without its change. **No row** for a no-op, a rename, a deactivation, a re-activation, a promotion to MANAGER, or a change of an ADMIN or a SUPER_ADMIN.
* **Nothing is invented.** There is **no baseline**: an employee that existed before Phase 4 has **no row**, and their first row is their first **real** transfer, whose source
  unit is the one they were provably in just before it (the `OLD` row of the very statement). No earlier transfer, date or unit is made up (Phase 3 wrote a labelled baseline
  for managers; this history follows the stricter rule).
* **Spells.** A MANAGER that is demoted to EMPLOYEE starts a new spell as an employee: the row has no source unit (`fromUnitId` NULL) - it is not a transfer the account made as an
  employee - unless they come back to the unit of their last row, which writes nothing.
* The application tells the trigger who and why through two **transaction-local** settings (`hr.actor_id`, `hr.transfer_reason`, `set_config(…, true)`): they die with the
  transaction and never reach another request on a pooled connection. The manager history reads `hr.assignment_reason`: the two never read each other's.
* **Never overwritten, never deleted**: UPDATE and DELETE are refused for everybody, the owner included (SQLSTATE 42501, by trigger), and the application role has no such privilege. *Correction (2026-12-14): TRUNCATE is refused
  by **privilege** for the application role only; the table has no TRUNCATE trigger, so the owner's TRUNCATE of it is not intercepted (see [docs/AUDIT-PROTECTION.md](docs/AUDIT-PROTECTION.md#6-what-this-does-not-protect-the-residual)).*
  The history stays when the employee is deactivated (the foreign keys are RESTRICT).
* **Consistent**: a row must describe the employee's **current** unit and belong to an EMPLOYEE; a given source unit must be the destination of the employee's last row (no
  forks); a row takes effect strictly after the one before (`effectiveAt` is the database clock in UTC, moved forward by a microsecond if the clock stepped back). The employee,
  the source unit and the destination unit must be in the row's Organization (composite foreign keys). Indexed by employee and moment, by Organization and moment, and by each unit.
* **Atomic**: the unit, the history row and the audit row are **one transaction**; when any of the three fails, none is kept.

### Audit, Phase 4

| action | when |
|---|---|
| `EMPLOYEE_TRANSFERRED` | a transfer (entity `User`, the employee's id; `before` / `after` = `{ orgUnitId }`, and `after.transferId`: the history row; the actor, the Organization, the reason) |
| `EMPLOYEE_UNIT_ASSIGNED` | a first placement as an employee (creation, or a demoted manager): `before.orgUnitId` is null |
| `EMPLOYEE_TRANSFER_DENIED` | the policy refused a transfer (another Organization's employee or unit, somebody who is not an administrator); `reason` = the rule. Nothing of the request is stored |

No row holds a password, a token or a secret; the audit table is still append-only.

### Concurrency

The operation takes its locks in the order of every operation that puts an account into a unit: the **destination unit** first (`FOR SHARE`, paired with the lock a deactivation takes on a unit,
so a transfer into a unit and its deactivation exclude each other), then the **employee's row** (`FOR NO KEY UPDATE`; the guard of the history takes the same lock before it reads the
employee's last row, so one employee's history is written one change at a time). Two transfers of one employee at the same moment are applied one after the other, each from the unit
the first left them in; the history has no fork and its last row is the employee's real unit. The source unit is not locked (leaving a unit needs nothing from it).

### What a transfer does to what people see

A manager's view is computed from the **current** hierarchy and the employee's **current** unit on every request (nothing is cached, nothing is in the token): at the moment of the transfer the
old manager stops seeing the employee and the new one starts, with the same tokens. **Historical attendance is different**: a session is visible to a manager when the unit recorded on it
(the snapshot, which a transfer never alters) is in their current subtree - so the sessions of an employee stay with the unit they were recorded in and do not follow them to the new manager.
A session with no snapshot (every row written before the snapshots start, with Phase 5) is judged by where its employee is **now**: an interim rule, **not** a historical snapshot, which Phase 5 replaces.

### A unit never changes Organization

The API never could (a unit update has no `organizationId`). Since Phase 4 the database does not allow it either, in two layers (trigger `OrgUnit_organization_is_immutable` and a column-level privilege):

1. **Privilege**: the application role has UPDATE on four columns of `"OrgUnit"` (`name`, `parentId`, `isActive`, `updatedAt`) and no other - `organizationId` is refused with 42501 whatever the statement, and no declaration helps it.
2. **Trigger** `OrgUnit_organization_is_immutable`: for **every other role, the owner included**, a change of `organizationId` is refused (23514) unless the transaction declares a **maintenance operation**.

The maintenance operation is for a database administrator repairing data (a restore, a merge of two installations), never for the application (no code of `src/` makes the declaration; a test checks it):

```sql
BEGIN;
SET LOCAL hr.allow_unit_organization_change = 'on';   -- only this transaction
UPDATE "OrgUnit" SET "organizationId" = '<the other Organization>' WHERE "id" = '<the unit>';
COMMIT;
```

The declaration lifts **only** that check. The composite foreign keys still refuse a unit that has children, users, sessions or any history row (the history of an employee or a manager keeps its units where they are),
the "an Organization keeps a unit" triggers and the name indexes still apply, so only an unreferenced, unneeded unit can really be moved. (`ALTER TABLE ... DISABLE TRIGGER` stays possible for the owner, as for every trigger of this project: it is DDL, not an operation.)

### Decisions and limits of Phase 4

* `changedBy` of the approved model is stored as `actorId` (the name of the same column in `AuditLog` and `ManagerAssignmentHistory`); `from` / `to` are `fromUnitId` / `toUnitId`.
* An **EMPLOYEE may read their own** transfer history (the rule says only "no access to other Employees'"); a **MANAGER has none**, as no policy grants it. Both are one line of `assertCanReadTransfers`.
* If an owner changes an employee's unit while the recording trigger is switched off, the next transfer of that employee is **refused** by the guard (`EmployeeUnitHistory_continuous`) rather than recorded wrongly: restore the unit, then continue.
* The first row of an employee that existed before the history has no earlier row to check its source unit against (it is the unit of the account just before the statement); every later row is checked.
* The test command is `node --test --test-concurrency=6` (Phase 3); Phase 4 did not change it.

## Attendance rules, historical snapshots and audit integrity (Phase 5)

Phase 5 makes attendance a record that stays true after people are transferred, units are moved or deactivated and Organizations change. Nothing that already exists is rewritten:
the new rules apply to **new** sessions, and what matters is enforced by PostgreSQL for every writer, not only by the service. The forgotten check-out policy, the correction route and the
time zone of the earlier sections are unchanged in intent; this section is where the rules are stated together.

### The rules

| Rule | How it is enforced |
|---|---|
| Only a **MANAGER** or an **EMPLOYEE** checks in or out, **for themselves** (the two endpoints take no user id) | the route (`403`); again in the service (`assertCanRecordAttendance`), where a refusal is audited as `ATTENDANCE_CHECK_IN_DENIED` / `ATTENDANCE_CHECK_OUT_DENIED`; and the database refuses a new session of any other role (`Attendance_new_session_member_role`). A manager cannot check in, check out or correct for anybody else |
| No new session for an inactive account, an account without a unit, an inactive unit or an inactive Organization | `403 FORBIDDEN`, audited, reason `INACTIVE_ACCOUNT`, `NO_UNIT`, `INACTIVE_UNIT` or `INACTIVE_ORGANIZATION`. It is decided on the account, unit and Organization rows **locked** (`FOR SHARE`) by the check-in's own transaction, so a transfer or a deactivation cannot slip in between the decision and the insert. The database refuses the same sessions (`Attendance_new_session_active_employee`, `…_unit`, `…_active_unit`, `…_active_organization`). People of a deactivated Organization are already `401` at authentication |
| **One session per employee per work date**, closed or not, forgotten or not | the partial unique index `Attendance_one_session_per_workdate`. A second check-in on the day is `409 ALREADY_RECORDED_FOR_DATE` (`details.workDate`); while a session is open it is `409 ALREADY_CHECKED_IN` (`details.checkInAt`). The old duplicate days stay exempt (`legacyMultiSessionExempt`): they are never deleted and never weaken the rule for new rows. **Since Phase 10 a voided (accidental) session does not count** for this rule: it is the one retry the day allows, see [The accidental check-out](#the-accidental-check-out-phase-10) |
| A **forgotten check-out** is closed by the system at **exactly check-in + 8 hours** | an open session is *forgotten* when it is open for **at least 16 hours (inclusive)**. It is closed by whoever gets there first: the employee's next check-in, their check-out, or the cleanup job (`autoClosed = true`). It is never stretched to "now"; `workDate`, zone and snapshot do not change even when the automatic check-out falls on the next calendar day; closing creates no session, and a closed forgotten session still counts for its work date. One conditional `UPDATE` (still open) per closure, so a repeated or concurrent run changes and audits each session once |
| The **time zone** is global | `SystemConfiguration.businessTimeZone`; every session stores the zone it was dated in (`timeZoneSnapshot`). No per-Organization or per-user zones. Midnight and daylight-saving boundaries are tested (UTC, New York, Kathmandu, Lord Howe, Kiritimati, Pago Pago) |

The two numbers (16 h and 8 h) are the audit's example values and still need a business decision (see Assumptions). They live in `src/modules/attendance/attendance.rules.js`, which gives
the check-in, the check-out and the cleanup job the **same** SQL fragments (`isStaleAt`, `autoCheckOutAt`), so they cannot disagree.

### The snapshot, the legacy history and the cutover

Every new session records, at check-in, **where it happened**: the employee's Organization (`organizationId`, NOT NULL), the unit they belonged to at that moment (`orgUnitId`) and the zone
(`timeZoneSnapshot`). The snapshot is the employee's actual assignment: a later transfer, promotion, move or deactivation **never rewrites it**.

- **History is preserved.** Every session that existed before Phase 5 keeps all its values. Their Organization was backfilled in Phase 1 from the employee's Organization (an employee has one for life);
  their unit is `NULL` and **stays `NULL`**: the unit of a past day is not known, and it is never replaced with the unit the employee has now. That change touched no attendance row.
- **The cutover.** "Every session records its unit" cannot be a plain `NOT NULL`: the history has none, and an old backup restored into this schema must stay possible. So the rule is about *new*
  sessions, and "new" is a point in time kept in the one place where the installation keeps its settings: `SystemConfiguration."attendanceSnapshotsSince"` (the database clock at the moment of
  the change that introduced it, no default, not changeable by the application role). A session checked in **at or after** it must carry a complete, current snapshot; one checked in before it may have no unit.
- **The database enforces it for every writer** (trigger `Attendance_snapshot_guard`, BEFORE INSERT, SQLSTATE `23514`):

  | Constraint named in the error | Refuses |
  |---|---|
  | `Attendance_snapshot_organization` | an Organization that is not the employee's (always, history included) |
  | `Attendance_new_session_member_role` | a new session of an ADMIN or a SUPER_ADMIN |
  | `Attendance_new_session_active_employee` | a new session of an inactive account |
  | `Attendance_new_session_unit` | a new session without a unit |
  | `Attendance_snapshot_is_current_assignment` | a unit that is not the employee's current unit |
  | `Attendance_new_session_active_unit` / `Attendance_new_session_active_organization` | an inactive unit / Organization |

- **The snapshot is immutable** (trigger `Attendance_snapshot_is_immutable`, BEFORE UPDATE OF `userId`, `organizationId`, `orgUnitId`): only a maintenance operation that declares itself
  (`SET LOCAL hr.allow_attendance_snapshot_change = 'on'`, as for the unit's Organization in Phase 4) can change them. On top of that the application role has **UPDATE on three columns only**,
  `checkOutAt`, `autoClosed` and `correctedAt` (`prisma/db-roles.sql`; since Phase 10 also `voidedAt` and `voidReason`): it cannot change whose session it is, its day, its zone or its snapshot
  even by a mistake in the code, and a correction is tested to leave all of them untouched.

### Correction: `PATCH /api/attendance/:id`

The correction is the only way a recorded session changes after the fact, and the only thing it can change is the **check-out**.

| | |
|---|---|
| Who | **ADMIN**: the Organization the session was **recorded in** (another Organization's session is `404`, the same answer as an unknown id). **SUPER_ADMIN** (*superseded in Phase 10*: it corrected in any Organization before), **MANAGER** and **EMPLOYEE**: never, not even their own session (`403`). A **voided** session cannot be corrected (`409 ATTENDANCE_VOIDED`) |
| Body | `{ "checkOutAt": "2026-12-04T17:30:00Z", "reason": "…" }`, nothing else (unknown fields such as `userId`, `orgUnitId`, `workDate`, `checkInAt`, `autoClosed`, `timeZoneSnapshot` are `400`). `checkOutAt` is ISO 8601 **with** an offset; `reason` is required, 3 to 500 characters after trimming |
| Dates | not before the check-in, not in the future, not after the same employee's **next** session's check-in (`400 INVALID_ATTENDANCE_INTERVAL`, with `details.checkInAt` / `details.nextCheckInAt`; since the attendance review the database's exclusion constraint `Attendance_no_overlap` catches an overlap created by a race and the answer is the same `400`). The same time as the current check-out is `400 VALIDATION_ERROR` ("Nothing to update"), except for an automatic closure, where confirming the time is a real correction |
| Open sessions | an administrator may also close a session that is still open with this route (reason and audit included) |
| Effect | `checkOutAt` is set, `autoClosed` becomes `false`, `correctedAt` is the database clock. Owner, Organization, unit, day, check-in and zone are untouched (they cannot be changed by this role, and a trigger refuses it for the others). It cannot break one-session-per-work-date: it moves nothing the index looks at |
| Success | `200` `{ id, userId, workDate, checkInAt, checkOutAt, autoClosed, correctedAt, orgUnitId, timeZoneSnapshot }` |
| Errors | `400 VALIDATION_ERROR` · `400 INVALID_ATTENDANCE_INTERVAL` · `401` · `403 FORBIDDEN` · `404 NOT_FOUND` · `409 CONFLICT` (the record changed since it was read: the update is a compare-and-swap, reload and retry) |
| Atomic | the update and its audit row are one transaction: a correction whose audit row cannot be written is not applied |

### Who sees what, historically

- *Superseded in Phase 10 for the two bullets below that name a SUPER_ADMIN or all sessions of a subtree:* a **SUPER_ADMIN** reads no attendance at all (403), and a manager's team list is their own sessions
  plus the sessions of the **EMPLOYEES** recorded in the subtree (not other managers'); see [The accidental check-out](#the-accidental-check-out-phase-10) for the voided sessions.
- **MANAGER**: the sessions **recorded in a unit of their current subtree**, plus their own sessions. The visible set is *the snapshot ∩ today's subtree*, so a manager keeps no access to a unit they were
  once assigned to and left, an employee's transfer neither moves the employee's past to the new manager nor takes it from the old one, and a unit that is moved to another branch takes its history with
  it. The Phase 4 fallback (a session without a unit snapshot judged by where its employee is **now**) is **gone**: a session of the history is **never** a manager's, whatever happens afterwards.
- **ADMIN**: every session recorded in their Organization, history included. **SUPER_ADMIN**: none (403; it could read all of them, or one Organization with `?organizationId=`, before Phase 10). An ADMIN or a manager who names another Organization gets `403`.
- **EMPLOYEE**: their own sessions (`GET /api/attendance/me`), history included; no team list. `GET /api/attendance/me` is for a MANAGER or an EMPLOYEE only since Phase 10 (an ADMIN and a SUPER_ADMIN get `403`: they have no attendance of their own).
- The Organization that decides is the one the session was recorded in (`Attendance.organizationId`), not the employee's current one. The count (`meta.total`) is of the same set as the page, read **in the same snapshot** and ordered by `checkInAt` desc, then `id` desc (since the attendance review: [docs/ATTENDANCE.md](docs/ATTENDANCE.md#12-api-contract-changes-that-affect-the-future-frontend)).

### Audit, Phase 5

Every attendance event is a row written **in the same transaction** as the operation, with the actor, the Organization of the session, the entity (`Attendance`) and its id, `before` / `after`, a reason where one
exists, the request id and, new in Phase 5, the **address** of the request. An operation that fails leaves no row of success, and a row that cannot be written undoes the operation (tested with revoked privileges
and with a failing trigger, for check-in, check-out, correction, the automatic closures and the cleanup job).

| Action | Written when | Actor | before → after |
|---|---|---|---|
| `ATTENDANCE_CHECKED_IN` | a session is recorded | the employee | none → the session |
| `ATTENDANCE_CHECKED_OUT` | a normal check-out | the employee | open → closed |
| `ATTENDANCE_AUTO_CLOSED` | a forgotten session is closed, once per closure | **none (the system)**; the employee is the subject; the reason says whether it was found at their next check-in, at their check-out or by the cleanup job | open → closed, `autoClosed` |
| `ATTENDANCE_CORRECTED` | a correction | the administrator | the session before → after, with the reason |
| `ATTENDANCE_VOIDED` (Phase 10) | an accidental check-out: the session is closed **and** voided by the same statement; written instead of `ATTENDANCE_CHECKED_OUT` | the employee | open → closed + `voidedAt`, `voidReason`; `reason` = `ACCIDENTAL_CHECK_OUT` |
| `ATTENDANCE_CHECK_IN_DENIED`, `ATTENDANCE_CHECK_OUT_DENIED`, `ATTENDANCE_CORRECTION_DENIED` | the **policy** refuses (a role that got past the route, an inactive account, unit or Organization, another Organization's session) | the one who tried | the reason code only; nothing of the request is stored |

`before` / `after` hold only the allow-listed fields of a session (`workDate, checkInAt, checkOutAt, autoClosed, correctedAt, orgUnitId, timeZoneSnapshot`), so the snapshot is in both sides of every event and the trail
itself shows that no operation changed it. No password, hash or token is ever in a row. Refusals by the **route** (an employee calling the correction, an administrator calling check-in) are not audited: they carry
no decision about a record, and would let anyone fill the table. The table is still append-only (the trigger and the missing privileges of the application role are both tested); old rows are not backfilled.

**`AuditLog.ipAddress`** (a nullable `TEXT` with a CHECK on its length) is the address of the **connection** of the request (`req.ip`). A client cannot choose it: `X-Forwarded-For` and similar headers
are not read, because the application does not configure `trust proxy`. It is `NULL` for rows that no request caused (the cleanup job) and for every row written before Phase 5.

### An Organization's deactivation preserves its attendance

Deactivating an Organization touches no session: open sessions stay open, nothing is closed or deleted, and **no new session can be recorded** (its people are `401` and the database refuses it too). The cleanup job
keeps closing its forgotten sessions like any other. *Superseded in Phase 10:* a SUPER_ADMIN can no longer read or correct them (it has no access to attendance); while the Organization is deactivated nobody does
(its ADMIN is `401`). Re-activating the Organization gives its people their attendance back; the open session they left is theirs to close.

### Concurrency

The decisions are made by PostgreSQL, not by a read followed by a write: check-in is one `INSERT … ON CONFLICT DO NOTHING` (the unique indexes decide), the closure of a forgotten session is one conditional `UPDATE`, the
correction is a compare-and-swap, the cleanup job takes an advisory lock and `FOR UPDATE SKIP LOCKED`. A check-in locks the account, then its unit and its Organization, `FOR SHARE`, so that a transfer or a
deactivation waits for it (or it for them) instead of racing it: the snapshot written is the assignment as it was when the locks were taken.
Tested with 12 simultaneous check-ins of one employee, parallel employees, check-in racing check-out, two administrators correcting one record, a correction racing the cleanup job and the employee's check-out, and four
concurrent cleanup runs over thirty sessions. The attendance review added the scenarios of the accidental check-out and its retry, corrections against check-in and check-out, operations against a module being switched
off, and lists read while sessions change: [docs/ATTENDANCE.md, section 9](docs/ATTENDANCE.md#9-transactions-and-concurrency).

### Decisions and limits of Phase 5

These need your confirmation; none was made silently.

- **`ipAddress` is personal data in an append-only table**: it can never be corrected or erased by the application, and the schema does not let anyone try. Behind a reverse proxy it is the **proxy's** address until
  `trust proxy` is configured deliberately for the real topology (not done: it is a deployment decision, and a wrong value would let a client choose the address).
- **A session of the history is invisible to managers** (their own sessions aside). Its unit is unknown and Phase 4 recorded no baseline for transfers, so any derivation would be a guess. The employee, the ADMIN and the
  SUPER_ADMIN (until Phase 10, which withdrew its access to attendance) read it. If managers must see history, that needs an approved way of proving the unit first.
- **Behaviour changes on purpose**: a check-in in a deactivated unit is now `403` (Phase 1 let it through); a second session on the same day is `409 ALREADY_RECORDED_FOR_DATE` (it was `ALREADY_CHECKED_IN`);
  session responses gain `orgUnitId` and `timeZoneSnapshot`; the application role lost its table-level `UPDATE` on `"Attendance"`. A check-**out** of an account that an operator left in a deactivated unit by direct SQL still works.
- **The cutover is the moment the snapshot rule was introduced** (`SystemConfiguration.attendanceSnapshotsSince`). Sessions before it may have no unit; restoring an older backup stays possible. A privileged role can change `attendanceSnapshotsSince` or disable a trigger: like
  every other maintenance act, that is the owner's decision and is visible in the database log.
- A check-in fails with `500` if the `SystemConfiguration` row is missing (it cannot be deleted by the application role, and a second row is impossible).
- Corrections of a session in a **deactivated** Organization were for a SUPER_ADMIN only (its ADMIN is `401`); since Phase 10 the SUPER_ADMIN has no access to attendance either, so none is possible until it is re-activated.

## Onboarding, subscriptions, modules and the accidental check-out (Phase 10)

Phase 10 reworked who may do what (the matrix above) and added three mechanisms. The complete reference - every route, trigger, function, table, backfill and privilege - is
[docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md](docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md). What follows is the part a reader of this README needs.

### Onboarding (Phase 10)

An Organization is **born in setup**: `POST /api/organizations` (SUPER_ADMIN) takes `{ name, admin: { name, email, password } }` - `unitName` is no longer accepted (400) - and writes the Organization
(`setupCompletedAt = NULL`) and its first ADMIN (`mustChangePassword`) in one transaction. **No unit is created.** The sequence is then:

1. the ADMIN logs in and replaces the given password (`PATCH /api/users/<own id>`);
2. the ADMIN creates the first unit, which must be a **root** unit (`POST /api/org-units`, no `parentId`; a `parentId` is `409 ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT`);
3. that same transaction sets `setupCompletedAt` (audited as `ORGANIZATION_SETUP_COMPLETED`). One root unit is enough.

Until step 3, `authenticate` answers `403 ORGANIZATION_SETUP_REQUIRED` to **everybody** of that Organization for every request except `GET /api/auth/me`, `POST /api/auth/logout`, `PATCH /api/users/<own id>`,
`GET /api/org-units/tree` and `POST /api/org-units`. The gate is on the server, before any route is reached; a path that is not exactly one of these (another spelling included) is refused.
PostgreSQL backs it: `Organization_setup_is_one_way` (a completed setup never changes), `Organization_setup_requires_active_unit` (completing needs an **active** unit, checked at commit) and
`User_member_requires_operational_organization` (no MANAGER or EMPLOYEE in an Organization still in setup); the four "an Organization keeps a unit" functions now protect an Organization once its setup is
complete, with the same messages and SQLSTATE as before. The column defaults to the moment of the insert, so a writer that does not know it (a fixture, hand-written SQL) creates an *operational* Organization,
which must have its unit at once, as before. The Organization that existed (`Qanater`) was backfilled with `setupCompletedAt = createdAt`: nobody was locked out.

### Subscriptions and optional modules (Phase 10, completed by the subscription management work)

The complete reference - the domain model, the effective-entitlement calculation, every lifecycle, every endpoint, the error codes, enforcement, locking, audit and the decisions - is
[docs/SUBSCRIPTIONS-AND-MODULES.md](docs/SUBSCRIPTIONS-AND-MODULES.md). This is the part a reader of this README needs.

Only **`ATTENDANCE`** is optional. The core capabilities - accounts, organization units, manager assignments with the transfers and histories that belong to them - are always available and are not modules.
Three separate facts decide whether an Organization can use a module, and **none implies another**:

| Fact | Where | Who changes it |
|---|---|---|
| the plan **includes** the module (entitlement) | `SubscriptionPlan`, `PlanModule` (an entitlement is switched on/off, never deleted), `OrganizationSubscription` (`status` `ACTIVE` / `SUSPENDED`, `planId` NULL = no plan) | a SUPER_ADMIN. A plan is **no longer fixed**: it can be renamed, offered or withdrawn, and its entitlements switched, with an effect at once for every Organization on it |
| the module is **activated** for the Organization | `OrganizationModule.isEnabled` | a SUPER_ADMIN alone, and **only while the Organization is entitled** (`409` with the reason otherwise). Assigning a plan activates nothing |
| an explicit **exception** entitles it although the plan does not include it | `OrganizationModuleException` (a row per grant, never deleted, revoked once) | a SUPER_ADMIN. It entitles; it does not activate. **It needs an ACTIVE subscription that has a plan** |

A module is **available** when it is activated **and** entitled. **Two PostgreSQL functions are the only definition** (JavaScript never recomputes it): `organization_module_entitled(org, code)` - the Organization and the module
are active, the subscription exists, is `ACTIVE` and has a plan, and the plan's entitlement is active or an active exception exists; anything missing means *no* - and
`organization_module_effective(org, code)` = entitled **and** activated. A plan that stops including `ATTENDANCE`, a suspended subscription, a withdrawn module or a revoked exception makes it unavailable at once while the
activation is kept; it comes back with the entitlement. An unavailable module blocks **every** operation of its routes - historical reads included - with `403 MODULE_NOT_AVAILABLE`, at three layers: the route
(`requireModule`, after `authorize`), the services (check-in, check-out, correction and both reads re-check inside the transaction under the Organization row lock) and the database (trigger
`Attendance_new_session_module_enabled`). If the lookup itself fails the answer is a generic `500 MODULE_CHECK_FAILED`, never access. The data is never deleted and the cleanup job
(`npm run attendance:close-stale`) is not a request and is not gated. There is no expiry, no renewal and no billing. An **inactive plan** cannot be assigned but leaves the Organizations already on it as they are
(grandfathered: the decision and the one-line change are in the reference, section 12). Existing Organizations were moved to the plan `LEGACY_FULL` with `ATTENDANCE` activated; a new one has no plan and nothing
activated until a SUPER_ADMIN decides. The history of a subscription or of an activation is the append-only audit trail.

| Method | Path | Who | What |
|---|---|---|---|
| GET, GET, PATCH | `/api/modules`, `/api/modules/:code` | SUPER_ADMIN | the module catalog: list, read, `PATCH { name?, description?, isActive? }` (modules are **not created** through the API; the code never changes) |
| GET, POST | `/api/subscription-plans` | SUPER_ADMIN | list (`isActive`, `page`, `limit`); create `{ code, name, description?, moduleCodes }` |
| GET, PATCH | `/api/subscription-plans/:id` | SUPER_ADMIN | read; `PATCH { name?, description?, isActive? }` (never `PUT`/`DELETE`: `404`) |
| PUT | `/api/subscription-plans/:id/modules/:code` | SUPER_ADMIN | `{ isIncluded }`: switch one entitlement of the plan on/off (never a delete) |
| GET, PUT, PATCH | `/api/organizations/:id/subscription` | SUPER_ADMIN | read; assign / change / remove `{ planId }` (`null` = no plan; `409 PLAN_INACTIVE`); `PATCH { status, reason }` suspends or reactivates (`404` without a subscription) |
| GET | `/api/organizations/:id/subscription/history` | SUPER_ADMIN | the audit trail of that subscription (`page`, `limit`) |
| GET | `/api/organizations/:id/modules` | SUPER_ADMIN | each module: `catalogActive`, `planIncludes`, the active exception, `entitled`, `enabled`, `activatedAt`, `effective` |
| PUT | `/api/organizations/:id/modules/:code` | SUPER_ADMIN | activate or deactivate `{ isEnabled }`; activating answers `409` `ORGANIZATION_INACTIVE` / `MODULE_INACTIVE` / `SUBSCRIPTION_REQUIRED` / `SUBSCRIPTION_SUSPENDED` / `MODULE_NOT_ENTITLED`; deactivating is always allowed |
| GET | `/api/organizations/:id/modules/:code/history`, `.../exceptions` | SUPER_ADMIN | the activation history; the exceptions (`status=active|all`) with who, why, when and the revocation |
| POST, DELETE | `/api/organizations/:id/modules/:code/exception` | SUPER_ADMIN | grant `{ reason }` (409 `MODULE_EXCEPTION_EXISTS` if one is active) / revoke `{ reason }` (a JSON body on `DELETE`, on purpose) |
| GET | `/api/subscription` | **ADMIN** (own Organization only) | read only: `{ plan: { code, name, moduleCodes }, status, assignedAt, modules: [{ code, name, entitled, enabled, effective }] }` and nothing more; SUPER_ADMIN, MANAGER and EMPLOYEE: `403` |

All platform routes are SUPER_ADMIN only, audited in the same transaction (a change that changes nothing writes nothing), and serialized per Organization by its row lock, with one lock order (Organization, plan, module,
dependents). The SQL that was applied to `hrms-system-db` for this is recorded in [docs/SUBSCRIPTIONS-APPLIED-CHANGES.sql](docs/SUBSCRIPTIONS-APPLIED-CHANGES.sql) (documentation, not a migration).

### The accidental check-out (Phase 10)

A session that its **own** employee closes within `SystemConfiguration.accidentalCheckoutSeconds` (default **10**, a CHECK of 1 to 60, changed only by the owner role:
`UPDATE "SystemConfiguration" SET "accidentalCheckoutSeconds" = 15;`) is **voided** by that very check-out. The comparison is **inclusive and to the millisecond**: 10.000 s is voided, 10.001 s is an ordinary session.

- A voided session stays in the table (`voidedAt`, `voidReason = ACCIDENTAL_CHECK_OUT`) as an audit record, is excluded from every list, total and calculation by the server, is **immutable** and **cannot be deleted**
  (trigger `Attendance_void_guard`, which also refuses to CREATE a session already voided; the application role has no DELETE), and cannot be corrected (`409 ATTENDANCE_VOIDED`). Only the check-out of an open session that is accidentally short can void it; the database refuses
  any other void, a void of a forgotten session, a corrected one or a legacy one.
- **One void, so one retry, per user and work date** (`Attendance_one_void_per_workdate`). After a void the employee may check in again for that day; a second short session is an **ordinary** closed session
  (the decision is taken inside the check-out statement, not by a failed insert); a third check-in is `409 ALREADY_RECORDED_FOR_DATE`.
- The check-out response is the session plus `voided: true|false` - **except that a MANAGER whose check-out is voided now gets only `{ "voided": true }`** (no id, no times; an EMPLOYEE gets the session plus `voided: true`,
  `voidedAt` and `voidReason`). *Superseded by the attendance review, below.*
- **Who sees voided sessions:** an ADMIN, all of their Organization's (`GET /api/attendance?includeVoided=true`); an EMPLOYEE, their own (`GET /api/attendance/me?includeVoided=true`); a MANAGER and the SUPER_ADMIN, none (for a
  manager that includes their own: an approved reading of the requirement, see the open decisions in the Phase 10 document). For everybody else `includeVoided` is ignored.

### The attendance review (fourth database change, 2026-12-14)

The attendance business logic was reviewed end to end (rules, authorization, database integrity, concurrency, audit, tests). The reference is [docs/ATTENDANCE.md](docs/ATTENDANCE.md); what changed:

- **The sessions of one user never overlap, enforced by PostgreSQL.** The exclusion constraint `Attendance_no_overlap` (`EXCLUDE USING gist ("userId" WITH =, tsrange("checkInAt", COALESCE("checkOutAt", 'infinity'), '[)') WITH &&)`
  over the sessions that count: not voided, not `legacyMultiSessionExempt`; an open session runs to infinity; back to back is fine) needs the extension **`btree_gist`** (created in `public`, like `pg_trgm`). One session per work
  date already refuses two sessions of one day, so this protects a session that **crosses midnight** and a correction that stretches a session into the next day's, and any writer that skips the service. A check-in refused by an
  overlap answers `409 CONFLICT` (retryable); a correction answers `400 INVALID_ATTENDANCE_INTERVAL`; any other exclusion violation (`23P01`) is mapped by the error layer to `409 CONFLICT`. Applied directly by the owner role in
  one transaction after a verified backup and a rehearsal on a restored copy ([docs/ATTENDANCE-APPLIED-CHANGES.sql](docs/ATTENDANCE-APPLIED-CHANGES.sql): documentation, not a migration). 30 triggers, 33 functions, 15 tables.
- **A manager's voided check-out answers only `{ "voided": true }`** (interpretation I2: a manager sees no voided session, their own included). **API contract change for the future frontend.**
- **Lists are ordered by `checkInAt` desc, then `id` desc, and read with their total in one `REPEATABLE READ` read-only transaction**, so pages partition the set and a page never holds more rows than `meta.total`.
- Tests: six new files (authorization matrix, reads, corrections rules, concurrency, a no-database unit file, the exclusion constraint); the harness creates extensions under a cross-process lock.
- Still not done, on purpose: ADMIN recovery; the frontend and the Postman collection. There are **no server-side aggregations** (no hours, no totals): only `meta.total`.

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

- **Check-in** (`POST /api/attendance/check-in`): the normal case is a single `INSERT`; the partial unique index (one open session per employee) is the guard, so simultaneous check-ins of one employee are decided by the database: one wins, the others get `409 ALREADY_CHECKED_IN`. Only when the index refuses is the open session examined: one younger than the threshold stays a `409`; a forgotten one is closed (`checkOutAt` = check-in + 8 h, `autoClosed = true`, the original `checkInAt` untouched) and the new session is opened, in one transaction, so if anything fails nothing changes. Since Phase 5 the threshold is inclusive (a session open for exactly 16 hours is forgotten), the closure is audited (`ATTENDANCE_AUTO_CLOSED`) in that same transaction and a second session on the same work date is `409 ALREADY_RECORDED_FOR_DATE`; see [Attendance rules, Phase 5](#attendance-rules-historical-snapshots-and-audit-integrity-phase-5).
- **Check-out** (`POST /api/attendance/check-out`) on a forgotten session closes it the same way (`autoClosed = true`) instead of recording days of work.
- Responses and lists now show `autoClosed` (closed by the system) and `correctedAt` (touched by an admin). A normal check-out has both empty/false. The database also refuses an `autoClosed` session without a check-out.

### Time zone and clock

- **One clock: PostgreSQL's.** `checkInAt`, `checkOutAt` and the moment of a correction come from the database (`now()`), never from the Node.js process, so several app instances (or an instance whose clock was stepped) cannot produce a check-out earlier than its check-in, and the cutoffs of the forgotten-session rules use the same clock. The columns are `timestamp without time zone` holding **UTC**; the conversion is explicit (`now() AT TIME ZONE 'UTC'`), so it does not depend on the time zone setting of the database server or session. Keep the application servers on NTP anyway (token and reset-link expiry still use the application clock).
- **`workDate` is the calendar day in the company's time zone, which is a row of the database**: `SystemConfiguration.businessTimeZone` (an IANA name such as `Asia/Riyadh` or `America/New_York`; default `UTC`). The attendance service reads it in the same `INSERT` that stores the session and stores it with the session (`timeZoneSnapshot`); the database refuses any session whose snapshot is not that zone or whose `workDate` is not the date of `checkInAt` in it, **whoever writes it**. The application role can read the row and cannot change it. `COMPANY_TIMEZONE` of earlier versions is no longer read (the server warns while it is set). A check-in at 22:30 UTC belongs to the **next** day for `Asia/Riyadh` (UTC+3). Daylight saving time is handled by PostgreSQL's time zone database (`hr_work_date(timestamp, tz)`), so a 23-hour or 25-hour day is a real day.
- **Changing the business time zone affects new sessions only.** It is done by the owner role, deliberately, with one statement (`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Asia/Riyadh';`: the name is checked against PostgreSQL's list of zones; a second row is impossible and the row cannot be deleted). Existing sessions are history: their `workDate`, `checkInAt` and `timeZoneSnapshot` are **final**, so they are not rewritten and cannot be re-dated into the new zone even by direct SQL; a report that spans the change sees both rules. **A new installation whose company is not on UTC must make this change before the first check-in** (until then a check-in in the wrong zone is refused, never recorded): the row starts at `UTC` (the snapshot `prisma/schema.sql` seeds it so). It is a company-wide setting: per-employee or per-unit time zones are not implemented.
- The `from`/`to` filters of the list endpoints compare with `workDate` (a plain date, `YYYY-MM-DD`).

### Correction: `PATCH /api/attendance/:id` (ADMIN, in their own Organization)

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

Unknown fields are refused (`checkInAt` and `userId` cannot be changed through this route). Success: `200` with the session (`id, userId, workDate, checkInAt, checkOutAt, autoClosed: false, correctedAt, orgUnitId, timeZoneSnapshot`). Errors use the usual format: `400 VALIDATION_ERROR` (shape, missing reason, "Nothing to update"), `400 INVALID_ATTENDANCE_INTERVAL` (before check-in, in the future, overlapping the next session), `401`, `403 FORBIDDEN` (EMPLOYEE and MANAGER, including for their own record), `404 NOT_FOUND` (an unknown record, and for an ADMIN another Organization's record: the same answer), `409 CONFLICT` (the record changed since it was read, reload and retry), `409 ATTENDANCE_VOIDED` (Phase 10: a voided session never changes). Since Phase 10 a SUPER_ADMIN is `403` too. The complete contract of Phase 5 is in [Correction: `PATCH /api/attendance/:id`](#correction-patch-apiattendanceid).

Every successful correction writes an `AuditLog` row **in the same transaction**: `actorId` (the admin), `subjectUserId` (the employee), `entity = "Attendance"`, `entityId`, `action = "ATTENDANCE_CORRECTED"`, `before` and `after` (`checkInAt, checkOutAt, autoClosed, correctedAt`), `reason`, `createdAt`. If the log cannot be written the correction is not applied. Two admins editing the same record cannot overwrite each other: the update is a compare-and-swap on the values that were read, and the loser gets `409`. A correction that the policy refuses (a role that got past the route, another Organization's session) is a row too: `ATTENDANCE_CORRECTION_DENIED`.

### Cleanup job

```bash
npm run attendance:close-stale        # = node src/jobs/closeStaleAttendance.js
```

Closes every forgotten session nobody has checked in over, with the same rule as above, and prints one JSON line (`found`, `closed`, `skipped`, `locked`). Exit code `0` = done (or another run was busy), `1` = failed (the error is printed as JSON on stderr).

- Run it whenever you like; the app has no built-in timer. It needs the app's environment (`DATABASE_URL`, `JWT_SECRET`, ...).
- It is safe to run twice or next to live traffic: each update is conditional ("still open"), a transaction-level advisory lock lets one run work at a time, and a failure rolls the whole run back (the next run repeats it).
- The job is housekeeping. Correctness does not depend on it, because a forgotten session never blocks a check-in anyway.
- It is **not gated by the optional modules** (Phase 10): it is not a request, so an Organization whose `ATTENDANCE` module is unavailable still has its forgotten sessions closed. It never touches a voided session (those are closed already).

## Database

### There are no Prisma migrations, on purpose

The owner deleted `prisma/migrations` and `prisma/migration-history` deliberately. **Do not restore them and do not run `prisma migrate` (`deploy`, `dev`, `reset`, `resolve`, `status`) or `prisma db push` against
`hrms-system-db`** (`db push` would also try to drop the SQL-only objects below). Nothing in this project reads a migration history any more. The database is the source of truth, and it is changed
**directly, with SQL run by the owner role** (`MIGRATE_DATABASE_URL`); `prisma/schema.prisma` is then brought equal to it, and `prisma/schema.sql` regenerated from it.

Names such as `…attendance_snapshot_guards`, "the migration" or "Phase 5 migration 2" in the older chapters of this README and in the comments of `schema.prisma` refer to that retired history; the objects they
made are all live in the database (and in `prisma/schema.sql`).

### How a change is made

1. **Inspect first.** Verify the host, port, database name and role you are connected to (`select current_database(), current_user, inet_server_port()`); two servers can run on one machine (18 on 5432, 19 on 5433).
   Compare the real catalog with what the change assumes (the functions and triggers it replaces, the data it must not break).
2. **Back up, and prove the backup.** With the **version 19** client tools: `pg_dump -Fc -f before-change.dump "$MIGRATE_DATABASE_URL"` (also `pg_dumpall --roles-only --no-role-passwords`). Restore it into a scratch
   database (`createdb`, `pg_restore --exit-on-error`) and compare row counts and the number of tables, functions, triggers, indexes and constraints with the live database. The scratch database is also where the change is
   **rehearsed** and its behaviour tested (inside a transaction that is rolled back). Keep the dump: it contains password hashes, so keep it private.
3. **One transaction, with preconditions and postconditions.** The change is a single SQL file that starts with `BEGIN`, sets `lock_timeout`, **checks its preconditions** (the database is the intended one, the objects it
   creates do not exist yet, the data it backfills is in the expected state) in a `DO` block that raises, makes the change, **checks its postconditions** the same way, and ends with `COMMIT`. Any failure rolls
   everything back. Run it with `psql -v ON_ERROR_STOP=1 -v expected_db=<name> -f change.sql`.
4. **Never destructive by default.** No `DROP DATABASE`, no `DROP TABLE`, no `TRUNCATE`, no deletion of business data. A constraint, index, function or trigger is replaced only on purpose and only after its current
   definition and dependencies were read; an index that must change is re-created narrower inside the same transaction.
5. **Privileges.** `psql -v ON_ERROR_STOP=1 -f prisma/db-roles.sql` (edited first if the change adds a table or a column privilege). It verifies the effective result and fails, changing nothing, if it is not exactly the model.
6. **Bring the code equal.** Update `prisma/schema.prisma` (models, fields, and the "raw SQL" notes at its end), then:

   ```bash
   npx prisma validate
   npx prisma generate
   npx prisma migrate diff --from-url "$MIGRATE_DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --script   # READ-ONLY: it only prints
   ```

   `migrate diff` here is a comparison, not a migration: it must print **exactly eleven statements** - `DROP CONSTRAINT` for the nine composite same-Organization foreign keys
   (`OrgUnit_parent_same_organization_fkey`, `User_unit_same_organization_fkey`, `Attendance_unit_same_organization_fkey`, the three of `ManagerAssignmentHistory`, the three of `EmployeeUnitHistory`) and `DROP INDEX` for the two
   `pg_trgm` indexes (`User_name_trgm`, `User_email_trgm`). They are objects Prisma cannot describe: they exist only in the database. **Never apply that output**: it would remove the integrity rules. Anything else in
   the output is a real difference between the database and `schema.prisma`. (Partial unique indexes, CHECK constraints, functions and triggers are invisible to it, so it cannot vouch for them: compare the catalog
   yourself, as the verification of Phase 10 did with a digest of columns, constraints, indexes, triggers and function bodies.)
7. **Regenerate the snapshot** (below) and run the tests.

### The structure snapshot: `prisma/schema.sql`

A `pg_dump --schema-only` of the database, cleaned (no `SET`, no `\restrict`, no owner, no `public.` qualification except the `pg_trgm` operator class, no `_prisma_migrations`), with
`CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public` and `CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public` (for `Attendance_no_overlap`) in front and the reference rows at the end (`SystemConfiguration` in `UTC`, the module `ATTENDANCE`, the plan `LEGACY_FULL` with that module). It is
**not a migration and has no history**: it is the readable record of the structure, the way to build a new database, and what the tests build their schemas from. To regenerate it after a change:

```bash
pg_dump --schema-only --no-owner --no-privileges --no-comments --no-tablespaces -n public --exclude-table=_prisma_migrations "$MIGRATE_DATABASE_URL" > snapshot.sql
# then: remove SET / set_config / \restrict lines, CREATE SCHEMA and CREATE EXTENSION; replace "public." by nothing except in "public.gin_trgm_ops";
# put the two CREATE EXTENSION lines (pg_trgm, btree_gist) and the header comment in front, and the reference rows (INSERT INTO "SystemConfiguration" / "Module" / "SubscriptionPlan" / "PlanModule") at the end.
```

Compare the objects of a database built from it with the live one (counts and a digest) before trusting a regenerated file; the Phase 10 version was checked against the live database after the change
(15 tables, 29 functions, 26 triggers, the same function bodies).

### A new database

```bash
createdb -U postgres <name>
# the application role, once (README, "Database roles"), then as the owner role:
PGOPTIONS="-c check_function_bodies=off" psql "<owner url>" -v ON_ERROR_STOP=1 -f prisma/schema.sql
psql "<owner url>" -v ON_ERROR_STOP=1 -f prisma/db-roles.sql
npm run bootstrap:super-admin       # the first SUPER_ADMIN
```

### The privilege script: `prisma/db-roles.sql`

The complete permission model of the application role (see [Database roles](#database-roles)). It revokes everything the role has, grants exactly the model (table-level where the model says so, **column-level UPDATE** on
`OrgUnit`, `Attendance`, `OrganizationSubscription`, `OrganizationModule`, `OrganizationModuleException`), sets the role's timeouts for this database, and **verifies** every table and every column of the result. It never
creates a role or a password. Run it after every change that adds a table or changes a privilege; the tests run it too (`tests/database/db-roles-script…`).

### What the database holds, by phase

The objects, grouped by the phase that introduced them. (Each phase created them with the SQL of that time; the history of those files no longer exists and is not needed: the objects are what counts.)

| Phase | Objects |
|---|---|
| 1 | `Organization`; composite same-Organization foreign keys (a unit's parent, a user's unit, an attendance snapshot's unit); the role / Organization / unit CHECK `User_role_organization_unit_check`; deferred triggers "an Organization keeps a unit" and "an **active** Organization keeps an **active** unit"; one gate lock for those checks (`organization_check_gate`); unit-name uniqueness among **active** siblings (partial, case-insensitive); `Attendance` snapshots (`organizationId`, `orgUnitId`, `timeZoneSnapshot`), `legacyMultiSessionExempt`, the partial unique index of one session per user and work date; the trigger tying `workDate` to `checkInAt` in the business zone; `SystemConfiguration` (one row, the business zone) |
| 2 | `SUPER_ADMIN` in the `Role` enum; `User_organization_keeps_admin` and `User_system_keeps_super_admin` (the last active ADMIN of an Organization and the last active SUPER_ADMIN); UPDATE on `Organization` for the application role |
| 3 | `ManagerAssignmentHistory` (append-only, written by the trigger `User_record_manager_assignment`, guarded, same-Organization keys); `OrgUnit_parent_is_acyclic` (no cycle for any writer, same advisory lock as the API) |
| 4 | `EmployeeUnitHistory` (same pattern, `User_record_employee_unit`, no baseline); `OrgUnit_organization_is_immutable` and the column-level UPDATE on `OrgUnit` |
| 5 | `Attendance.organizationId` NOT NULL; `SystemConfiguration.attendanceSnapshotsSince`; `Attendance_snapshot_guard` and `Attendance_snapshot_is_immutable`; the column-level UPDATE on `Attendance`; `AuditLog.ipAddress` |
| 10 | `Organization.setupCompletedAt` and its three triggers; the six subscription and module tables, `organization_module_effective`, `OrganizationModuleException_guard`, `Attendance_new_session_module_enabled`; `Attendance.voidedAt` / `voidReason`, `Attendance_one_void_per_workdate`, `Attendance_void_guard`, `SystemConfiguration.accidentalCheckoutSeconds`; the privileges for all of it. See [the Phase 10 reference](docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md). Subscription management (a third change, 2026-12-14): the status columns above, `organization_module_entitled` (and `organization_module_effective` redefined as entitled AND activated), `catalog_code_is_stable`, `organization_subscription_requires_active_plan`, `organization_module_activation_requires_entitlement` and four triggers; 30 triggers and 33 functions in total |
| Attendance review (a fourth change, 2026-12-14) | the extension `btree_gist` and the exclusion constraint `Attendance_no_overlap` (the sessions of one user never overlap); no table, column, trigger or function of the application's own (the extension brings its operator classes); one more index (the constraint's) and one more constraint than the totals of the third change (65 and 180 became 66 and 181, counted on the live database on the same basis). See [docs/ATTENDANCE.md](docs/ATTENDANCE.md#8-database-constraints-indexes-and-triggers) and [docs/ATTENDANCE-APPLIED-CHANGES.sql](docs/ATTENDANCE-APPLIED-CHANGES.sql) |
| Security finalization (a fifth change, 2026-12-14) | the statement-level trigger `AuditLog_no_truncate` (`BEFORE TRUNCATE`, the function of the row-level trigger) and `ENABLE ALWAYS` on it and on `AuditLog_append_only`; no table, column, function, index or constraint; one more trigger (30 became 31 on the live database; its 15 tables and 33 functions are as before). See [docs/AUDIT-PROTECTION.md](docs/AUDIT-PROTECTION.md) and [docs/AUDITLOG-APPLIED-CHANGES.sql](docs/AUDITLOG-APPLIED-CHANGES.sql) |

What `schema.prisma` cannot express (and `prisma migrate diff` therefore cannot see, or lists as "to drop") is summarized in the notes at the end of `prisma/schema.prisma`.

### Organizational units are deactivated, never deleted

The approved architecture says units are **deactivated**, never physically deleted: users, attendance sessions and the audit trail keep
pointing at them for ever. The endpoint `DELETE /api/org-units/:id` was the one place that still deleted a row; it no longer does.

| | Before | Now |
|---|---|---|
| what it does | `DELETE FROM "OrgUnit"` | `UPDATE "OrgUnit" SET "isActive" = false`: the row, its parent, its name, its users, sessions and audit rows are untouched |
| success | `204`, the unit is gone | `204`, the unit is **gone from the API**: not in the tree, `GET /:id` is `404`, it cannot be renamed, moved, used as a parent or given users (`404` / `400 INVALID_PARENT` / `400 INVALID_ORG_UNIT`), and its name is free again |
| unit with users, or with ACTIVE child units | `409 UNIT_NOT_EMPTY` with `details: { children, users }` | the same, for **ACTIVE** users and ACTIVE child units: what would have to be moved. A former (inactive) employee's link to the unit is history and never blocks. **Employees are never moved automatically**: an active employee is moved first, by an explicit user update |
| the last unit of an Organization | `409 LAST_ORG_UNIT` | the same, and an ACTIVE Organization also keeps one ACTIVE unit (`409 LAST_ORG_UNIT`, the database refuses it too, `23514`) |
| unknown id | `404` | `404` (also for a unit that is already deactivated) |
| audit | `ORG_UNIT_DELETED` | `ORG_UNIT_DEACTIVATED`, with `isActive` true before and false after |
| database | the application role could `DELETE` | it cannot (`42501`); the foreign keys (`ON DELETE RESTRICT`) remain the owner's last line of defence |

**What happens to the people of a deactivated unit** (Architecture v1.0: units are deactivated, not deleted; deactivation never
transfers employees; transfers are explicit; history is preserved):

| | Behaviour |
|---|---|
| Unit with **active** employees | cannot be deactivated: `409 UNIT_NOT_EMPTY`. They are moved first, explicitly (`PATCH /api/users/:id { orgUnitId }`, audited as `USER_ORG_UNIT_CHANGED`); a transfer with history is a later phase |
| Unit with only **inactive** employees | **can** be deactivated. Their `orgUnitId` is kept exactly as it is (rewriting it would rewrite history, and it was the only way out before) |
| Unit with child units | only ACTIVE children block; deactivate them first, bottom-up. Nothing cascades |
| Users "assigned to a deactivated unit" | through the API only former employees can be: they keep the link. A user cannot be put into a deactivated unit (`400 INVALID_ORG_UNIT`), nor **re-activated** while still in one (`400`, assign an active unit in the same request) |
| Access, check-out | do not depend on the unit's status (authentication checks the user): a user an operator left in a deactivated unit by direct SQL is not locked out and can still check OUT. The API itself never creates that state |
| Check-in | **refused since Phase 5** (`403`, audited, `INACTIVE_UNIT`; the database refuses it too): a new session is never recorded in a deactivated unit. Phase 1 let it through |
| A MANAGER above it | no longer sees the unit in the tree; **still sees** the former employees and their attendance history (the users list and attendance use the structure, not the active flag) |
| Re-activation | **not an API operation** (`PATCH /api/org-units/:id` rejects `isActive`); a privileged operator can `UPDATE` it. The name index refuses it (`23505`) when an active unit has taken the name since. PostgreSQL does **not** check that the parent is active: a re-activation API (a later phase) must |

*Concurrency.* Putting a user into a unit and deactivating it at the same moment cannot leave an active user in a deactivated unit: the two
take paired row locks on the unit (the deactivation `FOR NO KEY UPDATE` **before** it counts the users, a user entering the unit
`FOR SHARE` and re-checking that the unit is active), so whichever comes second waits and then sees the first one's result. This is a
protocol of the two services, in the style of the `LAST_ADMIN` lock, not a database constraint: a privileged operator's direct
`UPDATE` is not covered by it (README, limitations).

A later phase may add listing and re-activating deactivated units and may improve the unit API; it **must not bring physical deletion back
as the normal operation**. A test fails if `src/` ever deletes from `OrgUnit`. Re-activating a unit whose name an active sibling took
meanwhile is refused (`23505`) by the name index. The privilege is the only barrier against a physical delete by the owner or a
superuser: that is a deliberate act of a privileged role, as for the audit trigger.

### Concurrency, isolation and deadlocks

- **Supported isolation level: READ COMMITTED**, PostgreSQL's default and the one every **write** of the project uses. The unit and
  Organization checks run at COMMIT and rely on every statement of the check seeing the newest commit; they wait for each other at the gate.
  **One read-only exception:** the attendance lists read a page and its total in a single `REPEATABLE READ` transaction (a consistent snapshot, no row lock, no write, so none of the unit or Organization
  checks is involved: [docs/ATTENDANCE.md, section 9](docs/ATTENDANCE.md#9-transactions-and-concurrency)).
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

**Before changing a real database** (the steps are in [Database](#database)): take a backup and prove it by restoring it into a scratch database (`pg_dump -Fc` → `createdb` → `pg_restore`), rehearse the change
there, and only then run the change (one transaction, with preconditions and postconditions) and `prisma/db-roles.sql` on the real one. Changing the real database (`hrms-system-db`) is a separate, deliberate
step: the tests never touch it.

## Testing

```bash
npm test          # node --test --test-concurrency=6: unit tests, process-guard tests and the integration tests
```

Six test files run at a time (not one per CPU, which is the default of `node --test`): every file opens its own connection pools, and with the
usual `max_connections = 100` of a PostgreSQL server a 12-core machine reached 77-91 connections (once all 97 that are not reserved, which fails a
test with "remaining connection slots are reserved"). With six files at a time the peak was 56 and the run took the same time. A server with a
higher `max_connections` can raise it; `node --test` without the option still works, with that risk.

The integration tests run the real Express app (called with built-in `fetch`), the real Prisma client and a real PostgreSQL whose structure is the real one: `tests/support/db.js` builds each test
schema from `prisma/schema.sql` (the snapshot of the database: tables, constraints, partial indexes, functions, triggers, reference rows) in one transaction, then runs the real `prisma/db-roles.sql`
for the application role. There is no migration history to apply. They need a database that **may be thrown away**:

```bash
createdb -U postgres hr_test                                                      # once
export TEST_DATABASE_URL='postgresql://postgres:<password>@127.0.0.1:5433/hr_test'   # the OWNER role of the throw-away database (port: your server's)
npm test
```

`TEST_DATABASE_URL` is always explicit (there is no default) and is refused unless: its database name ends with `_test`; its host is
local (`ALLOW_REMOTE_TEST_DB=true` overrides this, for a throw-away server only); and it is not the database in `DATABASE_URL` or
`MIGRATE_DATABASE_URL`. Each test file works in its own PostgreSQL schema, built from `prisma/schema.sql` and dropped afterwards, so files
run in parallel and nothing outside those schemas is touched. The role needs to create schemas and the `pg_trgm` and `btree_gist` extensions (the harness creates extensions first, under a cross-process lock, because
parallel `CREATE EXTENSION IF NOT EXISTS` calls race on a database that lacks one). Without
the variable, or without a reachable database, the integration tests **fail with instructions**; they are never skipped silently.
Credentials are never printed.

**Two roles, as in a deployment.** `TEST_DATABASE_URL` is the *owner* role: it owns the tables, builds the schema from the snapshot and builds
the fixtures. The application under test (the Express app, the seed script in a child process) connects as a **restricted application
role** that receives its privileges from the real `prisma/db-roles.sql`; a superuser, or the owner role itself, is never accepted
for it, and the harness refuses to start if it is powerful. Which role:

- **Nothing to configure** (the default): the harness creates a **temporary** role `hr_it_<random>` (needs `CREATEROLE`, which the
  development superuser has) with a random password that is never printed or logged by the harness, valid for two hours, and drops it
  (with its privileges) when the test file ends. It holds no privilege in any other database.
- **An existing restricted role** (when the owner role has no `CREATEROLE`, or you prefer a fixed role): create it once, in the
  disposable test database only, and give its URL in `TEST_APP_DATABASE_URL` in your shell. It must name the same test database and a
  different user; the harness grants it the model of `db-roles.sql` in each test schema and never alters the role itself:

  ```sql
  CREATE ROLE hr_test_app LOGIN PASSWORD '<password you choose, kept in your shell, not in a file>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ```
  ```bash
  export TEST_APP_DATABASE_URL='postgresql://hr_test_app:<password>@127.0.0.1:5433/hr_test'
  ```

**A third role, for the tests of what the database itself enforces.** Tests of the constraint triggers (an Organization keeps a unit,
an active Organization keeps an active unit, re-activation, moving a unit between Organizations) need privileges the application role
deliberately lacks - DELETE on `"OrgUnit"`, UPDATE on `"Organization"` - and must not get them from a superuser. So the harness creates, on
first use, another **temporary** role `hr_it_int_<random>` (same lifetime and safety rules as the application role): **not a
superuser, no role attribute at all**, no DDL, only SELECT, INSERT, UPDATE and DELETE on `"Organization"`, `"OrgUnit"` and `"User"` and USAGE on the
test schema (`h.integrityClient()`). Two guarantees, proven by separate tests: **application permissions** (the application role is refused
DELETE and TRUNCATE on `"OrgUnit"` with SQLSTATE `42501` and can still select, insert, update, rename, move and deactivate:
`restricted-role`, `org-units/deactivation`) and **database integrity** (the triggers refuse an invalid state to a writer that is allowed to
try, SQLSTATE `23514`: `integrity-role`, `active-unit-invariant`, `organization-lock-ordering`). Fixtures are built by the harness's own
privileged client; no statement under test is made by a superuser.

**The attendance policy in the tests.** The harness sets `ATTENDANCE_STALE_AFTER_HOURS` and `ATTENDANCE_AUTO_CLOSE_AFTER_HOURS` to the empty string, i.e. "use the defaults of the code" (16 and 8), so the tests never run with the numbers of a developer's own `.env` (@prisma/client would fill a *deleted* variable from it) and a change of the defaults is noticed.

**PostgreSQL version.** The primary, verified target is **PostgreSQL 19**. Each run states the version it really used (`SELECT version()`):
`node --test tests/database/restricted-role.integration.test.js` prints it, with the owner role, the application role and the integrity role, as test
diagnostics. PostgreSQL 18 is not tested and not claimed.

| Area | Files |
|---|---|
| process-level error handling | `tests/process-guards.test.js` |
| the harness and its safety rules | `tests/integration/` |
| the database itself: Organization integrity, "an Organization has a unit" and "an active Organization has an active unit" (including real concurrent transactions on separate connections), unit-name uniqueness. *The tests of the retired migration history (the baseline, its equivalence and adoption, the legacy upgrade, the migration safety scanner and fail-closed tests) were removed in Phase 10 together with the migrations* | `tests/database/` |
| the restricted application role: the permission model table by table, AuditLog denied by privilege **and** by trigger (told apart), no DDL, no migration metadata; the grants script and its fail-closed checks | `tests/database/restricted-role…`, `tests/database/db-roles-script…` |
| database integrity under a privileged **non-superuser** role: the minimum-one-unit and minimum-one-active-unit rules, re-activation, moves between Organizations, and the same physical delete refused by a privilege to the application role and by a trigger to the integrity role | `tests/database/integrity-role.integration.test.js` (and `active-unit-invariant`, `organization-lock-ordering`, which use the same role) |
| N-way concurrency and lock ordering of the unit/Organization checks (3 and 4 concurrent transactions, cyclic and multi-move transfers between overlapping Organizations, random mixes, deadlock SQLSTATEs and their answer by the error layer), and the isolation levels | `tests/database/organization-lock-ordering…` |
| attendance, incl. one session per work date, the authoritative business time zone (the application role cannot change it; a correct date for another zone is refused), the `workDate` rule (time zone boundaries, DST, concurrency) and the service reading the zone from the database | `tests/attendance/` |
| roles, last administrator, privilege escalation, the role/unit rule | `tests/users/` |
| units, hierarchy, tree and cache, Organization rules | `tests/org-units/` |
| every route against anonymous / EMPLOYEE / MANAGER / ADMIN / SUPER_ADMIN | `tests/authorization/matrix.integration.test.js` |
| Phase 2: role authorization and privilege escalation (all four roles, self-modification, mass assignment, headers, IDOR), Organization isolation (ADMIN, MANAGER, EMPLOYEE, SUPER_ADMIN, with the audit of the attempts) | `tests/authorization/roles…`, `tests/authorization/organization-isolation…` |
| Phase 2: authentication (login, inactive account or Organization, first-login password change, invalid / expired / forged / revoked tokens) | `tests/authentication/` |
| Phase 2: Organizations (atomicity, deactivate / re-activate, what a deactivation leaves untouched; since Phase 10 created in setup, with their first ADMIN and no unit) | `tests/organizations/` |
| Phase 2: account management, the last ADMIN of an Organization and the last SUPER_ADMIN, with their races | `tests/users/account-management…`, `tests/users/last-admin…`, `tests/users/last-super-admin…` |
| Phase 2: PostgreSQL's own protection of the last administrators (non-superuser roles, deterministic and free-running races, REPEATABLE READ) | `tests/database/last-privileged-account-protection…` |
| Phase 2: attendance permissions (SUPER_ADMIN and ADMIN refused; MANAGER and EMPLOYEE allowed) | `tests/attendance/attendance-permissions…` |
| Phase 10: the suites for the new rules (onboarding, subscriptions and modules, the accidental check-out, the platform identity's exclusion, the manager's status change, tenant isolation) sit in the directories above; what changed in the tests and the harness is in [the Phase 10 reference](docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md#tests); the results of the runs change every time and are not repeated here | `tests/` |
| Subscription and module management: catalog and plans, the organization lifecycle (assign, change, remove, suspend, activate, exceptions, history), authorization against the four roles, enforcement (route, service, database; fail closed), concurrency, audit atomicity, and the six tables' database integrity | `tests/subscriptions/`, `tests/organizations/subscriptions-modules…`, `tests/database/module-integrity…`, `tests/database/subscription-integrity…`; the files and what they cover are in [docs/SUBSCRIPTIONS-AND-MODULES.md](docs/SUBSCRIPTIONS-AND-MODULES.md#13-test-coverage) |
| Phase 2: the SUPER_ADMIN bootstrap (service and real script: once, concurrent runs, secrets never printed) | `tests/bootstrap/` |
| Phase 2: the audit trail (rows, Organization, refusals, no credential, still append-only) | `tests/audit/` |
| Phase 3: manager assignment (lifecycle, refusals that leave nothing behind, who may, one transaction with the history and the audit row, concurrent assignments and deactivations) | `tests/managers/manager-assignment…` |
| Phase 3: the manager assignment history through the API (every path that records, no-ops, the timeline, deactivation, immutability) | `tests/managers/manager-assignment-history…` |
| Phase 3: what a manager sees (subtree, reassignment and moves at once, historical attendance by snapshot) | `tests/managers/manager-visibility…` |
| Phase 3: units (audit rows, Organization isolation, moves, retrieval, concurrent moves / creates / deactivations) | `tests/org-units/unit-hierarchy-rules…` |
| Phase 4: employee transfers (rules, refusals that leave nothing behind, who may, one transaction with the history and the audit row, concurrent transfers, deactivations and a burst without deadlock) | `tests/employees/employee-transfer.integration.test.js` |
| Phase 4: the employee unit history through the API (every path that records, no baseline, spells, the timeline and who reads it, retention, separation from the manager history) | `tests/employees/employee-transfer-history…` |
| Phase 4: what a transfer does to what managers see (the old manager loses, the new one gains, historical attendance by snapshot) | `tests/employees/employee-transfer-visibility…` |
| Phase 4: PostgreSQL's own guarantees for the employee history, and a unit that never changes Organization (privilege layer, trigger layer, the maintenance declaration) | `tests/database/employee-unit-history…`, `tests/database/orgunit-organization-immutable…` |
| Phase 3: PostgreSQL's own guarantees (history append-only, consistent, same Organization, recorded for every writer, races; no cycle can be written by anybody) | `tests/database/manager-assignment-history…`, `tests/database/unit-hierarchy-integrity…` |
| Phase 5: the snapshot at check-in (the employee's actual assignment; transfers, moves, promotions and deactivations never rewrite it), who may record, inactive scope, one session per work date, concurrent check-ins, legacy duplicate days | `tests/attendance/attendance-snapshots…` |
| Phase 5: the forgotten check-out policy at its exact boundaries (16 h inclusive, check-in + 8 h), the cleanup job (repeated, concurrent, as a script), midnight crossings, an Organization's deactivation preserving attendance | `tests/attendance/attendance-cleanup…` |
| Phase 5: corrections (the contract, every refusal, who may, what can never change, concurrency, one session per day intact) | `tests/attendance/attendance-corrections…` |
| Phase 5: the audit trail of attendance (every event, the denials, atomicity with revoked privileges and failing triggers, the address, no secrets, append-only) | `tests/attendance/attendance-audit…` |
| Phase 5: who sees which session, end to end (snapshot ∩ current subtree, transfers, moved units, NULL snapshot denied to managers, Organization isolation) | `tests/attendance/attendance-visibility…`, `tests/managers/manager-visibility…`, `tests/employees/employee-transfer-visibility…` |
| Phase 5: PostgreSQL's own guarantees (the snapshot guard, the cutover to the millisecond, immutability and its maintenance declaration, the column-level privilege, DST and midnight zones, the audit address) | `tests/database/attendance-snapshot-integrity…`, `tests/database/db-roles-script…` |
| Attendance review: the authorization matrix (every identity x every endpoint, the service called directly, the order of the gates) | `tests/attendance/attendance-authorization-matrix…` |
| Attendance review: the reads (voided sessions never leak, every list walked against an oracle, manager scope, tenant isolation at route, service and query level, work date and time) | `tests/attendance/attendance-reads…` |
| Attendance review: corrections rule by rule (every boundary, voided final, the one audit row, atomicity) | `tests/attendance/attendance-corrections-rules…` |
| Attendance review: real concurrency (check-in, check-out, the accidental check-out against the retry, corrections, a module switched off, lists read while sessions change) with invariants checked after every round | `tests/attendance/attendance-concurrency…` |
| Attendance review: the rules that need no database (schemas, the 16 h / 8 h policy, the default threshold of exactly 10 s, `presentCheckOut`, the mapping of `23P01`) | `tests/attendance/attendance-rules.unit.test.js` |
| Attendance review: PostgreSQL's non-overlap rule `Attendance_no_overlap` (owner role and application role, the exempt rows, the statement the service uses, what the API answers) | `tests/database/attendance-no-overlap…` |
| the files and what each covers, for all of attendance | [docs/ATTENDANCE.md, section 14](docs/ATTENDANCE.md#14-test-coverage) |
| Security finalization: the audit trail cannot be emptied or rewritten by any role without deliberately disabling a trigger (real roles, real statements, the cascade and replica-role routes, the owner's residual, the fixture helper `h.truncateTables`) | `tests/security/audit-log-protection…` |
| Security finalization: NUL bytes in input (every endpoint and field that takes a client string, every placement, no mutation, valid Unicode; the guard and the `toAppError` backstop without a database) | `tests/security/nul-byte-input…`, `tests/security/nul-byte-unit…`, `tests/users/hostile-input…` |
| Security finalization: I1 and I2 across the whole backend (leak scans, an independent oracle, query spies, forged actors and tokens, races) | `tests/security/i1-i2…` |
| Security finalization: I3, I5 and I6 (an ADMIN never administers an ADMIN at route, service and database; transfers stay core in five module states; a MANAGER sees only the account information of the other managers of their own unit and the units below it; uniform 403 / 404) | `tests/security/i3-i5-i6…`, `tests/managers/manager-visibility-phase10…` |
| Security finalization: I4 and the subscription security rules (no path activates a module but the SUPER_ADMIN's activation; mass assignment; identifiers; audit atomicity; the Organization-row lock order under concurrency) | `tests/security/i4…` |
| the files, the decisions and the open observations of the security finalization | [docs/SECURITY-FINALIZATION.md, sections 4 and 10](docs/SECURITY-FINALIZATION.md#10-security-regression-test-map) |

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
| POST | /api/users | SUPER_ADMIN (ADMIN accounts only, names `organizationId`), ADMIN (MANAGER and EMPLOYEE accounts of their Organization) | Create user |
| GET | /api/users | SUPER_ADMIN (the ADMIN accounts only; may narrow by `organizationId`), ADMIN (own Organization), MANAGER (themselves and the non-managers of their tree in full; **the other managers of their tree** as account information only: `id, name, email, role, isActive`; no manager outside it) | List, filters: `orgUnitId, role, isActive, search, organizationId (SUPER_ADMIN), page, limit` |
| GET | /api/users/:id | self, MANAGER (a non-manager of their tree in full; another manager of their tree as account information only; a manager outside it: `403`), ADMIN (own Organization), SUPER_ADMIN (an ADMIN or SUPER_ADMIN account only) | Get one |
| PATCH | /api/users/:id | SUPER_ADMIN (ADMIN accounts), ADMIN (MANAGER and EMPLOYEE accounts), MANAGER (`{ isActive }` only, an EMPLOYEE of their subtree), self (name, password) | Update |
| DELETE | /api/users/:id | SUPER_ADMIN (ADMIN accounts), ADMIN (MANAGER and EMPLOYEE accounts) | Deactivate (soft delete) |
| POST | /api/org-units | ADMIN (Phase 10: no longer SUPER_ADMIN) | Create unit (`parentId` optional; the first unit of an Organization in setup must be a root unit and completes the setup) |
| GET | /api/org-units/tree | ADMIN, MANAGER, EMPLOYEE (scoped; SUPER_ADMIN 403) | Nested tree |
| GET | /api/org-units/:id | ADMIN, MANAGER, EMPLOYEE (scoped; SUPER_ADMIN 403) | One unit with counts |
| PATCH | /api/org-units/:id | ADMIN (own Organization) | Rename or move |
| DELETE | /api/org-units/:id | ADMIN | **Deactivate** an empty unit (204). The row is never deleted; to the API the unit is gone (see [Organizational units are deactivated](#organizational-units-are-deactivated-never-deleted)) |
| GET | /api/org-units/:id/managers | ADMIN, MANAGER (own subtree) | The managers of a unit (Phase 3, see [Units, managers and the manager assignment history](#units-managers-and-the-manager-assignment-history-phase-3)) |
| PUT | /api/managers/:id/assignment | ADMIN | Assign a manager to a unit, `{ orgUnitId, reason? }`; one history row and one audit row for a real change, none for a no-op |
| GET | /api/managers/:id/assignments | ADMIN | The manager's assignment history, newest first (`page`, `limit`) |
| POST | /api/users/:id/transfer | ADMIN | Transfer an EMPLOYEE to another active unit of their Organization, `{ orgUnitId, reason? }` (Phase 4, see [Employee transfers](#employee-transfers-and-the-employee-unit-history-phase-4)); one history row and one audit row for a real change, none for a no-op |
| GET | /api/users/:id/transfers | ADMIN, EMPLOYEE (own) | The employee's transfer history, newest first (`page`, `limit`) |
| POST | /api/organizations | SUPER_ADMIN | Create an Organization **in setup, with its first ADMIN and no unit** (`{ name, admin: { name, email, password } }`; `unitName` is a 400; see [Onboarding](#onboarding-phase-10)) |
| GET | /api/organizations, /api/organizations/:id | SUPER_ADMIN | List (`isActive`, `setupComplete`, `search`, `page`, `limit`), read (with `setupCompletedAt`, `setupComplete`) |
| PATCH | /api/organizations/:id | SUPER_ADMIN | Rename, deactivate or re-activate (`{ name, isActive }`; re-activation needs an active unit once the setup is complete) |
| DELETE | /api/organizations/:id | SUPER_ADMIN | Deactivate (never deleted): its people lose access, nothing is touched |
| GET, PATCH | /api/modules, /api/modules/:code | SUPER_ADMIN | The module catalog: list, read, `PATCH { name?, description?, isActive? }` (no creation, the code never changes) (see [Subscriptions and optional modules](#subscriptions-and-optional-modules-phase-10-completed-by-the-subscription-management-work)) |
| GET, POST | /api/subscription-plans | SUPER_ADMIN | List the plans (`isActive`, `page`, `limit`); create one with its modules |
| GET, PATCH | /api/subscription-plans/:id | SUPER_ADMIN | Read a plan; rename, describe, offer or withdraw it (`PUT`/`DELETE`: 404; a plan is never deleted) |
| PUT | /api/subscription-plans/:id/modules/:code | SUPER_ADMIN | Switch one entitlement of a plan on or off `{ isIncluded }` (never a delete) |
| GET, PUT, PATCH | /api/organizations/:id/subscription | SUPER_ADMIN | An Organization's subscription; assign / change / remove the plan (`{ planId }` or `null`; activates nothing); suspend / reactivate (`{ status, reason }`) |
| GET | /api/organizations/:id/subscription/history | SUPER_ADMIN | The audit trail of that subscription (`page`, `limit`) |
| GET | /api/organizations/:id/modules | SUPER_ADMIN | Each optional module: plan includes it, active exception, entitled, enabled, effective |
| PUT | /api/organizations/:id/modules/:code | SUPER_ADMIN | Activate (needs entitlement: `409` with the reason) or deactivate (always allowed) a module `{ isEnabled }` |
| GET | /api/organizations/:id/modules/:code/history, /exceptions | SUPER_ADMIN | The activation history; the exceptions of the module, history included |
| POST, DELETE | /api/organizations/:id/modules/:code/exception | SUPER_ADMIN | Grant / revoke an exception `{ reason }` (entitles while the subscription is active and has a plan, never activates) |
| GET | /api/subscription | ADMIN (own Organization) | What an ADMIN may read about their own plan and modules (read only; SUPER_ADMIN, MANAGER, EMPLOYEE: 403) |
| POST | /api/attendance/check-in | MANAGER, EMPLOYEE | Start a work session, recorded with the employee's Organization, unit and zone (SUPER_ADMIN and ADMIN: 403; `403 MODULE_NOT_AVAILABLE` without the module; see [Phase 5](#attendance-rules-historical-snapshots-and-audit-integrity-phase-5)) |
| POST | /api/attendance/check-out | MANAGER, EMPLOYEE | End the open session; an accidental one (<= the threshold) is voided, the answer says `voided`: the session plus `voided: false`; for a voided one an EMPLOYEE gets the session plus `voided: true`, `voidedAt`, `voidReason`, a MANAGER **only `{ "voided": true }`** (SUPER_ADMIN and ADMIN: 403) |
| GET | /api/attendance/me | MANAGER, EMPLOYEE (SUPER_ADMIN and ADMIN: 403) | Own records, newest check-in first (`checkInAt` desc, `id` desc; page and total from one snapshot), filters `from, to` (YYYY-MM-DD), `includeVoided` (EMPLOYEE only) |
| GET | /api/attendance | ADMIN (own Organization; `includeVoided`), MANAGER (own sessions and their EMPLOYEES' in their subtree); SUPER_ADMIN 403 | Team records, same order and snapshot, filters `from, to, userId` (`organizationId` must equal your own) |
| PATCH | /api/attendance/:id | ADMIN (own Organization) | Correct a session's check-out, with a mandatory reason (audited); never a voided session; contract in [Phase 5](#correction-patch-apiattendanceid); a correction that overlaps the next session is `400 INVALID_ATTENDANCE_INTERVAL` |

The complete attendance reference (rules, lifecycle, every error code, the contract changes) is [docs/ATTENDANCE.md](docs/ATTENDANCE.md).

While an Organization is in setup every route except `GET /api/auth/me`, `POST /api/auth/logout`, `PATCH /api/users/<own id>`, `GET /api/org-units/tree` and `POST /api/org-units` answers `403 ORGANIZATION_SETUP_REQUIRED`.

## Database design

- `Organization` -> its `OrgUnit`s and `User`s; `User` -> optional `OrgUnit`; `OrgUnit` -> optional parent (self relation);
  `Attendance` -> `User`. Every `OrgUnit` has an `organizationId` (NOT NULL); a user has one unless they are a `SUPER_ADMIN`.
- **Phase 10 additions.** `Organization.setupCompletedAt` (NULL = being set up; defaults to the moment of the insert; backfilled with `createdAt`); six tables for subscriptions and modules:
  `Module`, `SubscriptionPlan`, `PlanModule` (plan <-> module), `OrganizationSubscription` (one row per Organization, `planId` nullable), `OrganizationModule` (`isEnabled`, unique per Organization and module),
  `OrganizationModuleException` (a row per grant, `revokedAt` once); `Attendance.voidedAt` and `voidReason`; `SystemConfiguration.accidentalCheckoutSeconds`. The subscription management change then added the status
  columns (`Module.isActive`, `SubscriptionPlan.isActive`, `PlanModule.isActive`, `OrganizationSubscription.status` and its who/when columns, `OrganizationModule.activatedAt` / `changedById`), the function
  `organization_module_entitled` and the triggers `Module_code_is_stable`, `SubscriptionPlan_code_is_stable`, `OrganizationSubscription_plan_must_be_active` and `OrganizationModule_activation_requires_entitlement`. Details in
  [docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md](docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md) and [docs/SUBSCRIPTIONS-AND-MODULES.md](docs/SUBSCRIPTIONS-AND-MODULES.md).
  Composite foreign keys `(parentId, organizationId)` and `(orgUnitId, organizationId)` make it impossible to nest a unit under
  a unit of another Organization or to put a user in a unit of another Organization, whatever the application does.
- Role rules, enforced by the CHECK `User_role_organization_unit_check`: `SUPER_ADMIN` has no Organization and no unit; `ADMIN` has
  an Organization and no unit; an active `MANAGER` or `EMPLOYEE` has an Organization and a unit. (An inactive legacy
  `MANAGER`/`EMPLOYEE` without a unit is still valid.) `Organization.isActive` and `OrgUnit.isActive` are read by authentication and by every unit operation.
- **Since Phase 10 every Organization whose setup is complete has at least one unit row**, and **an ACTIVE one has at least one ACTIVE unit**: deferred constraint
  triggers check both at commit. An Organization still being set up (`setupCompletedAt` NULL) has no unit yet; completing the setup needs an active one. Creating an Organization and its first unit in one transaction works (for an operational one); deleting, deactivating or
  moving the last (active) unit fails, also under concurrency (the triggers lock the Organization row first). An inactive
  Organization may have no active unit (deactivating it does not touch its units), and it can be **re-activated only while it has an
  active unit**. Deactivating a unit does not transfer its employees: an ACTIVE employee is moved first by an explicit user update (a transfer with history is an operation of a later phase), and former employees keep their link.
- `Attendance` keeps `organizationId` (NOT NULL), `orgUnitId` and `timeZoneSnapshot` as written at check-in time. For history they are
  the employee's Organization / `NULL` / `UTC`: the unit at the time is not known and is not guessed. `legacyMultiSessionExempt` marks the old duplicate
  rows. **`workDate` is always the date of `checkInAt` in the zone of `timeZoneSnapshot`**: the trigger
  `Attendance_work_date_consistency` refuses an insert or a change of these three columns that breaks it, so the one-session-per-day
  index cannot be dodged with a wrong `workDate`. The snapshot must BE the business time zone of the installation, which is a row of the database (`SystemConfiguration`) that the application role cannot change; once written, `workDate`, `checkInAt` and `timeZoneSnapshot` of a session are final. Since Phase 5 a session checked in at or after `SystemConfiguration.attendanceSnapshotsSince` must also carry a complete, current snapshot (`Attendance_snapshot_guard`), and `userId`, `organizationId` and `orgUnitId` can no longer change (`Attendance_snapshot_is_immutable`); `AuditLog.ipAddress` is the address of the request's connection.
- UUID primary keys; unique email; sibling organization units cannot share a name **ignoring case** (two partial unique
  indexes on `lower(name)`: one per parent, one for root units **per Organization**, so `NULL` parents are covered too). They are
  over ACTIVE units only: the name of a deactivated unit is free.
- All relations use `onDelete: Restrict`, so the database itself refuses to delete units with children or users,
  and users with attendance history. Users and units are deactivated, not deleted (the application role cannot delete a unit).
- Raw SQL that `schema.prisma` cannot describe (it exists only in the database, and in `prisma/schema.sql`):
  - `UNIQUE INDEX ... ON "Attendance"("userId") WHERE "checkOutAt" IS NULL` -> only one open check-in per user,
    even under concurrent requests.
  - `UNIQUE INDEX "Attendance_one_session_per_workdate" ON "Attendance"("userId", "workDate") WHERE NOT "legacyMultiSessionExempt" AND "voidedAt" IS NULL`
    -> one **non-voided** session per user per work date for every new row; the old duplicates are exempt, not deleted. With
    `UNIQUE INDEX "Attendance_one_void_per_workdate" ON "Attendance"("userId", "workDate") WHERE "voidedAt" IS NOT NULL` (at most one voided session per user and day) it makes one accidental retry possible and no more.
  - `UNIQUE INDEX "OrganizationModuleException_one_active"` (one non-revoked exception per Organization and module).
  - `EXCLUDE USING gist ("userId" WITH =, tsrange("checkInAt", COALESCE("checkOutAt", 'infinity'), '[)') WITH &&) WHERE ("voidedAt" IS NULL AND NOT "legacyMultiSessionExempt")` (`Attendance_no_overlap`, extension
    `btree_gist`) -> the sessions of one user that count never overlap; an open session runs to infinity, back to back is allowed (SQLSTATE `23P01`).
  - `CHECK ("checkOutAt" IS NULL OR "checkOutAt" >= "checkInAt")`, and `CHECK` that an auto-closed session has a check-out.
  - The case-insensitive organization-unit name indexes, the `pg_trgm` GIN indexes for the user search, the append-only
    trigger of `AuditLog`, the SQL function `hr_work_date`, the composite same-organization foreign keys, the role/organization
    CHECK, the "an Organization keeps a unit" constraint triggers and the attendance legacy-exemption guard (and, since Phase 10, the onboarding, module and void
    triggers and functions). Prisma cannot describe these; `schema.prisma` has comments at its end listing them.
- Indexes added for the real queries: `Attendance(userId, workDate)`, `Attendance(userId, checkInAt DESC)`,
  `Attendance(checkInAt DESC)`, `User(createdAt DESC)`, `AuditLog(requestId)`, and trigram indexes on `User(name)` and
  `User(email)` for the `search` filter (`ILIKE '%…%'`).
- **Hierarchy changes are serialized.** Creating, moving and deleting organization units takes one transaction-level
  advisory lock, so two administrators cannot each make a move that is valid alone and together creates a cycle. Since Phase 3 the
  database refuses a cycle for **any** writer too (trigger `OrgUnit_parent_is_acyclic`, which takes that same lock).
- **`ManagerAssignmentHistory`** (Phase 3): `managerId`, `organizationId`, `previousUnitId` (NULL for the first assignment), `newUnitId`, `effectiveAt`
  (`timestamp(6)`, UTC, strictly increasing per manager, unique with the manager), `actorId`, `reason`, `createdAt`. Indexed by manager and
  moment, by Organization and moment, and by each unit. Composite foreign keys keep the manager and both units in the row's Organization; a
  CHECK says previous ≠ new. Written only by the trigger `User_record_manager_assignment`, guarded by `ManagerAssignmentHistory_guard`, append-only
  by `ManagerAssignmentHistory_append_only` (see "Units, managers and the manager assignment history").

## Edge cases handled

- **Users:** an `ADMIN` has no unit and an active `MANAGER` or `EMPLOYEE` has one: anything else is a 400 `INVALID_ORG_UNIT`
  (also for a unit of another Organization). A role change that crosses that line names the unit in the same request (demote with the new unit; *since Phase 10 nobody promotes
  to or from `ADMIN` through the API*: an ADMIN moves people between MANAGER and EMPLOYEE only, a SUPER_ADMIN changes no role). An inactive legacy account without a unit can be edited, but not
  re-activated until it has a unit. A new user belongs to the Organization of their unit (an `ADMIN`, to the Organization the SUPER_ADMIN names).
  Duplicate email (409), unknown org unit (400), non-admins cannot change role, email, status or unit (a manager's `{ isActive }` for an employee of their subtree is the one exception),
  admin cannot change own role or deactivate self, the last active admin cannot be removed (409 `LAST_ADMIN`, race-safe),
  changing own password requires the current one, inactive users cannot log in and their tokens stop working, and a
  role change, a password change or a deactivation revokes the user's tokens at once.
- **Org units:** a unit belongs to the Organization of its parent (a root, to the ADMIN's own); moving a unit under a unit of
  another Organization is a 400 `INVALID_HIERARCHY`; deleting the last unit of an Organization, or the last **active** unit of an
  active Organization, is a 409 `LAST_ORG_UNIT`.
  No self-parent, no cycles (recursive CTE over the subtree, serialized by an advisory lock so concurrent
  moves cannot create one), duplicate sibling names ignoring case (also for root units, per Organization), delete (= deactivate, see above) blocked while the unit has
  active children or users. `GET /api/org-units/tree` is computed **per role**: an EMPLOYEE gets only their own unit, a MANAGER
  only their subtree (a recursive query with `UNION`, which also terminates on bad data), an ADMIN the whole tree, cached for
  `ORG_TREE_CACHE_SECONDS` (default 30; cleared on this instance by any hierarchy change; other instances see a change after at most
  that many seconds). The cache holds only the administrator's view and is never used for other roles.
- **Attendance:** one session per user per work date: after a check-out, a second check-in the same day is refused (409
  `ALREADY_RECORDED_FOR_DATE`, with the date; an open session is `ALREADY_CHECKED_IN`). No second check-in while one is open, no check-out without check-in, race conditions covered
  by the partial unique index and a conditional update (check-in is one `INSERT`, check-out one `UPDATE … RETURNING`),
  timestamps from the database clock, `workDate` in the company time zone, date filters validated (real calendar dates, `from <= to`). The sessions of one user never overlap (`Attendance_no_overlap`, so a session
  that crosses midnight cannot be run into by the next one, and a correction cannot stretch one into the next), and an accidental check-out is voided once per work date (the retry). The edge cases of the whole
  area are in [docs/ATTENDANCE.md](docs/ATTENDANCE.md).

## Security measures

`helmet` (default headers, no HSTS), CORS, 10 kb body limit, a guard that answers `400` to a NUL character in the path, query or body before anything else looks at the request (`middlewares/rejectNulBytes.js`), layered rate limits (login: per IP, per IP + email, per account; password recovery has its own limits),
revocable, issuer/audience-bound tokens with key rotation, versioned scrypt hashes with bounded concurrency, an append-only audit trail with
request ids, structured logs that never contain secrets or personal data, strict zod validation on every input
(unknown fields are rejected, which prevents mass assignment), UUID validation on path params,
Prisma parameterized queries (the one raw query uses a tagged template, so it is parameterized too),
password hashes never selected in responses, internal errors never leaked (single error format
`{ "error": { "code", "message", "details" } }`).

## Assumptions and known limitations

- Timestamps are stored as UTC in `timestamp without time zone` columns (a move to `timestamptz` is a separate, deliberate migration that was not combined with the clock fix). `workDate` follows the business time zone of the installation (`SystemConfiguration.businessTimeZone`); there is one time zone per installation.
- **Historical time zone.** The 28 sessions that existed before Phase 1 carry `timeZoneSnapshot = 'UTC'`. *Historical UTC is strongly supported by the available source code, configuration, and data evidence, but cannot be conclusively proven for every historical record.* The evidence: the first versions of the attendance service computed the work date with `startOfUtcDay()` (explicit UTC, not the server's zone: the development server's zone is `Asia/Damascus`); the later database function defaults to `COMPANY_TIMEZONE = UTC`, which the installation's `.env` also states, unchanged since before the last 24 sessions were written; and every stored `workDate` is the UTC date of its check-in. What it cannot show: the process environment at the moment of each write is not recorded, and these values cannot tell UTC from a zone between UTC+0 and UTC+3 (no check-in fell between 21:00 and 23:59 UTC). The migration therefore verifies only *consistency with UTC*. No historical value was recalculated or rewritten, and none will be without an explicit decision.
- **The business zone is changed by the owner, with one statement.** Nothing in the database stops a privileged role (the owner, a superuser) from disabling a trigger, truncating `SystemConfiguration` or changing the zone: that is a deliberate act of the privileged role, like dropping the audit trigger, and visible in the database log. The application role cannot do any of it. Sessions written before a change keep their zone and are final.
- **READ COMMITTED is required** by the Organization triggers (see "Concurrency, isolation and deadlocks"). REPEATABLE READ is refused by the database for the writes that need those checks (the read-only attendance list snapshot is the one place that uses it); SERIALIZABLE is unsupported. There is no automatic retry of a deadlock victim: it is answered as a retryable 409.
- The forgotten-session rules are the audit's example numbers (16 h / 8 h), not a company policy: confirm them (and whether night shifts or per-unit hours are needed). Only the check-out can be corrected; correcting a check-in or reopening a session is not implemented (the automatic closures are audited since Phase 5).
- **"An active user belongs to an active unit" is kept by the services, not by a database constraint.** Before the deactivation correction the foreign key (`ON DELETE RESTRICT`) made "delete the unit" and "put a user into it" mutually exclusive; a deactivation has no such guard in PostgreSQL. The two services take paired row locks (see "What happens to the people of a deactivated unit"), measured: 119 of 120 concurrent rounds broke the rule before the locks, 0 of 120 after. A privileged operator's direct `UPDATE "OrgUnit" SET "isActive" = false` (or a future code path that does not take the lock) is **not** covered. A deferred constraint trigger on `"User"` and `"OrgUnit"`, in the style of the Organization checks, would make it a database guarantee: not done, because it is a schema change and the services already close every path of this API.
- **Former employees and the Organization page.** `GET /api/org-units/:id` still reports `_count.users` as ALL users, former employees included, and the frontend's Organization page disables its Delete button when that count is above zero. The API deactivates a unit that has only former employees; the page will not offer it until `_count.users` counts active users only (a one-line change that alters a returned number, so it is not made without a decision) or the page changes. A manager's users list can show a former employee whose unit is deactivated: its id no longer resolves (`GET /api/org-units/:id` is 404); listing deactivated units is a later phase.
- **Re-activating a unit is not an API operation yet.** When it is added it must check, in addition to what PostgreSQL already enforces (a free name among active units, a unit in an active Organization), that the parent unit is active: nothing in the database stops an active unit below a deactivated parent.
- **API compatibility notes (Phase 2).** The response SHAPES did not change for an ADMIN, a MANAGER or an EMPLOYEE (no `organizationId`;
  `GET /api/auth/me` has the same fields). What did change, on purpose: a **SUPER_ADMIN's** user answers carry `organizationId`;
  `POST /api/attendance/check-in|check-out` answer **403** to an ADMIN or a SUPER_ADMIN (they answered 201 / 200 to an ADMIN in Phase 1); an ADMIN
  can no longer create, change or deactivate an ADMIN (403), and a user or unit of another Organization is a **404** for them; a second
  check-in on the same work date is a 409 (Phase 1). The frontend and the Postman collection do not use the new rules except the folder
  "6. Organizations and SUPER_ADMIN", which was added (reviewed against the new rules but not run here: there is no Newman in this environment); the
  85 earlier requests were left unchanged - none of them checks in as an ADMIN, and the two that send `role: ADMIN` expect 403.
- **API compatibility notes (Phase 10).** Behaviour that changed on purpose: a SUPER_ADMIN is a platform identity and gets `403` (or `404` for an operational account) on the units, the unit tree, managers, transfers, the
  employee and manager lists, every attendance route and the corrections, and can no longer create a MANAGER or an EMPLOYEE; `POST /api/organizations` takes no `unitName` and creates no unit, and the Organization is
  *in setup* until its ADMIN creates the first root unit (everything else is `403 ORGANIZATION_SETUP_REQUIRED` meanwhile); `POST /api/org-units` and `GET /api/org-units/tree` no longer take or accept `organizationId`;
  `GET /api/attendance/me` is `403` for an ADMIN and a SUPER_ADMIN; a manager's team attendance no longer contains other managers' sessions; a manager sees the account information of the other managers of their subtree (*corrected on 2026-12-14: the first Phase 10 reading was every manager of the Organization*) and may activate or deactivate
  the employees of their subtree; every attendance route is `403 MODULE_NOT_AVAILABLE` for an Organization without the module; the check-out response has `voided`. **The frontend and the Postman collection were not
  updated**: the SUPER_ADMIN screens that list units or employees, and the "first unit" field of the organization dialog, will fail against this backend and need a follow-up.
- **API compatibility notes (attendance review).** A MANAGER whose check-out is voided now receives only `{ "voided": true }` (no session id or times; an EMPLOYEE still gets the session plus `voided`, `voidedAt`, `voidReason`);
  attendance lists are ordered by `checkInAt` desc then `id` desc and their `meta.total` comes from the same snapshot as the page; a correction that overlaps the next session is `400 INVALID_ATTENDANCE_INTERVAL` even when
  a race created the overlap, and any other exclusion violation is `409 CONFLICT`. **The frontend and the Postman collection were not changed**: the screens that read the check-out answer must branch on `voided` before reading
  any other field. Details: [docs/ATTENDANCE.md, section 12](docs/ATTENDANCE.md#12-api-contract-changes-that-affect-the-future-frontend).
- **Attendance limits worth knowing** (full list in [docs/ATTENDANCE.md, section 13](docs/ATTENDANCE.md#13-known-limitations)): session times are the database's transaction-start clock (a check-out that waited for a lock records
  the instant it started); the application role can `INSERT` a session, so the database cannot refuse a back-dated check-in written outside the service; no database trigger demands an audit row (the service transaction does);
  the owner role could `TRUNCATE` `AuditLog` (*resolved on 2026-12-14 for every role except the owner, who can still switch the protection off on purpose: [docs/AUDIT-PROTECTION.md](docs/AUDIT-PROTECTION.md)*); a manager's team list judges the employee by their *current* role; ADMIN recovery is deferred.
- **A NUL byte in a text field answered `500`** (PostgreSQL text cannot hold it; a Phase 7 finding of severity Low). *Fixed on 2026-12-14:* `middlewares/rejectNulBytes.js` answers `400 VALIDATION_ERROR` for a NUL in the path, query or body
  **before authentication**, and `toAppError` maps SQLSTATE `22021` / `22P05` to the same `400`; the two tests that were marked `todo` are ordinary tests now: [docs/SECURITY-FINALIZATION.md](docs/SECURITY-FINALIZATION.md#3-nul-byte-input).
- **API compatibility notes (security finalization).** A request with a NUL character in the path, query or body is `400 VALIDATION_ERROR` (before `401` / `403`); a MANAGER receives only `{ id, name, email, role, isActive }` for **every
  other manager of their subtree** and sees no manager outside it (the managers of the subtree used to come back in full: `orgUnitId`, `createdAt`, `updatedAt`, `mustChangePassword` are gone for them; the managers outside it used to be
  listed as limited views and are now absent from `GET /api/users` and its `meta.total`, and `GET /api/users/:id` of one is `403`, it was `200`); `PATCH /api/users/:id` by an EMPLOYEE on an id that does
  not exist is `403` (it was `404`, which let an EMPLOYEE probe the ids of other Organizations). **The frontend and the Postman collection were not changed.** Details: [docs/SECURITY-FINALIZATION.md, section 9](docs/SECURITY-FINALIZATION.md#9-api-contract-changes-for-the-future-frontend-and-postman).
- **Manager visibility scope (Stage B correction, 2026-12-14).** Verifying I6 found that a manager could list and read **every** manager of the Organization (as limited views), contrary to the rule that a manager sees the managers of
  their own unit and of the units below it only. Fixed: `GET /api/users` puts the scope in the database query (the page and `meta.total` follow it), `GET /api/users/:id` answers `403` for a manager outside it, and
  `MANAGER_SEES_ALL_MANAGERS` was removed (there is no switch). `GET /api/org-units/:id/managers` is unchanged (`{ id, name, email, isActive }`, own subtree only); its user query now also carries the Organization. Managers left in a
  deactivated unit of the subtree stay listed by `GET /api/users` (approved: no new active-unit policy). **The frontend and the Postman collection were not changed**: a manager's user list no longer contains managers outside their
  subtree, and `GET /api/users/:id` of one is `403` (it was `200`). Details: [docs/SECURITY-FINALIZATION.md, section 7 (D5)](docs/SECURITY-FINALIZATION.md#7-deviations-found-and-fixed).
- **Approved decisions I1 to I6** are enforced across route, service and query (and by the database where it can know) and were verified by `tests/security/`: [docs/SECURITY-FINALIZATION.md, section 4](docs/SECURITY-FINALIZATION.md#4-the-approved-decisions-i1-to-i6-at-every-layer). Open observations (`TRUNCATE` of the other
  append-only tables, the services trusting their actor) are listed in [section 8](docs/SECURITY-FINALIZATION.md#8-open-decisions-and-observations) of that document.
- **Open decisions of Phase 10** (no temporary-password generation for ADMIN recovery, the readings I1 to I6 (*approved since, and verified: [docs/SECURITY-FINALIZATION.md](docs/SECURITY-FINALIZATION.md)*), the 1 to 60 second range of the threshold, the shape of the ADMIN-management API) are listed with the one-line change
  that would flip each in [docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md](docs/PHASE-10-AUTHORIZATION-AND-DATABASE.md#open-decisions).
- **A SUPER_ADMIN account is made only by the bootstrap script.** The approved creation rules name ADMIN, MANAGER and EMPLOYEE for a
  SUPER_ADMIN to create, so the API creates no second SUPER_ADMIN and moves nobody to or from the role; a second one is made by running the
  bootstrap's own procedure on a database where none exists, or by an operator in SQL. A SUPER_ADMIN can reset the password of another
  SUPER_ADMIN (system-wide trust). Confirm whether a SUPER_ADMIN may create SUPER_ADMINs before Phase 3.
- **An Organization's last-ADMIN rule is a protection against loss.** PostgreSQL does not require an ADMIN to exist from the moment an
  Organization exists in plain SQL (fixtures, a legacy Organization with none): it refuses to REMOVE the last one. Every Organization the API
  creates starts with an ADMIN.
- **Deactivating an Organization is a decision of this phase** (the approved text says it can be deactivated, not what it does): its people can
  no longer authenticate and their sessions end; nothing of theirs is changed. The seed (`prisma/seed.js`) is kept for a legacy
  single-Organization installation; with several Organizations it refuses to choose one.
- Tokens are revoked per **user** (all tokens at once), not individually: there is no "log out this device only".
- **Password reset needs a mail provider.** None is configured (`MAIL_TRANSPORT=none`), so no reset mail is sent until `setTransport` is connected (see [Password reset](#password-reset)).
- The administrator organization tree is cached per instance for up to `ORG_TREE_CACHE_SECONDS`: in a multi-instance deployment another instance can show a stale tree for that long. Set it to `0` to disable the cache.
- The reset-token expiry and JWT expiry use the application clock (NTP), unlike attendance, which uses the database clock.

