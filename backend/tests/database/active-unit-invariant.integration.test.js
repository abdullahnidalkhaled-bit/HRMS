// "An ACTIVE Organization always has at least one ACTIVE unit", enforced by DEFERRED CONSTRAINT TRIGGERS (migration
// active_unit_invariant), on top of "every Organization has at least one unit" (organization-requires-unit.integration.test.js).
//
// Every change under test is made by the RESTRICTED application role (h.runtimeClient(): not the migration role, not a superuser),
// so the tests also prove that the privileges of prisma/db-roles.sql - SELECT/UPDATE on "Organization" for the row lock - are
// enough for the triggers. Fixtures are built by the migration role. Concurrency uses SEPARATE database connections (one client,
// one pool, per transaction), against a real PostgreSQL.
//
// The races are proven in two ways:
//   - DETERMINISTIC: `SET CONSTRAINTS ALL IMMEDIATE` runs the deferred checks of a transaction at once. The first transaction passes
//     its check (and so holds the Organization lock) but does not commit; the second one then makes its own change and runs its
//     check: it must WAIT (seen in pg_stat_activity), and when the first commits it must FAIL. Without the lock the second check
//     would pass on a stale state and both would commit - this is the dangerous interleaving, forced, not hoped for.
//   - FREE-RUNNING: both transactions commit at the same moment, repeatedly; the invariant never breaks.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");

const CONTAIN_ACTIVE = /Active organization \S+ must contain at least one active organizational unit/;
const KEEP_ACTIVE = /Active organization \S+ must keep at least one active organizational unit/;
const KEEP_ROWS = /must keep at least one organizational unit/;

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
const messageOf = (error) => String(error?.meta?.message ?? error?.message ?? "");
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

describe("an active Organization always has at least one active unit", () => {
  let rt; // the application role, one connection pool
  let rtA; // two more, for the races: every transaction below runs on its own connection
  let rtB;

  before(async () => {
    await h.start({ app: false });
    [rt, rtA, rtB] = [h.runtimeClient(), h.runtimeClient(), h.runtimeClient()];
  });
  after(() => h.stop());

  // ---- fixtures (migration role) and readers -------------------------------------------------------------------------------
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

  // The first transaction runs `firstChange` and its checks and keeps its locks until released; the second runs `secondChange` and
  // its checks and must wait for it. Returns the two outcomes and whether the second one was seen WAITING for a lock.
  async function lockHeldRace(firstChange, secondChange) {
    const checked = deferred();
    const release = deferred();
    const first = rtA.$transaction(
      async (tx) => {
        await firstChange(tx);
        await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`); // the checks run NOW: this transaction passed and holds the lock
        checked.resolve();
        await release.promise;
      },
      { timeout: 30_000, maxWait: 30_000 },
    );
    first.catch(() => checked.resolve()); // an early failure must not hang the test
    await checked.promise;

    const second = rtB.$transaction(
      async (tx) => {
        await secondChange(tx);
        await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL IMMEDIATE`);
      },
      { timeout: 30_000, maxWait: 30_000 },
    );
    let waited = false;
    for (let attempt = 0; attempt < 120 && !waited; attempt += 1) {
      const [{ n }] = await h.ctx.prisma.$queryRaw`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND usename = ${h.ctx.runtimeRole} AND wait_event_type = 'Lock'`;
      waited = n > 0;
      if (!waited) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    release.resolve();
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);
    return { firstResult, secondResult, waited };
  }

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
      const error = await h.failure(rt.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitIds[0]));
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
      assert.equal(await h.failure(rt.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitIds[2])), null, "an inactive unit is deletable while one unit row at least remains");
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

  // ---- 5, 6: deactivating the Organization -----------------------------------------------------------------------------------
  describe("deactivating an Organization", () => {
    test("5. is allowed and does NOT deactivate its units", async () => {
      const { orgId } = await organization({ units: [true, true, false] });
      assert.equal(await h.failure(setOrganization(rt, orgId, false)), null);
      assert.equal(await organizationActive(orgId), false);
      assert.equal(await activeUnits(orgId), 2, "its active units are untouched");
      assert.equal(await allUnits(orgId), 3);
    });

    test("6. an inactive Organization may have zero active units: all its units can be deactivated, and every unit row is preserved", async () => {
      const { orgId, unitIds } = await organization({ active: false, units: [true, true] });
      assert.equal(await h.failure(setUnit(rt, unitIds[0], false)), null);
      assert.equal(await h.failure(setUnit(rt, unitIds[1], false)), null, "the LAST active unit of an inactive Organization");
      assert.equal(await activeUnits(orgId), 0);
      assert.equal(await allUnits(orgId), 2, "the unit rows are all preserved");
    });

    test("6b. deactivating the Organization and its units in ONE transaction works in either order", async () => {
      for (const organizationFirst of [true, false]) {
        const { orgId, unitIds } = await organization({ units: [true] });
        await rt.$transaction(async (tx) => {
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
      const error = await h.failure(rt.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitIds[0]));
      assert.equal(error?.code, "23514");
      assert.match(error.message, KEEP_ROWS);
    });
  });

  // ---- 7, 8: re-activating the Organization ----------------------------------------------------------------------------------
  describe("re-activating an Organization", () => {
    test("7. is refused while it has zero active units (SQLSTATE 23514), and it stays inactive", async () => {
      const { orgId } = await organization({ active: false, units: [false, false] });
      const error = await h.failure(setOrganization(rt, orgId, true));
      assert.equal(error?.code, "23514");
      assert.match(error.message, CONTAIN_ACTIVE);
      assert.equal(await organizationActive(orgId), false);
    });

    test("8. is allowed when at least one unit is active", async () => {
      const { orgId } = await organization({ active: false, units: [true, false] });
      assert.equal(await h.failure(setOrganization(rt, orgId, true)), null);
      assert.equal(await organizationActive(orgId), true);
    });

    test("8b. ... also when the active unit is activated in the SAME transaction", async () => {
      const { orgId, unitIds } = await organization({ active: false, units: [false] });
      await rt.$transaction(async (tx) => {
        await setOrganization(tx, orgId, true);
        await setUnit(tx, unitIds[0], true);
      });
      assert.equal(await organizationActive(orgId), true);
      assert.equal(await activeUnits(orgId), 1);
    });

    test("8c. an update of the Organization that does not touch isActive (a rename) is not affected by the rule", async () => {
      const { orgId } = await organization({ active: false, units: [false] });
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Organization" SET "name" = 'Renamed dormant' WHERE "id" = $1`, orgId)), null);
    });
  });

  // ---- 9, 10: concurrency ----------------------------------------------------------------------------------------------------
  describe("concurrency (separate connections, real transactions)", () => {
    test("9. DETERMINISTIC: two transactions deactivating DIFFERENT units that together are the last two: the second WAITS and then fails", async () => {
      const { orgId, unitIds } = await organization({ units: [true, true] });
      const { firstResult, secondResult, waited } = await lockHeldRace(
        (tx) => setUnit(tx, unitIds[0], false),
        (tx) => setUnit(tx, unitIds[1], false),
      );
      assert.equal(waited, true, "the second transaction was blocked by the Organization lock of the first (without the lock it would not wait)");
      assert.equal(firstResult.status, "fulfilled");
      assert.equal(secondResult.status, "rejected");
      assert.match(messageOf(secondResult.reason), KEEP_ACTIVE);
      assert.equal(await activeUnits(orgId), 1, "exactly one unit is still active");
      assert.equal(await organizationActive(orgId), true);
    });

    test("9b. FREE-RUNNING: both commit at the same moment, repeatedly: at most one succeeds and the Organization is never left without an active unit", async () => {
      for (let round = 0; round < 6; round += 1) {
        const { orgId, unitIds } = await organization({ units: [true, true] });
        let arrived = 0;
        const bothDone = deferred();
        const deactivate = (client, unitId) =>
          client.$transaction(
            async (tx) => {
              await setUnit(tx, unitId, false);
              if (++arrived === 2) bothDone.resolve();
              await bothDone.promise; // both changes are made before either commit starts
            },
            { timeout: 30_000, maxWait: 30_000 },
          );
        const results = await Promise.allSettled([deactivate(rtA, unitIds[0]), deactivate(rtB, unitIds[1])]);
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, `round ${round}: exactly one commits`);
        assert.match(messageOf(results.find((r) => r.status === "rejected").reason), KEEP_ACTIVE);
        assert.equal(await activeUnits(orgId), 1, `round ${round}`);
      }
    });

    test("10. DETERMINISTIC: re-activating the Organization while another transaction deactivates its only active unit", async () => {
      // the unit is deactivated by the SECOND transaction after the first one re-activated the Organization (and checked it)
      const { orgId, unitIds } = await organization({ active: false, units: [true] });
      const reactivationFirst = await lockHeldRace(
        (tx) => setOrganization(tx, orgId, true),
        (tx) => setUnit(tx, unitIds[0], false),
      );
      assert.equal(reactivationFirst.waited, true);
      assert.equal(reactivationFirst.firstResult.status, "fulfilled");
      assert.equal(reactivationFirst.secondResult.status, "rejected", "the deactivation sees the Organization active after waiting, and fails");
      assert.match(messageOf(reactivationFirst.secondResult.reason), KEEP_ACTIVE);
      assert.equal(await organizationActive(orgId), true);
      assert.equal(await activeUnits(orgId), 1);
    });

    test("10b. DETERMINISTIC: ... and the other way round: the unit is deactivated first (the Organization is inactive, so it may), then the re-activation must fail", async () => {
      const { orgId, unitIds } = await organization({ active: false, units: [true] });
      const deactivationFirst = await lockHeldRace(
        (tx) => setUnit(tx, unitIds[0], false),
        (tx) => setOrganization(tx, orgId, true),
      );
      assert.equal(deactivationFirst.waited, true);
      assert.equal(deactivationFirst.firstResult.status, "fulfilled");
      assert.equal(deactivationFirst.secondResult.status, "rejected");
      assert.match(messageOf(deactivationFirst.secondResult.reason), CONTAIN_ACTIVE);
      assert.equal(await organizationActive(orgId), false, "the Organization stayed inactive: no active Organization without an active unit");
      assert.equal(await activeUnits(orgId), 0);
    });

    test("10c. FREE-RUNNING: re-activation against deactivation, repeatedly: an active Organization never ends without an active unit", async () => {
      for (let round = 0; round < 6; round += 1) {
        const { orgId, unitIds } = await organization({ active: false, units: [true] });
        let arrived = 0;
        const bothDone = deferred();
        const sync = async () => {
          if (++arrived === 2) bothDone.resolve();
          await bothDone.promise;
        };
        const options = { timeout: 30_000, maxWait: 30_000 };
        await Promise.allSettled([
          rtA.$transaction(async (tx) => (await setOrganization(tx, orgId, true), await sync()), options),
          rtB.$transaction(async (tx) => (await setUnit(tx, unitIds[0], false), await sync()), options),
        ]);
        const [state] = await h.sql(`SELECT o."isActive" AS org, (SELECT count(*)::int FROM "OrgUnit" u WHERE u."organizationId" = o."id" AND u."isActive") AS active FROM "Organization" o WHERE o."id" = $1`, orgId);
        assert.ok(!(state.org && state.active === 0), `round ${round}: organization active=${state.org}, active units=${state.active}`);
      }
    });
  });

  // ---- 11: moving a unit between Organizations ----------------------------------------------------------------------------------
  describe("moving a unit to another Organization", () => {
    const move = (client, unitId, orgId) => client.$executeRawUnsafe(`UPDATE "OrgUnit" SET "organizationId" = $2 WHERE "id" = $1`, unitId, orgId);

    test("11. the Organization it leaves keeps its last active unit: refused (23514), and the unit stays where it was", async () => {
      const source = await organization({ units: [true] });
      const target = await organization({ units: [true] });
      // the older rule (at least one unit row) fires first when the unit is the only one; give the source an inactive unit as well
      await h.exec(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "isActive", "updatedAt") VALUES ($1, 'Inactive companion', $2, false, now())`, id("u"), source.orgId);
      const error = await h.failure(move(rt, source.unitIds[0], target.orgId));
      assert.equal(error?.code, "23514");
      assert.match(error.message, KEEP_ACTIVE);
      assert.equal((await h.sql(`SELECT "organizationId" FROM "OrgUnit" WHERE "id" = $1`, source.unitIds[0]))[0].organizationId, source.orgId);
    });

    test("11b. ... allowed when the source keeps another active unit; the target only gains", async () => {
      const source = await organization({ units: [true, true] });
      const target = await organization({ units: [true] });
      assert.equal(await h.failure(move(rt, source.unitIds[0], target.orgId)), null);
      assert.equal(await activeUnits(source.orgId), 1);
      assert.equal(await activeUnits(target.orgId), 2);
    });

    test("11c. an INACTIVE source Organization may lose its last active unit (it keeps another unit row); an inactive unit moves freely", async () => {
      const source = await organization({ active: false, units: [true, false] });
      const target = await organization({ active: false, units: [false] });
      assert.equal(await h.failure(move(rt, source.unitIds[0], target.orgId)), null);
      assert.equal(await activeUnits(source.orgId), 0);
      // ... but the older rule is unchanged for every Organization: it keeps at least one unit ROW, so its last unit cannot leave
      const last = await h.failure(move(rt, source.unitIds[1], target.orgId));
      assert.equal(last?.code, "23514");
      assert.match(last.message, KEEP_ROWS);
      assert.equal(await allUnits(source.orgId), 1);
    });

    test("11d. the target's own invariant is untouched: a unit can move INTO an inactive Organization without changing it", async () => {
      const source = await organization({ units: [true, true] });
      const target = await organization({ active: false, units: [false] });
      assert.equal(await h.failure(move(rt, source.unitIds[0], target.orgId)), null);
      assert.equal(await organizationActive(target.orgId), false);
    });

    test("11e. DETERMINISTIC: moving the last active unit away while another transaction deactivates the Organization's OTHER unit: one of them fails", async () => {
      const source = await organization({ units: [true, true] });
      const target = await organization({ units: [true] });
      const { firstResult, secondResult, waited } = await lockHeldRace(
        (tx) => move(tx, source.unitIds[0], target.orgId),
        (tx) => setUnit(tx, source.unitIds[1], false),
      );
      assert.equal(waited, true);
      assert.equal(firstResult.status, "fulfilled");
      assert.equal(secondResult.status, "rejected");
      assert.match(messageOf(secondResult.reason), KEEP_ACTIVE);
      assert.equal(await activeUnits(source.orgId), 1);
    });

    test("11f. two moves in OPPOSITE directions between the same two Organizations never deadlock: both succeed, repeatedly", async () => {
      for (let round = 0; round < 6; round += 1) {
        const a = await organization({ units: [true, true] });
        const b = await organization({ units: [true, true] });
        let arrived = 0;
        const bothDone = deferred();
        const options = { timeout: 30_000, maxWait: 30_000 };
        const run = (client, unitId, orgId) =>
          client.$transaction(async (tx) => {
            await move(tx, unitId, orgId);
            if (++arrived === 2) bothDone.resolve();
            await bothDone.promise; // both moves are made before either commit
          }, options);
        const results = await Promise.allSettled([run(rtA, a.unitIds[0], b.orgId), run(rtB, b.unitIds[0], a.orgId)]);
        assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled"], `round ${round}: ${results.map((r) => (r.status === "rejected" ? messageOf(r.reason) : "ok")).join(" | ")}`);
        assert.equal(await activeUnits(a.orgId), 2);
        assert.equal(await activeUnits(b.orgId), 2);
      }
    });
  });
});
