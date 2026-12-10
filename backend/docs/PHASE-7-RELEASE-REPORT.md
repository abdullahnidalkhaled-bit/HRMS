# Phase 7 - Comprehensive Testing, Quality Assurance and Release Readiness

Date of the work: 2026-12-10. Repository state at the start and now: branch `main`, HEAD `459f4de` (Phase 6). Nothing was committed, pushed, deployed or migrated by this phase.
Everything below was measured on disposable PostgreSQL schemas of `hr_test` (and, for the browser, a disposable backend on one of them). The real `hr_system` database was never connected to.
No secret, password, token or connection string appears in this report.

**Legend.** *Verified* = I ran it and saw the result. *Reported* = taken from a read-only review or from reading code, not executed. *Recommendation* = my judgement.

---

## 1. Executive summary

* The system as built meets the approved requirements of Phases 1-6 in every area I could test. Two consecutive complete backend runs: **1391 tests, 1388 pass, 0 fail, 0 skipped, 3 todo** (both runs; 167.6 s and 164.0 s; at most 58 of 97 connections used). Frontend: lint clean, **228/228 tests (13 files)**, build ok. `npm audit`: 0 vulnerabilities in both packages.
* A real Chrome driven against a real backend on a real PostgreSQL: **54 workflow steps, 0 failures**, all four roles; the database state left behind passed 12 invariant queries (all zero violations) and the application's own role was refused all 6 attempts to rewrite history.
* Phase 7 added **88 tests** (72 backend in 7 new files, 16 frontend in 1 new file) and strengthened 1 existing test. They found **one real product defect (Low), fixed** with a 3-line change (+ regression test), **one time-bomb test defect, fixed**, and **one Low defect, reported and not fixed** (a NUL byte in text input is a 500 instead of a 400).
* Mutation testing (a deliberate break of one protection at a time): Phase 7 set 30/30 caught (one needed a new test first), Phase 5 set 43/43, frontend set 21/21. Every mutated file was restored and hash-verified.
* An independent read-only security review found **no Critical and no High** issue. It found five Medium issues that are operational or design decisions (placeholder JWT secret passes validation, no `trust proxy`, audit-row flooding by refused requests, self e-mail change without re-authentication, login-hashing exhaustion). I confirmed F1, F3, F4 and F6 against the code/behaviour myself.
* **Decision: NOT READY for release today - blocked on owner decisions and release actions, not on defects** (section 2).

---

## 2. Release decision

**NOT READY.** The code is a release candidate of good quality; what is missing are decisions and actions only the owner can take. I would change the decision to RELEASE READY when all of these are done:

| # | Condition | Why it blocks | Who |
|---|---|---|---|
| C1 | Approve (or change) the Phase 5 decisions that have been open since 2026-12-10: `AuditLog.ipAddress` as PII in an append-only table (and its retention); the **trusted-proxy topology**; legacy sessions without a unit snapshot invisible to managers; the 16 h / 8 h attendance defaults | Behaviour is implemented but not approved. With a reverse proxy and no `trust proxy` the per-IP limits become one shared budget and every audit row carries the proxy's address (finding F2). Setting it blindly would let a client choose its IP. | Owner |
| C2 | Production configuration: a real random `JWT_SECRET` (the example value in `.env.example` is 62 characters and **passes** the only check, length >= 32), non-placeholder bootstrap/seed credentials, `MAIL_TRANSPORT` not `console`, `VITE_COMPANY_TIMEZONE` equal to the configured business time zone | A copied example file starts a server with a publicly known signing key (F1) | Operator |
| C3 | Migrate `hr_system` deliberately: backup, **fresh rehearsal on a restored copy** (the last one is from Phase 5), apply the 24 pending forward migrations (it has 5 of 29), run `prisma/db-roles.sql` for the runtime role, bootstrap the SUPER_ADMIN with the CLI, repeat the fingerprints | Production data operation, forbidden in this phase; the database is still at the old schema | Owner/operator |
| C4 | Decide F4 (self e-mail change needs no current password and does not revoke sessions): accept the risk or approve the fix (section 11, proposed correction) | A stolen token can become a permanent takeover through "change e-mail + forgot password". It touches the approved authentication model, which I may not change without approval. | Owner |

If the owner accepts the listed Medium risks and decisions as they are, **the build as tested is releasable**.

---

## 3. Repository and architecture verification (verified)

* Branch `main`, HEAD `459f4de`; no stash; working tree = the Phase 7 changes only (section 11 lists them). `git diff -- backend/prisma` is empty: **no migration was added or changed** (29 migration folders, sealed by SHA-256 in `migration-safety.unit`, still pass).
* Product source changed in exactly one place: `backend/src/modules/organizations/organizations.service.js` (+3 lines). Everything else is tests. No endpoint, no table, no business rule was added.
* Architecture v1.0 is intact: Route -> Controller -> Service, central policy in `utils/permissions.js`, trigger-enforced database invariants, append-only audit trail, `--test-concurrency=6` in `package.json` unchanged.
* One skipped/todo scan: no `.skip`, `.only`, `xit` anywhere in `backend/tests` or `frontend/src`. The only `todo` before Phase 7 was an empty placeholder in `process-guards.test.js` (its stated reason - "needs a test database" - is stale; the cleanup/lock tests in `attendance-cleanup` cover part of it). Phase 7 adds two `todo` tests that state a desired behaviour (section 11, D3).

---

## 4. Backend results (verified)

**Baseline at clean HEAD (before any change), run twice:** 1319 tests, 1317 pass, **1 fail**, 0 skipped, 1 todo. The failure was deterministic and not a product bug: `legacy-upgrade` hard-coded "new session" dates in 2026-12-10..14, which stop being "after the cutover" once the real clock passes the migration moment (time bomb). Fixed (dates moved to 2099, assertions unchanged).

**Final, two consecutive complete runs (`npm test`):** 1391 tests / 335 suites / **1388 pass / 0 fail / 0 cancelled / 0 skipped / 3 todo** in both; peak connections 58 and 58 of 97 (limit for non-superusers), never above 85. The 3 todo = the pre-existing placeholder + 2 Phase 7 NUL-byte tests.
New and changed test files were also repeated **3 more times** in a row: 122 tests, 120 pass, 2 todo, every time (no intermittent failure).

**Requirement coverage** (46 backend requirements audited by an independent read-only agent, then my additions):

| Area | Evidence |
|---|---|
| Multi-Organization isolation, SUPER_ADMIN reach, org + unit + first ADMIN in one transaction, activation/deactivation, deactivated-org login and live sessions | Covered against the real database before Phase 7; Phase 7 adds a **concurrency** proof (6 requests with one admin e-mail -> 1 created, 5 clean 409, nothing left behind; 6 different Organizations at once all complete) and the **fault-injection** atomicity proof for Organization create/rename/deactivate |
| Four roles at route and service level | Route: matrix of 28 routes x 5 callers (existing). Service: new `service-level` tests call users, manager-assignment and employee-transfer services directly with disallowed actors (403/404, refusal audited, nothing changes). **Organizations and org-units services do not check the role themselves** (the router is the gate, documented in the file header) - pinned by two KNOWN DESIGN tests |
| Tokens | New `token-edge-cases` (15): alg none / other algorithm / kid / member order, `iat` skew (30 s ok, 120 s refused), type of `exp`, `tv`, `iss`, `aud`, `sub` (hostile text, 5000 chars), truncated/extended/tampered signature, `Authorization` header variants, key rotation with `JWT_PREVIOUS_SECRETS`, rotation does not bypass revocation, logout (one `SESSIONS_REVOKED` row with no token, atomic with its audit row) |
| Password recovery | New (16): hashed token only in the database, no account enumeration (unknown/inactive/deactivated-Organization identical), older token cancelled, single use under 6 concurrent resets (one password works), expiry edge, policy, every session revoked, audit rows hold no credential, a failing audit write undoes the reset |
| Rate limiting | New (9): per address+e-mail failure limit (successful logins never consume it), per-account throttle with `Retry-After` (known and unknown e-mail identical), per-address login limit, forgot/reset limits, per-user limit; a limited request changes nothing |
| Units, managers, subtree visibility, assignment history, manager deactivation not cascading | Existing and passing (`org-units`, `managers`, `users/account-management`); several managers on one unit incl. 8 concurrent |
| Employee transfers | Existing: same-Organization only, no-op, history + audit consistent, concurrent (7 scenarios), snapshots unchanged |
| Attendance | Existing: self-service, ADMIN/SUPER_ADMIN refused (route, service, database), one session per work date (12 concurrent check-ins), auto-close exactly +8 h, 16 h inclusive stale (predicate level), cleanup idempotent and concurrent (4 at once), midnight/DST/zones (database level), corrections, deactivated Organization/unit vs open sessions, legacy duplicates and unknown-unit sessions |
| Audit and history | Append-only trigger + privilege, no secrets (also a new unit-level test of the second filter layer), history tables written by triggers, atomicity for attendance/units/transfers/assignments (existing) and now Organization and account operations |
| Injection and hostile input | New (12): ten payloads through search, filters, ids, names, e-mails, passwords - inert, never widen a result, no table dropped, no row changed |

Test-quality findings from the audit: one test without any assertion (`orgunit-names`, strengthened), one with a misleading title (`phase2-audit`, its real atomicity is now proven by the new fault-injection tests), a few tautologies/fixture assertions (Low, left as they are: removing them would not weaken anything and changing them is cosmetic).

---

## 5. Frontend results (verified)

`eslint .` exit 0 (no warnings). `vitest run`: **13 files, 228 tests, all pass** (was 12 / 212). `vite build` ok (3275 modules; built into a scratch folder, the repository's `dist/` was not touched). `npm audit`: 0 vulnerabilities.
New (16): forgot-password and reset-password pages (generic answer, validation stops the request, 429 shows the wait, invalid/expired link explained, code field when the link has no token), **cache emptied on sign-out and on a 401** (the previous user's data cannot reach the next one), loading state (busy placeholders, then the rows), 429 on an ordinary request is an error state and the session stays, not-found page, language switch turns `lang`, `dir`, words and the stored choice (and back), pages without a session render in Arabic with RTL, a backend error is worded in Arabic.
Browser-only items were covered by the real-Chrome run (section 9): RTL layout, phone width without horizontal overflow, real keyboard/clicks.
Not testable in jsdom: CSS media queries (`css: false`) - the browser run covers them.

---

## 6. API integration (verified)

* Contract audit (static diff of every frontend service call against the mounted backend routes): **30 backend routes, 29 frontend requests, 0 frontend calls without a backend route.** One backend route is not called by the UI: `DELETE /api/organizations/:id` (the UI deactivates with `PATCH {isActive:false}`; same effect).
* Real-backend workflows: section 9.
* Postman collection against the real app on a disposable schema (pm shim, no Newman): folders 4, 7, 8, 9 = **63 requests, 118 checks, all pass**; folder 6 = **14 requests, 27 checks, all pass**. Folders 0-3 were **not** verified in this phase: they chain variables from a real bootstrap/seed and my shim lacks `$timestamp`; running them showed one genuine **stale request** (folder 2, "Create a user: duplicate email -> 409" has no `orgUnitId`, so the API correctly answers `400 INVALID_ORG_UNIT` first). That is a Low tooling defect in the collection, not in the API; not changed.

---

## 7. Database and migrations (verified, disposable schemas only)

* All **29 migrations** apply from an empty database in folder order; a second `migrate deploy` is "No pending migrations" (idempotent); `migrate status` up to date; recorded names equal the folders in the same order; none rolled back.
* `prisma validate` ok. Drift against `schema.prisma` = the same **11 statements** as in Phases 4 and 5: 9 composite same-Organization foreign keys and 2 trigram indexes, i.e. objects Prisma cannot describe (expected).
* Representative legacy database: `legacy-upgrade` 34/34 (staged upgrade from the pre-Phase-1 schema with a legacy fixture; every legacy row preserved, duplicated user-days all kept, history rows have no invented unit). `migration-fail-closed` (22 scenarios), `migration-safety.unit` (SQL scanner, SHA seals, no destructive statements, every migration documents purpose and recovery).
* Constraints/triggers/privileges: restricted-role, organization-integrity, unit-hierarchy-integrity (cycles, concurrent), active-unit-invariant, last-privileged-account-protection, snapshot guards, append-only history/audit - all in the passing suites. In the browser run, the application's own role was refused all of: UPDATE/DELETE of `AuditLog`, rewriting the unit snapshot of sessions, deleting sessions, updating the employee history, deleting the manager history.
* **Rollback:** Prisma has no down migrations; recovery is documented per migration and sealed, not executable. Restoring a backup was not exercised (production operation).
* `hr_system`: 5 of 29 migrations applied, **not touched**. Evidence: the harness only builds URLs from `TEST_DATABASE_URL` (`*_test`, refuses the application's database); a watcher sampled `pg_stat_activity` every 200 ms during both complete runs (798 and 779 samples): **zero connections to `hr_system` other than the user's two pgAdmin sessions**; inserts 3 -> 3, deletes 0 -> 0, size 9263647 -> 9263647 bytes. **One thing I cannot explain from statistics alone:** `tup_updated` of `hr_system` rose from 1570 (start of Phase 7) to 1919 now, also during minutes in which only the pgAdmin sessions were connected. No process of mine connects to that database; the cause is outside this session (the user's own tools or background catalog maintenance). The owner can compare the fingerprints from Phase 6 (users, units, attendance, audit) if there is any doubt.

---

## 8. Security findings

Independent read-only review (no code run) + my verification. No Critical, no High.

| Id | Sev. | Finding | Status |
|---|---|---|---|
| F1 | Medium | `JWT_SECRET` is only checked for length >= 32; the placeholder of `.env.example` (62 characters) passes, so a copied example runs with a publicly known key; the seeded ADMIN password is not forced to change | **Confirmed in code.** Release action C2 |
| F2 | Medium (behind a proxy only) | No `trust proxy`: behind a reverse proxy every client has the proxy's address - the per-address limits become one shared budget, the per-account throttle's trusted-address exemption is shared, `AuditLog.ipAddress` is always the proxy | Reported. Decision C1 |
| F3 | Medium | `PATCH /api/users/:id` is open to any role and every refusal writes a permanent audit row | **Reproduced:** 50 refused requests by an EMPLOYEE -> 50 permanent rows (1:1), bounded only by 300/min per user |
| F4 | Medium | An ADMIN/SUPER_ADMIN changes their own e-mail with no current password and without revoking sessions; with "forgot password" a stolen token becomes a permanent takeover | **Confirmed in code.** Decision C4 |
| F5 | Medium (availability) | Every login (even for an unknown e-mail) runs a 64 MiB scrypt; 2 concurrent + queue of 32, then 503; a few addresses can saturate it | Reported (code reading; not load-tested) |
| F6 | Low-Medium | A MANAGER/EMPLOYEE created by an administrator keeps the administrator-known password (only ADMINs must change it); logins are not audited | **Confirmed in code** |
| F7-F24 | Low/Info | No MFA; password policy 8 chars; token in `localStorage` (no XSS sink found, no CSP shipped); reset token in the query string; unbounded `page`; unpaginated tree; `Number(x) \|\| default` parsing of `TOKEN_TTL_SECONDS`/`PORT`; HSTS off; GUC-gated triggers depend on `db-roles.sql` being applied to the real runtime role (search_path not pinned, TEMP not revoked); global e-mail uniqueness is an existence oracle; request id accepted from the client; rate-limit counters in process memory | Reported, see the agent's list |

Checked and found safe (reviewed + tested): every route authenticates except login/forgot/reset; role and Organization always come from the database, never from the token; all id lookups are Organization-scoped (404, not 403); every write schema is strict (mass assignment); no unsafe raw SQL anywhere in `src/`; no secrets in responses, logs or audit rows (database query: 0 audit rows with a credential after the browser run); tokens die on password change/reset/role change/deactivation/logout/Organization deactivation; `.env` files untracked and ignored; no credentials in tracked files; 0 vulnerable dependencies.

---

## 9. End-to-end and concurrency (verified)

**Real Chrome + real backend + real PostgreSQL** (backend started by the test harness on a disposable schema with all migrations, the restricted application role and the real triggers; the Vite dev server proxied to it): EMPLOYEE/MANAGER 16 steps, ADMIN 20, SUPER_ADMIN 18 = **54 steps, 0 failures**. Highlights: check-in/out with the database clock; the backend itself refuses a second session; forced password change; Organization created with its first unit and ADMIN in one request; deactivated Organization ends its people's session on the very next request and blocks login; correction with reason; transfer and assignment flows with history; cross-Organization invisibility; Arabic RTL; phone width.
**Database state after the workflows** (queries on the disposable schema): 5 sessions; sessions without Organization 0; session Organization different from the employee's 0; duplicated user-day among new sessions 0; new sessions of ADMIN/SUPER_ADMIN 0; new sessions without unit snapshot 0; users in a unit of another Organization 0; non-SUPER_ADMIN without Organization 0; active Organizations without active unit 0 / without active ADMIN 0; units whose parent is in another Organization 0; audit rows holding a credential 0; 27 audit rows with the expected action mix.
**Concurrency, on the real database** (new in Phase 7 unless noted): 6 Organization creations with one admin e-mail; 6 distinct creations; 8 account creations with one e-mail; 4 identical Organization deactivations / re-activations / renames; 4 identical account deactivations; 6 parallel resets with one token; plus the existing 12-at-once check-ins, 4 parallel cleanup runs, 12-round last-ADMIN / last-SUPER_ADMIN races, concurrent transfers (7 scenarios), 8 concurrent manager assignments, concurrent hierarchy moves.

---

## 10. Mutation results (verified)

| Set | Result |
|---|---|
| Phase 7 (security, authentication, isolation, rate limiting, recovery, atomicity): 30 mutations | **30/30 caught.** 29 first; the 30th (remove the name filter of the audit snapshot) was an *equivalent mutant* - the layer is unreachable with the current allow-lists - and is now caught by a new unit-level test |
| Phase 5 (attendance, snapshots, cleanup lock, history): 43 mutations | **43/43 caught** |
| Frontend (21 mutations of UI rules) | **21/21 caught** |
| Manual | removing the cache clear in `AuthContext` fails both new cache tests; removing the Organization row lock fails 2 tests |

Restoration: after the backend runs `git diff -- backend/src backend/prisma` has the same SHA-256 as before (`1769eedf...`); after the frontend run the diff of tracked files is empty; each mutated file was also hash-compared by the runner.

---

## 11. Defects and corrections

| Id | Sev. | Defect | Action |
|---|---|---|---|
| D1 | Low (test) | Time-bomb in `legacy-upgrade` (dates in 2026 become "history" once the clock passes the cutover); the suite failed on every run from 2026-12-10 09:00 | **Fixed** in the test (dates -> 2099, assertions unchanged, comment explains) |
| D2 | Low (product) | `updateOrganization` read the row without a lock: 4 identical concurrent deactivations wrote 4 `ORGANIZATION_DEACTIVATED` rows and raised the token version 4 times (sequentially, "deactivating twice changes and audits nothing" always held) | **Fixed**: `SELECT ... FOR NO KEY UPDATE` on the Organization row before the read (the lock the UPDATE takes anyway, taken earlier; same lock order). Regression tests fail without it (mutation-verified); lock-ordering and attendance suites pass |
| D3 | Low (product) | A NUL byte in a users search or in a name (user, unit, Organization) reaches PostgreSQL, which cannot store it: the answer is the generic 500 instead of a 400. No leak, no change of state, reachable by authenticated users only | **Not fixed** (touches shared validation schemas; decision for the owner). Two `todo` tests state the desired 400; a third test pins "never a leak, never a change". Suggested fix: one `refine` rejecting `\u0000` in the shared string schemas |
| D4 | Info | A correctly signed token whose `sub` holds a NUL byte is a 500 (needs the signing secret) | Pinned by a KNOWN LIMIT test |
| D5 | Info | `%` and `_` in a search are wildcards (Prisma `contains`); only inside the caller's own scope, nothing is disclosed | Pinned by a KNOWN BEHAVIOUR test |
| D6 | Low (tooling) | Postman folder 2 "duplicate e-mail" request is stale (no `orgUnitId`) | Not changed |
| D7 | Info | `organizations` and `org-units` services rely on their router for the role check (users, attendance, assignments, transfers check it themselves) | Documented design; pinned by tests; defense in depth could be added later |

**Proposed correction for F4** (not implemented, awaits approval): require `currentPassword` for a change of one's own e-mail, raise `tokenVersion` on an e-mail change, notify the previous address.

**Files changed by Phase 7 (all uncommitted):** `backend/src/modules/organizations/organizations.service.js` (+3); `backend/tests/database/legacy-upgrade.integration.test.js` (dates); `backend/tests/database/orgunit-names.integration.test.js` (+3 assertions); new `backend/tests/audit/audit-snapshot-filter`, `authentication/password-recovery`, `authentication/rate-limiting`, `authentication/token-edge-cases`, `authorization/service-level`, `organizations/atomicity-and-concurrency`, `users/hostile-input` (`*.integration.test.js`); new `frontend/src/test/integration/recovery-and-locale.test.jsx`; this report.

---

## 12. Remaining gaps and deferred decisions

The eight gaps listed at the start of the phase, classified (none implemented, as required):

| # | Gap | Class | Impact | Security / privacy / operations | Recommendation |
|---|---|---|---|---|---|
| 1 | No AuditLog read API | Non-blocking, deferred | Nobody can review the trail in the application; investigation needs database access with the owner role | Positive: no new exposure of PII/IPs. Operational: slower incident response | Plan a read endpoint (SUPER_ADMIN all, ADMIN own Organization) in its own phase, with the privacy decision of #8 |
| 2 | ADMIN/MANAGER/EMPLOYEE cannot read their own Organization's name | Non-blocking, deferred | The UI cannot show the Organization name to them | None | Add the name to `/auth/me` later |
| 3 | Business time zone not exposed | Non-blocking, **needs configuration discipline** | The UI uses `VITE_COMPANY_TIMEZONE` for "today"; the server stays authoritative (every session carries its own zone) - a wrong value can show the wrong day near midnight, never record a wrong one | Operational | Pre-release check C2; expose the zone later |
| 4 | Some attendance 403 reasons distinguished only by message | Non-blocking, deferred | The UI shows the right text today; a reworded backend message would degrade it to a generic one | None | Add a `code` to those refusals |
| 5 | Deactivated units not listable | Non-blocking, deferred | History rows still name them; they cannot be browsed or reactivated | None | Add a filter later |
| 6 | History exposes `actorId` only | Non-blocking, deferred | The UI shows "You" / "Not available" for other actors | Privacy-positive; but an EMPLOYEE reading their own transfer history sees the administrator's UUID and the free-text reason (F14) | Decide who may see administrators' names before adding it |
| 7 | ADMIN role grant/removal through editing not offered | Non-blocking, by design | A SUPER_ADMIN creates ADMINs (with the Organization); an ADMIN cannot be promoted/demoted | Positive: no privilege-grant path | Keep |
| 8 | `AuditLog.ipAddress` privacy and trusted-proxy decision | **Release decision (conditional blocker)** | See C1 and F2 | PII in an append-only table; behind a proxy the limits and addresses degrade; a blind `trust proxy` would allow spoofing | Owner decision before production |

---

## 13. Severity classification

* **Critical: 0.  High: 0.**
* **Medium (5):** F1, F2 (conditional), F3, F4, F5 - operational/design, none a defect against an approved requirement.
* **Low:** D2 (fixed), D3, D6, F6 and most of F7-F24; Info: D4, D5, D7.
* Release-blocking items are the four conditions of section 2 (decisions and actions), not defects.

---

## 14. Exact commands and results

(all from `backend/` or `frontend/`; `TEST_DATABASE_URL` pointed at the disposable `hr_test`)

* `npm test` (= `node --test --test-concurrency=6`) x2 final: 1391 / 1388 pass / 0 fail / 0 skipped / 3 todo, both. Baseline at clean HEAD x2: 1319 / 1317 / 1 fail / 0 / 1.
* `node --test <9 new/changed files>` x3: 122 / 120 pass / 0 fail / 2 todo, each.
* `npx vitest run`: 13 files, 228 passed. `npx eslint .`: exit 0. `npx vite build` (scratch outDir): ok. `npm audit` (both): 0 vulnerabilities.
* `prisma migrate deploy` twice on a scratch schema: 29 applied, then "No pending migrations"; `prisma migrate status` up to date; `prisma migrate diff --from-url <scratch> --to-schema-datamodel`: the 11 known statements; `prisma validate`: valid.
* Mutation runners: Phase 7 set 30/30, Phase 5 set 43/43, frontend 21/21.
* Real-Chrome E2E: 3 scripts, 54 steps, 0 failures; database state script: all invariants 0.
* Postman (shim): folders 4/7/8/9 63 requests 118 checks pass; folder 6 14/27 pass.
* Contract audit: 30 routes, 29 requests, 0 unmatched.
* Debris check after everything: 0 leftover schemas in `hr_test`, 0 leftover `hr_it_*` roles, 0 cluster role settings.

---

## 15. Not executed, and why

* Anything against `hr_system` (forbidden): migration of the real database, restore from a backup, a fresh rehearsal on a restored copy.
* Deployment, production configuration, a reverse proxy, TLS, real e-mail delivery (no provider is configured), real cron scheduling of the cleanup job.
* Load/performance and the scrypt-saturation DoS (F5): reasoned from code, not load-tested.
* The 16 h stale edge and DST **through the API/job**: the service reads the database `now()`, which cannot be pinned; they are proven at predicate/database level (22 instants incl. DST and offset zones).
* Postman folders 0-3 (need a real bootstrap and `$timestamp`); the Bootstrap CLI against a real database.
* Accessibility audit with assistive technology, other browsers than Chrome, other operating systems.
* Fault injection for the bootstrap script (it is a CLI, not a request).
* A mutation sweep of Phases 1-4 sources beyond the sets above.

---

## 16. Recommended pre-release actions

1. Resolve C1-C4 (section 2).
2. Generate production secrets (`JWT_SECRET` >= 32 random characters, never the example); reject placeholders at startup (small, additive check - needs approval).
3. Decide the proxy topology and set `trust proxy` accordingly (then a test that an untrusted `X-Forwarded-For` is ignored).
4. Back up `hr_system`, rehearse the 24 migrations on a fresh restore, run `db-roles.sql` as the owner for the real runtime role and check `has_column_privilege` on the guarded columns, then migrate and fingerprint.
5. Decide D3 (NUL byte) and F4; consider F3 (deduplicate refusal rows) and force a password change for administrator-created MANAGER/EMPLOYEE accounts (F6).
6. Fix the stale Postman request (folder 2) and make folders 0-3 runnable from the bootstrap.
7. After the decisions, rerun `npm test` twice, `vitest`, the browser run and the debris check.
