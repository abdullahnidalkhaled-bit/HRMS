// THE ORGANIZATION SETUP, as PostgreSQL enforces it (Phase 10). "Organization"."setupCompletedAt" is NULL while an Organization is being set up (created by a SUPER_ADMIN with its first
// ADMIN, no unit yet) and the moment the first unit exists once it is complete. The database says: an Organization in setup may have no unit; completing the setup needs an ACTIVE unit
// and is one-way; nobody works (MANAGER / EMPLOYEE) in an Organization that is still being set up; and once the setup is complete every OLD rule applies exactly as before - with the same
// messages and the same SQLSTATE - because the four functions behind them now protect "an Organization whose setup is complete". The column's DEFAULT is the moment of the insert, so a writer
// that does not know the column makes an OPERATIONAL Organization, which must have its unit at once (fail closed). Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { holdAndRace } = require("../support/concurrency");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;

// The messages of the rules (case-sensitive on purpose: "Organization" and "Active organization" tell the rules apart)
const REQUIRES_UNIT = /Organization \S+ must contain at least one organizational unit/;
const KEEPS_UNIT = /Organization \S+ must keep at least one organizational unit/;
const KEEPS_ACTIVE_UNIT = /Active organization \S+ must keep at least one active organizational unit/;
const REQUIRES_ACTIVE_UNIT = /Active organization \S+ must contain at least one active organizational unit/;
const SETUP_NEEDS_ACTIVE_UNIT = /Organization \S+ cannot complete its setup without an active organizational unit/;
const SETUP_IS_ONE_WAY = /The setup of organization \S+ is complete and cannot be changed or undone/;
const NOT_OPERATIONAL = /Organization \S+ has not completed its setup: it cannot have managers or employees yet/;
const KEEPS_ADMIN = /Organization \S+ must keep at least one active administrator/;

describe("organization setup and the integrity rules behind it (database)", () => {
  before(() => h.start({ app: false }));
  after(() => h.stop());
  beforeEach(() => h.exec(`TRUNCATE "AuditLog", "Attendance", "User", "OrgUnit", "Organization" CASCADE`));

  const insertOrganization = (client, orgId, { pending = false, completedAt = null, active = true } = {}) =>
    client.$executeRawUnsafe(
      `INSERT INTO "Organization" ("id", "name", "setupCompletedAt", "isActive", "updatedAt") VALUES ($1, $2, ${pending ? "NULL" : completedAt ? `'${completedAt}'::timestamp` : "now()"}, $3, now())`,
      orgId,
      `Org ${orgId}`,
      active,
    );
  // what a writer that does not know the column does: the DEFAULT decides
  const insertOrganizationWithoutTheColumn = (client, orgId) => client.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ($1, $2, now())`, orgId, `Org ${orgId}`);
  const insertUnit = (client, unitId, orgId, { active = true, parentId = null } = {}) =>
    client.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "parentId", "isActive", "updatedAt") VALUES ($1, $2, $3, $4, $5, now())`, unitId, `Unit ${unitId}`, orgId, parentId, active);
  const insertUser = (client, userId, orgId, role, { unitId = null, active = true } = {}) =>
    client.$executeRawUnsafe(
      `INSERT INTO "User" ("id", "name", "email", "passwordHash", "role", "organizationId", "orgUnitId", "isActive", "updatedAt") VALUES ($1, $2, $3, 'x', $4::"Role", $5, $6, $7, now())`,
      userId,
      `User ${userId}`,
      `${userId}@onboarding.test`,
      role,
      orgId,
      unitId,
      active,
    );
  const complete = (client, orgId, at = "now()") => client.$executeRawUnsafe(`UPDATE "Organization" SET "setupCompletedAt" = ${at} WHERE "id" = $1`, orgId);

  // The checks run at once (the statement that breaks a rule is the one that fails: SQLSTATE 23514) or at commit (deferred, as in production).
  const immediate = (work) =>
    h.failure(
      h.ctx.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
        await work(tx);
      }),
    );
  const atCommit = (work) => h.failure(h.ctx.prisma.$transaction(work));
  const refused = (error, pattern, label = "") => {
    assert.ok(error, `refused ${label}`);
    assert.equal(error.code, "23514", `${label}: ${error.message}`);
    assert.match(error.message, pattern, label);
  };

  const state = async (orgId) => (await h.sql(`SELECT "isActive", "setupCompletedAt", "createdAt" FROM "Organization" WHERE "id" = $1`, orgId))[0];
  const exists = async (orgId) => Boolean(await state(orgId));
  const unitCount = async (orgId) => (await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "organizationId" = $1`, orgId))[0].n;

  // An OPERATIONAL Organization (complete) with a unit and an ADMIN, made the way the fixtures do.
  async function operational({ admins = 1 } = {}) {
    const { organization, unit } = await h.createOrganization(`Org ${id("o")}`, "HQ");
    const adminIds = [];
    for (let n = 0; n < admins; n += 1) adminIds.push((await h.createUser("ADMIN", null, { organizationId: organization.id })).id);
    return { orgId: organization.id, unitId: unit.id, adminIds };
  }

  describe("an Organization BEING SET UP", () => {
    test("it can exist with NO unit: one INSERT with setupCompletedAt NULL commits, and nothing is required of it", async () => {
      const orgId = id("pending");
      assert.equal(await h.failure(insertOrganization(h.ctx.prisma, orgId, { pending: true })), null);
      assert.equal((await state(orgId)).setupCompletedAt, null);
      assert.equal(await unitCount(orgId), 0);
    });

    test("... also when every check runs at once (SET CONSTRAINTS ALL IMMEDIATE) and at the commit of a transaction that does more", async () => {
      const a = id("pending");
      assert.equal(await immediate((tx) => insertOrganization(tx, a, { pending: true })), null);
      const b = id("pending");
      assert.equal(
        await atCommit(async (tx) => {
          await insertOrganization(tx, b, { pending: true });
          await insertUser(tx, id("admin"), b, "ADMIN");
        }),
        null,
      );
      assert.deepEqual([await exists(a), await exists(b)], [true, true]);
    });

    test("the DEFAULT of the column is the moment of the insert: a writer that does not mention it makes an OPERATIONAL organization, which needs its unit (fail closed)", async () => {
      const orgId = id("default");
      const error = await h.failure(insertOrganizationWithoutTheColumn(h.ctx.prisma, orgId));
      assert.ok(error, "an Organization without a unit and without a setup state must be refused");
      assert.match(error.message, REQUIRES_UNIT);
      assert.equal(await exists(orgId), false, "nothing is left behind");

      // with its unit it is accepted, and it is complete from the start
      const ok = id("default-ok");
      assert.equal(
        await atCommit(async (tx) => {
          await insertOrganizationWithoutTheColumn(tx, ok);
          await insertUnit(tx, id("u"), ok);
        }),
        null,
      );
      assert.notEqual((await state(ok)).setupCompletedAt, null);
    });

    test("the fail-closed refusal is the rule 'an Organization must contain a unit' with its SQLSTATE 23514 when the checks run at once", async () => {
      refused(await immediate((tx) => insertOrganizationWithoutTheColumn(tx, id("default"))), REQUIRES_UNIT);
    });

    test("it can be deactivated and re-activated while it has no unit at all", async () => {
      const orgId = id("pending");
      await insertOrganization(h.ctx.prisma, orgId, { pending: true });
      assert.equal(await h.failure(h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, orgId)), null);
      assert.equal((await state(orgId)).isActive, false);
      assert.equal(await h.failure(h.exec(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, orgId)), null);
      assert.equal((await state(orgId)).isActive, true);
      assert.equal(await immediate((tx) => tx.$executeRawUnsafe(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, orgId)), null);
    });

    test("it can have an ADMIN - that is how it is born - but never a MANAGER or an EMPLOYEE (User_member_requires_operational_organization, 23514)", async () => {
      const orgId = id("pending");
      await insertOrganization(h.ctx.prisma, orgId, { pending: true });
      assert.equal(await h.failure(insertUser(h.ctx.prisma, id("admin"), orgId, "ADMIN")), null);
      // inactive and unit-less, so that only the setup rule can refuse it
      for (const role of ["MANAGER", "EMPLOYEE"]) {
        refused(await h.failure(insertUser(h.ctx.prisma, id(role.toLowerCase()), orgId, role, { active: false })), NOT_OPERATIONAL, role);
      }
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "User" WHERE "organizationId" = $1`, orgId))[0].n, 1);
    });

    test("an account cannot be turned into a member of it, nor moved into it: role and organization changes are refused too", async () => {
      const pending = id("pending");
      await insertOrganization(h.ctx.prisma, pending, { pending: true });
      const adminId = id("admin");
      await insertUser(h.ctx.prisma, adminId, pending, "ADMIN");
      refused(await h.failure(h.exec(`UPDATE "User" SET "role" = 'EMPLOYEE', "isActive" = false WHERE "id" = $1`, adminId)), NOT_OPERATIONAL, "ADMIN -> EMPLOYEE");

      const { orgId, unitId } = await operational();
      const employeeId = id("employee");
      await insertUser(h.ctx.prisma, employeeId, orgId, "EMPLOYEE", { unitId });
      refused(
        await h.failure(h.exec(`UPDATE "User" SET "organizationId" = $2, "orgUnitId" = NULL, "isActive" = false WHERE "id" = $1`, employeeId, pending)),
        NOT_OPERATIONAL,
        "moved into the Organization being set up",
      );
      assert.equal((await h.sql(`SELECT "organizationId" AS o FROM "User" WHERE "id" = $1`, employeeId))[0].o, orgId, "the refused statements changed nothing");
    });
  });

  describe("COMPLETING the setup needs an ACTIVE unit, and is one-way", () => {
    async function pendingOrganization() {
      const orgId = id("pending");
      await insertOrganization(h.ctx.prisma, orgId, { pending: true });
      return orgId;
    }

    test("without any unit: refused (23514, Organization_setup_requires_active_unit); the Organization stays in setup", async () => {
      const orgId = await pendingOrganization();
      refused(await immediate((tx) => complete(tx, orgId)), SETUP_NEEDS_ACTIVE_UNIT, "at once");
      const atTheEnd = await atCommit((tx) => complete(tx, orgId));
      assert.ok(atTheEnd, "refused at commit as well");
      assert.match(atTheEnd.message, SETUP_NEEDS_ACTIVE_UNIT);
      assert.equal((await state(orgId)).setupCompletedAt, null);
    });

    test("with only an INACTIVE unit: refused as well", async () => {
      const orgId = await pendingOrganization();
      await insertUnit(h.ctx.prisma, id("u"), orgId, { active: false });
      refused(await immediate((tx) => complete(tx, orgId)), SETUP_NEEDS_ACTIVE_UNIT);
      assert.equal((await state(orgId)).setupCompletedAt, null);
    });

    test("the first unit and the completion in ONE transaction: accepted - what the first-unit request does", async () => {
      const orgId = await pendingOrganization();
      const error = await atCommit(async (tx) => {
        await insertUnit(tx, id("first"), orgId);
        await complete(tx, orgId);
      });
      assert.equal(error, null);
      assert.notEqual((await state(orgId)).setupCompletedAt, null);
      assert.equal(await unitCount(orgId), 1);
    });

    test("the unit may also exist before the completion (created by an earlier transaction)", async () => {
      const orgId = await pendingOrganization();
      await insertUnit(h.ctx.prisma, id("early"), orgId);
      assert.equal(await immediate((tx) => complete(tx, orgId)), null);
      assert.notEqual((await state(orgId)).setupCompletedAt, null);
    });

    test("the completion is stored exactly as given, and the Organization can then have managers and employees", async () => {
      const orgId = await pendingOrganization();
      const unitId = id("u");
      await insertUnit(h.ctx.prisma, unitId, orgId);
      await complete(h.ctx.prisma, orgId, `'2027-01-02 03:04:05.678'::timestamp`);
      assert.equal((await state(orgId)).setupCompletedAt.toISOString(), "2027-01-02T03:04:05.678Z");
      assert.equal(await h.failure(insertUser(h.ctx.prisma, id("employee"), orgId, "EMPLOYEE", { unitId })), null);
      assert.equal(await h.failure(insertUser(h.ctx.prisma, id("manager"), orgId, "MANAGER", { unitId })), null);
    });

    test("a completed setup NEVER changes or reverts (Organization_setup_is_one_way, 23514): not cleared, not re-dated - for the owner as for anybody", async () => {
      const { orgId } = await operational();
      const original = (await state(orgId)).setupCompletedAt.getTime();
      refused(await h.failure(h.exec(`UPDATE "Organization" SET "setupCompletedAt" = NULL WHERE "id" = $1`, orgId)), SETUP_IS_ONE_WAY, "cleared");
      refused(await h.failure(h.exec(`UPDATE "Organization" SET "setupCompletedAt" = "setupCompletedAt" + interval '1 day' WHERE "id" = $1`, orgId)), SETUP_IS_ONE_WAY, "later");
      refused(await h.failure(h.exec(`UPDATE "Organization" SET "setupCompletedAt" = "setupCompletedAt" - interval '1 day' WHERE "id" = $1`, orgId)), SETUP_IS_ONE_WAY, "earlier");
      assert.equal((await state(orgId)).setupCompletedAt.getTime(), original);
    });

    test("writing the SAME value again changes nothing and is accepted; other columns are unaffected", async () => {
      const { orgId } = await operational();
      assert.equal(await h.failure(h.exec(`UPDATE "Organization" SET "setupCompletedAt" = "setupCompletedAt" WHERE "id" = $1`, orgId)), null);
      assert.equal(await h.failure(h.exec(`UPDATE "Organization" SET "name" = 'Renamed' WHERE "id" = $1`, orgId)), null);
    });

    test("the backfill rule: an Organization whose setupCompletedAt equals its createdAt is operational, and every rule applies to it", async () => {
      const orgId = await pendingOrganization();
      const unitId = id("u");
      await insertUnit(h.ctx.prisma, unitId, orgId);
      assert.equal(await h.failure(h.exec(`UPDATE "Organization" SET "setupCompletedAt" = "createdAt" WHERE "id" = $1`, orgId)), null);
      const s = await state(orgId);
      assert.equal(s.setupCompletedAt.getTime(), s.createdAt.getTime());
      refused(await immediate((tx) => tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unitId)), KEEPS_ACTIVE_UNIT, "its last active unit");
    });
  });

  describe("after the completion the ORIGINAL rules apply, unchanged (same messages, same SQLSTATE 23514)", () => {
    test("an Organization cannot lose its LAST unit (OrgUnit_organization_keeps_unit)", async () => {
      const { unitId } = await operational();
      refused(await immediate((tx) => tx.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitId)), KEEPS_UNIT);
      const atTheEnd = await atCommit((tx) => tx.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, unitId));
      assert.match(atTheEnd?.message ?? "", KEEPS_UNIT);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "id" = $1`, unitId))[0].n, 1, "rolled back");
    });

    test("an active Organization keeps at least one ACTIVE unit (OrgUnit_organization_keeps_unit_active), also with an inactive one around", async () => {
      const { orgId, unitId } = await operational();
      await insertUnit(h.ctx.prisma, id("inactive"), orgId, { active: false });
      refused(await immediate((tx) => tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unitId)), KEEPS_ACTIVE_UNIT);
      // with a second ACTIVE unit the first one can go
      await insertUnit(h.ctx.prisma, id("second"), orgId);
      assert.equal(await immediate((tx) => tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unitId)), null);
    });

    test("an Organization cannot be created without a unit, and with it can (Organization_requires_unit) - the rule is not weakened for operational Organizations", async () => {
      refused(await immediate((tx) => insertOrganization(tx, id("o"))), REQUIRES_UNIT);
      const orgId = id("o");
      assert.equal(
        await atCommit(async (tx) => {
          await insertOrganization(tx, orgId);
          await insertUnit(tx, id("u"), orgId);
        }),
        null,
      );
    });

    test("an INACTIVE Organization may have no active unit, but cannot be re-activated without one (Organization_requires_unit_active)", async () => {
      const { orgId, unitId } = await operational();
      assert.equal(await h.failure(h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, orgId)), null);
      assert.equal(await h.failure(h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unitId)), null, "an inactive Organization may lose its last active unit");
      refused(await immediate((tx) => tx.$executeRawUnsafe(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, orgId)), REQUIRES_ACTIVE_UNIT);
      assert.equal((await state(orgId)).isActive, false);
      // with an active unit again it can
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = true WHERE "id" = $1`, unitId);
      assert.equal(await immediate((tx) => tx.$executeRawUnsafe(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, orgId)), null);
    });

    test("the contrast: the SAME re-activation of an Organization that is still being set up needs no unit", async () => {
      const orgId = id("pending");
      await insertOrganization(h.ctx.prisma, orgId, { pending: true });
      await h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, orgId);
      assert.equal(await immediate((tx) => tx.$executeRawUnsafe(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, orgId)), null);
    });

    test("an Organization keeps its last active ADMIN (User_organization_keeps_admin); with a second one the first can be deactivated", async () => {
      const { adminIds } = await operational({ admins: 2 });
      assert.equal(await immediate((tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, adminIds[0])), null);
      refused(await immediate((tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, adminIds[1])), KEEPS_ADMIN);
    });

    test("a completed Organization's rules also hold at commit, in the deferred way production uses them", async () => {
      const { unitId } = await operational();
      const error = await atCommit((tx) => tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unitId));
      assert.match(error?.message ?? "", KEEPS_ACTIVE_UNIT);
      assert.equal((await h.sql(`SELECT "isActive" AS a FROM "OrgUnit" WHERE "id" = $1`, unitId))[0].a, true, "rolled back");
    });
  });

  describe("two transactions completing the SAME Organization at once", () => {
    let holder;
    let challenger;
    before(() => {
      holder = h.migrationClient("setup-holder");
      challenger = h.migrationClient("setup-challenger");
    });

    async function pendingWithAdmin() {
      const orgId = id("pending");
      await insertOrganization(h.ctx.prisma, orgId, { pending: true });
      await insertUser(h.ctx.prisma, id("admin"), orgId, "ADMIN");
      return orgId;
    }

    test("both write the completion without a guard: exactly ONE completion, the other transaction aborts on the one-way rule (23514) and leaves nothing", async () => {
      const orgId = await pendingWithAdmin();
      const [firstUnit, secondUnit] = [id("first"), id("second")];
      const result = await holdAndRace(
        { client: holder, work: async (tx) => { await insertUnit(tx, firstUnit, orgId); await complete(tx, orgId, `'2027-05-05 05:05:05'::timestamp`); } },
        [{ client: challenger, work: async (tx) => { await insertUnit(tx, secondUnit, orgId); await complete(tx, orgId, `'2027-06-06 06:06:06'::timestamp`); } }],
      );
      assert.equal(result.holder.ok, true, JSON.stringify(result.holder));
      assert.equal(result.blocked, 1, "the second transaction really waited for the first");
      assert.equal(result.challengers[0].ok, false, "the second completion is refused");
      assert.equal(result.challengers[0].sqlstate, "23514", result.challengers[0].message);
      assert.match(result.challengers[0].message, SETUP_IS_ONE_WAY);
      assert.equal((await state(orgId)).setupCompletedAt.toISOString(), "2027-05-05T05:05:05.000Z", "the FIRST completion stands");
      assert.equal(await unitCount(orgId), 1, "the loser's unit was rolled back with it");
    });

    test("both use the guarded switch the service uses (WHERE setupCompletedAt IS NULL): one changes the row, the other changes nothing - and both keep their unit", async () => {
      const orgId = await pendingWithAdmin();
      let held;
      let waited;
      const result = await holdAndRace(
        {
          client: holder,
          work: async (tx) => {
            await insertUnit(tx, id("first"), orgId);
            held = await tx.$executeRawUnsafe(`UPDATE "Organization" SET "setupCompletedAt" = '2027-05-05 05:05:05'::timestamp WHERE "id" = $1 AND "setupCompletedAt" IS NULL`, orgId);
          },
        },
        [
          {
            client: challenger,
            work: async (tx) => {
              await insertUnit(tx, id("second"), orgId);
              waited = await tx.$executeRawUnsafe(`UPDATE "Organization" SET "setupCompletedAt" = '2027-06-06 06:06:06'::timestamp WHERE "id" = $1 AND "setupCompletedAt" IS NULL`, orgId);
            },
          },
        ],
      );
      assert.equal(result.holder.ok, true);
      assert.equal(result.challengers[0].ok, true, JSON.stringify(result.challengers[0]));
      assert.deepEqual([held, waited], [1, 0], "exactly one statement switched the state");
      assert.equal((await state(orgId)).setupCompletedAt.toISOString(), "2027-05-05T05:05:05.000Z");
      assert.equal(await unitCount(orgId), 2);
    });

    test("completion racing the DEACTIVATION of the only unit that would complete it: the check of the completed Organization waits for the completion, sees it, and refuses the deactivation", async () => {
      const orgId = await pendingWithAdmin();
      const unitId = id("only");
      await insertUnit(h.ctx.prisma, unitId, orgId);
      // the holder completes (its check passes: the unit is active) and holds the gate lock of the unit / Organization checks; the challenger deactivates that unit
      const result = await holdAndRace(
        { client: holder, work: (tx) => complete(tx, orgId) },
        [{ client: challenger, work: (tx) => tx.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unitId) }],
      );
      assert.equal(result.holder.ok, true, JSON.stringify(result.holder));
      assert.equal(result.blocked, 1, "the deactivation's check really waited for the completion");
      assert.equal(result.challengers[0].ok, false, JSON.stringify(result.challengers[0]));
      assert.equal(result.challengers[0].sqlstate, "23514", result.challengers[0].message);
      assert.match(result.challengers[0].message, KEEPS_ACTIVE_UNIT);
      assert.notEqual((await state(orgId)).setupCompletedAt, null, "the Organization is complete");
      assert.equal((await h.sql(`SELECT "isActive" AS a FROM "OrgUnit" WHERE "id" = $1`, unitId))[0].a, true, "and its unit is still active");
    });
  });
});
