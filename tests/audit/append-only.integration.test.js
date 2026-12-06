const crypto = require("node:crypto");
const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const adminDb = require("../support/admin");

// SEC-5: the audit trail is append-only, for the application role (privileges) AND for everybody else (trigger).
// The tests use TEMPORARY roles with a unique name; the real application role (hr_app) is never touched.
describe("AuditLog is append-only", () => {
  const suffix = crypto.randomBytes(4).toString("hex");
  const APP = `hr_tmp_app_${suffix}`; // like hr_app: SELECT and INSERT only
  const GREEDY = `hr_tmp_greedy_${suffix}`; // granted everything: only the trigger stands in the way

  let setup; // administrative access (tests/support/admin.js): only to create and drop the two temporary roles
  let testDatabase;

  // The roles are created and dropped through TEST_ADMIN_DATABASE_URL: the ordinary test role (TEST_DATABASE_URL) is not
  // allowed to create roles and is not elevated. Everything below the setup (the grants on the test schema, the SET ROLE
  // statements, the assertions) runs through the ordinary connection.
  before(async () => {
    await h.start();
    try {
      testDatabase = decodeURIComponent(new URL(h.ctx.baseDatabaseUrl).pathname.slice(1));
      setup = adminDb.setupAdmin({ sameServerAs: h.ctx.baseDatabaseUrl });
      const q = (sql) => h.ctx.prisma.$executeRawUnsafe(sql);
      const s = `"${h.ctx.schema}"`;
      const [{ me }] = await h.ctx.prisma.$queryRaw`SELECT current_user::text AS me`;
      for (const role of [APP, GREEDY]) {
        setup.scratch.createRole(role);
        // SET ROLE needs membership: the ordinary connection may become the temporary role, nothing more
        setup.admin.value(`GRANT ${adminDb.quoteIdent(role)} TO ${adminDb.quoteIdent(me)}`);
        await q(`GRANT USAGE ON SCHEMA ${s} TO "${role}"`);
      }
      await q(`GRANT SELECT, INSERT ON ${s}."AuditLog" TO "${APP}"`);
      await q(`GRANT ALL ON ${s}."AuditLog" TO "${GREEDY}"`);
    } catch (err) {
      await teardown().catch((cleanupError) => console.error(cleanupError.message));
      throw err;
    }
  });
  // Drops exactly the two roles (and their privileges in the test database), then the test schema, even after a failure.
  async function teardown() {
    try {
      if (setup) setup.scratch.cleanup({ privilegeDatabases: [testDatabase] });
    } finally {
      await h.stop();
    }
  }
  after(teardown);
  beforeEach(h.reset);

  const table = () => `"${h.ctx.schema}"."AuditLog"`;
  const newRow = () => ({ id: crypto.randomUUID(), entity: "User", entityId: "u1", action: "TEST" });

  async function seedRow() {
    const row = newRow();
    await h.ctx.prisma.auditLog.create({ data: row });
    return row;
  }

  // Runs one statement in its own transaction, as `role` (SET LOCAL ROLE), and returns the PostgreSQL error code.
  async function sqlstate(role, sql) {
    try {
      await h.ctx.prisma.$transaction(async (tx) => {
        if (role) await tx.$executeRawUnsafe(`SET LOCAL ROLE "${role}"`);
        await tx.$executeRawUnsafe(sql);
      });
      return null;
    } catch (err) {
      return { code: String(err.meta?.code ?? err.code), message: String(err.meta?.message ?? err.message) };
    }
  }

  test("the migration installed the trigger and its function", async () => {
    const [{ count }] = await h.ctx.prisma.$queryRaw`
      SELECT count(*)::int AS count FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE t.tgname = 'AuditLog_append_only' AND c.relname = 'AuditLog' AND n.nspname = ${h.ctx.schema} AND NOT t.tgisinternal`;
    assert.equal(count, 1);
  });

  describe("the application role (SELECT, INSERT only)", () => {
    test("can read and append", async () => {
      assert.equal(await sqlstate(APP, `INSERT INTO ${table()} ("id", "entity", "entityId", "action") VALUES ('${crypto.randomUUID()}', 'User', 'u1', 'APPENDED')`), null);
      assert.equal(await sqlstate(APP, `SELECT count(*) FROM ${table()}`), null);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "APPENDED" } }), 1);
    });

    for (const [verb, sql] of [
      ["UPDATE", (row) => `UPDATE ${table()} SET "action" = 'FORGED' WHERE "id" = '${row.id}'`],
      ["DELETE", (row) => `DELETE FROM ${table()} WHERE "id" = '${row.id}'`],
      ["DELETE (all rows)", () => `DELETE FROM ${table()}`],
      ["TRUNCATE", () => `TRUNCATE ${table()}`],
    ]) {
      test(`cannot ${verb}: permission denied (SQLSTATE 42501), the row is intact`, async () => {
        const row = await seedRow();
        const failure = await sqlstate(APP, sql(row));
        assert.ok(failure, `${verb} must fail`);
        assert.equal(failure.code, "42501");
        assert.match(failure.message, /permission denied/i);
        const stored = await h.ctx.prisma.auditLog.findUnique({ where: { id: row.id } });
        assert.equal(stored.action, "TEST");
      });
    }
  });

  describe("a role that WAS granted UPDATE and DELETE (privileges widened by mistake)", () => {
    for (const [verb, sql] of [
      ["UPDATE", (row) => `UPDATE ${table()} SET "action" = 'FORGED' WHERE "id" = '${row.id}'`],
      ["DELETE", (row) => `DELETE FROM ${table()} WHERE "id" = '${row.id}'`],
    ]) {
      test(`${verb} is still refused, by the trigger`, async () => {
        const row = await seedRow();
        const failure = await sqlstate(GREEDY, sql(row));
        assert.ok(failure, `${verb} must fail`);
        assert.equal(failure.code, "42501");
        assert.match(failure.message, /AuditLog is append-only/);
        assert.equal((await h.ctx.prisma.auditLog.findUnique({ where: { id: row.id } })).action, "TEST");
      });
    }
  });

  describe("the owner / superuser (the account that runs the migrations)", () => {
    test("is refused too: UPDATE and DELETE need a deliberate DROP TRIGGER", async () => {
      const row = await seedRow();
      for (const sql of [`UPDATE ${table()} SET "action" = 'FORGED'`, `DELETE FROM ${table()}`]) {
        const failure = await sqlstate(null, sql);
        assert.ok(failure, sql);
        assert.match(failure.message, /AuditLog is append-only/);
      }
      assert.equal((await h.ctx.prisma.auditLog.findUnique({ where: { id: row.id } })).action, "TEST");
    });

    test("an UPDATE that matches no row is harmless; INSERT is never blocked", async () => {
      assert.equal(await sqlstate(null, `UPDATE ${table()} SET "action" = 'X' WHERE "id" = 'does-not-exist'`), null);
      assert.equal(await sqlstate(null, `INSERT INTO ${table()} ("id", "entity", "entityId", "action") VALUES ('${crypto.randomUUID()}', 'User', 'u1', 'OK')`), null);
    });
  });

  describe("through the application itself", () => {
    test("the API offers no way to change or delete audit rows, and the application code never issues UPDATE/DELETE on the table", async () => {
      const admin = await h.createUser("ADMIN");
      await h.req(admin, "post", "/api/org-units", { name: "Unit" });
      const before = JSON.stringify(await h.ctx.prisma.auditLog.findMany({ orderBy: { id: "asc" } }));
      for (const [method, route] of [["delete", "/api/audit"], ["patch", "/api/audit/1"], ["get", "/api/audit"], ["delete", "/api/audit-log"]]) {
        assert.equal((await h.req(admin, method, route)).status, 404, `${method} ${route}`);
      }
      assert.equal(JSON.stringify(await h.ctx.prisma.auditLog.findMany({ orderBy: { id: "asc" } })), before);

      const fs = require("node:fs");
      const path = require("node:path");
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
      for (const file of walk(path.resolve(__dirname, "..", "..", "src")).filter((f) => f.endsWith(".js"))) {
        const code = fs.readFileSync(file, "utf8");
        assert.ok(!/auditLog\.(update|updateMany|delete|deleteMany|upsert)\b/.test(code), `${file} must not change audit rows`);
        assert.ok(!/(UPDATE|DELETE FROM|TRUNCATE)\s+"?AuditLog/i.test(code), `${file} must not change audit rows (raw SQL)`);
      }
    });
  });
});
