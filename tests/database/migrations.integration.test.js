const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

const ROOT = path.resolve(__dirname, "..", "..");
const MIGRATIONS = path.join(ROOT, "prisma", "migrations");
const PRISMA_CLI = path.join(ROOT, "node_modules", "prisma", "build", "index.js");
const NAMES = fs.readdirSync(MIGRATIONS, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
const DB1 = "20261206121119_orgunit_name_uniqueness_ci";
const DB1_INDEX = NAMES.indexOf(DB1);
assert.ok(DB1_INDEX > 0, "the DB-1 migration exists");

// DB-1 and DB-3 on real PostgreSQL, with the real Prisma CLI: a clean install, an UPGRADE of a database that already
// holds data, and the refusal to enforce unique names over duplicates. Each scenario has its own schema.
describe("migrations on a real database", () => {
  const dirs = [];
  const schemas = [];

  before(() => h.start());
  after(async () => {
    try {
      for (const schema of schemas) await h.ctx.prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await h.stop();
      dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
    }
  });

  // A throw-away prisma folder holding only the first `count` migrations, and a database schema of its own.
  function scenario(count) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-upgrade-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, "migrations"));
    fs.copyFileSync(path.join(ROOT, "prisma", "schema.prisma"), path.join(dir, "schema.prisma"));
    fs.copyFileSync(path.join(MIGRATIONS, "migration_lock.toml"), path.join(dir, "migrations", "migration_lock.toml"));
    const schema = `up_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
    schemas.push(schema);
    const url = new URL(h.ctx.baseDatabaseUrl);
    url.searchParams.set("schema", schema);

    const api = {
      dir,
      schema,
      url: url.href,
      add(names) {
        for (const name of names) fs.cpSync(path.join(MIGRATIONS, name), path.join(dir, "migrations", name), { recursive: true });
        return api;
      },
      prisma(...args) {
        // cwd = the throw-away folder: no .env of the project can be picked up
        const res = spawnSync(process.execPath, [PRISMA_CLI, ...args, "--schema", path.join(dir, "schema.prisma")], {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, DATABASE_URL: api.url, MIGRATE_DATABASE_URL: api.url, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
        });
        return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
      },
      deploy: () => api.prisma("migrate", "deploy"),
      // one statement per call (a prepared statement cannot hold several): split on ";" at the end of a line
      sql: async (text) => {
        for (const statement of text.replaceAll("{s}", `"${schema}"`).split(/;\s*\n/).filter((part) => part.trim())) {
          await h.ctx.prisma.$executeRawUnsafe(statement);
        }
      },
      query: (text) => h.ctx.prisma.$queryRawUnsafe(text.replaceAll("{s}", `"${schema}"`)),
    };
    api.add(NAMES.slice(0, count));
    return api;
  }

  // Indexes, constraints, triggers and functions of a schema, with the schema name removed, to compare two databases.
  async function structure(schema) {
    const strip = (text) => text.replaceAll(`"${schema}".`, "").replaceAll(`${schema}.`, "");
    const q = (sql) => h.ctx.prisma.$queryRawUnsafe(sql, schema);
    const indexes = await q(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY indexname`);
    const constraints = await q(
      `SELECT c.conname, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1 ORDER BY c.conname`,
    );
    const triggers = await q(
      `SELECT t.tgname, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY t.tgname`,
    );
    const functions = await q(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 ORDER BY p.proname`,
    );
    const columns = await q(
      `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, column_name`,
    );
    return JSON.parse(strip(JSON.stringify({ indexes, constraints, triggers, functions, columns })));
  }

  test("a clean install applies every migration, in order, and Prisma records them as finished", async () => {
    const clean = scenario(NAMES.length);
    const res = clean.deploy();
    assert.equal(res.status, 0, res.out);
    const applied = await clean.query(`SELECT migration_name, finished_at, rolled_back_at FROM {s}._prisma_migrations ORDER BY migration_name`);
    assert.deepEqual(applied.map((m) => m.migration_name), NAMES);
    assert.ok(applied.every((m) => m.finished_at && !m.rolled_back_at));
    assert.match(clean.deploy().out, /No pending migrations/, "deploying again is a no-op");
  });

  describe("upgrade: a database with data, from before the security changes, to today", () => {
    const FIRST_NEW = NAMES.indexOf("20261206121036_security_tokens_audit_and_password_reset");
    let upgraded;

    before(async () => {
      upgraded = scenario(FIRST_NEW); // init + attendance auto-close: what an old production database has
      assert.equal(upgraded.deploy().status, 0);
      await upgraded.sql(`
        INSERT INTO {s}."OrgUnit" ("id","name","parentId","createdAt","updatedAt") VALUES
          ('ou-root','HQ',NULL,now(),now()), ('ou-child','Sales','ou-root',now(),now()), ('ou-other','Ops',NULL,now(),now());
        INSERT INTO {s}."User" ("id","name","email","passwordHash","role","orgUnitId","isActive","createdAt","updatedAt") VALUES
          ('u-admin','Admin','admin@old.test','legacy-salt:legacy-hash','ADMIN',NULL,true,now(),now()),
          ('u-emp','Emp','emp@old.test','legacy-salt:legacy-hash','EMPLOYEE','ou-child',true,now(),now());
        INSERT INTO {s}."Attendance" ("id","userId","workDate","checkInAt","checkOutAt","autoClosed","createdAt") VALUES
          ('a-closed','u-emp','2026-01-05','2026-01-05 08:00','2026-01-05 16:00',false,now()),
          ('a-open','u-emp','2026-01-06','2026-01-06 22:30',NULL,false,now());
        INSERT INTO {s}."AuditLog" ("id","entity","entityId","action","createdAt") VALUES ('al-1','User','u-emp','OLD_ACTION',now());`);
      const res = upgraded.add(NAMES.slice(FIRST_NEW)).deploy();
      assert.equal(res.status, 0, res.out);
    });

    test("every row of the old database survived, unchanged", async () => {
      const units = await upgraded.query(`SELECT "id","name","parentId" FROM {s}."OrgUnit" ORDER BY "id"`);
      assert.deepEqual(units, [
        { id: "ou-child", name: "Sales", parentId: "ou-root" },
        { id: "ou-other", name: "Ops", parentId: null },
        { id: "ou-root", name: "HQ", parentId: null },
      ]);
      const users = await upgraded.query(`SELECT "id","passwordHash","tokenVersion","mustChangePassword" FROM {s}."User" ORDER BY "id"`);
      assert.deepEqual(users.map((u) => [u.id, u.passwordHash, u.tokenVersion, u.mustChangePassword]), [
        ["u-admin", "legacy-salt:legacy-hash", 0, false],
        ["u-emp", "legacy-salt:legacy-hash", 0, false],
      ]);
      const sessions = await upgraded.query(`SELECT "id","checkInAt","checkOutAt","autoClosed" FROM {s}."Attendance" ORDER BY "id"`);
      assert.deepEqual(sessions.map((s) => [s.id, s.checkInAt.toISOString(), s.checkOutAt?.toISOString() ?? null]), [
        ["a-closed", "2026-01-05T08:00:00.000Z", "2026-01-05T16:00:00.000Z"],
        ["a-open", "2026-01-06T22:30:00.000Z", null],
      ]);
      assert.equal((await upgraded.query(`SELECT count(*)::int AS n FROM {s}."AuditLog"`))[0].n, 1);
    });

    test("the protected objects are intact after the upgrade: the open-session index, the CHECK constraints, the audit trigger", async () => {
      const s = await structure(upgraded.schema);
      const index = s.indexes.find((i) => i.indexname === "Attendance_one_open_per_user");
      assert.ok(index, "Attendance_one_open_per_user");
      assert.match(index.indexdef, /CREATE UNIQUE INDEX .* ON .*"Attendance" USING btree \("userId"\) WHERE \("checkOutAt" IS NULL\)/);
      const checks = Object.fromEntries(s.constraints.map((c) => [c.conname, c.def]));
      const bare = (definition) => definition.replace(/["()\s]/g, ""); // PostgreSQL adds its own parentheses
      assert.equal(bare(checks.Attendance_checkout_after_checkin), "CHECKcheckOutAtISNULLORcheckOutAt>=checkInAt");
      assert.equal(bare(checks.Attendance_auto_closed_has_checkout), "CHECKNOTautoClosedORcheckOutAtISNOTNULL");
      assert.ok(s.triggers.some((t) => t.tgname === "AuditLog_append_only"));
    });

    test("the open session of the old data still blocks a second open session (the index works on migrated data)", async () => {
      await assert.rejects(
        upgraded.sql(`INSERT INTO {s}."Attendance" ("id","userId","workDate","checkInAt","createdAt") VALUES ('a-open-2','u-emp','2026-01-07','2026-01-07 08:00',now())`),
        (err) => /Attendance_one_open_per_user|23505/.test(String(err.message) + String(err.meta?.code)),
      );
    });

    test("the upgraded database has EXACTLY the structure of a clean install (indexes, constraints, triggers, functions, columns)", async () => {
      const [a, b] = [await structure(upgraded.schema), await structure(h.ctx.schema)];
      for (const key of Object.keys(b)) assert.deepEqual(a[key], b[key], `${key} differ between upgrade and clean install`);
    });

    test("DB-1: the old case-sensitive index is gone, the two case-insensitive partial indexes exist", async () => {
      const s = await structure(upgraded.schema);
      const names = s.indexes.map((i) => i.indexname);
      assert.ok(!names.includes("OrgUnit_parentId_name_key"));
      const root = s.indexes.find((i) => i.indexname === "OrgUnit_root_name_ci");
      const sibling = s.indexes.find((i) => i.indexname === "OrgUnit_sibling_name_ci");
      assert.match(root.indexdef, /UNIQUE INDEX .* \(lower\(name\)\) WHERE \("parentId" IS NULL\)/);
      assert.match(sibling.indexdef, /UNIQUE INDEX .* \("parentId", lower\(name\)\) WHERE \("parentId" IS NOT NULL\)/);
    });

    test("DB-1: the indexes work on migrated data: case-insensitive duplicates are refused for roots and for siblings", async () => {
      await assert.rejects(upgraded.sql(`INSERT INTO {s}."OrgUnit" ("id","name","parentId","createdAt","updatedAt") VALUES ('x1','hq',NULL,now(),now())`), /OrgUnit_root_name_ci|23505/);
      await assert.rejects(upgraded.sql(`INSERT INTO {s}."OrgUnit" ("id","name","parentId","createdAt","updatedAt") VALUES ('x2','SALES','ou-root',now(),now())`), /OrgUnit_sibling_name_ci|23505/);
      await upgraded.sql(`INSERT INTO {s}."OrgUnit" ("id","name","parentId","createdAt","updatedAt") VALUES ('x3','Sales','ou-other',now(),now())`); // same name under another parent is fine
    });
  });

  describe("DB-1: the migration refuses to enforce unique names over duplicates, and changes nothing", () => {
    test("duplicates (ignoring case) among roots, then among siblings: the migration stops with the names, nothing is renamed or deleted, and the documented recovery works", async () => {
      const db = scenario(DB1_INDEX);
      assert.equal(db.deploy().status, 0);
      await db.sql(`
        INSERT INTO {s}."OrgUnit" ("id","name","parentId","createdAt","updatedAt") VALUES
          ('r1','Finance',NULL,now(),now()), ('r2','FINANCE',NULL,now(),now()), ('r3','Ops',NULL,now(),now()),
          ('c1','Team','r3',now(),now()), ('c2','team','r3',now(),now()), ('c3','Team','r1',now(),now())`);
      const snapshot = async () => JSON.stringify(await db.query(`SELECT "id","name","parentId" FROM {s}."OrgUnit" ORDER BY "id"`));
      const before = await snapshot();
      db.add([DB1]);

      // 1. root duplicates
      let res = db.deploy();
      assert.notEqual(res.status, 0, "the migration must fail");
      assert.match(res.out, /duplicate ROOT unit names/);
      assert.match(res.out, /'finance' \(2 units\)/, "it names the duplicates so they can be fixed");
      assert.equal(await snapshot(), before, "nothing was renamed or deleted automatically");
      let names = (await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = '${db.schema}'`)).map((i) => i.indexname);
      assert.ok(names.includes("OrgUnit_parentId_name_key"), "the old index is still there (the migration is one transaction)");
      assert.ok(!names.includes("OrgUnit_root_name_ci") && !names.includes("OrgUnit_sibling_name_ci"));

      // the failed migration blocks further deploys until it is resolved: this is Prisma's behaviour, documented in the README
      res = db.deploy();
      assert.notEqual(res.status, 0);
      assert.match(res.out, /P3009|failed migrations/);

      // recovery: mark it rolled back, fix the data (a human decision), deploy again
      assert.equal(db.prisma("migrate", "resolve", "--rolled-back", DB1).status, 0);
      await db.sql(`UPDATE {s}."OrgUnit" SET "name" = 'Finance (EU)' WHERE "id" = 'r2'`);

      // 2. sibling duplicates are the next thing it reports
      res = db.deploy();
      assert.notEqual(res.status, 0);
      assert.match(res.out, /duplicate sibling unit names/);
      assert.match(res.out, /'team' under parent r3 \(2 units\)/);
      assert.equal(db.prisma("migrate", "resolve", "--rolled-back", DB1).status, 0);
      await db.sql(`UPDATE {s}."OrgUnit" SET "name" = 'Team 2' WHERE "id" = 'c2'`);

      // 3. data fixed: the migration applies and the indexes are in force
      res = db.deploy();
      assert.equal(res.status, 0, res.out);
      names = (await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = '${db.schema}'`)).map((i) => i.indexname);
      assert.ok(names.includes("OrgUnit_root_name_ci") && names.includes("OrgUnit_sibling_name_ci"));
      assert.ok(!names.includes("OrgUnit_parentId_name_key"));
      assert.equal((await db.query(`SELECT count(*)::int AS n FROM {s}."OrgUnit"`))[0].n, 6, "no unit was lost on the way");
    });

    test("the same name under DIFFERENT parents, and the same name as a root and as a child, are not duplicates", async () => {
      const db = scenario(DB1_INDEX);
      assert.equal(db.deploy().status, 0);
      await db.sql(`
        INSERT INTO {s}."OrgUnit" ("id","name","parentId","createdAt","updatedAt") VALUES
          ('p1','A',NULL,now(),now()), ('p2','B',NULL,now(),now()),
          ('k1','Team','p1',now(),now()), ('k2','Team','p2',now(),now()), ('k3','a','p2',now(),now())`);
      const res = db.add([DB1]).deploy();
      assert.equal(res.status, 0, res.out);
    });
  });

  describe("drift between the database and prisma/schema.prisma (optional check: npm run check:migrations -- --drift)", () => {
    const { checkDrift } = require(path.join(ROOT, "scripts", "check-migrations.js"));

    test("a database made by the migrations differs only by the two pg_trgm indexes Prisma cannot model", async () => {
      const result = checkDrift({ url: h.ctx.databaseUrl });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.statements.length, 2, result.statements.join("\n"));
      assert.ok(result.statements.every((s) => /^DROP INDEX .*"User_(name|email)_trgm"$/.test(s)));
    });

    test("any other difference is reported as drift", async () => {
      await h.ctx.prisma.$executeRawUnsafe(`CREATE INDEX "hr_test_drift_idx" ON "${h.ctx.schema}"."User"("role")`);
      try {
        const result = checkDrift({ url: h.ctx.databaseUrl });
        assert.ok(result.errors.some((e) => e.includes("hr_test_drift_idx")), result.errors.join("\n"));
      } finally {
        await h.ctx.prisma.$executeRawUnsafe(`DROP INDEX "${h.ctx.schema}"."hr_test_drift_idx"`);
      }
    });

    test("the command line reports it with exit code 1, and passes with exit code 0 when only the tolerated statements are there", async () => {
      const cli = () =>
        spawnSync(process.execPath, [path.join(ROOT, "scripts", "check-migrations.js"), "--no-git", "--drift", "--url", h.ctx.databaseUrl], { cwd: os.tmpdir(), encoding: "utf8" });
      const clean = cli();
      assert.equal(clean.status, 0, clean.stdout + clean.stderr);
      assert.match(clean.stdout, /drift: 2 tolerated statement/);

      await h.ctx.prisma.$executeRawUnsafe(`ALTER TABLE "${h.ctx.schema}"."User" ADD COLUMN "hr_test_drift" TEXT`);
      try {
        const drifted = cli();
        assert.equal(drifted.status, 1);
        assert.match(drifted.stderr, /hr_test_drift/);
      } finally {
        await h.ctx.prisma.$executeRawUnsafe(`ALTER TABLE "${h.ctx.schema}"."User" DROP COLUMN "hr_test_drift"`);
      }
    });
  });
});
