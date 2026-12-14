// SUBSCRIPTIONS AND OPTIONAL MODULES, as PostgreSQL enforces them. Three SEPARATE facts decide whether an Organization can use an optional module: its PLAN includes it (or an explicit
// EXCEPTION entitles it) - while its subscription is ACTIVE and has a plan, the organization and the module are active - and a SUPER_ADMIN has ACTIVATED it (only an ENTITLED organization can be
// given the activation: trigger OrganizationModule_activation_requires_entitlement). "Available" has ONE definition, the SQL function organization_module_effective (= organization_module_entitled
// AND activated), and the database repeats it for a NEW attendance session
// (trigger Attendance_new_session_module_enabled) for every writer - the owner included - while the history before the cutover of the snapshots is never judged. An exception is a record that is
// never deleted and is revoked once (trigger OrganizationModuleException_guard); at most one is active per Organization and module (partial unique index). The restricted application role
// reads the catalog, changes catalog rows / plans / a plan assignment / an activation / a revocation through exactly the columns it is granted, inserts plans, and deletes nothing. The entitlement
// rules themselves (suspension, inactive module / organization / plan, the new columns and triggers) are in subscription-integrity.integration.test.js. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
let seq = 0;
const code = (prefix) => `${prefix}_${++seq}`;
const T = "2027-03-10 09:00:00"; // a fixed instant after the cutover of the snapshots: a NEW session

const MODULE_NOT_AVAILABLE = /The attendance module is not available to organization/;
const EXCEPTION_NEVER_DELETED = /A module exception is a record and cannot be deleted/;
const EXCEPTION_REVOKE_ONCE = /A module exception can only be revoked, once; nothing else about it changes/;

describe("subscription plans, modules and exceptions (database)", () => {
  let rt; // the restricted application role
  let withModule; // a plan that includes ATTENDANCE
  let withoutModule; // a plan that includes nothing optional
  let attendanceId;

  before(async () => {
    await h.start({ app: false });
    rt = h.runtimeClient("module-rt");
    attendanceId = (await h.sql(`SELECT "id" FROM "Module" WHERE "code" = 'ATTENDANCE'`))[0].id;
    withModule = await makePlan(h.ctx.prisma, [attendanceId]);
    withoutModule = await makePlan(h.ctx.prisma, []);
  });
  after(() => h.stop());
  // truncating the Organizations cascades to every subscription / activation / exception row; the catalog (Module, SubscriptionPlan, PlanModule) stays
  beforeEach(() => h.truncateTables(`"AuditLog", "Attendance", "User", "OrgUnit", "Organization"`));

  async function makePlan(client, moduleIds) {
    const planId = id("plan");
    await client.$executeRawUnsafe(`INSERT INTO "SubscriptionPlan" ("id", "code", "name", "updatedAt") VALUES ($1, $2, $3, now())`, planId, code("PLAN"), `Plan ${planId}`);
    for (const moduleId of moduleIds) await client.$executeRawUnsafe(`INSERT INTO "PlanModule" ("planId", "moduleId", "updatedAt") VALUES ($1, $2, now())`, planId, moduleId);
    return planId;
  }
  const subscribe = (client, orgId, planId) =>
    client.$executeRawUnsafe(`INSERT INTO "OrganizationSubscription" ("id", "organizationId", "planId", "updatedAt") VALUES ($1, $2, $3, now())`, id("sub"), orgId, planId);
  const changePlan = (client, orgId, planId) => client.$executeRawUnsafe(`UPDATE "OrganizationSubscription" SET "planId" = $2, "updatedAt" = now() WHERE "organizationId" = $1`, orgId, planId);
  // An activation row. An ACTIVATED one carries its time (CHECK OrganizationModule_activated_has_time) and needs the organization to be ENTITLED at that moment (trigger): arrange the
  // entitlement (a plan with the module, or an exception) BEFORE activating. A row that is switched OFF is always accepted.
  const activation = (client, orgId, isEnabled, moduleId = attendanceId) =>
    client.$executeRawUnsafe(
      `INSERT INTO "OrganizationModule" ("id", "organizationId", "moduleId", "isEnabled", "activatedAt", "updatedAt") VALUES ($1, $2, $3, $4::boolean, CASE WHEN $4::boolean THEN now() END, now())`,
      id("om"),
      orgId,
      moduleId,
      isEnabled,
    );
  const setActivation = (client, orgId, isEnabled, moduleId = attendanceId) =>
    client.$executeRawUnsafe(
      `UPDATE "OrganizationModule" SET "isEnabled" = $3::boolean, "activatedAt" = CASE WHEN $3::boolean THEN now() ELSE "activatedAt" END, "updatedAt" = now() WHERE "organizationId" = $1 AND "moduleId" = $2`,
      orgId,
      moduleId,
      isEnabled,
    );
  // The state "activated, but NOT (or no longer) entitled": the module is activated while the organization is entitled (a plan with the module), then the entitlement goes away - the way it
  // happens in real life (a plan change, a revoked exception, a suspension). Activating without entitlement is refused by the database.
  async function activatedThenLostEntitlement(orgId, finalPlan) {
    await subscribe(h.ctx.prisma, orgId, withModule);
    await activation(h.ctx.prisma, orgId, true);
    if (finalPlan === undefined) await h.exec(`DELETE FROM "OrganizationSubscription" WHERE "organizationId" = $1`, orgId);
    else await changePlan(h.ctx.prisma, orgId, finalPlan);
  }
  async function grant(client, orgId, { moduleId = attendanceId, reason = "Pilot customer: attendance for 2027", grantedById = null } = {}) {
    const exceptionId = id("ex");
    await client.$executeRawUnsafe(`INSERT INTO "OrganizationModuleException" ("id", "organizationId", "moduleId", "reason", "grantedById") VALUES ($1, $2, $3, $4, $5)`, exceptionId, orgId, moduleId, reason, grantedById);
    return exceptionId;
  }
  const revoke = (client, exceptionId, reason = "The pilot ended") =>
    client.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "revokedAt" = now(), "revokeReason" = $2 WHERE "id" = $1`, exceptionId, reason);
  const effective = async (orgId, moduleCode = "ATTENDANCE") => (await h.sql(`SELECT "organization_module_effective"($1, $2) AS "e"`, orgId, moduleCode))[0].e;
  const count = async (table, where = "true") => (await h.sql(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`))[0].n;

  // An Organization with a unit and NO plan, NO activation, NO exception (what POST /api/organizations plus its first unit gives), and an EMPLOYEE.
  async function bare() {
    const { organization, unit } = await h.createOrganization(`Org ${id("o")}`, "HQ", { modules: false });
    const employee = await h.createUser("EMPLOYEE", unit.id, { organizationId: organization.id });
    return { orgId: organization.id, unitId: unit.id, employee };
  }

  describe("organization_module_effective: ACTIVATED and (in the plan or excepted) - the truth table", () => {
    // [label, plan, activation, exception, available]
    //   plan:       "with" | "without" | "none" (a subscription row with planId NULL) | undefined (no subscription row at all)
    //   activation: true | false | undefined (no row). TRUE means: activated while the organization was entitled (a plan with the module), THEN the plan is the one listed (the database refuses
    //               to activate a module for an organization that is not entitled)
    //   exception:  "active" | "revoked" | undefined (granted after the rest: an exception is a record, it can exist with or without a subscription - it only counts with one)
    const CASES = [
      ["nothing at all", undefined, undefined, undefined, false],
      ["a plan without the module, not activated", "without", undefined, undefined, false],
      ["a plan WITH the module, but not activated (no row): assigning a plan activates nothing", "with", undefined, undefined, false],
      ["a plan WITH the module, activation row disabled", "with", false, undefined, false],
      ["a plan WITH the module and ACTIVATED", "with", true, undefined, true],
      ["activated while entitled, then the plan does not include the module", "without", true, undefined, false],
      ["activated while entitled, then the subscription has no plan (planId NULL)", "none", true, undefined, false],
      ["activated while entitled, then no subscription row at all", undefined, true, undefined, false],
      ["activated + an ACTIVE exception, but NO subscription: an exception grants nothing without one (fails closed)", undefined, true, "active", false],
      ["activated + an ACTIVE exception, subscription without a plan: nothing (fails closed)", "none", true, "active", false],
      ["activated + an ACTIVE exception, plan without the module", "without", true, "active", true],
      ["an ACTIVE exception but NOT activated, no subscription", undefined, undefined, "active", false],
      ["an ACTIVE exception, plan without the module, activation row disabled: an exception entitles, it activates nothing", "without", false, "active", false],
      ["activated while entitled, then only a REVOKED exception", "without", true, "revoked", false],
      ["activated, plan with the module and an active exception", "with", true, "active", true],
      ["activated, plan with the module and a revoked exception (the plan alone suffices)", "with", true, "revoked", true],
    ];
    const finalPlan = { with: () => withModule, without: () => withoutModule, none: () => null, undefined: () => undefined };
    for (const [label, plan, enabled, exception, expected] of CASES) {
      test(`${expected ? "AVAILABLE" : "unavailable"}: ${label}`, async () => {
        const { orgId } = await bare();
        if (enabled === true) {
          await activatedThenLostEntitlement(orgId, finalPlan[String(plan)]());
        } else {
          if (plan !== undefined) await subscribe(h.ctx.prisma, orgId, finalPlan[plan]());
          if (enabled === false) await activation(h.ctx.prisma, orgId, false);
        }
        if (exception) {
          const exceptionId = await grant(h.ctx.prisma, orgId);
          if (exception === "revoked") await revoke(h.ctx.prisma, exceptionId);
        }
        assert.equal(await effective(orgId), expected);
      });
    }

    test("another Organization's facts never leak: A is fully entitled and activated, B has nothing", async () => {
      const a = await bare();
      const b = await bare();
      await subscribe(h.ctx.prisma, a.orgId, withModule);
      await activation(h.ctx.prisma, a.orgId, true);
      assert.equal(await effective(a.orgId), true);
      assert.equal(await effective(b.orgId), false);
    });

    test("an unknown module code, an unknown Organization and NULL are simply unavailable (no error)", async () => {
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, withModule);
      await activation(h.ctx.prisma, orgId, true);
      assert.equal(await effective(orgId, "NO_SUCH_MODULE"), false);
      assert.equal(await effective(id("nobody")), false);
      assert.equal((await h.sql(`SELECT "organization_module_effective"(NULL, 'ATTENDANCE') AS e`))[0].e, false);
    });

    test("a plan that DROPS the module makes it unavailable AT ONCE and keeps the activation; the old plan again restores it with no new activation", async () => {
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, withModule);
      await activation(h.ctx.prisma, orgId, true);
      assert.equal(await effective(orgId), true);
      await changePlan(h.ctx.prisma, orgId, withoutModule);
      assert.equal(await effective(orgId), false, "unavailable immediately");
      assert.equal((await h.sql(`SELECT "isEnabled" AS e FROM "OrganizationModule" WHERE "organizationId" = $1`, orgId))[0].e, true, "the activation is retained");
      await changePlan(h.ctx.prisma, orgId, withModule);
      assert.equal(await effective(orgId), true, "available again, with nobody activating anything");
      assert.equal(await count("OrganizationModule", `"organizationId" = '${orgId}'`), 1);
    });

    test("it is the same function for every role that reads it: the restricted application role sees the same answers", async () => {
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, withModule);
      await activation(h.ctx.prisma, orgId, true);
      assert.equal((await rt.$queryRawUnsafe(`SELECT "organization_module_effective"($1, 'ATTENDANCE') AS e`, orgId))[0].e, true);
      await setActivation(h.ctx.prisma, orgId, false);
      assert.equal((await rt.$queryRawUnsafe(`SELECT "organization_module_effective"($1, 'ATTENDANCE') AS e`, orgId))[0].e, false);
    });
  });

  describe("the catalog: codes and uniqueness", () => {
    test("Module and SubscriptionPlan codes are UPPER_CASE words (Module_code_format_check, SubscriptionPlan_code_format_check) and unique", async () => {
      const lowerModule = await h.failure(h.exec(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, 'reports', 'Reports', now())`, id("m")));
      assert.equal(lowerModule?.code, "23514");
      assert.equal(lowerModule.constraint, "Module_code_format_check");
      const lowerPlan = await h.failure(h.exec(`INSERT INTO "SubscriptionPlan" ("id", "code", "name", "updatedAt") VALUES ($1, 'basic plan', 'Basic', now())`, id("p")));
      assert.equal(lowerPlan?.code, "23514");
      assert.equal(lowerPlan.constraint, "SubscriptionPlan_code_format_check");
      const duplicate = await h.failure(h.exec(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, 'ATTENDANCE', 'Again', now())`, id("m")));
      assert.equal(duplicate?.code, "23505");
      assert.equal(duplicate.key, "code"); // PostgreSQL quotes only the identifiers that need it ("organizationId" does, code does not)
    });

    test("an Organization has at most ONE subscription row, and one activation row per module", async () => {
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, withModule);
      const second = await h.failure(subscribe(h.ctx.prisma, orgId, withoutModule));
      assert.equal(second?.code, "23505");
      assert.equal(second.key, '"organizationId"');
      await activation(h.ctx.prisma, orgId, true);
      const again = await h.failure(activation(h.ctx.prisma, orgId, false));
      assert.equal(again?.code, "23505");
      assert.equal(again.key, '"organizationId", "moduleId"');
    });

    test("a plan lists a module at most once (the primary key of PlanModule), and everything points at real rows", async () => {
      const dup = await h.failure(h.exec(`INSERT INTO "PlanModule" ("planId", "moduleId", "updatedAt") VALUES ($1, $2, now())`, withModule, attendanceId));
      assert.equal(dup?.code, "23505");
      const orphan = await h.failure(h.exec(`INSERT INTO "PlanModule" ("planId", "moduleId", "updatedAt") VALUES ($1, $2, now())`, id("nope"), attendanceId));
      assert.equal(orphan?.code, "23503");
      const { orgId } = await bare();
      // an unknown plan is refused: by the trigger that only lets an ACTIVE plan be assigned (23514: a plan that does not exist is not active) or by the foreign key (23503), whichever PostgreSQL meets first
      const unknownPlan = await h.failure(subscribe(h.ctx.prisma, orgId, id("nope")));
      assert.ok(["23503", "23514"].includes(unknownPlan?.code), `refused, got ${unknownPlan?.code}`);
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${orgId}'`), 0);
    });
  });

  describe("exceptions: one active per Organization and module, never deleted, revoked once", () => {
    test("a SECOND active exception for the same Organization and module is refused (OrganizationModuleException_one_active, 23505); after the revocation a new one is fine", async () => {
      const { orgId } = await bare();
      const first = await grant(h.ctx.prisma, orgId);
      const second = await h.failure(grant(h.ctx.prisma, orgId, { reason: "Granted twice" }));
      assert.equal(second?.code, "23505");
      assert.equal(second.key, '"organizationId", "moduleId"');
      assert.equal(await count("OrganizationModuleException", `"organizationId" = '${orgId}'`), 1);
      await revoke(h.ctx.prisma, first);
      assert.equal(await h.failure(grant(h.ctx.prisma, orgId, { reason: "A second, later grant" })), null);
      assert.equal(await count("OrganizationModuleException", `"organizationId" = '${orgId}'`), 2, "the history keeps both rows");
    });

    test("another module, and another Organization, are independent of it", async () => {
      const reports = id("module");
      await h.exec(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, $2, 'Reports', now())`, reports, code("REPORTS"));
      const a = await bare();
      const b = await bare();
      await grant(h.ctx.prisma, a.orgId);
      assert.equal(await h.failure(grant(h.ctx.prisma, a.orgId, { moduleId: reports })), null, "another module of the same Organization");
      assert.equal(await h.failure(grant(h.ctx.prisma, b.orgId)), null, "the same module of another Organization");
    });

    test("an exception is NEVER deleted - active or revoked - not even by the owner role (23514)", async () => {
      const { orgId } = await bare();
      const active = await grant(h.ctx.prisma, orgId);
      for (const exceptionId of [active]) {
        const error = await h.failure(h.exec(`DELETE FROM "OrganizationModuleException" WHERE "id" = $1`, exceptionId));
        assert.equal(error?.code, "23514");
        assert.match(error.message, EXCEPTION_NEVER_DELETED);
      }
      await revoke(h.ctx.prisma, active);
      const revoked = await h.failure(h.exec(`DELETE FROM "OrganizationModuleException" WHERE "id" = $1`, active));
      assert.match(revoked?.message ?? "", EXCEPTION_NEVER_DELETED);
      assert.equal(await count("OrganizationModuleException", `"id" = '${active}'`), 1);
    });

    test("it is revoked ONCE: the revocation is stored with its reason; a second revocation, a changed reason and an un-revoke are all refused", async () => {
      const { orgId } = await bare();
      const exceptionId = await grant(h.ctx.prisma, orgId);
      assert.equal(await h.failure(revoke(h.ctx.prisma, exceptionId, "The pilot ended")), null);
      const [row] = await h.sql(`SELECT "revokedAt", "revokeReason" FROM "OrganizationModuleException" WHERE "id" = $1`, exceptionId);
      assert.ok(row.revokedAt);
      assert.equal(row.revokeReason, "The pilot ended");
      for (const set of [`"revokeReason" = 'Edited afterwards'`, `"revokedAt" = now() + interval '1 day'`, `"revokedAt" = NULL, "revokeReason" = NULL`, `"revokeReason" = "revokeReason"`]) {
        const error = await h.failure(h.exec(`UPDATE "OrganizationModuleException" SET ${set} WHERE "id" = $1`, exceptionId));
        assert.equal(error?.code, "23514", set);
        assert.match(error.message, EXCEPTION_REVOKE_ONCE, set);
      }
      assert.equal((await h.sql(`SELECT "revokeReason" AS r FROM "OrganizationModuleException" WHERE "id" = $1`, exceptionId))[0].r, "The pilot ended");
    });

    test("nothing but the revocation can change: reason, Organization, module, grantor and creation time are fixed - also together with a revocation", async () => {
      const { orgId } = await bare();
      const other = await bare();
      const exceptionId = await grant(h.ctx.prisma, orgId);
      for (const set of [
        `"reason" = 'A different reason'`,
        `"organizationId" = '${other.orgId}'`,
        `"createdAt" = now() + interval '1 day'`,
        `"reason" = 'Changed with the revocation', "revokedAt" = now(), "revokeReason" = 'ended'`,
        `"organizationId" = '${other.orgId}', "revokedAt" = now(), "revokeReason" = 'moved'`,
      ]) {
        const error = await h.failure(h.exec(`UPDATE "OrganizationModuleException" SET ${set} WHERE "id" = $1`, exceptionId));
        assert.equal(error?.code, "23514", set);
        assert.match(error.message, EXCEPTION_REVOKE_ONCE, set);
      }
      const [row] = await h.sql(`SELECT "reason", "organizationId", "revokedAt" FROM "OrganizationModuleException" WHERE "id" = $1`, exceptionId);
      assert.deepEqual([row.reason, row.organizationId, row.revokedAt], ["Pilot customer: attendance for 2027", orgId, null]);
    });

    test("the CHECK constraints: a reason of 3..500 characters (blanks do not count); a revocation carries a time and a reason of 3..500 characters", async () => {
      const { orgId } = await bare();
      for (const bad of ["", "ab", "   ", "  a  ", "x".repeat(501)]) {
        const error = await h.failure(grant(h.ctx.prisma, orgId, { reason: bad }));
        assert.equal(error?.code, "23514", JSON.stringify(bad.slice(0, 10)));
        assert.equal(error.constraint, "OrganizationModuleException_reason_check");
      }
      assert.equal(await h.failure(h.exec(`DELETE FROM "OrganizationModuleException" WHERE "organizationId" = $1`, orgId)), null, "(nothing was stored)");
      const exceptionId = await grant(h.ctx.prisma, orgId, { reason: "abc" });
      const noReason = await h.failure(h.exec(`UPDATE "OrganizationModuleException" SET "revokedAt" = now() WHERE "id" = $1`, exceptionId));
      assert.equal(noReason?.code, "23514");
      assert.equal(noReason.constraint, "OrganizationModuleException_revocation_check");
      const shortReason = await h.failure(h.exec(`UPDATE "OrganizationModuleException" SET "revokedAt" = now(), "revokeReason" = 'x' WHERE "id" = $1`, exceptionId));
      assert.equal(shortReason?.constraint, "OrganizationModuleException_revocation_check");
      assert.equal(await h.failure(revoke(h.ctx.prisma, exceptionId, "abc")), null);
    });
  });

  describe("a NEW attendance session needs the module: Attendance_new_session_module_enabled, for every writer", () => {
    const sessionAt = (client, { employee, orgId, unitId }, at = `'${T}'::timestamp`) =>
      client.$executeRawUnsafe(
        `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot")
         SELECT $1, $2, $3, $4, "hr_work_date"(t.ts, c."businessTimeZone"), t.ts, c."businessTimeZone" FROM "SystemConfiguration" c, (SELECT ${at} AS ts) t WHERE c."id" = 1`,
        id("att"),
        employee.id,
        orgId,
        unitId,
      );
    const sessions = (employee) => count("Attendance", `"userId" = '${employee.id}'`);
    const refusedByModuleRule = (error, label = "") => {
      assert.ok(error, `refused ${label}`);
      assert.equal(error.code, "23514", `${label}: ${error.message}`);
      assert.match(error.message, MODULE_NOT_AVAILABLE, label);
    };

    test("an Organization with no plan and nothing activated: refused - from the owner role and from the application role", async () => {
      const world = await bare();
      for (const [label, client] of [["owner", h.ctx.prisma], ["application role", rt]]) {
        refusedByModuleRule(await h.failure(sessionAt(client, world)), label);
      }
      assert.equal(await sessions(world.employee), 0);
    });

    test("entitled but NOT activated, and activated but NOT entitled: both refused; entitled AND activated: accepted", async () => {
      const entitledOnly = await bare();
      await subscribe(h.ctx.prisma, entitledOnly.orgId, withModule);
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, entitledOnly)), "entitled only");

      const activatedOnly = await bare();
      await activatedThenLostEntitlement(activatedOnly.orgId, withoutModule); // activated while entitled, then moved to a plan without the module
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, activatedOnly)), "activated only");

      const both = await bare();
      await subscribe(h.ctx.prisma, both.orgId, withModule);
      await activation(h.ctx.prisma, both.orgId, true);
      assert.equal(await h.failure(sessionAt(h.ctx.prisma, both)), null);
      assert.equal(await sessions(both.employee), 1);
    });

    test("the module goes away with the plan - the very next session is refused - and comes back with it", async () => {
      const world = await bare();
      await subscribe(h.ctx.prisma, world.orgId, withModule);
      await activation(h.ctx.prisma, world.orgId, true);
      assert.equal(await h.failure(sessionAt(rt, world, `'2027-03-10 09:00:00'::timestamp`)), null);
      await rt.$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '4 hours' WHERE "userId" = $1`, world.employee.id);
      await changePlan(h.ctx.prisma, world.orgId, withoutModule);
      refusedByModuleRule(await h.failure(sessionAt(rt, world, `'2027-03-11 09:00:00'::timestamp`)), "plan dropped the module");
      await changePlan(h.ctx.prisma, world.orgId, withModule);
      assert.equal(await h.failure(sessionAt(rt, world, `'2027-03-11 09:00:00'::timestamp`)), null, "restored");
      assert.equal(await sessions(world.employee), 2);
    });

    test("deactivating the module refuses the next session; the sessions already recorded are untouched (data is never deleted)", async () => {
      const world = await bare();
      await subscribe(h.ctx.prisma, world.orgId, withModule);
      await activation(h.ctx.prisma, world.orgId, true);
      await sessionAt(h.ctx.prisma, world);
      await h.exec(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '4 hours' WHERE "userId" = $1`, world.employee.id);
      await setActivation(h.ctx.prisma, world.orgId, false);
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, world, `'2027-03-12 09:00:00'::timestamp`)));
      assert.equal(await sessions(world.employee), 1);
    });

    test("an exception entitles (the module still has to be activated), and its revocation takes the module away again", async () => {
      const world = await bare();
      await subscribe(h.ctx.prisma, world.orgId, withoutModule); // a subscription with a plan that does not include the module
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, world)), "plan without the module, no exception");
      const exceptionId = await grant(h.ctx.prisma, world.orgId);
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, world)), "entitled by the exception, but not activated: an exception activates nothing");
      await activation(h.ctx.prisma, world.orgId, true); // possible now: the organization is entitled
      assert.equal(await h.failure(sessionAt(h.ctx.prisma, world)), null, "entitled by the exception AND activated");
      await h.exec(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '4 hours' WHERE "userId" = $1`, world.employee.id);
      await revoke(h.ctx.prisma, exceptionId);
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, world, `'2027-03-11 09:00:00'::timestamp`)), "revoked: the activation stays but nothing entitles it");
      assert.equal(await count("OrganizationModule", `"organizationId" = '${world.orgId}' AND "isEnabled"`), 1, "the activation is retained");

      const notActivated = await bare();
      await subscribe(h.ctx.prisma, notActivated.orgId, withoutModule);
      await grant(h.ctx.prisma, notActivated.orgId);
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, notActivated)), "an exception alone activates nothing");

      const noSubscription = await bare();
      await grant(h.ctx.prisma, noSubscription.orgId);
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, noSubscription)), "an exception without a subscription grants nothing");
    });

    test("the HISTORY is not judged: a session before SystemConfiguration.attendanceSnapshotsSince is accepted without the module, one AT the cutover instant is a new session and is refused", async () => {
      const world = await bare();
      const cutover = `(SELECT "attendanceSnapshotsSince" FROM "SystemConfiguration")`;
      // History is a sequence of CLOSED sessions that never overlap (Attendance_no_overlap: an open session runs to infinity, so an open one three days back would overlap the later ones):
      // the older session is recorded, and closed, first.
      assert.equal(await h.failure(sessionAt(h.ctx.prisma, world, `${cutover} - interval '3 days'`)), null, "days before the cutover: history (another work date)");
      await h.exec(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '1 hour' WHERE "userId" = $1`, world.employee.id);
      assert.equal(await h.failure(sessionAt(h.ctx.prisma, world, `${cutover} - interval '1 millisecond'`)), null, "1 ms before the cutover: history");
      await h.exec(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '1 hour' WHERE "userId" = $1 AND "checkOutAt" IS NULL`, world.employee.id);
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, world, cutover)), "exactly at the cutover");
      assert.equal(await sessions(world.employee), 2);
    });

    test("the module is checked per Organization: the same employee id cannot borrow another Organization's module", async () => {
      const entitled = await bare();
      await subscribe(h.ctx.prisma, entitled.orgId, withModule);
      await activation(h.ctx.prisma, entitled.orgId, true);
      const plain = await bare();
      assert.equal(await h.failure(sessionAt(h.ctx.prisma, entitled)), null);
      refusedByModuleRule(await h.failure(sessionAt(h.ctx.prisma, plain)), "the other Organization");
    });
  });

  describe("the application role on the new tables", () => {
    const denied = async (promise, label) => assert.equal((await h.failure(promise))?.code, "42501", label);

    test("no DELETE anywhere on them, and no TRUNCATE (42501)", async () => {
      for (const table of ["Module", "SubscriptionPlan", "PlanModule", "OrganizationSubscription", "OrganizationModule", "OrganizationModuleException"]) {
        await denied(rt.$executeRawUnsafe(`DELETE FROM "${table}"`), `DELETE ${table}`);
        await denied(rt.$executeRawUnsafe(`TRUNCATE "${table}" CASCADE`), `TRUNCATE ${table}`);
      }
      const [privileges] = await h.sql(
        `SELECT count(*)::int AS n FROM information_schema.table_privileges
          WHERE grantee = $1 AND table_schema = current_schema() AND privilege_type IN ('DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
            AND table_name IN ('Module', 'SubscriptionPlan', 'PlanModule', 'OrganizationSubscription', 'OrganizationModule', 'OrganizationModuleException')`,
        h.ctx.runtimeRole,
      );
      assert.equal(privileges.n, 0);
    });

    test("Module: it may read the catalog and change how a module is shown (name, description, isActive) - never add a module, change its code or identity (42501)", async () => {
      assert.equal((await rt.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "Module" WHERE "code" = 'ATTENDANCE'`))[0].n, 1);
      await denied(rt.$executeRawUnsafe(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, 'SNEAKY', 'Sneaky', now())`, id("m")), "INSERT");
      const throwaway = id("module");
      await h.exec(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, $2, 'Throwaway', now())`, throwaway, code("THROWAWAY"));
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Module" SET "name" = 'Renamed', "description" = 'Shown differently', "isActive" = false, "updatedAt" = now() WHERE "id" = $1`, throwaway)), null);
      await denied(rt.$executeRawUnsafe(`UPDATE "Module" SET "code" = 'RENAMED_CODE' WHERE "id" = $1`, throwaway), "code");
      await denied(rt.$executeRawUnsafe(`UPDATE "Module" SET "id" = $2 WHERE "id" = $1`, throwaway, id("m")), "id");
    });

    test("SubscriptionPlan and PlanModule: it may create a plan with its modules, rename it, switch it and its entitlements on and off - never change a code or a pair, never remove either", async () => {
      const planId = await makePlan(rt, [attendanceId]);
      assert.equal((await rt.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "PlanModule" WHERE "planId" = $1`, planId))[0].n, 1);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "SubscriptionPlan" SET "name" = 'Changed', "description" = 'New', "isActive" = false, "updatedAt" = now() WHERE "id" = $1`, planId)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "PlanModule" SET "isActive" = false, "updatedAt" = now() WHERE "planId" = $1`, planId)), null);
      await denied(rt.$executeRawUnsafe(`UPDATE "SubscriptionPlan" SET "code" = 'OTHER_CODE' WHERE "id" = $1`, planId), "plan code");
      await denied(rt.$executeRawUnsafe(`UPDATE "SubscriptionPlan" SET "createdAt" = now() WHERE "id" = $1`, planId), "plan createdAt");
      await denied(rt.$executeRawUnsafe(`UPDATE "PlanModule" SET "moduleId" = "moduleId" WHERE "planId" = $1`, planId), "plan module pair");
      await denied(rt.$executeRawUnsafe(`UPDATE "PlanModule" SET "planId" = "planId" WHERE "planId" = $1`, planId), "plan module planId");
      const [plan] = await h.sql(`SELECT "name", "isActive" FROM "SubscriptionPlan" WHERE "id" = $1`, planId);
      assert.deepEqual([plan.name, plan.isActive], ["Changed", false]);
    });

    test("OrganizationSubscription: it may assign and change the plan and the state (planId, status, who and when, updatedAt) - not whose subscription it is", async () => {
      const admin = await h.createUser("SUPER_ADMIN");
      const { orgId } = await bare();
      assert.equal(await h.failure(subscribe(rt, orgId, withModule)), null);
      assert.equal(await h.failure(changePlan(rt, orgId, withoutModule)), null);
      assert.equal(await h.failure(changePlan(rt, orgId, null)), null, "no plan");
      assert.equal(
        await h.failure(
          rt.$executeRawUnsafe(
            `UPDATE "OrganizationSubscription" SET "status" = 'SUSPENDED', "statusChangedAt" = now(), "statusChangedById" = $2, "assignedAt" = now(), "assignedById" = $2, "updatedAt" = now() WHERE "organizationId" = $1`,
            orgId,
            admin.id,
          ),
        ),
        null,
        "status and the columns that say when and by whom",
      );
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationSubscription" SET "createdAt" = now() WHERE "organizationId" = $1`, orgId), "createdAt");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationSubscription" SET "organizationId" = $2 WHERE "organizationId" = $1`, orgId, id("other")), "organizationId");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationSubscription" SET "id" = $2 WHERE "organizationId" = $1`, orgId, id("new")), "id");
    });

    test("OrganizationModule: it may activate and deactivate (isEnabled, activatedAt, changedById, updatedAt) - not move an activation to another Organization or module", async () => {
      const { orgId } = await bare();
      assert.equal(await h.failure(subscribe(rt, orgId, withModule)), null, "entitled first: only an entitled organization can be activated");
      assert.equal(await h.failure(activation(rt, orgId, true)), null);
      assert.equal(await h.failure(setActivation(rt, orgId, false)), null);
      assert.equal(await h.failure(setActivation(rt, orgId, true)), null, "switched on again, still entitled");
      const admin = await h.createUser("SUPER_ADMIN");
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrganizationModule" SET "changedById" = $2 WHERE "organizationId" = $1`, orgId, admin.id)), null, "who changed it");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationModule" SET "createdAt" = now() WHERE "organizationId" = $1`, orgId), "createdAt");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationModule" SET "organizationId" = $2 WHERE "organizationId" = $1`, orgId, id("other")), "organizationId");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationModule" SET "moduleId" = "moduleId" WHERE "organizationId" = $1`, orgId), "moduleId");
    });

    test("OrganizationModuleException: it may grant, and revoke once through the revocation columns - never edit the reason or the grantor (42501), never revoke twice (trigger)", async () => {
      const admin = await h.createUser("SUPER_ADMIN");
      const { orgId } = await bare();
      const exceptionId = await grant(rt, orgId, { grantedById: admin.id });
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "reason" = 'Edited' WHERE "id" = $1`, exceptionId), "reason");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "grantedById" = NULL WHERE "id" = $1`, exceptionId), "grantedById");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "createdAt" = now() WHERE "id" = $1`, exceptionId), "createdAt");
      assert.equal(
        await h.failure(rt.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "revokedAt" = now(), "revokedById" = $2, "revokeReason" = 'The pilot ended' WHERE "id" = $1`, exceptionId, admin.id)),
        null,
      );
      const again = await h.failure(rt.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "revokedAt" = now(), "revokedById" = $2, "revokeReason" = 'Twice' WHERE "id" = $1`, exceptionId, admin.id));
      assert.equal(again?.code, "23514");
      assert.match(again.message, EXCEPTION_REVOKE_ONCE);
      assert.equal(await effective(orgId), false);
    });
  });
});
