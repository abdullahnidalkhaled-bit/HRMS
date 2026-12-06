const fs = require("node:fs");
const path = require("node:path");
const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

// The database itself, with the application out of the way: migrations, unique indexes, foreign keys and
// CHECK constraints are what still protect the data when application code has a bug or two requests race.
describe("PostgreSQL: migrations, indexes, foreign keys and CHECK constraints", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);

  const prisma = () => h.ctx.prisma;
  const code = (expected) => (err) => err.code === expected;
  const open = (userId, extra = {}) => prisma().attendance.create({ data: { userId, workDate: new Date(), checkInAt: new Date(), ...extra } });

  test("every migration in prisma/migrations was applied, completely", async () => {
    const folders = fs
      .readdirSync(path.resolve(__dirname, "..", "..", "prisma", "migrations"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const applied = await prisma().$queryRaw`SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name`;

    assert.deepEqual(applied.map((m) => m.migration_name), folders);
    for (const migration of applied) {
      assert.ok(migration.finished_at, `${migration.migration_name} finished`);
      assert.equal(migration.rolled_back_at, null, `${migration.migration_name} was not rolled back`);
    }
  });

  describe("unique indexes", () => {
    test("a user's email is unique", async () => {
      await h.createUser("EMPLOYEE");
      const taken = (await prisma().user.findFirst()).email;
      await assert.rejects(prisma().user.create({ data: { name: "Twin", email: taken, passwordHash: "x" } }), code("P2002"));
    });

    test("sibling unit names are unique (same parent)", async () => {
      const parent = await prisma().orgUnit.create({ data: { name: "Parent" } });
      await prisma().orgUnit.create({ data: { name: "Team", parentId: parent.id } });
      await assert.rejects(prisma().orgUnit.create({ data: { name: "Team", parentId: parent.id } }), code("P2002"));
    });

    test("only ONE open attendance session per employee (partial unique index)", async () => {
      const ada = await h.createUser();
      const ben = await h.createUser();
      await open(ada.id);
      await assert.rejects(open(ada.id), code("P2002"), "a second open session for the same employee");
      await open(ben.id); // another employee is fine

      await prisma().attendance.updateMany({ where: { userId: ada.id }, data: { checkOutAt: new Date(Date.now() + 1000) } });
      await open(ada.id); // closed sessions do not count
      assert.equal(await prisma().attendance.count({ where: { userId: ada.id } }), 2);
    });

    test("under real concurrency the index lets exactly one open session through", async () => {
      const ada = await h.createUser();
      const results = await Promise.allSettled(Array.from({ length: 12 }, () => open(ada.id)));
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      for (const r of results.filter((x) => x.status === "rejected")) assert.equal(r.reason.code, "P2002");
      assert.equal(await prisma().attendance.count({ where: { userId: ada.id } }), 1);
    });
  });

  describe("foreign keys", () => {
    test("an employee cannot be assigned to a unit that does not exist", async () => {
      await assert.rejects(
        prisma().user.create({ data: { name: "Lost", email: "lost@hr.test", passwordHash: "x", orgUnitId: "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b" } }),
        code("P2003"),
      );
    });

    test("attendance and audit rows must point at real users", async () => {
      const ghost = "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b";
      await assert.rejects(open(ghost), code("P2003"));
      await assert.rejects(
        prisma().auditLog.create({ data: { actorId: ghost, action: "X", entity: "Attendance", entityId: "1" } }),
        code("P2003"),
      );
    });

    test("a user with attendance history cannot be deleted (users are deactivated, never deleted)", async () => {
      const ada = await h.createUser();
      await open(ada.id);
      await assert.rejects(prisma().user.delete({ where: { id: ada.id } }), /violates RESTRICT setting of foreign key/);
      assert.ok(await prisma().user.findUnique({ where: { id: ada.id } }));
    });

    test("a unit with users cannot be deleted", async () => {
      const unit = await prisma().orgUnit.create({ data: { name: "Busy" } });
      await h.createUser("EMPLOYEE", unit.id);
      await assert.rejects(prisma().orgUnit.delete({ where: { id: unit.id } }), /violates RESTRICT setting of foreign key/);
    });
  });

  describe("CHECK constraints", () => {
    test("a check-out cannot be before the check-in (equal is fine)", async () => {
      const ada = await h.createUser();
      const checkInAt = new Date();
      await assert.rejects(open(ada.id, { checkInAt, checkOutAt: new Date(checkInAt.getTime() - 1) }), /Attendance_checkout_after_checkin|check constraint/i);
      await open(ada.id, { checkInAt, checkOutAt: checkInAt });
    });

    test("an automatically closed session must have a check-out", async () => {
      const ada = await h.createUser();
      await assert.rejects(open(ada.id, { autoClosed: true }), /Attendance_auto_closed_has_checkout|check constraint/i);
      await open(ada.id, { autoClosed: true, checkOutAt: new Date(Date.now() + 1000) });
    });

    test("the role column only accepts the three roles", async () => {
      await assert.rejects(
        prisma().$executeRawUnsafe(`INSERT INTO "User" (id, name, email, "passwordHash", role, "updatedAt") VALUES ('x1', 'n', 'bad@hr.test', 'h', 'SUPERUSER', now())`),
        /invalid input value for enum|Role/i,
      );
    });
  });

  test("new attendance rows default to autoClosed=false and correctedAt=NULL (existing data stays valid)", async () => {
    const ada = await h.createUser();
    const row = await open(ada.id);
    assert.equal(row.autoClosed, false);
    assert.equal(row.correctedAt, null);
  });
});
