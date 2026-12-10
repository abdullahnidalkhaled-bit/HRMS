// The Phase 1 migrations (and the remediation migrations that follow them) FAIL CLOSED: when the existing data would break a new rule they stop with an explanation and change
// NOTHING - they never rename, delete, deactivate, assign or guess to make the rule fit.
//
// Each scenario runs the SQL of one migration, atomically, against a database whose data is deliberately wrong (through
// `prisma db execute`, the same engine that applies migrations), proves the refusal and that nothing was left behind, repairs the
// data, and lets the real `migrate deploy` carry on. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const h = require("../support/db");
const { BASELINE, insertUnit, insertUser } = require("../support/legacy");

const [ENUM, BACKFILL, INTEGRITY, ROLE_CHECKS, REQUIRES_UNIT, ATTENDANCE] = [
  "20261209090000_super_admin_role_enum",
  "20261209090100_organization_model_and_backfill",
  "20261209090200_organization_referential_integrity",
  "20261209090300_user_role_organization_checks",
  "20261209090400_organization_requires_unit",
  "20261209090500_attendance_snapshots_and_one_session_per_workdate",
];
const [ACTIVE_UNIT, WORK_DATE, PRIVILEGES, TIME_ZONE, GATE] = [
  "20261209120000_active_unit_invariant",
  "20261209120100_attendance_work_date_consistency",
  "20261209120200_runtime_role_privileges",
  "20261209130000_business_time_zone",
  "20261209130100_organization_check_gate",
];
const NAMES_AMONG_ACTIVE = "20261209140000_orgunit_names_among_active_units";
const ORGANIZATION_PRIVILEGE = "20261210100000_organization_management_privilege";
const LAST_PRIVILEGED = "20261210100100_last_privileged_account_protection";
const [EMP_HISTORY, EMP_RECORDING, IMMUTABLE] = ["20261212100000_employee_unit_history", "20261212100100_employee_unit_recording", "20261212100200_orgunit_organization_immutable"]; // Phase 4
const [HISTORY, RECORDING, ACYCLIC] = ["20261211100000_manager_assignment_history", "20261211100100_manager_assignment_recording", "20261211100200_orgunit_hierarchy_acyclic"];

const PRISMA_CLI = path.join(h.ROOT, "node_modules", "prisma", "build", "index.js");
const migrationSql = (name) => fs.readFileSync(path.join(h.ROOT, "prisma", "migrations", name, "migration.sql"), "utf8");

// Runs a script atomically (one implicit transaction, like a migration file) through the Prisma CLI. Never throws.
function runScript(sqlText) {
  const result = spawnSync(process.execPath, [PRISMA_CLI, "db", "execute", "--stdin", "--schema", path.join(h.ROOT, "prisma", "schema.prisma")], {
    cwd: h.ROOT,
    env: process.env,
    input: sqlText,
    encoding: "utf8",
    timeout: 120_000,
  });
  return { ok: result.status === 0, output: `${result.stdout}\n${result.stderr}` };
}

const tableExists = async (name) => (await h.sql(`SELECT to_regclass(quote_ident($1)) IS NOT NULL AS found`, name))[0].found;
const columnExists = async (table, column) =>
  (await h.sql(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`, table, column))[0].n === 1;
const constraintExists = async (name) => (await h.sql(`SELECT count(*)::int AS n FROM pg_constraint WHERE connamespace = current_schema()::regnamespace AND conname = $1`, name))[0].n === 1;
const triggerExists = async (name) =>
  (await h.sql(`SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND t.tgname = $1 AND c.relnamespace = current_schema()::regnamespace`, name))[0].n === 1;

describe("the Phase 1 migrations fail closed on data that breaks a new rule", () => {
  let unit;
  let admin;
  let organizationId;

  before(async () => {
    await h.start({ staged: true, app: false });
    h.ctx.staged.through(BASELINE);
    h.ctx.staged.through(ENUM); // so the later migrations can name 'SUPER_ADMIN'
  });
  after(() => h.stop());

  test("1. users but NO organizational unit: the default Organization is not created, nothing is invented", async () => {
    admin = await insertUser("ADMIN", "Lonely Admin", null, true);

    const result = runScript(migrationSql(BACKFILL));
    assert.equal(result.ok, false, "the migration must refuse");
    assert.match(result.output, /users but no organizational unit/);
    assert.match(result.output, /Create the first organizational unit and run the migration again/);

    assert.equal(await tableExists("Organization"), false, "the Organization table was not created");
    assert.equal(await columnExists("User", "organizationId"), false, "the transaction was rolled back as a whole");

    // repair: the operator creates the first unit; the real deploy then succeeds
    unit = await insertUnit("First unit", null);
    assert.deepEqual(h.ctx.staged.through(INTEGRITY), [BACKFILL, INTEGRITY]);
    [{ id: organizationId }] = await h.sql(`SELECT "id" FROM "Organization"`);
    const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM "User" WHERE "organizationId" = $1`, organizationId);
    assert.equal(n, 1, "after the repair the user was assigned to the default Organization");
  });

  test("2. accounts that break the role / organization / unit rule: the migration lists COUNTS (no names or e-mails) and changes nothing", async () => {
    // an ADMIN that has a unit, and an ACTIVE employee without one: both existed legally before Phase 1
    const adminWithUnit = await insertUser("ADMIN", "Secret Admin Name", unit, true);
    const activeNoUnit = await insertUser("EMPLOYEE", "Secret Employee Name", null, true);
    await h.exec(`UPDATE "User" SET "organizationId" = $1 WHERE "organizationId" IS NULL`, organizationId); // as the backfill would for rows added meanwhile

    const result = runScript(migrationSql(ROLE_CHECKS));
    assert.equal(result.ok, false);
    assert.match(result.output, /ADMIN with an organizational unit: 1/);
    assert.match(result.output, /active MANAGER or EMPLOYEE without a unit: 1/);
    assert.match(result.output, /Fix those accounts and run the migration again/);
    assert.doesNotMatch(result.output, /Secret Admin Name|Secret Employee Name|@hr\.test/, "no personal data in the message");

    assert.equal(await constraintExists("User_role_organization_unit_check"), false, "no constraint was added");
    const [{ stillThere }] = await h.sql(`SELECT count(*)::int AS "stillThere" FROM "User" WHERE "id" IN ($1, $2)`, adminWithUnit, activeNoUnit);
    assert.equal(stillThere, 2, "the offending accounts were not edited, deactivated or deleted");
    const [row] = await h.sql(`SELECT "orgUnitId", "isActive" FROM "User" WHERE "id" = $1`, activeNoUnit);
    assert.deepEqual({ ...row }, { orgUnitId: null, isActive: true });

    // repair (by the operator): the real deploy then succeeds
    await h.exec(`UPDATE "User" SET "orgUnitId" = NULL WHERE "id" = $1`, adminWithUnit);
    await h.exec(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, activeNoUnit);
    assert.deepEqual(h.ctx.staged.through(ROLE_CHECKS), [ROLE_CHECKS]);
    assert.equal(await constraintExists("User_role_organization_unit_check"), true);
  });

  test("3. an Organization that has no unit: the 'requires a unit' triggers are not created", async () => {
    await h.exec(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ('empty-org', 'Empty organization', now())`); // possible: the trigger does not exist yet

    const result = runScript(migrationSql(REQUIRES_UNIT));
    assert.equal(result.ok, false);
    assert.match(result.output, /1 organization\(s\) have no unit/);
    assert.equal(await triggerExists("Organization_requires_unit"), false);
    assert.equal(await triggerExists("OrgUnit_organization_keeps_unit"), false);
    const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'organization_requires_unit' AND pronamespace = current_schema()::regnamespace`);
    assert.equal(n, 0, "the trigger functions were rolled back with the rest");

    await h.exec(`DELETE FROM "Organization" WHERE "id" = 'empty-org'`);
    assert.deepEqual(h.ctx.staged.through(REQUIRES_UNIT), [REQUIRES_UNIT]);
    assert.equal(await triggerExists("Organization_requires_unit"), true);
  });

  test("4. attendance history that was NOT computed in UTC: the time-zone snapshot is refused, nothing is guessed", async () => {
    // a session whose workDate differs from the UTC date of its check-in: the signature of a non-UTC installation time zone
    await h.exec(
      `INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt", "checkOutAt", "createdAt")
       VALUES ('non-utc-session', $1, '2026-12-02', '2026-12-01 22:30', '2026-12-01 23:30', '2026-12-01 22:30')`,
      admin,
    );

    const result = runScript(migrationSql(ATTENDANCE));
    assert.equal(result.ok, false);
    assert.match(result.output, /1 attendance row\(s\) have a workDate that differs from the UTC date of their check-in/);
    assert.match(result.output, /Decide the historical time zone before migrating/);

    for (const column of ["organizationId", "orgUnitId", "timeZoneSnapshot", "legacyMultiSessionExempt"]) {
      assert.equal(await columnExists("Attendance", column), false, `${column} was not added`);
    }
    const [row] = await h.sql(`SELECT "workDate"::text AS "workDate" FROM "Attendance" WHERE "id" = 'non-utc-session'`);
    assert.equal(row.workDate, "2026-12-02", "the historical workDate is untouched (never recalculated)");
  });

  test("5. once the data is consistent, the real deploy of the Phase 1 migrations completes", async () => {
    await h.exec(`DELETE FROM "Attendance" WHERE "id" = 'non-utc-session'`);
    assert.deepEqual(h.ctx.staged.through(ATTENDANCE), [ATTENDANCE]);
    assert.equal(await columnExists("Attendance", "legacyMultiSessionExempt"), true);
  });

  test("6. an ACTIVE Organization without an active unit: the active-unit triggers are not created, no unit is activated for it", async () => {
    // every unit inactive while the Organization is active: possible before the rule exists (the column has existed since Phase 1)
    await h.exec(`UPDATE "OrgUnit" SET "isActive" = false`);
    const [{ active }] = await h.sql(`SELECT count(*) FILTER (WHERE "isActive")::int AS active FROM "Organization"`);
    assert.equal(active, 1);

    const result = runScript(migrationSql(ACTIVE_UNIT));
    assert.equal(result.ok, false);
    assert.match(result.output, /1 active organization\(s\) have no active unit/);
    assert.match(result.output, /Activate a unit of each of them \(or deactivate the organization\)/);
    assert.equal(await triggerExists("Organization_requires_unit_active"), false);
    assert.equal(await triggerExists("OrgUnit_organization_keeps_unit_active"), false);
    const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('organization_requires_active_unit', 'organization_keeps_active_unit') AND pronamespace = current_schema()::regnamespace`);
    assert.equal(n, 0, "the functions were rolled back with the rest");
    const [{ stillInactive }] = await h.sql(`SELECT count(*) FILTER (WHERE NOT "isActive")::int AS "stillInactive" FROM "OrgUnit"`);
    assert.ok(stillInactive > 0, "nothing was activated, deactivated or deleted to make the rule fit");

    // repair (by the operator): the real deploy then succeeds
    await h.exec(`UPDATE "OrgUnit" SET "isActive" = true`);
    assert.deepEqual(h.ctx.staged.through(ACTIVE_UNIT), [ACTIVE_UNIT]);
    assert.equal(await triggerExists("Organization_requires_unit_active"), true);
    assert.equal(await triggerExists("OrgUnit_organization_keeps_unit_active"), true);
  });

  test("7. an attendance row without a time-zone snapshot: the snapshot is not made NOT NULL, nothing is guessed or filled in", async () => {
    await h.exec(`INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt", "createdAt") VALUES ('no-snapshot', $1, '2026-12-03', '2026-12-03 10:00', now())`, admin);

    const result = runScript(migrationSql(WORK_DATE));
    assert.equal(result.ok, false);
    assert.match(result.output, /1 attendance row\(s\) have none/);
    const [{ nullable }] = await h.sql(`SELECT is_nullable = 'YES' AS nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'Attendance' AND column_name = 'timeZoneSnapshot'`);
    assert.equal(nullable, true, "the column is still nullable");
    assert.equal(await triggerExists("Attendance_work_date_consistency"), false);
    const [row] = await h.sql(`SELECT "timeZoneSnapshot" FROM "Attendance" WHERE "id" = 'no-snapshot'`);
    assert.equal(row.timeZoneSnapshot, null, "the row was not touched");

    // repair (by the operator, who knows the history of this row): the real deploy then succeeds
    await h.exec(`UPDATE "Attendance" SET "timeZoneSnapshot" = 'UTC' WHERE "id" = 'no-snapshot'`);
    assert.deepEqual(h.ctx.staged.through(WORK_DATE), [WORK_DATE]);
    assert.equal(await triggerExists("Attendance_work_date_consistency"), true);
  });

  test("8. the business time zone starts as the zone of the NEWEST session (it is not guessed), the checks keep working, and the history is not touched", async () => {
    assert.deepEqual(h.ctx.staged.through(PRIVILEGES), [PRIVILEGES]);
    // the installation had been writing sessions in Asia/Riyadh (the previous remediation took the zone from the environment):
    // 2026-12-03 10:00 UTC is 13:00 on the same date there, so the row stays consistent
    await h.exec(`UPDATE "Attendance" SET "timeZoneSnapshot" = 'Asia/Riyadh' WHERE "id" = 'no-snapshot'`);
    const [{ before }] = await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS before FROM "Attendance" t`);

    assert.deepEqual(h.ctx.staged.through(TIME_ZONE), [TIME_ZONE]);
    const [config] = await h.sql(`SELECT "id", "businessTimeZone" FROM "SystemConfiguration"`);
    assert.deepEqual({ ...config }, { id: 1, businessTimeZone: "Asia/Riyadh" });
    const [{ after }] = await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS after FROM "Attendance" t`);
    assert.equal(after, before, "no Attendance row was read for a change or changed by the migration");
    assert.equal(await triggerExists("SystemConfiguration_guard"), true);

    // the function it replaced is the one of the trigger that already existed: the trigger itself was not touched
    assert.equal(await triggerExists("Attendance_work_date_consistency"), true);
  });

  test("9. the gate migration changes functions, not data: the triggers stay, the checks still refuse, and the lock function exists", async () => {
    assert.deepEqual(h.ctx.staged.through(GATE), [GATE]);
    for (const name of ["Organization_requires_unit", "OrgUnit_organization_keeps_unit", "Organization_requires_unit_active", "OrgUnit_organization_keeps_unit_active"]) {
      assert.equal(await triggerExists(name), true, name);
    }
    const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'organization_check_gate' AND pronamespace = current_schema()::regnamespace`);
    assert.equal(n, 1);
    const error = await h.failure(h.exec(`UPDATE "OrgUnit" SET "isActive" = false`));
    assert.equal(error?.code, "23514", "every unit of the (active) Organization cannot be deactivated");
  });

  test("10. the unit-name indexes are narrowed to ACTIVE units: nothing is lost, nothing can fail, history is untouched", async () => {
    const [{ before }] = await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS before FROM "OrgUnit" t`);
    assert.deepEqual(h.ctx.staged.through(NAMES_AMONG_ACTIVE), [NAMES_AMONG_ACTIVE]);
    const [{ after }] = await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS after FROM "OrgUnit" t`);
    assert.equal(after, before, "no OrgUnit row was read for a change or changed");
    const indexes = (await h.sql(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'OrgUnit'`)).map((r) => r.indexname);
    assert.ok(indexes.includes("OrgUnit_org_root_name_active_ci") && indexes.includes("OrgUnit_sibling_name_active_ci"));
    assert.ok(!indexes.includes("OrgUnit_org_root_name_ci") && !indexes.includes("OrgUnit_sibling_name_ci"));
  });

  test("11. Phase 2, the privilege: it writes nothing (the staged database has no application role: the grant is conditional)", async () => {
    const fingerprint = async () => (await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS h FROM "User" t`))[0].h;
    const before = await fingerprint();
    assert.deepEqual(h.ctx.staged.through(ORGANIZATION_PRIVILEGE), [ORGANIZATION_PRIVILEGE]);
    assert.equal(await fingerprint(), before);
  });

  test("12. Phase 2, the protections: two triggers are added, no row is read for a change or changed, and the last ADMIN of the legacy Organization is protected", async () => {
    const fingerprint = async () => (await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS h FROM "User" t`))[0].h;
    const before = await fingerprint();
    assert.deepEqual(h.ctx.staged.through(LAST_PRIVILEGED), [LAST_PRIVILEGED]);
    assert.equal(await fingerprint(), before, "the migration changed no user");
    for (const name of ["User_organization_keeps_admin", "User_system_keeps_super_admin"]) {
      const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = $1 AND NOT tgisinternal AND tgrelid = '"User"'::regclass`, name);
      assert.equal(n, 1, name);
    }
    // what the migration promises about the DATA that was already there: every active ADMIN removed at once is refused (when there is one)
    const [{ admins }] = await h.sql(`SELECT count(*)::int AS admins FROM "User" WHERE "role" = 'ADMIN' AND "isActive"`);
    if (admins > 0) {
      const error = await h.failure(h.exec(`UPDATE "User" SET "isActive" = false WHERE "role" = 'ADMIN'`));
      assert.equal(error?.code, "23514");
      assert.match(error.message, /must keep at least one active administrator/);
    }
    assert.equal(await fingerprint(), before, "and the refused statement changed nothing");
  });

  test("13. Phase 3, the history table: it is created empty, no row of any other table is read for a change or changed", async () => {
    const fingerprint = async () => (await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS h FROM "User" t`))[0].h;
    const before = await fingerprint();
    assert.deepEqual(h.ctx.staged.through(HISTORY), [HISTORY]);
    assert.equal(await tableExists("ManagerAssignmentHistory"), true);
    assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "ManagerAssignmentHistory"`))[0].n, 0);
    assert.equal(await fingerprint(), before, "no user was touched");
    for (const name of ["ManagerAssignmentHistory_append_only", "ManagerAssignmentHistory_guard"]) assert.equal(await triggerExists(name), true, name);
    assert.equal(await constraintExists("ManagerAssignmentHistory_new_unit_same_organization_fkey"), true);
  });

  test("14. Phase 3, the recording trigger: ONE baseline row for each existing manager that has a unit, none for the others, and no account is changed", async () => {
    const accounts = async () => (await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS h FROM "User" t`))[0].h;
    const before = await accounts();
    const managersWithUnit = (await h.sql(`SELECT "id", "orgUnitId" FROM "User" WHERE "role" = 'MANAGER' AND "orgUnitId" IS NOT NULL ORDER BY "id"`));
    assert.deepEqual(h.ctx.staged.through(RECORDING), [RECORDING]);
    assert.equal(await accounts(), before, "no account was changed");
    const rows = await h.sql(`SELECT "managerId", "newUnitId", "previousUnitId", "actorId", "reason" FROM "ManagerAssignmentHistory" ORDER BY "managerId"`);
    assert.deepEqual(rows.map((r) => [r.managerId, r.newUnitId, r.previousUnitId, r.actorId]), managersWithUnit.map((m) => [m.id, m.orgUnitId, null, null]));
    assert.ok(rows.every((r) => /^Baseline:/.test(r.reason)));
    assert.equal(await triggerExists("User_record_manager_assignment"), true);
  });

  test("15. Phase 3, a CYCLE that already exists in the unit hierarchy stops the migration: a count only, no trigger, nothing changed; once repaired it applies and a cycle can no longer be written", async () => {
    const [{ id: root, organizationId: orgId }] = await h.sql(`SELECT "id", "organizationId" FROM "OrgUnit" WHERE "parentId" IS NULL ORDER BY "createdAt" LIMIT 1`);
    const child = crypto.randomUUID();
    await h.exec(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "parentId", "updatedAt") VALUES ($1, 'Child of the root', $2, $3, now())`, child, orgId, root);
    await h.exec(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, root, child); // root -> child -> root (no trigger exists yet: the data is forced)
    const before = JSON.stringify(await h.sql(`SELECT "id", "parentId" FROM "OrgUnit" ORDER BY "id"`));
    const refused = runScript(migrationSql(ACYCLIC));
    assert.equal(refused.ok, false);
    assert.match(refused.output, /own ancestor/);
    assert.ok(!refused.output.includes(root) && !refused.output.includes(child), "counts only: no id is named");
    assert.equal(await triggerExists("OrgUnit_parent_is_acyclic"), false, "no trigger was created");
    assert.equal(JSON.stringify(await h.sql(`SELECT "id", "parentId" FROM "OrgUnit" ORDER BY "id"`)), before, "nothing was repaired or guessed");

    await h.exec(`UPDATE "OrgUnit" SET "parentId" = NULL WHERE "id" = $1`, root); // the operator repairs the data
    assert.deepEqual(h.ctx.staged.through(ACYCLIC), [ACYCLIC]);
    assert.equal(await triggerExists("OrgUnit_parent_is_acyclic"), true);
    assert.equal((await h.failure(h.exec(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, root, child)))?.code, "23514");
  });

  test("16. Phase 4, the employee unit history: it is created empty, no row of any other table is read for a change or changed", async () => {
    const fingerprint = async () => (await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS h FROM "User" t`))[0].h;
    const before = await fingerprint();
    assert.deepEqual(h.ctx.staged.through(EMP_HISTORY), [EMP_HISTORY]);
    assert.equal(await tableExists("EmployeeUnitHistory"), true);
    assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "EmployeeUnitHistory"`))[0].n, 0);
    assert.equal(await fingerprint(), before, "no user was touched");
    for (const name of ["EmployeeUnitHistory_append_only", "EmployeeUnitHistory_guard"]) assert.equal(await triggerExists(name), true, name);
    assert.equal(await constraintExists("EmployeeUnitHistory_to_unit_same_organization_fkey"), true);
  });

  test("17. Phase 4, the recording trigger: NO baseline - an existing employee gets no row, nothing is invented - and the first real transfer records the unit they were really in", async () => {
    const [{ id: unitA, organizationId: orgId }] = await h.sql(`SELECT "id", "organizationId" FROM "OrgUnit" ORDER BY "createdAt" LIMIT 1`);
    const unitB = crypto.randomUUID();
    await h.exec(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "updatedAt") VALUES ($1, 'Second unit of the employee test', $2, now())`, unitB, orgId);
    const employee = crypto.randomUUID();
    await h.exec(
      `INSERT INTO "User" ("id", "name", "email", "passwordHash", "role", "organizationId", "orgUnitId", "updatedAt") VALUES ($1, 'Existing employee', 'existing.employee@hr.test', 'x', 'EMPLOYEE', $2, $3, now())`,
      employee,
      orgId,
      unitA,
    );
    const accounts = async () => (await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS h FROM "User" t`))[0].h;
    const before = await accounts();
    assert.deepEqual(h.ctx.staged.through(EMP_RECORDING), [EMP_RECORDING]);
    assert.equal(await accounts(), before, "no account was changed");
    assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "EmployeeUnitHistory"`))[0].n, 0, "no baseline for the employees that exist");
    assert.equal(await triggerExists("User_record_employee_unit"), true);

    await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, employee, unitB);
    const rows = await h.sql(`SELECT "fromUnitId", "toUnitId", "actorId", "reason" FROM "EmployeeUnitHistory" WHERE "userId" = $1`, employee);
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ fromUnitId: unitA, toUnitId: unitB, actorId: null, reason: null }]);
  });

  test("18. Phase 4, a unit can no longer change Organization without a declared maintenance operation: the trigger is added, no row is changed, the application-role grant is conditional", async () => {
    const units = async () => (await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS h FROM "OrgUnit" t`))[0].h;
    const before = await units();
    assert.equal(await triggerExists("OrgUnit_organization_is_immutable"), false);
    assert.deepEqual(h.ctx.staged.through(IMMUTABLE), [IMMUTABLE]);
    assert.equal(await units(), before, "no unit was touched");
    assert.equal(await triggerExists("OrgUnit_organization_is_immutable"), true);
    const [unit] = await h.sql(`SELECT "id" FROM "OrgUnit" ORDER BY "createdAt" LIMIT 1`);
    // the trigger answers before any foreign key is asked, so the target does not even have to exist
    const refused = await h.failure(h.exec(`UPDATE "OrgUnit" SET "organizationId" = 'another-organization' WHERE "id" = $1`, unit.id));
    assert.equal(refused?.code, "23514");
    assert.match(refused.message, /Organization of an organizational unit cannot be changed/);
  });

  test("19. the real deploy completes: every migration of the project is recorded as applied, in order", async () => {
    assert.deepEqual(h.ctx.staged.through(h.migrationNames().at(-1)), [], "nothing is left to apply");
    const recorded = await h.sql("SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY started_at");
    assert.deepEqual(recorded.map((r) => r.migration_name), h.migrationNames());
  });
});
