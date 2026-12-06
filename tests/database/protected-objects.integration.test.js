const path = require("node:path");
const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

const ROOT = path.resolve(__dirname, "..", "..");
const checker = require(path.join(ROOT, "scripts", "check-migrations.js"));

// DB-3: the objects Prisma cannot express are still in the database after a clean install of every migration, they are
// what the application's guarantees rest on, and the migration checker really stops the migration that would drop them.
describe("protected database objects (DB-3)", () => {
  before(() => h.start());
  after(h.stop);

  const prisma = () => h.ctx.prisma;
  const S = () => `"${h.ctx.schema}"`;
  class Rollback extends Error {}
  const inRolledBackTransaction = (work) =>
    prisma()
      .$transaction(async (tx) => {
        await work(tx);
        throw new Rollback();
      })
      .catch((err) => {
        if (!(err instanceof Rollback)) throw err;
      });

  async function catalog() {
    const [indexes, constraints, triggers] = await Promise.all([
      prisma().$queryRaw`SELECT indexname AS name FROM pg_indexes WHERE schemaname = ${h.ctx.schema}`,
      prisma().$queryRaw`SELECT c.conname AS name FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = ${h.ctx.schema}`,
      prisma().$queryRaw`SELECT t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${h.ctx.schema} AND NOT t.tgisinternal`,
    ]);
    return { index: indexes.map((r) => r.name), constraint: constraints.map((r) => r.name), trigger: triggers.map((r) => r.name) };
  }

  test("every object the migration checker protects exists after a clean install (the list in the script and the database agree)", async () => {
    const found = await catalog();
    for (const object of checker.PROTECTED) assert.ok(found[object.kind].includes(object.name), `${object.kind} ${object.name}`);
  });

  test("foreign keys still say ON DELETE RESTRICT (a unit, a user with history, an audited user cannot vanish)", async () => {
    const rows = await prisma().$queryRaw`
      SELECT c.conname, c.confdeltype::text AS onDelete FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = ${h.ctx.schema} AND c.contype = 'f' ORDER BY c.conname`;
    assert.ok(rows.length >= 6, `foreign keys: ${rows.map((r) => r.conname).join(", ")}`);
    for (const row of rows) assert.equal(row.ondelete, "r", `${row.conname} must be RESTRICT`);
  });

  test("what Attendance_one_open_per_user protects: without it two open sessions for one employee ARE possible (rolled back afterwards)", async () => {
    const user = await h.createUser("EMPLOYEE");
    const insert = (db) => db.$executeRawUnsafe(`INSERT INTO ${S()}."Attendance" ("id","userId","workDate","checkInAt","createdAt") VALUES (gen_random_uuid()::text, '${user.id}', now(), now(), now())`);

    await insert(prisma());
    await assert.rejects(insert(prisma()), (err) => /Attendance_one_open_per_user|23505/.test(String(err.meta?.message ?? err.message) + String(err.meta?.code)), "with the index: refused");

    await inRolledBackTransaction(async (tx) => {
      await tx.$executeRawUnsafe(`DROP INDEX ${S()}."Attendance_one_open_per_user"`);
      await insert(tx);
      const [{ open }] = await tx.$queryRawUnsafe(`SELECT count(*)::int AS open FROM ${S()}."Attendance" WHERE "userId" = '${user.id}' AND "checkOutAt" IS NULL`);
      assert.equal(open, 2, "without the index the database accepts a second open session: this is why dropping it is a finding");
    });
    const [{ open }] = await prisma().$queryRawUnsafe(`SELECT count(*)::int AS open FROM ${S()}."Attendance" WHERE "userId" = '${user.id}' AND "checkOutAt" IS NULL`);
    assert.equal(open, 1, "the experiment was rolled back, the index is back");
  });

  test("the CHECK constraints reject bad rows with SQLSTATE 23514", async () => {
    const user = await h.createUser("EMPLOYEE");
    const bad = (extra) =>
      prisma().$executeRawUnsafe(`INSERT INTO ${S()}."Attendance" ("id","userId","workDate","checkInAt","checkOutAt","autoClosed","createdAt") VALUES (gen_random_uuid()::text, '${user.id}', now(), ${extra}, now())`);
    const checkViolation = (err) => String(err.meta?.code) === "23514";
    await assert.rejects(bad(`'2026-01-02 10:00', '2026-01-02 09:00', false`), checkViolation, "check-out before check-in");
    await assert.rejects(bad(`'2026-01-02 10:00', NULL, true`), checkViolation, "auto-closed without a check-out");
  });

  describe("the migration checker stops the realistic accident", () => {
    test("what `prisma migrate dev` would generate today (it does not know the trigram indexes) is flagged as a protected-object finding", () => {
      // exactly the statements `prisma migrate diff` prints for a database made by the migrations
      const { statements, errors } = checker.checkDrift({ url: h.ctx.databaseUrl });
      assert.deepEqual(errors, []);
      assert.equal(statements.length, 2);
      const { findings } = checker.scanSql(`${statements.join(";\n")};`);
      assert.deepEqual(findings.filter((f) => f.rule === "protected-object").map((f) => f.message.split(" ")[1]).sort(), ["User_email_trgm", "User_name_trgm"]);
      assert.ok(findings.every((f) => !f.allowed), "nothing allows them: the migration would be rejected");
    });

    test("the same migration with an explicit, reasoned marker is accepted (a deliberate removal stays possible)", () => {
      const sql = `-- migration-safety: allow the trigram search was replaced by full-text search in this release\nDROP INDEX "User_name_trgm";`;
      assert.ok(checker.scanSql(sql).findings.every((f) => f.allowed));
    });
  });
});
