// ADOPTING THE BASELINE (the baseline-era counterpart of legacy-upgrade.integration.test.js, which keeps proving the old upgrade path on the archived chain). An installation that was
// built by the 29 original migrations has their names in "_prisma_migrations" and the baseline pending: it must NOT run the baseline (its objects exist), it must swap the HISTORY
// and nothing else - README, "Database migrations, Adopting the baseline". This file simulates exactly such an installation with data in it, runs the documented procedure with the real
// Prisma CLI, and proves: the status was wrong before and is clean after, `migrate deploy` has nothing to do, not one row of data and not one object changed, the recorded checksum
// is the baseline file's, and the saved rows put the old history back exactly (the rollback). Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const h = require("../support/db");
const catalog = require("../support/catalog");
const { seedWorld } = require("../support/world");

const BASELINE = "20261214000000_baseline";
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const COLUMNS = `"id", "checksum", "finished_at"::text AS finished_at, "migration_name", "logs", "rolled_back_at"::text AS rolled_back_at, "started_at"::text AS started_at, "applied_steps_count"`;

describe("an installation with the old history adopts the baseline without touching its data or its objects", () => {
  let env; // the Prisma CLI as the OWNER, in the schema of this test (the application role may not even read the migration history)
  let oldRows;
  const cli = (args) => h.runPrisma(args, { env });
  const history = () => h.sql(`SELECT ${COLUMNS} FROM "_prisma_migrations" ORDER BY "started_at", "migration_name"`);
  const attempt = (args) => {
    try {
      return { ok: true, output: cli(args).stdout };
    } catch (error) {
      return { ok: false, output: `${error.stdout ?? ""}\n${error.stderr ?? ""}\n${error.message}` };
    }
  };

  before(async () => {
    await h.start();
    env = { ...process.env, DATABASE_URL: h.ctx.adminUrl, MIGRATE_DATABASE_URL: h.ctx.adminUrl };
    await seedWorld({ passwords: false }); // an Organization, units, accounts: data that must survive
    await h.seedSession((await h.ctx.prisma.user.findFirst({ where: { role: "EMPLOYEE" } })), { checkedInHoursAgo: 30, workedHours: 8 });
  });
  after(() => h.stop());

  test("the whole procedure: the history is swapped, the data and every object stay exactly as they were, and the saved rows restore the old history", async () => {
    // 0. an installation of the old kind: the 29 originals are recorded as applied (the baseline is not)
    const originals = h.historyNames();
    assert.equal(originals.length, 29);
    const t0 = Date.now() - 86_400_000;
    await h.exec(`DELETE FROM "_prisma_migrations"`);
    for (const [i, name] of originals.entries()) {
      const at = new Date(t0 + i * 1000).toISOString();
      await h.exec(
        `INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "started_at", "finished_at", "applied_steps_count") VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz, 1)`,
        crypto.randomUUID(),
        sha256(path.join(h.HISTORY_DIR, name, "migration.sql")),
        name,
        at,
      );
    }
    oldRows = await history();
    assert.equal(oldRows.length, 29);

    const dataBefore = await h.snapshot();
    const objectsBefore = await catalog.snapshot((sql) => h.sql(sql), h.ctx.schema);
    const configBefore = await h.sql(`SELECT "id", "businessTimeZone", "attendanceSnapshotsSince"::text AS since, "updatedAt"::text AS updated FROM "SystemConfiguration"`);

    // 1. BEFORE the adoption Prisma says so: the old migrations are not in the folder any more, the baseline is pending. (Running `migrate deploy` now would try to create what exists.)
    const before = attempt(["migrate", "status"]);
    assert.equal(before.ok, false, "the status is not clean");
    assert.match(before.output, /not found locally in prisma\/migrations:\s+20261129085436_init/, "the 29 recorded migrations are not in the folder any more");
    assert.match(before.output, new RegExp(`have not yet been applied:\\s+${BASELINE}`), "the baseline is pending");

    // 2. the procedure: a copy of the rows (for the rollback), then the history is replaced - the rows are deleted and the baseline is recorded as applied, WITHOUT running it
    const saved = await history();
    await h.exec(`DELETE FROM "_prisma_migrations"`);
    cli(["migrate", "resolve", "--applied", BASELINE]);

    // 3. afterwards
    const after = attempt(["migrate", "status"]);
    assert.equal(after.ok, true, after.output);
    assert.match(after.output, /Database schema is up to date/);
    const deploy = cli(["migrate", "deploy"]);
    assert.match(deploy.stdout, /No pending migrations to apply/, "`migrate deploy` has nothing to do");

    const rows = await history();
    assert.equal(rows.length, 1, "one row of history: the baseline");
    assert.equal(rows[0].migration_name, BASELINE);
    assert.equal(rows[0].checksum, sha256(path.join(h.MIGRATIONS_DIR, BASELINE, "migration.sql")), "recorded with the checksum of the baseline file");
    assert.ok(rows[0].finished_at && rows[0].rolled_back_at === null);

    assert.equal(await h.snapshot(), dataBefore, "not one row of data changed (organizations, units, accounts, sessions, histories, audit)");
    assert.deepEqual(await h.sql(`SELECT "id", "businessTimeZone", "attendanceSnapshotsSince"::text AS since, "updatedAt"::text AS updated FROM "SystemConfiguration"`), configBefore, "the configuration row, cutover included, is untouched");
    assert.deepEqual(await catalog.snapshot((sql) => h.sql(sql), h.ctx.schema), objectsBefore, "not one object or privilege changed: the baseline was recorded, never run");

    // 4. the rollback: the saved rows put the old history back, exactly
    await h.exec(`DELETE FROM "_prisma_migrations"`);
    for (const r of saved) {
      await h.exec(
        `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count") VALUES ($1, $2, $3::timestamptz, $4, $5, $6::timestamptz, $7::timestamptz, $8)`,
        r.id,
        r.checksum,
        r.finished_at,
        r.migration_name,
        r.logs,
        r.rolled_back_at,
        r.started_at,
        r.applied_steps_count,
      );
    }
    assert.deepEqual(await history(), oldRows, "the 29 original rows are back, column for column");
    assert.equal(await h.snapshot(), dataBefore, "and the data is still untouched");
  });

  test("the checksum Prisma records is the SHA-256 of the file, so a later `migrate status` can notice an edited baseline", async () => {
    await h.exec(`DELETE FROM "_prisma_migrations"`);
    cli(["migrate", "resolve", "--applied", BASELINE]);
    assert.equal((await history())[0].checksum, sha256(path.join(h.MIGRATIONS_DIR, BASELINE, "migration.sql")));
  });
});
