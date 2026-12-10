// The BASELINE MIGRATION (prisma/migrations/20261214000000_baseline) replaced the 29 migrations of the project's first phases. This is the permanent proof that it did not lose, add or
// change anything: the 29 ARCHIVED migrations (prisma/migration-history, byte for byte what was applied) are deployed from empty into one schema, the baseline ALONE into another
// schema of the same test database, and the two are compared object by object - every table, column (and its position), constraint, index, trigger, function (with the MD5 of its
// body), enum, extension, privilege of the application role (tables, columns), and comment - and then the one row of data the baseline writes. If a future change ever edits the
// baseline, this file says what no longer matches the history it stands for. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const catalog = require("../support/catalog");

const BASELINE = "20261214000000_baseline";

describe("the baseline migration equals the 29 migrations it replaced", () => {
  let chain; // the archived history, from empty
  let base; // the baseline, from empty
  let baseSchema;
  let chainRow;
  let baseRow;

  before(async () => {
    await h.start({ staged: true, app: false });
    baseSchema = `${h.ctx.schema}_bl`;

    const history = h.historyNames();
    assert.equal(history.length, 29, "the archive holds the 29 originals");
    assert.deepEqual(h.ctx.staged.through(history.at(-1)), history, "the 29 originals are deployed, in order, into the schema of this test");

    // the project's migrations, from the first one up to the baseline (nothing that may be added after it) into the SECOND schema
    assert.equal(h.migrationNames()[0], BASELINE, "the baseline is the first migration of the project");
    const second = h.createStagedMigrations({ from: h.MIGRATIONS_DIR, schema: baseSchema });
    try {
      assert.deepEqual(second.through(BASELINE), [BASELINE], "only the baseline is deployed");
    } finally {
      second.dispose();
    }

    chain = await catalog.snapshot((sql) => h.sql(sql), h.ctx.schema);
    base = await catalog.snapshot((sql) => h.sql(sql), baseSchema);
    const config = (schema) => h.sql(`SELECT "id", "businessTimeZone", ("attendanceSnapshotsSince" > (now() AT TIME ZONE 'utc') - interval '10 minutes') AS recent FROM "${schema}"."SystemConfiguration"`);
    chainRow = await config(h.ctx.schema);
    baseRow = await config(baseSchema);
  });

  after(async () => {
    try {
      if (baseSchema) await h.exec(`DROP SCHEMA IF EXISTS "${baseSchema}" CASCADE`);
    } finally {
      await h.stop();
    }
  });

  for (const category of catalog.CATEGORIES) {
    test(`${category}: identical (same members; for the columns also the same positions)`, () => {
      assert.ok(chain[category] && base[category], "both snapshots have the category");
      assert.deepEqual([...base[category]].sort(), [...chain[category]].sort());
      if (category === "columns") assert.deepEqual(base.columns, chain.columns, "the same columns in the same order (SELECT * and positional INSERT behave alike)");
    });
  }

  test("the snapshot is not vacuous: the objects the approved design is made of are really in both", () => {
    const census = (s) => ({ tables: s.tables.length, columns: s.columns.length, constraints: s.constraints.length, indexes: s.indexes.length, triggers: s.triggers.length, functions: s.functions.length, enums: s.enums.length });
    assert.deepEqual(census(base), { tables: 10, columns: 85, constraints: 115, indexes: 43, triggers: 20, functions: 22, enums: 1 });
    assert.deepEqual(census(chain), census(base));
    assert.ok(base.triggers.some((t) => t.includes("AuditLog_append_only")) && base.triggers.some((t) => t.includes("Attendance_snapshot_guard")) && base.triggers.some((t) => t.includes("OrgUnit_parent_is_acyclic")));
    assert.equal(base.constraints.filter((c) => c.includes("same_organization_fkey")).length, 9, "the nine composite same-Organization foreign keys");
    assert.ok(base.indexes.some((i) => i.includes("Attendance_one_session_per_workdate")), "one session per user and work date");
    assert.ok(base.column_acl.length === 7 && base.table_acl.some((a) => a.startsWith("AuditLog:") && a.includes("=ar/")), "the privileges the migrations grant to the application role");
  });

  test("the data: the baseline writes the one row of SystemConfiguration (zone UTC, cutover = now) exactly as the originals did, and no other row anywhere", async () => {
    assert.deepEqual(baseRow.map((r) => [r.id, r.businessTimeZone, r.recent]), [[1, "UTC", true]]);
    assert.deepEqual(chainRow.map((r) => [r.id, r.businessTimeZone, r.recent]), [[1, "UTC", true]]);
    for (const schema of [h.ctx.schema, baseSchema]) {
      for (const table of ["Organization", "OrgUnit", "User", "Attendance", "AuditLog", "PasswordResetToken", "ManagerAssignmentHistory", "EmployeeUnitHistory"]) {
        const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM "${schema}"."${table}"`);
        assert.equal(n, 0, `${schema}."${table}" is empty`);
      }
    }
  });

  test("the migration history of each schema is what it should be: 29 finished rows for the chain, ONE for the baseline", async () => {
    const rows = (schema) => h.sql(`SELECT migration_name FROM "${schema}"."_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY started_at, migration_name`);
    assert.deepEqual((await rows(h.ctx.schema)).map((r) => r.migration_name), h.historyNames());
    assert.deepEqual((await rows(baseSchema)).map((r) => r.migration_name), [BASELINE]);
  });
});
