// "Every Organization contains at least one organizational unit", enforced by DEFERRED CONSTRAINT TRIGGERS (migration
// organization_requires_unit). The invariant is only claimed as database-enforced because every case below runs against a real
// PostgreSQL: the successful transactions, the failing ones, and a race between two concurrent transactions.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

const NO_UNIT_ON_CREATE = /must contain at least one organizational unit/;
const LAST_UNIT = /must keep at least one organizational unit/;

const insertOrganization = (tx, id) => tx.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ($1, $2, now())`, id, `Org ${id}`);
const insertUnit = (tx, id, organizationId, parentId = null) =>
  tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "parentId", "updatedAt") VALUES ($1, $2, $3, $4, now())`, id, `Unit ${id}`, organizationId, parentId);
const unitCount = async (organizationId) => (await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "organizationId" = $1`, organizationId))[0].n;
const organizationExists = async (id) => (await h.sql(`SELECT count(*)::int AS n FROM "Organization" WHERE "id" = $1`, id))[0].n === 1;
let counter = 0;
const newId = (prefix) => `${prefix}-${++counter}`;

// An Organization with two units, ready to lose one.
async function organizationWithTwoUnits() {
  const orgId = newId("org");
  const [u1, u2] = [newId("u"), newId("u")];
  await h.ctx.prisma.$transaction(async (tx) => {
    await insertOrganization(tx, orgId);
    await insertUnit(tx, u1, orgId);
    await insertUnit(tx, u2, orgId);
  });
  return { orgId, u1, u2 };
}

describe("an Organization always has at least one unit", () => {
  before(() => h.start({ app: false }));
  after(() => h.stop());

  describe("creating an Organization", () => {
    test("SUCCESS: the Organization and its first unit created in ONE transaction commit", async () => {
      const orgId = newId("org");
      await h.ctx.prisma.$transaction(async (tx) => {
        await insertOrganization(tx, orgId);
        await insertUnit(tx, newId("u"), orgId); // the unit comes after the Organization, still before the commit
      });
      assert.equal(await unitCount(orgId), 1);
    });

    test("SUCCESS: the application's own way (the model API in one transaction) works", async () => {
      const { organization } = await h.createOrganization("Created through the model API", "First");
      assert.equal(await unitCount(organization.id), 1);
    });

    test("FAILURE: an Organization created without any unit is refused at commit, and nothing is left behind", async () => {
      const orgId = newId("org");
      const error = await h.failure(h.ctx.prisma.$transaction((tx) => insertOrganization(tx, orgId)));
      assert.ok(error, "the transaction must fail");
      assert.match(error.message, NO_UNIT_ON_CREATE);
      assert.equal(await organizationExists(orgId), false);
    });

    test("FAILURE: a single INSERT of an Organization (no transaction block) is refused as well", async () => {
      const orgId = newId("org");
      const error = await h.failure(h.exec(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ($1, 'Alone', now())`, orgId));
      assert.match(error?.message ?? "", NO_UNIT_ON_CREATE);
      assert.equal(await organizationExists(orgId), false);
    });

    test("FAILURE: creating the unit and then removing it in the same transaction is refused", async () => {
      const orgId = newId("org");
      const unitId = newId("u");
      const error = await h.failure(
        h.ctx.prisma.$transaction(async (tx) => {
          await insertOrganization(tx, orgId);
          await insertUnit(tx, unitId, orgId);
          await tx.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitId);
        }),
      );
      assert.match(error?.message ?? "", NO_UNIT_ON_CREATE);
      assert.equal(await organizationExists(orgId), false);
    });
  });

  describe("removing units", () => {
    test("the ONLY unit of an Organization cannot be deleted", async () => {
      const { organization, unit } = await h.createOrganization("One unit", "Only");
      const error = await h.failure(h.exec(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unit.id));
      assert.match(error?.message ?? "", LAST_UNIT);
      assert.equal(error.code, "23514");
      assert.equal(await unitCount(organization.id), 1);
    });

    test("a unit can be deleted while another one remains", async () => {
      const { orgId, u1, u2 } = await organizationWithTwoUnits();
      assert.equal(await h.failure(h.exec(`DELETE FROM "OrgUnit" WHERE "id" = $1`, u1)), null);
      assert.equal(await unitCount(orgId), 1);
      const error = await h.failure(h.exec(`DELETE FROM "OrgUnit" WHERE "id" = $1`, u2));
      assert.match(error?.message ?? "", LAST_UNIT, "and now the last one is protected");
    });

    test("deleting BOTH units in one transaction is refused at commit, and both survive", async () => {
      const { orgId, u1, u2 } = await organizationWithTwoUnits();
      const error = await h.failure(
        h.ctx.prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, u1);
          await tx.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, u2);
        }),
      );
      assert.match(error?.message ?? "", LAST_UNIT);
      assert.equal(await unitCount(orgId), 2);
    });

    test("moving the last unit out of its Organization is refused too", async () => {
      const { organization, unit } = await h.createOrganization("Mover source", "Only");
      const other = await h.createOrganization("Mover target", "Other");
      // declared as a maintenance operation (Phase 4), so that it is the minimum-unit check that decides here, as it always did
      const error = await h.failure(h.exec(`UPDATE "OrgUnit" SET "organizationId" = $1 FROM ${h.MAINTENANCE} WHERE "id" = $2`, other.organization.id, unit.id));
      assert.match(error?.message ?? "", LAST_UNIT);
      assert.equal(await unitCount(organization.id), 1);
    });

    test("a different unit can be created and the first one removed in ONE transaction (replacing the first unit)", async () => {
      const { organization, unit } = await h.createOrganization("Replace", "Old first");
      await h.ctx.prisma.$transaction(async (tx) => {
        await insertUnit(tx, newId("u"), organization.id);
        await tx.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unit.id);
      });
      assert.equal(await unitCount(organization.id), 1);
    });
  });

  describe("compatibility with legitimate later operations", () => {
    // The original version of this test also expected the deactivation of the ONLY unit to succeed ("deactivation keeps the row").
    // The approved rule since then: an ACTIVE Organization keeps at least one ACTIVE unit (migration active_unit_invariant), so that
    // assertion now says the opposite; the row-count rule itself is untouched and still proven by every test above. The full matrix
    // of the active-unit rule is tests/database/active-unit-invariant.integration.test.js.
    test("renaming and moving within the Organization are not affected, even for the only unit; deactivating it is refused while the Organization is active", async () => {
      const { organization, unit } = await h.createOrganization("Compat", "Only");
      assert.equal(await h.failure(h.exec(`UPDATE "OrgUnit" SET "name" = 'Renamed only unit' WHERE "id" = $1`, unit.id)), null);
      const deactivation = await h.failure(h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unit.id));
      assert.equal(deactivation?.code, "23514");
      assert.match(deactivation.message, /must keep at least one active organizational unit/);
      assert.equal((await h.sql(`SELECT "isActive" FROM "OrgUnit" WHERE "id" = $1`, unit.id))[0].isActive, true, "the unit stayed active");
      const child = newId("u");
      await h.ctx.prisma.$transaction((tx) => insertUnit(tx, child, organization.id, unit.id));
      assert.equal(await unitCount(organization.id), 2);
    });

    test("deactivating an Organization does not touch its units or users and is not blocked", async () => {
      const { organization } = await h.createOrganization("Deactivate me", "Only");
      assert.equal(await h.failure(h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, organization.id)), null);
      assert.equal(await unitCount(organization.id), 1);
    });
  });

  describe("concurrency", () => {
    test("two transactions each deleting a DIFFERENT unit of a two-unit Organization: exactly one can commit", async () => {
      const { orgId, u1, u2 } = await organizationWithTwoUnits();

      // Both transactions delete their unit and then wait for each other, so BOTH commits happen with a "one unit left" snapshot.
      let arrived = 0;
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      const rendezvous = async () => {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      };
      const remove = (unitId) =>
        h.ctx.prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitId);
            await rendezvous();
          },
          { timeout: 30_000, maxWait: 30_000 },
        );

      const results = await Promise.allSettled([remove(u1), remove(u2)]);
      const committed = results.filter((r) => r.status === "fulfilled");
      const refused = results.filter((r) => r.status === "rejected");
      assert.equal(committed.length, 1, "one transaction wins");
      assert.equal(refused.length, 1, "the other is refused");
      assert.match(String(refused[0].reason.meta?.message ?? refused[0].reason.message), LAST_UNIT);
      assert.equal(await unitCount(orgId), 1, "the Organization is left with exactly one unit, never zero");
    });

    test("repeated, to catch a race that only shows sometimes: five rounds, the invariant never breaks", async () => {
      for (let round = 0; round < 5; round += 1) {
        const { orgId, u1, u2 } = await organizationWithTwoUnits();
        const results = await Promise.allSettled([
          h.ctx.prisma.$transaction((tx) => tx.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, u1)),
          h.ctx.prisma.$transaction((tx) => tx.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, u2)),
        ]);
        assert.ok(results.filter((r) => r.status === "fulfilled").length >= 1);
        assert.ok((await unitCount(orgId)) >= 1, `round ${round}: the Organization still has a unit`);
      }
    });

    test("creating units while another transaction creates an Organization does not deadlock or block", async () => {
      const { organization } = await h.createOrganization("Busy", "First");
      const work = [];
      for (let n = 0; n < 6; n += 1) {
        work.push(h.createOrganization(`Parallel ${n}`, "First"));
        work.push(h.createOrgUnit({ organizationId: organization.id, name: `Parallel unit ${n}` }));
      }
      const results = await Promise.allSettled(work);
      assert.ok(results.every((r) => r.status === "fulfilled"), "every concurrent legitimate operation succeeds");
    });
  });
});
