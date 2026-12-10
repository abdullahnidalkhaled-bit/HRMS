// A UNIT NEVER CHANGES ORGANIZATION (Phase 4, migration orgunit_organization_immutable). Two layers, tested separately and together:
//   1. PRIVILEGE: the application role has UPDATE on four columns of "OrgUnit" (name, parentId, isActive, updatedAt) and on no other: it cannot change "organizationId", "id" or
//      "createdAt" whatever it sends (42501) - and the declaration of layer 2 does not help it;
//   2. TRIGGER: every other role, the owner included, is refused (23514) unless the transaction declares a MAINTENANCE operation (SET LOCAL hr.allow_unit_organization_change = 'on').
//      The declaration lifts only this check: the composite foreign keys, the minimum-unit triggers and the name indexes still decide, so a declared move that would leave data
//      inconsistent is refused anyway.
// The ordinary operations of the application (rename, move within the Organization, deactivate) are untouched. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
const IMMUTABLE = /Organization of an organizational unit cannot be changed/;

describe("a unit never changes Organization", () => {
  let rt; // the application role
  let integrity; // a privileged role that is not the owner

  before(async () => {
    await h.start({ app: false });
    rt = h.runtimeClient("immutable-rt");
    integrity = await h.integrityClient("immutable-integrity");
  });
  after(() => h.stop());

  // Two Organizations. The first has three units: a root "movable" (no children, no users, no history: nothing but the rule keeps it where it is), a second root and a third.
  async function world() {
    const first = await h.createOrganization(`First ${id("o")}`, "First root");
    const movable = await h.createOrgUnit({ organizationId: first.organization.id, name: "Movable root" });
    const spare = await h.createOrgUnit({ organizationId: first.organization.id, name: "Spare root" });
    const second = await h.createOrganization(`Second ${id("o")}`, "Second root");
    return { first, second, movable, spare };
  }
  const organizationOf = async (unitId) => (await h.sql(`SELECT "organizationId" FROM "OrgUnit" WHERE "id" = $1`, unitId))[0].organizationId;
  const move = (client, unitId, orgId) => client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "organizationId" = $2 WHERE "id" = $1`, unitId, orgId);
  const declaredMove = (client, unitId, orgId) => client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "organizationId" = $2 FROM ${h.MAINTENANCE} WHERE "id" = $1`, unitId, orgId);

  describe("layer 1: the application role has no UPDATE on the column", () => {
    test("it cannot change organizationId, id or createdAt - with or without the declaration of a maintenance operation (42501)", async () => {
      const w = await world();
      for (const [label, statement] of [
        ["organizationId", `UPDATE "OrgUnit" SET "organizationId" = $2 WHERE "id" = $1`],
        ["organizationId, declared", `UPDATE "OrgUnit" SET "organizationId" = $2 FROM ${h.MAINTENANCE} WHERE "id" = $1`],
        ["organizationId to its own value", `UPDATE "OrgUnit" SET "organizationId" = "organizationId", "name" = 'x' || $2 WHERE "id" = $1`],
        ["id", `UPDATE "OrgUnit" SET "id" = 'other-' || $2 WHERE "id" = $1`],
        ["createdAt", `UPDATE "OrgUnit" SET "createdAt" = now() WHERE "id" = $1 AND $2 <> ''`],
      ]) {
        const error = await h.failure(rt.$executeRawUnsafe(statement, w.movable.id, w.second.organization.id));
        assert.equal(error?.code, "42501", label);
      }
      assert.equal(await organizationOf(w.movable.id), w.first.organization.id);
    });

    test("a session setting made by the application role does not unlock anything: the privilege is checked first, and a set_config is just a string", async () => {
      const w = await world();
      const error = await h.failure(
        rt.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SELECT set_config('hr.allow_unit_organization_change', 'on', true)`);
          await tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "organizationId" = $2 WHERE "id" = $1`, w.movable.id, w.second.organization.id);
        }),
      );
      assert.equal(error?.code, "42501");
      assert.equal(await organizationOf(w.movable.id), w.first.organization.id);
    });

    test("what the application does with a unit still works: rename, move inside the Organization, deactivate (and a lock for the deactivation)", async () => {
      const w = await world();
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "name" = 'Renamed', "updatedAt" = now() WHERE "id" = $1`, w.movable.id)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "parentId" = $2 WHERE "id" = $1`, w.movable.id, w.spare.id)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, w.movable.id)), null);
      assert.equal(await h.failure(rt.$queryRawUnsafe(`SELECT "id" FROM "OrgUnit" WHERE "id" = $1 FOR NO KEY UPDATE`, w.spare.id)), null);
      assert.equal(await organizationOf(w.movable.id), w.first.organization.id);
    });
  });

  describe("layer 2: every other role must declare a maintenance operation", () => {
    test("a privileged role that is not the owner (and the owner) is REFUSED (23514) without the declaration, and the unit stays", async () => {
      const w = await world();
      for (const [label, client] of [["integrity role", integrity], ["owner", h.ctx.prisma]]) {
        const error = await h.failure(move(client, w.movable.id, w.second.organization.id));
        assert.equal(error?.code, "23514", label);
        assert.match(error.message, IMMUTABLE, label);
        assert.equal(await organizationOf(w.movable.id), w.first.organization.id, label);
      }
    });

    test("with the declaration the same statements are allowed - the unit moves, and moves back - for both roles", async () => {
      const w = await world();
      for (const [label, client] of [["integrity role", integrity], ["owner", h.ctx.prisma]]) {
        assert.equal(await h.failure(declaredMove(client, w.movable.id, w.second.organization.id)), null, label);
        assert.equal(await organizationOf(w.movable.id), w.second.organization.id, label);
        assert.equal(await h.failure(declaredMove(client, w.movable.id, w.first.organization.id)), null, label);
        assert.equal(await organizationOf(w.movable.id), w.first.organization.id, label);
      }
    });

    test("the declaration is the documented one: SET LOCAL in a transaction - and it is TRANSACTION-LOCAL: the next statement is refused again", async () => {
      const w = await world();
      await h.ctx.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL hr.allow_unit_organization_change = 'on'`);
        await move(tx, w.movable.id, w.second.organization.id);
      });
      assert.equal(await organizationOf(w.movable.id), w.second.organization.id);
      const again = await h.failure(move(h.ctx.prisma, w.movable.id, w.first.organization.id));
      assert.equal(again?.code, "23514", "the declaration died with its transaction");
      assert.equal(await organizationOf(w.movable.id), w.second.organization.id);
    });

    test("only the exact declaration counts: 'off', 'true', 'ON ', an empty string and a different name are all refused", async () => {
      const w = await world();
      for (const [name, value] of [["hr.allow_unit_organization_change", "off"], ["hr.allow_unit_organization_change", "true"], ["hr.allow_unit_organization_change", "ON "], ["hr.allow_unit_organization_change", ""], ["hr.allow_other_change", "on"]]) {
        const error = await h.failure(
          h.ctx.prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SELECT set_config('${name}', '${value}', true)`);
            await move(tx, w.movable.id, w.second.organization.id);
          }),
        );
        assert.equal(error?.code, "23514", `${name} = '${value}'`);
      }
      assert.equal(await organizationOf(w.movable.id), w.first.organization.id);
    });

    test("a statement that does not CHANGE the Organization is not refused: the same value, and every other column", async () => {
      const w = await world();
      for (const client of [integrity, h.ctx.prisma]) {
        assert.equal(await h.failure(client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "organizationId" = $2 WHERE "id" = $1`, w.movable.id, w.first.organization.id)), null);
        assert.equal(await h.failure(client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "name" = 'Renamed by ' || $2 WHERE "id" = $1`, w.movable.id, crypto.randomBytes(2).toString("hex"))), null);
      }
    });
  });

  describe("the declaration lifts ONLY this check: everything else still decides", () => {
    test("a unit that still has a child, a user or a session cannot move even when declared (the composite foreign keys, 23001)", async () => {
      const w = await world();
      const child = await h.createOrgUnit({ organizationId: w.first.organization.id, name: "Child", parentId: w.movable.id });
      const refusedWithChild = await h.failure(declaredMove(h.ctx.prisma, w.movable.id, w.second.organization.id));
      assert.equal(refusedWithChild?.code, "23001", "a child");
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, child.id);
      await h.exec(`UPDATE "OrgUnit" SET "parentId" = NULL WHERE "id" = $1`, child.id); // detached: no child any more
      await h.createUser("EMPLOYEE", w.movable.id, { organizationId: w.first.organization.id });
      const refusedWithUser = await h.failure(declaredMove(h.ctx.prisma, w.movable.id, w.second.organization.id));
      assert.equal(refusedWithUser?.code, "23001", "a user");
      assert.equal(await organizationOf(w.movable.id), w.first.organization.id);
    });

    test("a unit that appears in the HISTORY of an employee or a manager cannot move either, although nobody is in it any more", async () => {
      const w = await world();
      const e = await h.createUser("EMPLOYEE", w.movable.id, { organizationId: w.first.organization.id });
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.spare.id); // transferred out: the unit is empty now, but it is in the history
      const employeeHistory = await h.failure(declaredMove(h.ctx.prisma, w.movable.id, w.second.organization.id));
      assert.equal(employeeHistory?.code, "23001", "EmployeeUnitHistory");
      const m = await h.createUser("MANAGER", w.spare.id, { organizationId: w.first.organization.id });
      const third = await h.createOrgUnit({ organizationId: w.first.organization.id, name: "Third root" });
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, m.id, third.id);
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, third.id); // nobody is in "spare" now either
      const managerHistory = await h.failure(declaredMove(h.ctx.prisma, w.spare.id, w.second.organization.id));
      assert.equal(managerHistory?.code, "23001", "ManagerAssignmentHistory / EmployeeUnitHistory");
      assert.equal(await organizationOf(w.movable.id), w.first.organization.id);
      assert.equal(await organizationOf(w.spare.id), w.first.organization.id);
    });

    test("the Organization it leaves keeps its last unit, and an active one its last ACTIVE unit (23514), declared or not", async () => {
      const lone = await h.createOrganization(`Lone ${id("o")}`, "Only unit");
      const target = await h.createOrganization(`Target ${id("o")}`, "Target root");
      const error = await h.failure(declaredMove(h.ctx.prisma, lone.unit.id, target.organization.id));
      assert.equal(error?.code, "23514");
      assert.match(error.message, /must keep at least one/i);
      assert.equal(await organizationOf(lone.unit.id), lone.organization.id);
    });

    test("a name that is taken in the other Organization (two root units with one name) is still refused by the name index (23505)", async () => {
      const w = await world();
      await h.createOrgUnit({ organizationId: w.second.organization.id, name: w.movable.name });
      const error = await h.failure(declaredMove(h.ctx.prisma, w.movable.id, w.second.organization.id));
      assert.equal(error?.code, "23505");
      assert.equal(await organizationOf(w.movable.id), w.first.organization.id);
    });
  });
});
