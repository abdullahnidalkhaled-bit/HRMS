// What POSTGRESQL itself enforces about administrators (migration last_privileged_account_protection): an Organization keeps at least one active ADMIN, and
// the system keeps at least one active SUPER_ADMIN - against every writer that is allowed to try, whatever the application does. The writers here are the
// INTEGRITY role (h.integrityClient(): temporary, NOT a superuser, SELECT / INSERT / UPDATE / DELETE on Organization, OrgUnit and User) and the RESTRICTED
// application role: no statement under test is made by a superuser. The API's own answers (409 LAST_ADMIN) are in tests/users/last-admin.integration.test.js.
//
// The rules are protections against LOSS: removing the last active ADMIN (deactivating, changing the role, moving to another Organization, deleting) is
// refused at COMMIT; an Organization that has no administrator at all is not touched by them (the API never creates one: POST /api/organizations makes the
// first ADMIN with the Organization). Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { attempt, holdAndRace, meeting, summary } = require("../support/concurrency");

const KEEP_ADMIN = /must keep at least one active administrator/;
const KEEP_SUPER = /must keep at least one active SUPER_ADMIN/;
const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;

describe("the last active ADMIN of an Organization and the last active SUPER_ADMIN", () => {
  let integrity;
  let integrityA;
  let integrityB;
  let rt;

  before(async () => {
    await h.start({ app: false });
    [integrity, integrityA, integrityB] = [await h.integrityClient("integrity"), await h.integrityClient("integrityA"), await h.integrityClient("integrityB")];
    rt = h.runtimeClient("rt");
  });
  after(() => h.stop());
  beforeEach(() => h.exec(`TRUNCATE "AuditLog", "Attendance", "User", "OrgUnit", "Organization" CASCADE`));

  // Fixtures come from the harness's own privileged client. An Organization with `admins` active ADMINs (and one unit).
  async function organization(admins = 1) {
    const { organization: org, unit } = await h.createOrganization(`Org ${id("o")}`, "Unit");
    const users = [];
    for (let n = 0; n < admins; n += 1) users.push(await h.createUser("ADMIN", null, { organizationId: org.id }));
    return { org, unit, admins: users };
  }
  const supers = (n) => Promise.all(Array.from({ length: n }, () => h.createUser("SUPER_ADMIN")));
  const setActive = (client, userId, isActive) => client.$executeRawUnsafe(`UPDATE "User" SET "isActive" = $2 WHERE "id" = $1`, userId, isActive);
  const activeAdmins = async (orgId) => (await h.sql(`SELECT count(*)::int AS n FROM "User" WHERE "organizationId" = $1 AND "role" = 'ADMIN' AND "isActive"`, orgId))[0].n;
  const activeSupers = async () => (await h.sql(`SELECT count(*)::int AS n FROM "User" WHERE "role" = 'SUPER_ADMIN' AND "isActive"`))[0].n;

  describe("an Organization keeps its last active ADMIN", () => {
    for (const [label, getClient] of [["the integrity role", () => integrity], ["the restricted application role", () => rt]]) {
      test(`${label}: deactivating the only active ADMIN is refused (23514), and the ADMIN stays active`, async () => {
        const { org, admins } = await organization(1);
        const error = await h.failure(setActive(getClient(), admins[0].id, false));
        assert.equal(error?.code, "23514");
        assert.match(error.message, KEEP_ADMIN);
        assert.equal(await activeAdmins(org.id), 1);
      });
    }

    test("changing the role of the only ADMIN is refused (23514): ADMIN -> EMPLOYEE with a unit", async () => {
      const { org, unit, admins } = await organization(1);
      const error = await h.failure(integrity.$executeRawUnsafe(`UPDATE "User" SET "role" = 'EMPLOYEE', "orgUnitId" = $2 WHERE "id" = $1`, admins[0].id, unit.id));
      assert.equal(error?.code, "23514");
      assert.match(error.message, KEEP_ADMIN);
      assert.equal((await h.sql(`SELECT "role" FROM "User" WHERE "id" = $1`, admins[0].id))[0].role, "ADMIN");
    });

    test("moving the only ADMIN to ANOTHER Organization is refused (23514): the Organization they leave keeps its administrator", async () => {
      const { org, admins } = await organization(1);
      const { org: target } = await organization(1);
      const error = await h.failure(integrity.$executeRawUnsafe(`UPDATE "User" SET "organizationId" = $2 WHERE "id" = $1`, admins[0].id, target.id));
      assert.equal(error?.code, "23514");
      assert.equal((await h.sql(`SELECT "organizationId" FROM "User" WHERE "id" = $1`, admins[0].id))[0].organizationId, org.id);
    });

    test("deleting the only ADMIN row is refused (23514)", async () => {
      const { org, admins } = await organization(1);
      const error = await h.failure(integrity.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = $1`, admins[0].id));
      assert.equal(error?.code, "23514");
      assert.equal(await activeAdmins(org.id), 1);
    });

    test("with two active ADMINs one can go - never both; an INACTIVE ADMIN's changes are never a problem", async () => {
      const { org, admins } = await organization(2);
      assert.equal(await h.failure(setActive(integrity, admins[0].id, false)), null);
      const refused = await h.failure(setActive(integrity, admins[1].id, false));
      assert.equal(refused?.code, "23514");
      assert.equal(await activeAdmins(org.id), 1);
      // the one that is already inactive: any change is free (it is not an active ADMIN, so nothing is removed)
      assert.equal(await h.failure(integrity.$executeRawUnsafe(`UPDATE "User" SET "name" = 'Renamed' , "isActive" = false WHERE "id" = $1`, admins[0].id)), null);
      assert.equal(await h.failure(setActive(integrity, admins[0].id, true)), null, "re-activating is free too");
      assert.equal(await activeAdmins(org.id), 2);
    });

    test("the rule is PER ORGANIZATION: another Organization's administrators do not count", async () => {
      const a = await organization(1);
      await organization(3);
      const error = await h.failure(setActive(integrity, a.admins[0].id, false));
      assert.equal(error?.code, "23514");
    });

    test("a transaction may pass through a forbidden state: replacing the ADMIN (create the new one, deactivate the old one) commits; deactivating both does not", async () => {
      const { org, admins } = await organization(1);
      const replaced = await h.failure(
        integrity.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, admins[0].id); // forbidden on its own ...
          await tx.$executeRawUnsafe(
            `INSERT INTO "User" ("id", "name", "email", "passwordHash", "role", "organizationId", "updatedAt") VALUES ($1, 'Replacement', $2, 'x', 'ADMIN', $3, now())`,
            id("u"),
            `${id("replacement")}@hr.test`,
            org.id,
          ); // ... but the Organization has an active ADMIN again at commit
        }),
      );
      assert.equal(replaced, null);
      assert.equal(await activeAdmins(org.id), 1);

      const both = await organization(2);
      const error = await h.failure(
        integrity.$transaction(async (tx) => {
          for (const admin of both.admins) await tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, admin.id);
        }),
      );
      assert.equal(error?.code ?? "23514", "23514");
      assert.match(error?.message ?? "", KEEP_ADMIN);
      assert.equal(await activeAdmins(both.org.id), 2, "nothing was committed");
    });

    test("an Organization that has NO administrator at all is not touched: other accounts change freely, and the first ADMIN can be added", async () => {
      const { organization: org, unit } = await h.createOrganization("No admin yet", "Unit");
      const employee = await h.createUser("EMPLOYEE", unit.id);
      assert.equal(await h.failure(setActive(integrity, employee.id, false)), null);
      assert.equal(await h.failure(integrity.$executeRawUnsafe(`UPDATE "User" SET "name" = 'Renamed' WHERE "id" = $1`, employee.id)), null);
      const admin = await h.createUser("ADMIN", null, { organizationId: org.id });
      assert.equal(await activeAdmins(org.id), 1);
      assert.equal((await h.failure(setActive(integrity, admin.id, false)))?.code, "23514", "from now on the Organization is protected");
    });

    test("a change that cannot remove an administrator takes no lock and no check: a rename, a password change, a token-version bump go straight through", async () => {
      const { admins } = await organization(1);
      for (const statement of [`UPDATE "User" SET "name" = 'Renamed' WHERE "id" = $1`, `UPDATE "User" SET "tokenVersion" = "tokenVersion" + 1 WHERE "id" = $1`, `UPDATE "User" SET "mustChangePassword" = true WHERE "id" = $1`]) {
        assert.equal(await h.failure(integrity.$executeRawUnsafe(statement, admins[0].id)), null, statement);
      }
    });
  });

  describe("the system keeps its last active SUPER_ADMIN", () => {
    test("deactivating, demoting or deleting the only SUPER_ADMIN is refused (23514), for the integrity role and the application role alike", async () => {
      const [only] = await supers(1);
      const { org } = await organization(1);
      for (const [label, statement, params] of [
        ["deactivate", `UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [only.id]],
        ["demote", `UPDATE "User" SET "role" = 'ADMIN', "organizationId" = $2 WHERE "id" = $1`, [only.id, org.id]],
        ["delete", `DELETE FROM "User" WHERE "id" = $1`, [only.id]],
      ]) {
        for (const client of label === "delete" ? [integrity] : [integrity, rt]) {
          const error = await h.failure(client.$executeRawUnsafe(statement, ...params));
          assert.equal(error?.code, "23514", label);
          assert.match(error.message, KEEP_SUPER);
        }
      }
      assert.equal(await activeSupers(), 1);
    });

    test("with two, one can go - never both - and a re-activation brings the second back", async () => {
      const [a, b] = await supers(2);
      assert.equal(await h.failure(setActive(integrity, a.id, false)), null);
      assert.equal((await h.failure(setActive(integrity, b.id, false)))?.code, "23514");
      assert.equal(await h.failure(setActive(integrity, a.id, true)), null);
      assert.equal(await activeSupers(), 2);
    });

    test("a SUPER_ADMIN can be replaced inside one transaction; a system with NO SUPER_ADMIN yet gets its first one freely", async () => {
      assert.equal(await activeSupers(), 0);
      const [first] = await supers(1);
      assert.equal(await activeSupers(), 1);
      const swapped = await h.failure(
        integrity.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, first.id);
          await tx.$executeRawUnsafe(`INSERT INTO "User" ("id", "name", "email", "passwordHash", "role", "updatedAt") VALUES ($1, 'Second', $2, 'x', 'SUPER_ADMIN', now())`, id("u"), `${id("second")}@hr.test`);
        }),
      );
      assert.equal(swapped, null);
      assert.equal(await activeSupers(), 1);
    });

    test("an ordinary ADMIN or EMPLOYEE leaving does not look at SUPER_ADMINs at all", async () => {
      await supers(1);
      const { admins } = await organization(2);
      assert.equal(await h.failure(setActive(integrity, admins[0].id, false)), null);
    });
  });

  describe("concurrency (separate connections, real transactions)", () => {
    test("DETERMINISTIC: two transactions removing the two ADMINs of one Organization: the second WAITS for the first and then fails", async (t) => {
      const { org, admins } = await organization(2);
      const result = await holdAndRace(
        { client: integrityA, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, admins[0].id) },
        [{ client: integrityB, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, admins[1].id) }],
      );
      t.diagnostic(`holder + challenger: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1, "the second transaction was blocked by the lock of the first (without the lock it would not wait)");
      assert.equal(result.holder.ok, true);
      assert.equal(result.challengers[0].ok, false);
      assert.equal(result.challengers[0].sqlstate, "23514");
      assert.match(result.challengers[0].message, KEEP_ADMIN);
      assert.equal(await activeAdmins(org.id), 1);
    });

    test("DETERMINISTIC: the same for the last two SUPER_ADMINs", async (t) => {
      const [a, b] = await supers(2);
      const result = await holdAndRace(
        { client: integrityA, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, a.id) },
        [{ client: integrityB, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, b.id) }],
      );
      t.diagnostic(`holder + challenger: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1);
      assert.equal(result.challengers[0].sqlstate, "23514");
      assert.match(result.challengers[0].message, KEEP_SUPER);
      assert.equal(await activeSupers(), 1);
    });

    test("DETERMINISTIC: removing an ADMIN while another transaction demotes the OTHER one: one of them fails", async (t) => {
      const { org, unit, admins } = await organization(2);
      const result = await holdAndRace(
        { client: integrityA, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, admins[0].id) },
        [{ client: integrityB, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "role" = 'EMPLOYEE', "orgUnitId" = $2 WHERE "id" = $1`, admins[1].id, unit.id) }],
      );
      t.diagnostic(`holder + challenger: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1);
      assert.equal(result.challengers[0].sqlstate, "23514");
      assert.equal(await activeAdmins(org.id), 1);
    });

    test("FREE-RUNNING: both commit at the same moment, repeatedly: at most one succeeds and the Organization is never left without an ADMIN", async () => {
      for (let round = 0; round < 6; round += 1) {
        const { org, admins } = await organization(2);
        const together = meeting(2);
        const remove = (client, adminId) =>
          attempt(client, async (tx) => {
            try {
              await tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, adminId);
            } finally {
              await together.arrive(); // both changes are made before either commit starts
            }
          });
        const results = await Promise.all([remove(integrityA, admins[0].id), remove(integrityB, admins[1].id)]);
        assert.equal(results.filter((r) => r.ok).length, 1, `round ${round}: exactly one commits (${summary(results)})`);
        assert.equal(results.find((r) => !r.ok).sqlstate, "23514");
        assert.equal(await activeAdmins(org.id), 1, `round ${round}`);
      }
    });

    test("FREE-RUNNING: the last two SUPER_ADMINs, repeatedly: never zero", async () => {
      for (let round = 0; round < 6; round += 1) {
        await h.exec(`TRUNCATE "User" CASCADE`);
        const [a, b] = await supers(2);
        const together = meeting(2);
        const remove = (client, userId) =>
          attempt(client, async (tx) => {
            try {
              await tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, userId);
            } finally {
              await together.arrive();
            }
          });
        const results = await Promise.all([remove(integrityA, a.id), remove(integrityB, b.id)]);
        assert.equal(results.filter((r) => r.ok).length, 1, `round ${round}: ${summary(results)}`);
        assert.equal(await activeSupers(), 1, `round ${round}`);
      }
    });

    test("a REPEATABLE READ transaction that removes an administrator is refused (0A000), as for the unit checks: the gate needs READ COMMITTED", async () => {
      const { org, admins } = await organization(2);
      const result = await attempt(integrity, (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, admins[0].id), { isolationLevel: "RepeatableRead" });
      assert.equal(result.ok, false);
      assert.equal(result.sqlstate, "0A000");
      assert.equal(await activeAdmins(org.id), 2);
    });
  });
});
