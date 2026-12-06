const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const h = require("../support/db");

// The project's .env is loaded by @prisma/client whenever it is required; what these tests assume is therefore defined first.
const HERMETIC = { env: { LOG_LEVEL: "silent", COMPANY_TIMEZONE: "UTC" } };

const ROOT = path.resolve(__dirname, "..", "..");

// BIZ-2: the SQL function hr_work_date(checkInAt, timeZone) - the business calendar day of a session - against real
// PostgreSQL: DST transitions, half-hour and 45-minute zones, the date line, independence from the session's own
// time zone, and an independent oracle (Intl, which has its own copy of the time zone database).
describe("hr_work_date(timestamp, tz)", () => {
  before(() => h.start(HERMETIC));
  after(h.stop);

  const workDate = async (utc, tz) => {
    const [{ day }] = await h.ctx.prisma.$queryRaw`SELECT "hr_work_date"(${utc}::timestamp, ${tz}) AS "day"`;
    return day === null ? null : day.toISOString().slice(0, 10);
  };

  // [time zone, the instant (UTC), the calendar day there, what it shows]
  const CASES = [
    ["UTC", "2026-03-10 23:59:59", "2026-03-10", "UTC is the identity"],
    ["UTC", "2026-03-11 00:00:00", "2026-03-11", ""],
    // the audit's example: 22:30 UTC is already tomorrow in UTC+3
    ["Asia/Riyadh", "2026-03-10 20:59:59", "2026-03-10", "23:59:59 local"],
    ["Asia/Riyadh", "2026-03-10 21:00:00", "2026-03-11", "midnight local"],
    ["Asia/Riyadh", "2026-03-10 22:30:00", "2026-03-11", "THE case of the finding"],
    ["Asia/Riyadh", "2026-12-31 21:00:00", "2027-01-01", "year boundary"],
    // New York, spring forward 2026-03-08 (02:00 EST -> 03:00 EDT): a 23-hour day
    ["America/New_York", "2026-03-08 04:59:59", "2026-03-07", "23:59:59 EST the day before"],
    ["America/New_York", "2026-03-08 05:00:00", "2026-03-08", "midnight EST"],
    ["America/New_York", "2026-03-08 06:59:59", "2026-03-08", "01:59:59 EST, the last second before the jump"],
    ["America/New_York", "2026-03-08 07:00:00", "2026-03-08", "03:00 EDT (02:xx does not exist)"],
    ["America/New_York", "2026-03-09 03:59:59", "2026-03-08", "23:59:59 EDT: the 23-hour day is not over"],
    ["America/New_York", "2026-03-09 04:00:00", "2026-03-09", "midnight EDT"],
    // New York, fall back 2026-11-01 (02:00 EDT -> 01:00 EST): a 25-hour day
    ["America/New_York", "2026-11-01 03:59:59", "2026-10-31", "23:59:59 EDT the day before"],
    ["America/New_York", "2026-11-01 04:00:00", "2026-11-01", "midnight EDT"],
    ["America/New_York", "2026-11-01 05:30:00", "2026-11-01", "01:30 EDT (first time)"],
    ["America/New_York", "2026-11-01 06:30:00", "2026-11-01", "01:30 EST (the repeated hour)"],
    ["America/New_York", "2026-11-02 04:59:59", "2026-11-01", "23:59:59 EST: the 25-hour day is not over"],
    ["America/New_York", "2026-11-02 05:00:00", "2026-11-02", "midnight EST"],
    // Auckland: UTC+13 in summer, +12 in winter, DST starts 2026-09-27
    ["Pacific/Auckland", "2026-01-15 10:59:59", "2026-01-15", "23:59:59 NZDT"],
    ["Pacific/Auckland", "2026-01-15 11:00:00", "2026-01-16", "midnight NZDT"],
    ["Pacific/Auckland", "2026-07-15 11:59:59", "2026-07-15", "23:59:59 NZST"],
    ["Pacific/Auckland", "2026-07-15 12:00:00", "2026-07-16", "midnight NZST"],
    ["Pacific/Auckland", "2026-09-26 12:00:00", "2026-09-27", "midnight NZST of the DST start day"],
    ["Pacific/Auckland", "2026-09-27 10:59:59", "2026-09-27", "23:59:59 NZDT: the 23-hour day"],
    ["Pacific/Auckland", "2026-09-27 11:00:00", "2026-09-28", ""],
    // Cairo: UTC+2 in winter, +3 in summer (outside the transition days)
    ["Africa/Cairo", "2026-01-10 21:59:59", "2026-01-10", "23:59:59 EET"],
    ["Africa/Cairo", "2026-01-10 22:00:00", "2026-01-11", "midnight EET"],
    ["Africa/Cairo", "2026-07-10 20:59:59", "2026-07-10", "23:59:59 EEST"],
    ["Africa/Cairo", "2026-07-10 21:00:00", "2026-07-11", "midnight EEST"],
    // zones that are not a whole number of hours from UTC
    ["Asia/Kolkata", "2026-06-01 18:29:59", "2026-06-01", "UTC+5:30"],
    ["Asia/Kolkata", "2026-06-01 18:30:00", "2026-06-02", ""],
    ["Asia/Kathmandu", "2026-06-01 18:14:59", "2026-06-01", "UTC+5:45"],
    ["Asia/Kathmandu", "2026-06-01 18:15:00", "2026-06-02", ""],
    // both ends of the date line
    ["Pacific/Kiritimati", "2026-05-31 09:59:59", "2026-05-31", "UTC+14: 23:59:59 local"],
    ["Pacific/Kiritimati", "2026-05-31 10:00:00", "2026-06-01", "midnight local, 14 hours ahead of UTC"],
    ["Pacific/Pago_Pago", "2026-06-01 10:59:59", "2026-05-31", "UTC-11"],
    ["Pacific/Pago_Pago", "2026-06-01 11:00:00", "2026-06-01", ""],
  ];

  for (const [tz, utc, expected, note] of CASES) {
    test(`${tz} at ${utc} UTC is ${expected}${note ? ` (${note})` : ""}`, async () => {
      assert.equal(await workDate(utc, tz), expected);
    });
  }

  test("it agrees with an independent oracle (Intl) on every half hour of 2026 in nine zones, DST transitions included", async () => {
    const zones = [
      "UTC",
      "Asia/Riyadh",
      "America/New_York",
      "Pacific/Auckland",
      "Africa/Cairo",
      "Asia/Kolkata",
      "Europe/London",
      "America/Sao_Paulo",
      "Australia/Lord_Howe", // a 30-minute DST shift
    ];
    for (const tz of zones) {
      const rows = await h.ctx.prisma.$queryRaw`
        SELECT ts, "hr_work_date"(ts, ${tz}) AS "day"
          FROM generate_series('2026-01-01 00:00'::timestamp, '2026-12-31 23:30'::timestamp, interval '30 minutes') AS ts`;
      assert.equal(rows.length, 365 * 48);
      const format = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
      const disagreements = rows.filter((row) => format.format(row.ts) !== row.day.toISOString().slice(0, 10));
      assert.equal(disagreements.length, 0, `${tz}: ${JSON.stringify(disagreements.slice(0, 3))}`);
    }
  });

  test("the result does not depend on the time zone of the database SESSION (nor of the server): the zone is the argument", async () => {
    for (const sessionZone of ["UTC", "Pacific/Kiritimati", "America/Los_Angeles", "Asia/Kolkata"]) {
      const results = await h.ctx.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${sessionZone}'`);
        const rows = await tx.$queryRaw`
          SELECT "hr_work_date"('2026-03-10 22:30:00'::timestamp, 'Asia/Riyadh') AS "riyadh",
                 "hr_work_date"('2026-03-08 06:59:59'::timestamp, 'America/New_York') AS "newYork"`;
        return rows[0];
      });
      assert.equal(results.riyadh.toISOString().slice(0, 10), "2026-03-11", sessionZone);
      assert.equal(results.newYork.toISOString().slice(0, 10), "2026-03-08", sessionZone);
    }
  });

  test("an unknown time zone is an error, not a silent UTC; NULL stays NULL", async () => {
    await assert.rejects(workDate("2026-01-01 00:00:00", "Mars/Olympus_Mons"), /time zone|Mars/i);
    assert.equal(await workDate("2026-01-01 00:00:00", "UTC"), "2026-01-01");
    const [{ day }] = await h.ctx.prisma.$queryRaw`SELECT "hr_work_date"(NULL::timestamp, 'UTC') AS "day"`;
    assert.equal(day, null);
  });

  test("it is STABLE and PARALLEL SAFE, not IMMUTABLE (the time zone database can change), so it cannot be frozen into an index", async () => {
    const [fn] = await h.ctx.prisma.$queryRaw`
      SELECT p.provolatile::text AS volatility, p.proparallel::text AS parallel
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.proname = 'hr_work_date' AND n.nspname = current_schema()`;
    assert.equal(fn.volatility, "s");
    assert.equal(fn.parallel, "s");
  });
});

// The migration that adds the function must not touch what is already stored.
describe("history is not rewritten by the migrations", () => {
  const NEW_MIGRATION = "attendance_user_indexes_and_work_date";

  test("no migration after the first one updates or deletes attendance rows (static check of every migration file)", () => {
    const dir = path.join(ROOT, "prisma", "migrations");
    for (const name of fs.readdirSync(dir).filter((entry) => !entry.endsWith(".toml")).sort()) {
      const sql = fs.readFileSync(path.join(dir, name, "migration.sql"), "utf8");
      const statements = sql.replace(/--.*$/gm, "");
      assert.ok(!/UPDATE\s+"Attendance"/i.test(statements), `${name} updates Attendance rows`);
      assert.ok(!/DELETE\s+FROM\s+"Attendance"/i.test(statements), `${name} deletes Attendance rows`);
      assert.ok(!/TRUNCATE/i.test(statements.replace(/REVOKE[^;]*;/gi, "")), `${name} truncates a table`);
    }
  });

  test("upgrading a database that already has attendance rows leaves every row byte for byte unchanged, even a workDate that disagrees with the new rule", async () => {
    await h.start(HERMETIC);
    const schema = `up${process.pid}_${Math.random().toString(16).slice(2, 8)}`;
    const url = new URL(h.ctx.baseDatabaseUrl);
    url.searchParams.set("schema", schema);
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-upgrade-"));
    const migrationsDir = path.join(ROOT, "prisma", "migrations");
    const all = fs.readdirSync(migrationsDir).filter((entry) => !entry.endsWith(".toml")).sort();
    const target = all.findIndex((name) => name.endsWith(NEW_MIGRATION));
    assert.ok(target > 0, "the work date migration exists");

    const deploy = () => {
      const run = spawnSync(process.execPath, [path.join(ROOT, "node_modules/prisma/build/index.js"), "migrate", "deploy", "--schema", path.join(workdir, "prisma", "schema.prisma")], {
        cwd: workdir,
        env: { ...process.env, DATABASE_URL: url.href, MIGRATE_DATABASE_URL: url.href },
        encoding: "utf8",
      });
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    };
    const copy = (name) => fs.cpSync(path.join(migrationsDir, name), path.join(workdir, "prisma", "migrations", name), { recursive: true });

    try {
      fs.mkdirSync(path.join(workdir, "prisma", "migrations"), { recursive: true });
      fs.copyFileSync(path.join(ROOT, "prisma", "schema.prisma"), path.join(workdir, "prisma", "schema.prisma"));
      fs.copyFileSync(path.join(migrationsDir, "migration_lock.toml"), path.join(workdir, "prisma", "migrations", "migration_lock.toml"));

      // 1. the database as it was BEFORE the work date migration (and before the ones after it)
      for (const name of all.slice(0, target)) copy(name);
      deploy();

      const db = h.ctx.prisma;
      await db.$executeRawUnsafe(
        `INSERT INTO "${schema}"."User" ("id","name","email","passwordHash","updatedAt") VALUES ('u1','Old','old@example.com','x', now())`,
      );
      await db.$executeRawUnsafe(`
        INSERT INTO "${schema}"."Attendance" ("id","userId","workDate","checkInAt","checkOutAt") VALUES
          ('a1','u1','2026-03-10','2026-03-10 22:30:00','2026-03-10 23:30:00'),
          ('a2','u1','2020-01-01','2026-03-12 08:00:00','2026-03-12 16:00:00'),
          ('a3','u1','2026-03-13','2026-03-13 08:00:00', NULL)`);
      const snapshot = async () => JSON.stringify(await db.$queryRawUnsafe(`SELECT * FROM "${schema}"."Attendance" ORDER BY "id"`));
      const before = await snapshot();

      // 2. upgrade to the current schema
      for (const name of all.slice(target)) copy(name);
      deploy();

      assert.equal(await snapshot(), before, "no attendance row was touched");
      const [{ riyadh }] = await db.$queryRawUnsafe(`SELECT "${schema}"."hr_work_date"('2026-03-10 22:30:00'::timestamp, 'Asia/Riyadh') AS "riyadh"`);
      assert.equal(riyadh.toISOString().slice(0, 10), "2026-03-11", "the new rule would say the 11th, the stored row still says the 10th: history is kept as it was");
    } finally {
      await h.ctx.prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      try {
        fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // a temporary folder that Windows still holds (the Prisma engine) is left for the OS to clean
      }
      await h.stop();
    }
  });
});
