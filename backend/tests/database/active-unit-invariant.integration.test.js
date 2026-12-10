// "An ACTIVE Organization always has at least one ACTIVE unit", enforced by DEFERRED CONSTRAINT TRIGGERS (migrations
// active_unit_invariant and organization_check_gate), on top of "every Organization has at least one unit"
// (organization-requires-unit.integration.test.js).
//
// WHO DOES WHAT. Unit changes and the creation of Organizations are made by the RESTRICTED application role (h.runtimeClient():
// not the migration role, not a superuser): so these tests also prove that SELECT on "Organization" and "OrgUnit" is all the
// triggers need (they take one advisory lock and only read).
// Two GUARANTEES, proven by two kinds of test, and never mixed up:
//   - what the application role MAY and MAY NOT do (the privilege rules: no DELETE and no TRUNCATE on "OrgUnit", UPDATE but not DELETE
//     for deactivation ...) is in restricted-role.integration.test.js and org-units/deactivation.integration.test.js;
//   - what the DATABASE refuses whoever asks, as long as the writer is allowed to try (these tests): the minimum-one-unit rule, the
//     minimum-one-ACTIVE-unit rule, an Organization that cannot be re-activated without an active unit, a unit that cannot be moved out
//     of an Organization that would be left without one. The writer here is the INTEGRITY role (h.integrityClient()): a temporary role
//     that is NOT a superuser and has no role attribute, with SELECT, INSERT, UPDATE and DELETE on "Organization", "OrgUnit" and "User"
//     - the privileges the application role deliberately lacks (DELETE on "OrgUnit", UPDATE on "Organization": nothing in the application
//     updates an Organization yet, and units are deactivated, never deleted). A superuser is not used for any statement under test.
// Fixtures (the setup of a case) are built by the harness's own privileged client. Concurrency uses SEPARATE database connections (one client = one connection pool per
// transaction), against a real PostgreSQL. The multi-operation and N-way cases are in organization-lock-ordering.integration.test.js.
//
// The two-party races are proven in two ways:
//   - DETERMINISTIC: `SET CONSTRAINTS ALL IMMEDIATE` runs the deferred checks of a transaction at once. The first transaction passes
//     its check (and so holds the lock of the checks) but does not commit; the second one then makes its own change and runs its
//     check: it must WAIT (seen in pg_stat_activity), and when the first commits it must FAIL. Without the lock the second check
//     would pass on a stale state and both would commit - the dangerous interleaving, forced, not hoped for.
//   - FREE-RUNNING: both transactions commit at the same moment, repeatedly; the invariant never breaks.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { attempt, holdAndRace, meeting, summary } = require("../support/concurrency");

const CONTAIN_ACTIVE = /Active organization \S+ must contain at least one active organizational unit/;
const KEEP_ACTIVE = /Active organization \S+ must keep at least one active organizational unit/;
const KEEP_ROWS = /must keep at least one organizational unit/;

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;

describe("an active Organization always has at least one active unit", () => {
  let rt; // the application role
  let rtA; // two more connections of the application role and two of the integrity role, for the races
  let rtB;
  let integrityA;
  let integrityB;
  let integrity; // the integrity role: updates of Organizations, physical deletes of units

  before(async () => {
    await h.start({ app: false });
    [rt, rtA, rtB] = [h.runtimeClient("rt"), h.runtimeClient("rtA"), h.runtimeClient("rtB")];
    [integrity, integrityA, integrityB] = [await h.integrityClient("integrity"), await h.integrityClient("integrityA"), await h.integrityClient("integrityB")];
  });
  after(() => h.stop());

  // ---- fixtures (the harness's privileged client) and readers -------------------------------------------------------------------------------
  // `units`: one flag per unit, true = active.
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
  const activeUnits = async (orgId) => (await h.sql(`SELECT count(*) FILTER (WHERE "isActive")::int AS n FROM "OrgUnit" WHERE "organizationId" = $1`, orgId))[0].n;
  const allUnits = async (orgId) => (await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "organizationId" = $1`, orgId))[0].n;
  const organizationActive = async (orgId) => (await h.sql(`SELECT "isActive" FROM "Organization" WHERE "id" = $1`, orgId))[0].isActive;
  const setUnit = (client, unitId, isActive) => client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = $2 WHERE "id" = $1`, unitId, isActive);
  const setOrganization = (client, orgId, isActive) => client.$executeRawUnsafe(`UPDATE "Organization" SET "isActive" = $2 WHERE "id" = $1`, orgId, isActive);

  // ---- 1, 2: an active Organization needs an active unit at commit ------------------------------------------------------------
  describe("creating an Organization", () => {
    test("1. an active Organization with one active unit is valid (created by the application role in one transaction)", async () => {
      const orgId = id("org");
      await rt.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ($1, 'Valid', now())`, orgId);
        await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "updatedAt") VALUES ($1, 'First', $2, now())`, id("u"), orgId);
      });
      assert.equal(await activeUnits(orgId), 1);
    });

    test("2. an active Organization with zero active units is refused at commit: with only an INACTIVE unit", async () => {
      const orgId = id("org");
      const error = await h.failure(
        rt.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ($1, 'Invalid', now())`, orgId);
          await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "isActive", "updatedAt") VALUES ($1, 'Inactive first', $2, false, now())`, id("u"), orgId);
        }),
      );
      assert.match(error?.message ?? "", CONTAIN_ACTIVE);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Organization" WHERE "id" = $1`, orgId))[0].n, 0, "nothing was left behind");
      assert.equal(await allUnits(orgId), 0);
    });

    test("2b. ... and with NO unit at all the older rule answers first, with its own message", async () => {
      const error = await h.failure(rt.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ($1, 'Alone', now())`, id("org")));
      assert.equal(error?.code, "23514");
      assert.match(error.message, /must contain at least one organizational unit/);
    });

    test("2c. an INACTIVE Organization may be created with only an inactive unit (it still needs one unit row)", async () => {
      const orgId = id("org");
      await rt.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "isActive", "updatedAt") VALUES ($1, 'Dormant', false, now())`, orgId);
        await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "isActive", "updatedAt") VALUES ($1, 'Dormant unit', $2, false, now())`, id("u"), orgId);
      });
      assert.equal(await organizationActive(orgId), false);
      assert.equal(await activeUnits(orgId), 0);
    });
  });

  // ---- 3, 4: deactivating units -----------------------------------------------------------------------------------------------
  describe("deactivating a unit", () => {
    test("3. the ONLY active unit cannot be deactivated (SQLSTATE 23514), and it stays active", async () => {
      const { orgId, unitIds } = await organization({ units: [true] });
      const error = await h.failure(setUnit(rt, unitIds[0], false));
      assert.equal(error?.code, "23514");
      assert.match(error.message, KEEP_ACTIVE);
      assert.equal(await activeUnits(orgId), 1);
    });

    test("3b. the last ACTIVE unit cannot be deactivated even while INACTIVE units remain (the unit-row rule alone would allow it)", async () => {
      const { orgId, unitIds } = await organization({ units: [true, false, false] });
      const error = await h.failure(setUnit(rt, unitIds[0], false));
      assert.equal(error?.code, "23514");
      assert.match(error.message, KEEP_ACTIVE);
      assert.equal(await activeUnits(orgId), 1);
    });

    test("3c. nor deleted: the last active unit is protected from physical deletion too (the older row rule does not apply here)", async () => {
      const { orgId, unitIds } = await organization({ units: [true, false] });
      const error = await h.failure(integrity.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitIds[0]));
      assert.equal(error?.code, "23514");
      assert.match(error.message, KEEP_ACTIVE);
      assert.ok(!KEEP_ROWS.test(error.message), "the new, more precise rule answered: the unit-row rule was satisfied");
      assert.equal(await allUnits(orgId), 2);
    });

    test("4. one unit can be deactivated while another active unit remains", async () => {
      const { orgId, unitIds } = await organization({ units: [true, true] });
      assert.equal(await h.failure(setUnit(rt, unitIds[0], false)), null);
      assert.equal(await activeUnits(orgId), 1);
    });

    test("4b. inactive units can be deleted, activated and deactivated freely; activating never violates anything", async () => {
      const { orgId, unitIds } = await organization({ units: [true, false, false] });
      assert.equal(await h.failure(setUnit(rt, unitIds[1], true)), null);
      assert.equal(await h.failure(setUnit(rt, unitIds[0], false)), null, "another active unit now exists");
      assert.equal(await h.failure(integrity.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitIds[2])), null, "an inactive unit is deletable while one unit row at least remains");
      assert.equal(await activeUnits(orgId), 1);
    });

    test("4c. a transaction may pass through a state the rule forbids, as long as the commit is valid (activate the other unit, then deactivate this one)", async () => {
      const { orgId, unitIds } = await organization({ units: [true, false] });
      await rt.$transaction(async (tx) => {
        await setUnit(tx, unitIds[0], false); // momentarily zero active units
        await setUnit(tx, unitIds[1], true); // repaired before the commit
      });
      assert.equal(await activeUnits(orgId), 1);
      assert.equal((await h.sql(`SELECT "isActive" FROM "OrgUnit" WHERE "id" = $1`, unitIds[1]))[0].isActive, true);
    });
  });

  // ---- 5, 6: deactivating the Organization (the integrity role: the application role has no UPDATE on Organization) --------------
  describe("deactivating an Organization", () => {
    test("5. is allowed and does NOT deactivate its units", async () => {
      const { orgId } = await organization({ units: [true, true, false] });
      assert.equal(await h.failure(setOrganization(integrity, orgId, false)), null);
      assert.equal(await organizationActive(orgId), false);
      assert.equal(await activeUnits(orgId), 2, "its active units are untouched");
      assert.equal(await allUnits(orgId), 3);
    });

    test("6. an inactive Organization may have zero active units: all its units can be deactivated (by the application role), and every unit row is preserved", async () => {
      const { orgId, unitIds } = await organization({ active: false, units: [true, true] });
      assert.equal(await h.failure(setUnit(rt, unitIds[0], false)), null);
      assert.equal(await h.failure(setUnit(rt, unitIds[1], false)), null, "the LAST active unit of an inactive Organization");
      assert.equal(await activeUnits(orgId), 0);
      assert.equal(await allUnits(orgId), 2, "the unit rows are all preserved");
    });

    test("6b. deactivating the Organization and its units in ONE transaction works in either order", async () => {
      for (const organizationFirst of [true, false]) {
        const { orgId, unitIds } = await organization({ units: [true] });
        await integrity.$transaction(async (tx) => {
          if (organizationFirst) await setOrganization(tx, orgId, false);
          await setUnit(tx, unitIds[0], false);
          if (!organizationFirst) await setOrganization(tx, orgId, false);
        });
        assert.equal(await organizationActive(orgId), false, `organization first: ${organizationFirst}`);
        assert.equal(await activeUnits(orgId), 0);
      }
    });

    test("6c. the unit-row rule still holds for an inactive Organization: its LAST unit row cannot be deleted", async () => {
      const { unitIds } = await organization({ active: false, units: [false] });
      const error = await h.failure(integrity.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitIds[0]));
      assert.equal(error?.code, "23514");
      assert.match(error.message, KEEP_ROWS);
    });
  });

  // ---- 7, 8: re-activating the Organization ----------------------------------------------------------------------------------
  describe("re-activating an Organization", () => {
    test("7. is refused while it has zero active units (SQLSTATE 23514), and it stays inactive", async () => {
      const { orgId } = await organization({ active: false, units: [false, false] });
      const error = await h.failure(setOrganization(integrity, orgId, true));
      assert.equal(error?.code, "23514");
      assert.match(error.message, CONTAIN_ACTIVE);
      assert.equal(await organizationActive(orgId), false);
    });

    test("8. is allowed when at least one unit is active", async () => {
      const { orgId } = await organization({ active: false, units: [true, false] });
      assert.equal(await h.failure(setOrganization(integrity, orgId, true)), null);
      assert.equal(await organizationActive(orgId), true);
    });

    test("8b. ... also when the active unit is activated in the SAME transaction", async () => {
      const { orgId, unitIds } = await organization({ active: false, units: [false] });
      await integrity.$transaction(async (tx) => {
        await setOrganization(tx, orgId, true);
        await setUnit(tx, unitIds[0], true);
      });
      assert.equal(await organizationActive(orgId), true);
      assert.equal(await activeUnits(orgId), 1);
    });

    test("8c. an update of the Organization that does not touch isActive (a rename) is not affected by the rule", async () => {
      const { orgId } = await organization({ active: false, units: [false] });
      assert.equal(await h.failure(integrity.$executeRawUnsafe(`UPDATE "Organization" SET "name" = 'Renamed dormant' WHERE "id" = $1`, orgId)), null);
    });
  });

  // ---- 9, 10: concurrency ----------------------------------------------------------------------------------------------------
  describe("concurrency (separate connections, real transactions)", () => {
    test("9. DETERMINISTIC: two transactions deactivating DIFFERENT units that together are the last two: the second WAITS and then fails", async (t) => {
      const { orgId, unitIds } = await organization({ units: [true, true] });
      const result = await holdAndRace(
        { client: rtA, work: (tx) => setUnit(tx, unitIds[0], false) },
        [{ client: rtB, work: (tx) => setUnit(tx, unitIds[1], false) }],
      );
      t.diagnostic(`holder + challenger: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1, "the second transaction was blocked by the lock of the first (without the lock it would not wait)");
      assert.equal(result.holder.ok, true);
      assert.equal(result.challengers[0].ok, false);
      assert.equal(result.challengers[0].sqlstate, "23514");
      assert.match(result.challengers[0].message, KEEP_ACTIVE);
      assert.equal(await activeUnits(orgId), 1, "exactly one unit is still active");
      assert.equal(await organizationActive(orgId), true);
    });

    test("9b. FREE-RUNNING: both commit at the same moment, repeatedly: at most one succeeds and the Organization is never left without an active unit", async () => {
      for (let round = 0; round < 6; round += 1) {
        const { orgId, unitIds } = await organization({ units: [true, true] });
        const together = meeting(2);
        const deactivate = (client, unitId) =>
          attempt(client, async (tx) => {
            try {
              await setUnit(tx, unitId, false);
            } finally {
              await together.arrive(); // both changes are made before either commit starts
            }
          });
        const results = await Promise.all([deactivate(rtA, unitIds[0]), deactivate(rtB, unitIds[1])]);
        assert.equal(results.filter((r) => r.ok).length, 1, `round ${round}: exactly one commits (${summary(results)})`);
        assert.equal(results.find((r) => !r.ok).sqlstate, "23514");
        assert.equal(await activeUnits(orgId), 1, `round ${round}`);
      }
    });

    test("10. DETERMINISTIC: re-activating the Organization while another transaction deactivates its only active unit", async (t) => {
      // the Organization is re-activated first (by the integrity role) and checked; the application role then deactivates the unit
      const { orgId, unitIds } = await organization({ active: false, units: [true] });
      const result = await holdAndRace(
        { client: integrityA, work: (tx) => setOrganization(tx, orgId, true) },
        [{ client: rtB, work: (tx) => setUnit(tx, unitIds[0], false) }],
      );
      t.diagnostic(`re-activation + deactivation: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1);
      assert.equal(result.holder.ok, true);
      assert.equal(result.challengers[0].ok, false, "the deactivation sees the Organization active after waiting, and fails");
      assert.equal(result.challengers[0].sqlstate, "23514");
      assert.match(result.challengers[0].message, KEEP_ACTIVE);
      assert.equal(await organizationActive(orgId), true);
      assert.equal(await activeUnits(orgId), 1);
    });

    test("10b. DETERMINISTIC: ... and the other way round: the unit is deactivated first (the Organization is inactive, so it may), then the re-activation must fail", async (t) => {
      const { orgId, unitIds } = await organization({ active: false, units: [true] });
      const result = await holdAndRace(
        { client: rtA, work: (tx) => setUnit(tx, unitIds[0], false) },
        [{ client: integrityB, work: (tx) => setOrganization(tx, orgId, true) }],
      );
      t.diagnostic(`deactivation + re-activation: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1);
      assert.equal(result.holder.ok, true);
      assert.equal(result.challengers[0].ok, false);
      assert.equal(result.challengers[0].sqlstate, "23514");
      assert.match(result.challengers[0].message, CONTAIN_ACTIVE);
      assert.equal(await organizationActive(orgId), false, "the Organization stayed inactive: no active Organization without an active unit");
      assert.equal(await activeUnits(orgId), 0);
    });

    test("10c. FREE-RUNNING: re-activation against deactivation, repeatedly: an active Organization never ends without an active unit", async () => {
      for (let round = 0; round < 6; round += 1) {
        const { orgId, unitIds } = await organization({ active: false, units: [true] });
        const together = meeting(2);
        const step = (client, change) =>
          attempt(client, async (tx) => {
            try {
              await change(tx);
            } finally {
              await together.arrive();
            }
          });
        const results = await Promise.all([step(integrityA, (tx) => setOrganization(tx, orgId, true)), step(rtB, (tx) => setUnit(tx, unitIds[0], false))]);
        const [state] = await h.sql(`SELECT o."isActive" AS org, (SELECT count(*)::int FROM "OrgUnit" u WHERE u."organizationId" = o."id" AND u."isActive") AS active FROM "Organization" o WHERE o."id" = $1`, orgId);
        assert.ok(!(state.org && state.active === 0), `round ${round}: organization active=${state.org}, active units=${state.active} (${summary(results)})`);
      }
    });
  });

  // ---- 11: moving a unit between Organizations ----------------------------------------------------------------------------------
  describe("moving a unit to another Organization", () => {
    // Phase 4: a unit never changes Organization unless a maintenance operation declares it (h.MAINTENANCE), and the APPLICATION role can not do it at all (42501: it has no
    // UPDATE on that column). These tests use the move as the MECHANISM of what they prove - the invariant of the Organization it leaves - so the move is made by a PRIVILEGED
    // role, the integrity role; the deactivations of the races below stay with the application role.
    const move = (client, unitId, orgId) => client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "organizationId" = $2 FROM ${h.MAINTENANCE} WHERE "id" = $1`, unitId, orgId);

    test("11. the Organization it leaves keeps its last active unit: refused (23514), and the unit stays where it was", async () => {
      const source = await organization({ units: [true] });
      const target = await organization({ units: [true] });
      // the older rule (at least one unit row) fires first when the unit is the only one; give the source an inactive unit as well
      await h.exec(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "isActive", "updatedAt") VALUES ($1, 'Inactive companion', $2, false, now())`, id("u"), source.orgId);
      const error = await h.failure(move(integrity, source.unitIds[0], target.orgId));
      assert.equal(error?.code, "23514");
      assert.match(error.message, KEEP_ACTIVE);
      assert.equal((await h.sql(`SELECT "organizationId" FROM "OrgUnit" WHERE "id" = $1`, source.unitIds[0]))[0].organizationId, source.orgId);
    });

    test("11b. ... allowed when the source keeps another active unit; the target only gains", async () => {
      const source = await organization({ units: [true, true] });
      const target = await organization({ units: [true] });
      assert.equal(await h.failure(move(integrity, source.unitIds[0], target.orgId)), null);
      assert.equal(await activeUnits(source.orgId), 1);
      assert.equal(await activeUnits(target.orgId), 2);
    });

    test("11c. an INACTIVE source Organization may lose its last active unit (it keeps another unit row); an inactive unit moves freely", async () => {
      const source = await organization({ active: false, units: [true, false] });
      const target = await organization({ active: false, units: [false] });
      assert.equal(await h.failure(move(integrity, source.unitIds[0], target.orgId)), null);
      assert.equal(await activeUnits(source.orgId), 0);
      // ... but the older rule is unchanged for every Organization: it keeps at least one unit ROW, so its last unit cannot leave
      const last = await h.failure(move(integrity, source.unitIds[1], target.orgId));
      assert.equal(last?.code, "23514");
      assert.match(last.message, KEEP_ROWS);
      assert.equal(await allUnits(source.orgId), 1);
    });

    test("11d. the target's own invariant is untouched: a unit can move INTO an inactive Organization without changing it", async () => {
      const source = await organization({ units: [true, true] });
      const target = await organization({ active: false, units: [false] });
      assert.equal(await h.failure(move(integrity, source.unitIds[0], target.orgId)), null);
      assert.equal(await organizationActive(target.orgId), false);
    });

    test("11e. DETERMINISTIC: moving the last active unit away while another transaction deactivates the Organization's OTHER unit: one of them fails", async (t) => {
      const source = await organization({ units: [true, true] });
      const target = await organization({ units: [true] });
      const result = await holdAndRace(
        { client: integrityA, work: (tx) => move(tx, source.unitIds[0], target.orgId) },
        [{ client: rtB, work: (tx) => setUnit(tx, source.unitIds[1], false) }],
      );
      t.diagnostic(`move + deactivation: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1);
      assert.equal(result.holder.ok, true);
      assert.equal(result.challengers[0].ok, false);
      assert.equal(result.challengers[0].sqlstate, "23514");
      assert.match(result.challengers[0].message, KEEP_ACTIVE);
      assert.equal(await activeUnits(source.orgId), 1);
    });

    test("11f. two moves in OPPOSITE directions between the same two Organizations never deadlock: both succeed, repeatedly", async () => {
      for (let round = 0; round < 6; round += 1) {
        const a = await organization({ units: [true, true] });
        const b = await organization({ units: [true, true] });
        const together = meeting(2);
        const run = (client, unitId, orgId) =>
          attempt(client, async (tx) => {
            try {
              await move(tx, unitId, orgId);
            } finally {
              await together.arrive(); // both moves are made before either commit
            }
          });
        const results = await Promise.all([run(integrityA, a.unitIds[0], b.orgId), run(integrityB, b.unitIds[0], a.orgId)]);
        assert.deepEqual(results.map((r) => r.ok), [true, true], `round ${round}: ${summary(results)}`);
        assert.equal(await activeUnits(a.orgId), 2);
        assert.equal(await activeUnits(b.orgId), 2);
      }
    });
  });
});
