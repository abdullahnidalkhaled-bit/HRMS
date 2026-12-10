// PHASE 9: the migrations this file exercises are the ARCHIVED HISTORY (prisma/migration-history: the 29 that the single baseline replaced, byte for byte what was applied). Nothing in
// this file changed but where it reads them from: it keeps proving that the old upgrade path behaved as approved, and baseline-equivalence.integration.test.js proves that the baseline equals it.
// Phase 1 acceptance: a LEGACY installation (the five original migrations applied, data shaped like the real installation, see
// tests/support/legacy.js) is upgraded by the Phase 1 migrations, exactly as `prisma migrate deploy` does it.
//
// It proves, against a real PostgreSQL: no historical value changed, every row survived, the default Organization represents the
// installation, the legacy exceptions (inactive accounts without a unit, duplicated user-days) are preserved, and the new rules are
// enforced for NEW data by the database itself - including under concurrency. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { BASELINE, D1, D2, D3, D4, seedLegacyInstallation, fingerprint } = require("../support/legacy");

// The columns of the unique indexes, as PostgreSQL reports them in a violation (see failure() in tests/support/db.js).
const WORKDATE_KEY = '"userId", "workDate"';
const OPEN_SESSION_KEY = '"userId"';

const PHASE_1 = [
  "20261209090000_super_admin_role_enum",
  "20261209090100_organization_model_and_backfill",
  "20261209090200_organization_referential_integrity",
  "20261209090300_user_role_organization_checks",
  "20261209090400_organization_requires_unit",
  "20261209090500_attendance_snapshots_and_one_session_per_workdate",
];
// the forward-only migrations added after Phase 1 was committed (tests/database/migration-safety.unit.test.js lists them too)
const REMEDIATION = [
  "20261209120000_active_unit_invariant",
  "20261209120100_attendance_work_date_consistency",
  "20261209120200_runtime_role_privileges",
  "20261209130000_business_time_zone",
  "20261209130100_organization_check_gate",
  "20261209140000_orgunit_names_among_active_units",
];
// Phase 2 (roles and account management): a privilege and the two protections of the last administrators
const PHASE_2 = ["20261210100000_organization_management_privilege", "20261210100100_last_privileged_account_protection"];
// Phase 3 (units, managers and assignment history): the history table, the trigger that records it (with a baseline row per existing manager), the acyclic hierarchy
const PHASE_3 = ["20261211100000_manager_assignment_history", "20261211100100_manager_assignment_recording", "20261211100200_orgunit_hierarchy_acyclic"];
// Phase 4 (employee transfers): the employee unit history (NO baseline: nothing is invented), the trigger that records it, and the immutable Organization of a unit
const PHASE_4 = ["20261212100000_employee_unit_history", "20261212100100_employee_unit_recording", "20261212100200_orgunit_organization_immutable"];
// Phase 5 (attendance): the mandatory Organization snapshot and the cutover, the guards of a new session and the immutability of the snapshot, the column-level privilege, the audit address
const PHASE_5 = ["20261213100000_attendance_snapshot_cutover", "20261213100100_attendance_snapshot_guards", "20261213100200_attendance_runtime_privileges", "20261213100300_audit_log_ip_address"];

// A NEW session, written the way the attendance service writes it (workDate = the date of the check-in in the zone it names; closed
// here, so only the work-date rule can refuse it).
// The dates of the NEW sessions of this file (2099-12-1x) are deliberately far in the future: a session is "new" only when it is checked in at or after the CUTOVER, which
// is the real moment the migrations ran in this test. Dates in 2026 were after it only while the suite was written; as the calendar passed them, the sessions became history
// (no unit required) and the test that counts "historical sessions with a unit" began to fail. The assertions are unchanged.
const insertNewSession = (userId, checkIn, checkOut, { autoClosed = false } = {}) =>
  h.exec(
    `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "checkOutAt", "autoClosed", "timeZoneSnapshot", "createdAt")
     SELECT gen_random_uuid()::text, u."id", u."organizationId", u."orgUnitId", ($2::timestamp)::date, $2::timestamp, $3::timestamp, $4, 'UTC', $2::timestamp FROM "User" u WHERE u."id" = $1`,
    userId,
    checkIn,
    checkOut,
    autoClosed,
  );

describe("upgrading a legacy installation to the Phase 1 foundation", () => {
  let legacy;
  let fingerprintBefore;
  let fingerprintAfter;
  let baselineEnum;
  let baselineTables;
  let applied;

  before(async () => {
    await h.start({ staged: true, app: false });

    // 1. the OLD database: the five original migrations only
    h.ctx.staged.through(BASELINE);
    baselineEnum = (await h.sql(`SELECT unnest(enum_range(NULL::"Role"))::text AS v`)).map((r) => r.v);
    baselineTables = (await h.sql(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'Organization'`)).length;
    legacy = await seedLegacyInstallation();
    fingerprintBefore = await fingerprint();

    // 2. the upgrade: every migration after the baseline
    applied = h.ctx.staged.through(h.historyNames().at(-1));
    fingerprintAfter = await fingerprint();
  });
  after(() => h.stop());

  describe("migrations", () => {
    test("the baseline was the pre-Phase-1 database", () => {
      assert.deepEqual(baselineEnum, ["ADMIN", "MANAGER", "EMPLOYEE"]);
      assert.equal(baselineTables, 0, "there was no Organization table before Phase 1");
      assert.equal(legacy.expected.users, 12);
    });

    test("exactly the six Phase 1 migrations, the five remediation migrations, the final correction, the two of Phase 2, the three of Phase 3, the three of Phase 4 and the four of Phase 5 were applied, in order, and the five originals were not touched", async () => {
      assert.deepEqual(applied, [...PHASE_1, ...REMEDIATION, ...PHASE_2, ...PHASE_3, ...PHASE_4, ...PHASE_5]);
      const recorded = await h.sql("SELECT migration_name, finished_at IS NOT NULL AS done, rolled_back_at IS NOT NULL AS rolled_back FROM _prisma_migrations ORDER BY started_at");
      assert.deepEqual(recorded.map((r) => r.migration_name), h.historyNames());
      assert.ok(recorded.every((r) => r.done && !r.rolled_back));
    });

    test("the Role enum gained SUPER_ADMIN, in the order of the approved role model", async () => {
      const values = (await h.sql(`SELECT unnest(enum_range(NULL::"Role"))::text AS v`)).map((r) => r.v);
      assert.deepEqual(values, ["SUPER_ADMIN", "ADMIN", "MANAGER", "EMPLOYEE"]);
    });

    test("the expected indexes, constraints and triggers exist, and the old global root-name index is gone", async () => {
      const indexes = (await h.sql("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()")).map((r) => r.indexname);
      for (const name of [
        "Attendance_one_open_per_user",
        "Attendance_one_session_per_workdate",
        "OrgUnit_org_root_name_active_ci",
        "OrgUnit_sibling_name_active_ci",
        "OrgUnit_id_organizationId_key",
        "OrgUnit_organizationId_idx",
        "User_organizationId_idx",
        "User_email_key",
      ]) {
        assert.ok(indexes.includes(name), `missing index ${name}`);
      }
      assert.ok(!indexes.includes("OrgUnit_root_name_ci"), "the global root-name index must have been replaced");
      assert.ok(!indexes.includes("OrgUnit_org_root_name_ci") && !indexes.includes("OrgUnit_sibling_name_ci"), "the name indexes that counted every row were replaced by the ACTIVE-units ones");

      const constraints = (await h.sql("SELECT conname FROM pg_constraint WHERE connamespace = current_schema()::regnamespace")).map((r) => r.conname);
      for (const name of [
        "Attendance_checkout_after_checkin",
        "Attendance_auto_closed_has_checkout",
        "User_role_organization_unit_check",
        "OrgUnit_parent_same_organization_fkey",
        "User_unit_same_organization_fkey",
        "Attendance_unit_same_organization_fkey",
        "OrgUnit_organizationId_fkey",
        "User_organizationId_fkey",
        "Attendance_organizationId_fkey",
        "AuditLog_organizationId_fkey",
        // the original single-column foreign keys stay: the composite ones are ADDED, nothing is weakened
        "OrgUnit_parentId_fkey",
        "User_orgUnitId_fkey",
      ]) {
        assert.ok(constraints.includes(name), `missing constraint ${name}`);
      }

      const triggers = (
        await h.sql(`SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND c.relnamespace = current_schema()::regnamespace`)
      ).map((r) => r.tgname);
      for (const name of [
        "AuditLog_append_only",
        "Organization_requires_unit",
        "OrgUnit_organization_keeps_unit",
        "Organization_requires_unit_active",
        "OrgUnit_organization_keeps_unit_active",
        "Attendance_legacy_exemption_guard",
        "Attendance_work_date_consistency",
        "SystemConfiguration_guard",
      ]) {
        assert.ok(triggers.includes(name), `missing trigger ${name}`);
      }
    });
  });

  describe("legacy data preservation", () => {
    test("every row of every table survived, and every HISTORICAL column is byte for byte the same", () => {
      assert.deepEqual(fingerprintAfter.users, fingerprintBefore.users);
      assert.deepEqual(fingerprintAfter.units, fingerprintBefore.units);
      assert.deepEqual(fingerprintAfter.attendance, fingerprintBefore.attendance);
      assert.deepEqual(fingerprintAfter.audit, fingerprintBefore.audit);
      assert.equal(fingerprintAfter.users.count, legacy.expected.users);
      assert.equal(fingerprintAfter.units.count, legacy.expected.units);
      assert.equal(fingerprintAfter.attendance.count, legacy.expected.sessions);
      assert.equal(fingerprintAfter.audit.count, legacy.expected.audit);
    });

    test("one default Organization represents the installation, active, and every user and unit belongs to it", async () => {
      const organizations = await h.sql(`SELECT "id", "name", "isActive" FROM "Organization"`);
      assert.equal(organizations.length, 1);
      assert.equal(organizations[0].name, "Default Organization");
      assert.equal(organizations[0].isActive, true);
      const id = organizations[0].id;

      const [{ users }] = await h.sql(`SELECT count(*) FILTER (WHERE "organizationId" = $1)::int AS users FROM "User"`, id);
      const [{ units, inactive }] = await h.sql(`SELECT count(*) FILTER (WHERE "organizationId" = $1)::int AS units, count(*) FILTER (WHERE NOT "isActive")::int AS inactive FROM "OrgUnit"`, id);
      assert.equal(users, legacy.expected.users);
      assert.equal(units, legacy.expected.units);
      assert.equal(inactive, 0, "every existing unit is active after the migration");
    });

    test("the unit hierarchy is untouched: two roots, the same parents", async () => {
      const [{ roots }] = await h.sql(`SELECT count(*) FILTER (WHERE "parentId" IS NULL)::int AS roots FROM "OrgUnit"`);
      assert.equal(roots, legacy.expected.rootUnits);
      const [sales] = await h.sql(`SELECT "parentId" FROM "OrgUnit" WHERE "id" = $1`, legacy.units.sales);
      assert.equal(sales.parentId, legacy.units.hq);
    });

    test("the six legacy inactive MANAGER / EMPLOYEE accounts without a unit are preserved exactly as they were", async () => {
      const rows = await h.sql(`SELECT "role"::text AS role, "isActive", "orgUnitId" FROM "User" WHERE "role" IN ('MANAGER', 'EMPLOYEE') AND "orgUnitId" IS NULL`);
      assert.equal(rows.length, legacy.expected.inactiveWithoutUnit);
      assert.ok(rows.every((r) => r.isActive === false), "none of them was re-activated or assigned a unit");
      const [{ admins }] = await h.sql(`SELECT count(*)::int AS admins FROM "User" WHERE "role" = 'ADMIN' AND "orgUnitId" IS NULL AND "organizationId" IS NOT NULL`);
      assert.equal(admins, 1);
    });

    test("historical AuditLog rows are unchanged, keep a NULL organization, and the append-only trigger still refuses changes", async () => {
      const [{ withOrganization }] = await h.sql(`SELECT count("organizationId")::int AS "withOrganization" FROM "AuditLog"`);
      assert.equal(withOrganization, 0, "old audit rows were not rewritten");

      const [trigger] = await h.sql(`SELECT t.tgenabled::text AS enabled FROM pg_trigger t WHERE t.tgname = 'AuditLog_append_only' AND t.tgrelid = '"AuditLog"'::regclass`);
      assert.equal(trigger.enabled, "O", "the trigger is enabled");

      const update = await h.failure(h.exec(`UPDATE "AuditLog" SET "action" = 'TAMPERED'`));
      assert.equal(update?.code, "42501");
      assert.match(update.message, /append-only/);
      const remove = await h.failure(h.exec(`DELETE FROM "AuditLog"`));
      assert.equal(remove?.code, "42501");
      assert.deepEqual((await fingerprint()).audit, fingerprintBefore.audit);
    });
  });

  describe("attendance snapshots and legacy duplicates", () => {
    test("organization and time-zone snapshots are backfilled exactly; the historical unit is unknown (NULL), not guessed", async () => {
      const [org] = await h.sql(`SELECT "id" FROM "Organization"`);
      const [row] = await h.sql(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE "organizationId" = $1)::int AS in_default_org,
                count(*) FILTER (WHERE "timeZoneSnapshot" = 'UTC')::int AS utc,
                count("orgUnitId")::int AS with_unit
           FROM "Attendance"`,
        org.id,
      );
      assert.equal(row.total, legacy.expected.sessions);
      assert.equal(row.in_default_org, legacy.expected.sessions);
      assert.equal(row.utc, legacy.expected.sessions);
      assert.equal(row.with_unit, 0);
    });

    test("every duplicated user-day kept ALL its rows: six groups, the largest with nine sessions", async () => {
      const groups = await h.sql(`SELECT count(*)::int AS n FROM "Attendance" GROUP BY "userId", "workDate" HAVING count(*) > 1 ORDER BY 1`);
      assert.equal(groups.length, legacy.expected.duplicatedUserDays);
      assert.deepEqual(groups.map((g) => g.n), [2, 2, 2, 2, 3, 9]);
      assert.equal(groups.at(-1).n, legacy.expected.largestDuplicatedUserDay);
    });

    test("each duplicated user-day has exactly ONE canonical (non-exempt) row, the earliest; only the extra historical rows are exempt", async () => {
      const [{ exempt }] = await h.sql(`SELECT count(*) FILTER (WHERE "legacyMultiSessionExempt")::int AS exempt FROM "Attendance"`);
      assert.equal(exempt, legacy.expected.exemptSessions);

      const canonical = await h.sql(
        `SELECT a."userId", a."workDate", count(*) FILTER (WHERE NOT a."legacyMultiSessionExempt")::int AS canonical,
                (SELECT c."id" FROM "Attendance" c WHERE c."userId" = a."userId" AND c."workDate" = a."workDate" AND NOT c."legacyMultiSessionExempt") AS canonical_id,
                (SELECT f."id" FROM "Attendance" f WHERE f."userId" = a."userId" AND f."workDate" = a."workDate" ORDER BY f."checkInAt" LIMIT 1) AS earliest_id
           FROM "Attendance" a GROUP BY a."userId", a."workDate" ORDER BY 1, 2`,
      );
      assert.equal(canonical.length, 6 + 8 + 0, "14 user-days in the fixture: 6 duplicated and 8 single");
      for (const day of canonical) {
        assert.equal(day.canonical, 1, "exactly one non-exempt row per user and work date");
        assert.equal(day.canonical_id, day.earliest_id, "the canonical row is the first session of the day");
      }
    });

    test("auto-closed and corrected flags, and every historical value of every session, are unchanged", async () => {
      const [auto] = await h.sql(`SELECT "autoClosed" FROM "Attendance" WHERE "id" = $1`, legacy.autoClosedSession);
      const [corrected] = await h.sql(`SELECT "correctedAt" IS NOT NULL AS corrected FROM "Attendance" WHERE "id" = $1`, legacy.correctedSession);
      assert.equal(auto.autoClosed, true);
      assert.equal(corrected.corrected, true);
      assert.deepEqual((await fingerprint()).attendance, fingerprintBefore.attendance);
    });

    test("the migration did not recalculate workDate: it is still the UTC date of each check-in", async () => {
      const [{ differing }] = await h.sql(`SELECT count(*)::int AS differing FROM "Attendance" WHERE "workDate" <> ("checkInAt")::date`);
      assert.equal(differing, 0);
    });

    test("a NEW session is refused for a user-day that already has the canonical row (one with nine legacy sessions)", async () => {
      const error = await h.failure(insertNewSession(legacy.users.e1, `${D1} 20:00:00`, `${D1} 21:00:00`));
      assert.equal(error?.code, "23505");
      assert.equal(error.key, WORKDATE_KEY);
      const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1 AND "workDate" = $2::date`, legacy.users.e1, D1);
      assert.equal(n, 9, "the refused insert left no trace");
    });

    test("a legacy duplicate does not open a door: a user-day with a single historical row refuses a new session too", async () => {
      const error = await h.failure(insertNewSession(legacy.users.e3, `${D2} 15:00:00`, `${D2} 16:00:00`));
      assert.equal(error?.code, "23505");
      assert.equal(error.key, WORKDATE_KEY);
    });

    test("a new session is refused for a work date even if the first one is closed, or was closed automatically", async () => {
      const user = legacy.users.manager;
      await insertNewSession(user, "2099-12-10 09:00:00", "2099-12-10 10:00:00"); // the first session of the day: accepted, closed
      const second = await h.failure(insertNewSession(user, "2099-12-10 12:00:00", "2099-12-10 13:00:00"));
      assert.equal(second?.key, WORKDATE_KEY);

      await insertNewSession(user, "2099-12-11 09:00:00", "2099-12-11 17:00:00", { autoClosed: true }); // closed by the system
      const afterAuto = await h.failure(insertNewSession(user, "2099-12-11 18:00:00", "2099-12-11 19:00:00"));
      assert.equal(afterAuto?.key, WORKDATE_KEY);
    });

    test("a different work date is unaffected: the rule is per user and per day", async () => {
      assert.equal(await h.failure(insertNewSession(legacy.users.e2, "2099-12-12 09:00:00", "2099-12-12 10:00:00")), null);
      assert.equal(await h.failure(insertNewSession(legacy.users.e3, "2099-12-12 09:00:00", "2099-12-12 10:00:00")), null, "another user, same day");
    });

    test("CONCURRENT attempts to create the new session of one user and day: exactly one wins", async () => {
      // an ACTIVE legacy employee: since Phase 5 the database refuses a NEW session for an inactive account before it ever reaches the unique index this test is about
      const user = legacy.users.e3;
      const attempts = Array.from({ length: 8 }, (_, n) => insertNewSession(user, `2099-12-13 ${String(8 + n).padStart(2, "0")}:00:00`, `2099-12-13 ${String(8 + n).padStart(2, "0")}:30:00`));
      const results = await Promise.allSettled(attempts);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      const refused = results.filter((r) => r.status === "rejected");
      assert.equal(refused.length, 7);
      assert.ok(refused.every((r) => r.reason.meta?.code === "23505"), "every other attempt hit the unique index");
      const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1 AND "workDate" = '2099-12-13'::date`, user);
      assert.equal(n, 1);
    });

    test("history cannot be re-dated: a historical row's workDate or check-in cannot be changed to another day, and nothing changed", async () => {
      const before = (await fingerprint()).attendance;
      // a zone that surely moves the date of this check-in: UTC+14 does when it is 10:00 UTC or later, UTC-11 when it is earlier than 11:00
      const [row] = await h.sql(
        `SELECT "id", CASE WHEN "hr_work_date"("checkInAt", 'Pacific/Kiritimati') <> "workDate" THEN 'Pacific/Kiritimati' ELSE 'Pacific/Pago_Pago' END AS "otherZone"
           FROM "Attendance" WHERE "legacyMultiSessionExempt" LIMIT 1`,
      );
      for (const change of [`"workDate" = '2026-12-30'`, `"checkInAt" = '2026-12-30 10:00'`, `"timeZoneSnapshot" = '${row.otherZone}'`]) {
        const error = await h.failure(h.exec(`UPDATE "Attendance" SET ${change} WHERE "id" = $1`, row.id));
        assert.equal(error?.code, "23514", change);
        assert.match(error.message, /workDate, checkInAt and timeZoneSnapshot of an existing session cannot be changed/);
      }
      assert.deepEqual((await fingerprint()).attendance, before, "every historical value is intact");
    });

    test("the consistency rule closes the dodge: a new session on a historical duplicate day under ANOTHER workDate is refused", async () => {
      // e1 has nine sessions on D1. A new session CHECKED IN on D1 but dated D4 would not collide with them in the unique index.
      const error = await h.failure(
        h.exec(
          `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "checkOutAt", "timeZoneSnapshot", "createdAt")
           SELECT gen_random_uuid()::text, u."id", u."organizationId", u."orgUnitId", $2::date, $3::timestamp, $4::timestamp, 'UTC', $3::timestamp FROM "User" u WHERE u."id" = $1`,
          legacy.users.e1,
          D4,
          `${D1} 21:00:00`,
          `${D1} 22:00:00`,
        ),
      );
      assert.equal(error?.code, "23514");
      const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1`, legacy.users.e1);
      assert.ok(n >= 9, "no row was added");
    });

    test("the business time zone of the upgraded installation is 'UTC' (the zone of the newest session), and changing it later does not touch history", async () => {
      const [config] = await h.sql(`SELECT "id", "businessTimeZone" FROM "SystemConfiguration"`);
      assert.deepEqual({ ...config }, { id: 1, businessTimeZone: "UTC" });
      const before = (await fingerprint()).attendance;
      await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Asia/Riyadh'`);
      try {
        assert.deepEqual((await fingerprint()).attendance, before, "no historical value changed");
        const [row] = await h.sql(`SELECT count(*) FILTER (WHERE "timeZoneSnapshot" = 'UTC')::int AS utc, count(*)::int AS total FROM "Attendance"`);
        assert.equal(row.utc, row.total, "history keeps its own snapshot");
        // a legacy row can still be closed or corrected, and a no-op assignment of its date columns is not even checked
        const [open] = await h.sql(`SELECT "id" FROM "Attendance" WHERE "checkOutAt" IS NULL LIMIT 1`);
        assert.equal(await h.failure(h.exec(`UPDATE "Attendance" SET "workDate" = "workDate", "autoClosed" = false WHERE "id" = $1`, open.id)), null);
        // ... but a NEW session now needs the NEW zone
        const refused = await h.failure(insertNewSession(legacy.users.e2, "2099-12-14 08:00:00", "2099-12-14 09:00:00")); // written with 'UTC'
        assert.equal(refused?.code, "23514");
        assert.match(refused.message, /timeZoneSnapshot must be the business time zone of the installation/);
      } finally {
        await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC'`);
      }
    });

    test("the existing one-open-session rule still holds", async () => {
      // e1 already has an open session (2026-12-03): a second OPEN session on another day is refused by its own index.
      const error = await h.failure(
        h.exec(`INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot", "createdAt") SELECT gen_random_uuid()::text, u."id", u."organizationId", u."orgUnitId", '2026-12-20', '2026-12-20 09:00', 'UTC', '2026-12-20 09:00' FROM "User" u WHERE u."id" = $1`, legacy.users.e1),
      );
      assert.equal(error?.code, "23505");
      assert.equal(error.key, OPEN_SESSION_KEY);
    });

    test("the legacy marker cannot be used to bypass the rule: not on new rows, not by changing an existing one", async () => {
      const onInsert = await h.failure(
        h.exec(
          `INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt", "checkOutAt", "createdAt", "legacyMultiSessionExempt")
           VALUES (gen_random_uuid()::text, $1, '2026-12-01', '2026-12-01 21:00', '2026-12-01 22:00', '2026-12-01 21:00', true)`,
          legacy.users.e1,
        ),
      );
      assert.equal(onInsert?.code, "42501");
      assert.match(onInsert.message, /reserved for historical rows/);

      const [exempt] = await h.sql(`SELECT "id" FROM "Attendance" WHERE "legacyMultiSessionExempt" LIMIT 1`);
      const flip = await h.failure(h.exec(`UPDATE "Attendance" SET "legacyMultiSessionExempt" = false WHERE "id" = $1`, exempt.id));
      assert.equal(flip?.code, "42501");
      const [canonical] = await h.sql(`SELECT "id" FROM "Attendance" WHERE NOT "legacyMultiSessionExempt" LIMIT 1`);
      const raise = await h.failure(h.exec(`UPDATE "Attendance" SET "legacyMultiSessionExempt" = true WHERE "id" = $1`, canonical.id));
      assert.equal(raise?.code, "42501");
    });

    test("the forgotten-check-out columns are still writable: a legacy session can still be closed or corrected", async () => {
      const [open] = await h.sql(`SELECT "id" FROM "Attendance" WHERE "userId" = $1 AND "workDate" = $2::date`, legacy.users.e2, D3);
      assert.equal(await h.failure(h.exec(`UPDATE "Attendance" SET "checkOutAt" = '2026-12-03 17:00', "autoClosed" = true WHERE "id" = $1`, open.id)), null);
    });
  });

  describe("legacy users and the role / organization / unit rule", () => {
    test("Phase 3: the legacy ACTIVE manager has exactly ONE history row - a labelled baseline - the inactive manager without a unit has none, and nobody else has any", async () => {
      const rows = await h.sql(`SELECT * FROM "ManagerAssignmentHistory" ORDER BY "effectiveAt"`);
      assert.equal(rows.length, 1, "one existing manager with a unit, one row");
      const [row] = rows;
      const [manager] = await h.sql(`SELECT "orgUnitId", "organizationId" FROM "User" WHERE "id" = $1`, legacy.users.manager);
      assert.deepEqual([row.managerId, row.newUnitId, row.organizationId, row.previousUnitId, row.actorId], [legacy.users.manager, manager.orgUnitId, manager.organizationId, null, null]);
      assert.match(row.reason, /^Baseline: the manager assignment history starts here/, "it says it is a baseline, not the date of the real assignment");
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "ManagerAssignmentHistory" WHERE "managerId" = $1`, legacy.users.inactiveManager))[0].n, 0);
    });

    test("Phase 3: giving the legacy inactive manager a unit records an INITIAL assignment, continuing from nothing; the baseline of the other is untouched", async () => {
      const [unit] = await h.sql(`SELECT "id" FROM "OrgUnit" WHERE "isActive" ORDER BY "createdAt" LIMIT 1`);
      const baseline = (await h.sql(`SELECT * FROM "ManagerAssignmentHistory" WHERE "managerId" = $1`, legacy.users.manager))[0];
      assert.equal(await h.failure(h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, legacy.users.inactiveManager, unit.id)), null);
      const rows = await h.sql(`SELECT "previousUnitId", "newUnitId" FROM "ManagerAssignmentHistory" WHERE "managerId" = $1`, legacy.users.inactiveManager);
      assert.deepEqual(rows, [{ previousUnitId: null, newUnitId: unit.id }]);
      assert.deepEqual((await h.sql(`SELECT * FROM "ManagerAssignmentHistory" WHERE "managerId" = $1`, legacy.users.manager))[0], baseline);
      await h.exec(`UPDATE "User" SET "orgUnitId" = NULL WHERE "id" = $1`, legacy.users.inactiveManager); // as it was: the legacy account stays a legacy account
    });

    test("Phase 4: the legacy EMPLOYEES have NO history row - their earlier placements were never recorded and are not invented - and the first REAL transfer of one records the unit they were really in", async () => {
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "EmployeeUnitHistory"`))[0].n, 0, "no baseline, no guessed date, no guessed unit");
      const [employee] = await h.sql(`SELECT "id", "orgUnitId" FROM "User" WHERE "id" = $1`, legacy.users.e1);
      const [other] = await h.sql(`SELECT "id" FROM "OrgUnit" WHERE "isActive" AND "id" <> $1 ORDER BY "createdAt" LIMIT 1`, employee.orgUnitId);
      assert.equal(await h.failure(h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, employee.id, other.id)), null);
      const rows = await h.sql(`SELECT "fromUnitId", "toUnitId", "actorId" FROM "EmployeeUnitHistory" WHERE "userId" = $1`, employee.id);
      assert.deepEqual(rows.map((r) => ({ ...r })), [{ fromUnitId: employee.orgUnitId, toUnitId: other.id, actorId: null }]);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "EmployeeUnitHistory"`))[0].n, 1, "and nobody else has one");
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, employee.id, employee.orgUnitId); // as it was
    });

    test("Phase 5: EVERY historical session keeps its Organization (backfilled by Phase 1) and has NO unit - it is never invented - the legacy duplicates are still marked, and the cutover is after all of them", async () => {
      // "historical" = checked in AND recorded before the moment of the cutover (the sessions this test file adds later are all dated after it)
      const [facts] = await h.sql(
        `SELECT count(*)::int AS historical, count(a."orgUnitId")::int AS "withUnit", count(a."organizationId")::int AS "withOrganization"
           FROM "Attendance" a, "SystemConfiguration" c WHERE a."checkInAt" < c."attendanceSnapshotsSince" AND a."createdAt" < c."attendanceSnapshotsSince"`,
      );
      assert.ok(facts.historical >= 20, "the legacy installation has its history");
      assert.equal(facts.withOrganization, facts.historical, "every session has its Organization");
      assert.equal(facts.withUnit, 0, "no historical session was given a unit: an unknown unit stays NULL");
      const [marker] = await h.sql(
        `SELECT count(*) FILTER (WHERE a."legacyMultiSessionExempt")::int AS exempt,
                count(*) FILTER (WHERE a."legacyMultiSessionExempt" AND a."checkInAt" >= c."attendanceSnapshotsSince")::int AS "afterCutover"
           FROM "Attendance" a, "SystemConfiguration" c`,
      );
      assert.ok(marker.exempt >= 9, "the legacy duplicates are still marked: the exemption was not touched");
      assert.equal(marker.afterCutover, 0, "the marker is only on historical sessions");
    });

    test("an inactive legacy EMPLOYEE or MANAGER without a unit stays valid and can still be edited", async () => {
      assert.equal(await h.failure(h.exec(`UPDATE "User" SET "name" = 'Renamed legacy employee' WHERE "id" = $1`, legacy.users.inactiveNoUnit[0])), null);
      assert.equal(await h.failure(h.exec(`UPDATE "User" SET "name" = 'Renamed legacy manager' WHERE "id" = $1`, legacy.users.inactiveManager)), null);
    });

    test("such an account cannot be re-activated without a unit", async () => {
      for (const id of [legacy.users.inactiveNoUnit[1], legacy.users.inactiveManager]) {
        const error = await h.failure(h.exec(`UPDATE "User" SET "isActive" = true WHERE "id" = $1`, id));
        assert.equal(error?.code, "23514");
        assert.equal(error.constraint, "User_role_organization_unit_check");
      }
    });

    test("it can be re-activated once a unit of ITS OWN Organization is assigned, and not with a unit of another Organization", async () => {
      const id = legacy.users.inactiveNoUnit[2];
      const other = await h.createOrganization("Another organization", "Other first unit");
      const crossOrg = await h.failure(h.exec(`UPDATE "User" SET "orgUnitId" = $1, "isActive" = true WHERE "id" = $2`, other.unit.id, id));
      assert.equal(crossOrg?.code, "23503");
      assert.equal(crossOrg.constraint, "User_unit_same_organization_fkey");

      assert.equal(await h.failure(h.exec(`UPDATE "User" SET "orgUnitId" = $1, "isActive" = true WHERE "id" = $2`, legacy.units.hq, id)), null);
      const [row] = await h.sql(`SELECT "isActive", "orgUnitId" FROM "User" WHERE "id" = $1`, id);
      assert.deepEqual({ ...row }, { isActive: true, orgUnitId: legacy.units.hq });
    });

    test("an ACTIVE manager or employee without a unit cannot exist: not by update, not by insert", async () => {
      const update = await h.failure(h.exec(`UPDATE "User" SET "orgUnitId" = NULL WHERE "id" = $1`, legacy.users.e1));
      assert.equal(update?.constraint, "User_role_organization_unit_check");
      const [{ organizationId }] = await h.sql(`SELECT "organizationId" FROM "User" WHERE "id" = $1`, legacy.users.admin);
      const insert = await h.failure(
        h.exec(
          `INSERT INTO "User" ("id", "name", "email", "passwordHash", "role", "organizationId", "updatedAt")
           VALUES (gen_random_uuid()::text, 'No Unit', 'no-unit@hr.test', 'x', 'MANAGER', $1, now())`,
          organizationId,
        ),
      );
      assert.equal(insert?.constraint, "User_role_organization_unit_check");
    });

    test("the upgraded installation still has exactly one ADMIN, in the default Organization, without a unit", async () => {
      const [admin] = await h.sql(`SELECT u."orgUnitId", o."name" AS organization FROM "User" u JOIN "Organization" o ON o."id" = u."organizationId" WHERE u."id" = $1`, legacy.users.admin);
      assert.equal(admin.orgUnitId, null);
      assert.equal(admin.organization, "Default Organization");
    });
  });
});
