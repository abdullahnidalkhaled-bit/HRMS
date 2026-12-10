// What PostgreSQL ITSELF enforces about units and Organizations, tested with a writer that is ALLOWED to try: the INTEGRITY role
// (h.integrityClient(): a temporary role that is NOT a superuser and has no role attribute, with SELECT, INSERT, UPDATE and DELETE on
// "Organization", "OrgUnit" and "User"). No statement under test is made by a superuser, and none by the migration role.
//
// Two different guarantees, proven separately, never mixed up:
//   A. APPLICATION PERMISSIONS - what the application role may and may not do (no DELETE and no TRUNCATE on "OrgUnit", but SELECT, INSERT,
//      UPDATE, rename, move, deactivate): restricted-role.integration.test.js and org-units/deactivation.integration.test.js. The last
//      test of this file puts the two side by side: the SAME physical delete is refused to the application role by a PRIVILEGE (42501) and
//      to the integrity role by a TRIGGER (23514).
//   B. DATABASE INTEGRITY - constraints and triggers that refuse an invalid state to whoever has the privilege to try: an Organization
//      keeps at least one unit, an ACTIVE Organization keeps at least one ACTIVE unit, an Organization cannot be re-activated without an
//      active unit, a unit cannot be moved out of an Organization that would be left without one. (This file; the races and the
//      N-way cases are in active-unit-invariant and organization-lock-ordering, which use the same role.)
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
const ROWS = /must keep at least one organizational unit/; // the unit-row rule
const ACTIVE = /must (keep|contain) at least one active organizational unit/; // the active-unit rule

describe("database integrity, proven with a privileged NON-superuser role", () => {
  let integrity;
  let rt; // the application role, for the contrast test only

  before(async () => {
    await h.start({ app: false });
    integrity = await h.integrityClient("integrity");
    rt = h.runtimeClient("rt");
  });
  after(() => h.stop());

  // Fixtures (the setup of a case) come from the harness's own privileged client. `units`: one flag per unit, true = active.
  async function organization({ active = true, units = [true] } = {}) {
    const orgId = id("org");
    const unitIds = units.map(() => id("u"));
    await h.ctx.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "isActive", "updatedAt") VALUES ($1, $2, $3, now())`, orgId, `Org ${orgId}`, active);
      for (const [index, isActive] of units.entries()) {
        await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "isActive", "updatedAt") VALUES ($1, $2, $3, $4, now())`, unitIds[index], `Unit ${unitIds[index]}`, orgId, isActive);
      }
    });
    return { orgId, unitIds };
  }
  const unitState = async (unitId) => (await h.sql(`SELECT "isActive", "organizationId" FROM "OrgUnit" WHERE "id" = $1`, unitId))[0] ?? null;
  const setUnit = (unitId, isActive) => integrity.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = $2 WHERE "id" = $1`, unitId, isActive);
  const deleteUnit = (unitId) => integrity.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitId);
  const setOrganization = (orgId, isActive) => integrity.$executeRawUnsafe(`UPDATE "Organization" SET "isActive" = $2 WHERE "id" = $1`, orgId, isActive);
  // Phase 4: a unit never changes Organization unless a maintenance operation declares it (h.MAINTENANCE); these tests use the move as the MECHANISM of what they prove
  const moveUnit = (unitId, orgId) => integrity.$executeRawUnsafe(`UPDATE "OrgUnit" SET "organizationId" = $2 FROM ${h.MAINTENANCE} WHERE "id" = $1`, unitId, orgId);

  describe("the role itself", () => {
    test("is NOT a superuser and has no role attribute; it may write and DELETE, and it may not do what only an owner may", async () => {
      const [role] = await integrity.$queryRaw`
        SELECT current_user AS name, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls,
               has_table_privilege(current_user, '"OrgUnit"', 'DELETE') AS "deleteUnit",
               has_table_privilege(current_user, '"Organization"', 'UPDATE') AS "updateOrganization",
               has_table_privilege(current_user, '"AuditLog"', 'UPDATE') AS "updateAudit",
               has_schema_privilege(current_user, current_schema(), 'CREATE') AS "createInSchema"
          FROM pg_roles r WHERE r.rolname = current_user`;
      assert.match(role.name, /^hr_it_int_/);
      assert.deepEqual([role.rolsuper, role.rolcreatedb, role.rolcreaterole, role.rolreplication, role.rolbypassrls], [false, false, false, false, false]);
      assert.equal(role.deleteUnit, true, "it can try the physical delete the application role cannot");
      assert.equal(role.updateOrganization, true);
      assert.equal(role.updateAudit, false, "and it is no more than that: the audit trail is not its business");
      assert.equal(role.createInSchema, false, "no DDL");
      const ddl = await h.failure(integrity.$executeRawUnsafe(`CREATE TABLE "scratch_by_integrity_role" ("id" int)`));
      assert.equal(ddl?.code, "42501");
    });
  });

  describe("an Organization keeps at least one unit", () => {
    test("its ONLY unit cannot be deleted (23514), and stays", async () => {
      const { orgId, unitIds } = await organization({ units: [true] });
      const error = await h.failure(deleteUnit(unitIds[0]));
      assert.equal(error?.code, "23514");
      assert.match(error.message, ROWS);
      assert.ok(await unitState(unitIds[0]), "the row is still there");
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "organizationId" = $1`, orgId))[0].n, 1);
    });

    test("an Organization cannot be created without a unit (23514): nothing is left behind", async () => {
      const orgId = id("org");
      const error = await h.failure(integrity.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ($1, 'No unit', now())`, orgId));
      assert.equal(error?.code, "23514");
      assert.match(error.message, /must contain at least one organizational unit/);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Organization" WHERE "id" = $1`, orgId))[0].n, 0);
    });

    test("it can delete a unit that is not the last one - the rule is about the LAST, not about deleting", async () => {
      const { unitIds } = await organization({ units: [true, true] });
      assert.equal(await h.failure(deleteUnit(unitIds[1])), null);
      assert.equal(await unitState(unitIds[1]), null);
      assert.ok(await unitState(unitIds[0]));
    });

    // restricted-role test 12 used to prove, for the application role, that the checks run as the INVOKER and need only SELECT on
    // "Organization" - on the DELETE path too. The application role cannot delete units any more, so that proof is made here: the integrity
    // role loses its UPDATE on "Organization" for the length of this test (and gets it back), and must still be answered by the rule.
    test("the delete path of the checks needs only SELECT on Organization: without UPDATE on it the answers are the same (never 42501)", async () => {
      const role = `"${h.ctx.integrityRole}"`;
      await h.exec(`REVOKE UPDATE ON "Organization" FROM ${role}`);
      try {
        const { unitIds } = await organization({ units: [true, true] });
        assert.equal((await h.failure(setOrganization(id("none"), true)))?.code, "42501", "(the revoke took effect: this role cannot update an Organization now)");
        assert.equal(await h.failure(deleteUnit(unitIds[1])), null, "one of two units may go");
        const last = await h.failure(deleteUnit(unitIds[0]));
        assert.equal(last?.code, "23514", "the LAST one is refused by the rule, not by a missing privilege");
        assert.match(last.message, ROWS);
      } finally {
        await h.exec(`GRANT UPDATE ON "Organization" TO ${role}`);
      }
      assert.equal(await h.failure(setOrganization((await organization({ active: false, units: [true] })).orgId, true)), null, "(restored)");
    });
  });

  describe("an ACTIVE Organization keeps at least one ACTIVE unit", () => {
    test("the last active unit cannot be deactivated (23514), even while inactive units remain; it stays active", async () => {
      const { unitIds } = await organization({ units: [true, false] });
      const error = await h.failure(setUnit(unitIds[0], false));
      assert.equal(error?.code, "23514");
      assert.match(error.message, ACTIVE);
      assert.equal((await unitState(unitIds[0])).isActive, true);
    });

    test("... nor physically deleted (23514): the unit-row rule would allow it, the active-unit rule does not", async () => {
      const { unitIds } = await organization({ units: [true, false] });
      const error = await h.failure(deleteUnit(unitIds[0]));
      assert.equal(error?.code, "23514");
      assert.match(error.message, ACTIVE);
      assert.ok(await unitState(unitIds[0]));
    });

    test("a unit can be deactivated while another ACTIVE unit remains; all its rows stay", async () => {
      const { orgId, unitIds } = await organization({ units: [true, true] });
      assert.equal(await h.failure(setUnit(unitIds[0], false)), null);
      assert.equal((await unitState(unitIds[0])).isActive, false);
      assert.equal((await unitState(unitIds[1])).isActive, true);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "organizationId" = $1`, orgId))[0].n, 2);
    });

    test("an ACTIVE Organization cannot be created with only inactive units (23514)", async () => {
      const orgId = id("org");
      const error = await h.failure(
        integrity.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ($1, 'Only inactive', now())`, orgId);
          await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "isActive", "updatedAt") VALUES ($1, 'Inactive', $2, false, now())`, id("u"), orgId);
        }),
      );
      assert.equal(error?.code ?? "23514", "23514");
      assert.match(error?.message ?? "", ACTIVE);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Organization" WHERE "id" = $1`, orgId))[0].n, 0);
    });
  });

  describe("re-activating an Organization", () => {
    test("without an active unit it fails (23514), and the Organization stays inactive", async () => {
      const { orgId } = await organization({ active: false, units: [false] });
      const error = await h.failure(setOrganization(orgId, true));
      assert.equal(error?.code, "23514");
      assert.match(error.message, ACTIVE);
      assert.equal((await h.sql(`SELECT "isActive" FROM "Organization" WHERE "id" = $1`, orgId))[0].isActive, false);
    });

    test("with an active unit it works - also when the unit is activated in the SAME transaction", async () => {
      const first = await organization({ active: false, units: [true] });
      assert.equal(await h.failure(setOrganization(first.orgId, true)), null);
      const second = await organization({ active: false, units: [false] });
      assert.equal(
        await h.failure(
          integrity.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, second.orgId);
            await tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = true WHERE "id" = $1`, second.unitIds[0]);
          }),
        ),
        null,
      );
    });

    test("an INACTIVE Organization may lose its last active unit (it keeps a unit row), and may not lose its last unit ROW", async () => {
      const { orgId, unitIds } = await organization({ active: false, units: [true, false] });
      assert.equal(await h.failure(setUnit(unitIds[0], false)), null, "no active unit left: an inactive Organization does not need one");
      assert.equal(await h.failure(deleteUnit(unitIds[1])), null, "one of two unit rows may go");
      const error = await h.failure(deleteUnit(unitIds[0]));
      assert.equal(error?.code, "23514", "but not the last one");
      assert.match(error.message, ROWS);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "organizationId" = $1`, orgId))[0].n, 1);
    });
  });

  describe("moving a unit to another Organization preserves the invariants of BOTH", () => {
    test("the Organization it leaves keeps its last ACTIVE unit: refused (23514), and the unit stays where it was", async () => {
      const source = await organization({ units: [true, false] });
      const target = await organization({ units: [true] });
      const error = await h.failure(moveUnit(source.unitIds[0], target.orgId));
      assert.equal(error?.code, "23514");
      assert.match(error.message, ACTIVE);
      assert.equal((await unitState(source.unitIds[0])).organizationId, source.orgId);
    });

    test("the Organization it leaves keeps its last unit ROW: refused (23514)", async () => {
      const source = await organization({ units: [true] });
      const target = await organization({ units: [true] });
      const error = await h.failure(moveUnit(source.unitIds[0], target.orgId));
      assert.equal(error?.code, "23514");
      assert.match(error.message, ROWS);
      assert.equal((await unitState(source.unitIds[0])).organizationId, source.orgId);
    });

    test("it is allowed when the source keeps an active unit, and the target only gains; both still satisfy the rules", async () => {
      const source = await organization({ units: [true, true] });
      const target = await organization({ units: [true] });
      assert.equal(await h.failure(moveUnit(source.unitIds[0], target.orgId)), null);
      assert.equal((await unitState(source.unitIds[0])).organizationId, target.orgId);
      // the invariants of both, read back from the database
      const rows = await h.sql(
        `SELECT o."id", count(u.*)::int AS units, count(u.*) FILTER (WHERE u."isActive")::int AS active
           FROM "Organization" o JOIN "OrgUnit" u ON u."organizationId" = o."id" WHERE o."id" IN ($1, $2) GROUP BY o."id"`,
        source.orgId,
        target.orgId,
      );
      assert.equal(rows.length, 2);
      for (const row of rows) assert.ok(row.units >= 1 && row.active >= 1, `Organization ${row.id}: ${row.units} units, ${row.active} active`);
    });

    test("a unit moves INTO an INACTIVE Organization without changing it, and an inactive unit leaves a one-unit Organization's active unit alone", async () => {
      const source = await organization({ units: [true, false] });
      const target = await organization({ active: false, units: [false] });
      assert.equal(await h.failure(moveUnit(source.unitIds[1], target.orgId)), null);
      assert.equal((await h.sql(`SELECT "isActive" FROM "Organization" WHERE "id" = $1`, target.orgId))[0].isActive, false);
      assert.equal((await unitState(source.unitIds[0])).isActive, true);
    });
  });

  describe("A and B side by side", () => {
    test("the SAME physical delete of the same unit: the application role is refused by a PRIVILEGE (42501), the integrity role by a TRIGGER (23514)", async () => {
      const { unitIds } = await organization({ units: [true, false] });
      const byPrivilege = await h.failure(rt.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitIds[0]));
      assert.equal(byPrivilege?.code, "42501");
      assert.match(byPrivilege.message, /permission denied for table/i);
      const byTrigger = await h.failure(deleteUnit(unitIds[0]));
      assert.equal(byTrigger?.code, "23514");
      assert.match(byTrigger.message, ACTIVE);
      assert.ok(await unitState(unitIds[0]), "the unit survived both");
    });
  });
});
