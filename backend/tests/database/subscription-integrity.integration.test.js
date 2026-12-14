// SUBSCRIPTION & MODULE MANAGEMENT, as PostgreSQL enforces it - the objects of the third change to the database: the ENTITLEMENT function and the rewritten availability function, the status
// columns, and the triggers that keep the catalog codes stable, refuse a plan that is not active and refuse an activation without entitlement. Everything here is written by direct SQL (the
// owner role, and the restricted application role where the privileges matter), so what is proved holds for EVERY writer, not only for the API.
//   organization_module_entitled(org, code)  = the organization is active AND the module is in the catalog and active AND its subscription is ACTIVE and has a plan AND
//                                              (the plan's entitlement of the module is active OR an active exception grants it). Anything missing = NO (fails closed).
//   organization_module_effective(org, code) = entitled AND ACTIVATED (OrganizationModule.isEnabled). Neither fact implies the other.
// The attendance side (the new-session trigger, the exception guard, the plan/exception uniqueness) is in module-integrity.integration.test.js. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
let seq = 0;
const code = (prefix) => `${prefix}_${++seq}`;

const NOT_ENTITLED = /The module cannot be activated: organization .* is not entitled to it/;
const PLAN_NOT_ACTIVE = /A subscription plan that is not active cannot be assigned/;
const MODULE_CODE_STABLE = /The code of a Module is its identifier and cannot change/;
const PLAN_CODE_STABLE = /The code of a SubscriptionPlan is its identifier and cannot change/;
const EXCEPTION_NEVER_DELETED = /A module exception is a record and cannot be deleted/;
const EXCEPTION_REVOKE_ONCE = /A module exception can only be revoked, once; nothing else about it changes/;
const SIX_TABLES = ["Module", "SubscriptionPlan", "PlanModule", "OrganizationSubscription", "OrganizationModule", "OrganizationModuleException"];

describe("subscription & module management (database)", () => {
  let rt; // the restricted application role
  let attendanceId;

  before(async () => {
    await h.start({ app: false });
    rt = h.runtimeClient("subscription-rt");
    attendanceId = (await h.sql(`SELECT "id" FROM "Module" WHERE "code" = 'ATTENDANCE'`))[0].id;
  });
  after(() => h.stop());
  // truncating the Organizations cascades to every subscription / activation / exception row; the catalog (Module, SubscriptionPlan, PlanModule) stays
  beforeEach(() => h.exec(`TRUNCATE "AuditLog", "Attendance", "User", "OrgUnit", "Organization" CASCADE`));

  // ---- helpers ------------------------------------------------------------------------------------------------------------------------------
  async function makePlan(client, moduleIds, { isActive = true } = {}) {
    const planId = id("plan");
    await client.$executeRawUnsafe(`INSERT INTO "SubscriptionPlan" ("id", "code", "name", "isActive", "updatedAt") VALUES ($1, $2, $3, $4::boolean, now())`, planId, code("PLAN"), `Plan ${planId}`, isActive);
    for (const moduleId of moduleIds) await client.$executeRawUnsafe(`INSERT INTO "PlanModule" ("planId", "moduleId", "updatedAt") VALUES ($1, $2, now())`, planId, moduleId);
    return planId;
  }
  const subscribe = (client, orgId, planId) =>
    client.$executeRawUnsafe(`INSERT INTO "OrganizationSubscription" ("id", "organizationId", "planId", "updatedAt") VALUES ($1, $2, $3, now())`, id("sub"), orgId, planId);
  const changePlan = (client, orgId, planId) => client.$executeRawUnsafe(`UPDATE "OrganizationSubscription" SET "planId" = $2, "updatedAt" = now() WHERE "organizationId" = $1`, orgId, planId);
  const setStatus = (client, orgId, status) =>
    client.$executeRawUnsafe(`UPDATE "OrganizationSubscription" SET "status" = $2, "statusChangedAt" = now(), "updatedAt" = now() WHERE "organizationId" = $1`, orgId, status);
  // An ACTIVATED row carries its time (CHECK OrganizationModule_activated_has_time) and needs the organization to be ENTITLED at that moment (trigger).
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
  async function grant(client, orgId, { moduleId = attendanceId, reason = "Pilot customer: attendance for 2027" } = {}) {
    const exceptionId = id("ex");
    await client.$executeRawUnsafe(`INSERT INTO "OrganizationModuleException" ("id", "organizationId", "moduleId", "reason") VALUES ($1, $2, $3, $4)`, exceptionId, orgId, moduleId, reason);
    return exceptionId;
  }
  const revoke = (client, exceptionId, reason = "The pilot ended") =>
    client.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "revokedAt" = now(), "revokeReason" = $2 WHERE "id" = $1`, exceptionId, reason);
  const verdict = async (orgId, moduleCode = "ATTENDANCE") => {
    const [row] = await h.sql(`SELECT "organization_module_entitled"($1, $2) AS "entitled", "organization_module_effective"($1, $2) AS "effective"`, orgId, moduleCode);
    return [row.entitled, row.effective];
  };
  const count = async (table, where = "true") => (await h.sql(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`))[0].n;
  // A throwaway module must not outlive its test: the fixture that gives an organization the legacy plan activates EVERY module of the catalog.
  const dropModule = async (moduleId) => {
    await h.exec(`DELETE FROM "PlanModule" WHERE "moduleId" = $1`, moduleId);
    await h.exec(`DELETE FROM "Module" WHERE "id" = $1`, moduleId);
  };
  const setModuleActive = (isActive) => h.exec(`UPDATE "Module" SET "isActive" = $1::boolean, "updatedAt" = now() WHERE "code" = 'ATTENDANCE'`, isActive);

  // An Organization with a unit and NO plan, NO activation, NO exception (what POST /api/organizations plus its first unit gives).
  async function bare() {
    const { organization, unit } = await h.createOrganization(`Org ${id("o")}`, "HQ", { modules: false });
    return { orgId: organization.id, unitId: unit.id };
  }

  // The state of an Organization, built the way it arises in real life: the module is ACTIVATED while the organization is entitled (a plan with the module), THEN the entitlement changes
  // (the database refuses to activate a module for an organization that is not entitled). Every fact has its own switch:
  //   plan:               "with" | "without" | "none" (a subscription row with planId NULL) | undefined (no subscription row at all)
  //   enabled:            true | false (a row that is off) | undefined (no row)
  //   status:             "ACTIVE" | "SUSPENDED"          planModuleActive / planActive / orgActive: booleans          exception: "active" | "revoked" | undefined
  async function arrange({ plan, enabled, status = "ACTIVE", planModuleActive = true, planActive = true, orgActive = true, exception } = {}) {
    const world = await bare();
    const { orgId } = world;
    const planWith = await makePlan(h.ctx.prisma, [attendanceId]);
    const planWithout = await makePlan(h.ctx.prisma, []);
    const target = { with: planWith, without: planWithout, none: null }[plan]; // undefined for "no subscription row"
    if (enabled === true) {
      await subscribe(h.ctx.prisma, orgId, planWith);
      await activation(h.ctx.prisma, orgId, true);
      if (plan === undefined) await h.exec(`DELETE FROM "OrganizationSubscription" WHERE "organizationId" = $1`, orgId);
      else if (target !== planWith) await changePlan(h.ctx.prisma, orgId, target);
    } else {
      if (plan !== undefined) await subscribe(h.ctx.prisma, orgId, target);
      if (enabled === false) await activation(h.ctx.prisma, orgId, false);
    }
    if (!planModuleActive && target) await h.exec(`UPDATE "PlanModule" SET "isActive" = false, "updatedAt" = now() WHERE "planId" = $1`, target);
    if (status !== "ACTIVE" && plan !== undefined) await setStatus(h.ctx.prisma, orgId, status);
    if (exception) {
      const exceptionId = await grant(h.ctx.prisma, orgId);
      if (exception === "revoked") await revoke(h.ctx.prisma, exceptionId);
    }
    if (!planActive && target) await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = false, "updatedAt" = now() WHERE "id" = $1`, target);
    if (!orgActive) await h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, orgId);
    return world;
  }

  // ---- ENTITLED and EFFECTIVE: the whole truth table ---------------------------------------------------------------------------------------------
  describe("organization_module_entitled and organization_module_effective: every state, both verdicts", () => {
    // [label, state, entitled, effective]
    const CASES = [
      // nothing / no subscription: fails closed
      ["nothing at all", {}, false, false],
      ["no subscription row, but an ACTIVE exception: an exception grants nothing without a subscription", { exception: "active" }, false, false],
      ["activated while entitled, then no subscription row at all", { plan: undefined, enabled: true }, false, false],
      ["activated + an ACTIVE exception, no subscription row", { plan: undefined, enabled: true, exception: "active" }, false, false],
      ["a subscription row WITHOUT a plan (planId NULL) + an ACTIVE exception", { plan: "none", exception: "active" }, false, false],
      ["activated, subscription without a plan + an ACTIVE exception", { plan: "none", enabled: true, exception: "active" }, false, false],
      // the plan
      ["a plan WITHOUT the module", { plan: "without" }, false, false],
      ["a plan WITH the module, not activated (no row): assigning a plan activates nothing", { plan: "with" }, true, false],
      ["a plan WITH the module, activation row off", { plan: "with", enabled: false }, true, false],
      ["a plan WITH the module and ACTIVATED", { plan: "with", enabled: true }, true, true],
      ["activated while entitled, then a plan without the module: unavailable, the activation is kept", { plan: "without", enabled: true }, false, false],
      ["a plan with the module, but the plan's ENTITLEMENT is switched off (PlanModule inactive)", { plan: "with", planModuleActive: false }, false, false],
      ["activated, then the plan's entitlement switched off", { plan: "with", enabled: true, planModuleActive: false }, false, false],
      ["... but an ACTIVE exception still entitles it", { plan: "with", enabled: true, planModuleActive: false, exception: "active" }, true, true],
      // exceptions
      ["a plan without the module + an ACTIVE exception: entitled by the exception, not activated", { plan: "without", exception: "active" }, true, false],
      ["a plan without the module + an ACTIVE exception, activation row off", { plan: "without", enabled: false, exception: "active" }, true, false],
      ["a plan without the module + an ACTIVE exception + ACTIVATED", { plan: "without", enabled: true, exception: "active" }, true, true],
      ["a plan without the module + a REVOKED exception: nothing entitles it", { plan: "without", exception: "revoked" }, false, false],
      ["activated while entitled, then only a REVOKED exception", { plan: "without", enabled: true, exception: "revoked" }, false, false],
      ["a plan with the module + a revoked exception: the plan alone suffices", { plan: "with", enabled: true, exception: "revoked" }, true, true],
      ["a plan with the module + an active exception, both entitle", { plan: "with", enabled: true, exception: "active" }, true, true],
      // the subscription state
      ["a SUSPENDED subscription on a plan with the module, activated: nothing is available", { plan: "with", enabled: true, status: "SUSPENDED" }, false, false],
      ["a SUSPENDED subscription + an ACTIVE exception + activated: an exception does not override a suspension", { plan: "without", enabled: true, status: "SUSPENDED", exception: "active" }, false, false],
      ["a SUSPENDED subscription, not activated", { plan: "with", status: "SUSPENDED" }, false, false],
      // the organization and the plan
      ["an INACTIVE organization (plan with the module, activated)", { plan: "with", enabled: true, orgActive: false }, false, false],
      ["an inactive PLAN deactivated AFTER the assignment: the organization keeps what it entitles (grandfathered)", { plan: "with", enabled: true, planActive: false }, true, true],
    ];
    for (const [label, state, entitled, effective] of CASES) {
      test(`entitled ${entitled ? "YES" : "no "}, effective ${effective ? "YES" : "no "}: ${label}`, async () => {
        const { orgId } = await arrange(state);
        assert.deepEqual(await verdict(orgId), [entitled, effective]);
      });
    }

    test("an INACTIVE MODULE (catalog) is available to nobody at once - and when it is offered again, everything that was activated is back", async () => {
      const { orgId } = await arrange({ plan: "with", enabled: true });
      const other = await arrange({ plan: "without", enabled: true, exception: "active" });
      assert.deepEqual(await verdict(orgId), [true, true]);
      try {
        await setModuleActive(false);
        assert.deepEqual(await verdict(orgId), [false, false]);
        assert.deepEqual(await verdict(other.orgId), [false, false], "an exception does not keep an inactive module");
        assert.equal(await count("OrganizationModule", `"isEnabled"`), 2, "no activation row was touched");
      } finally {
        await setModuleActive(true);
      }
      assert.deepEqual(await verdict(orgId), [true, true]);
      assert.deepEqual(await verdict(other.orgId), [true, true]);
    });

    test("an unknown module code, an unknown organization and NULL are simply 'no' - for both functions, no error", async () => {
      const { orgId } = await arrange({ plan: "with", enabled: true });
      assert.deepEqual(await verdict(orgId, "NO_SUCH_MODULE"), [false, false]);
      assert.deepEqual(await verdict(id("nobody")), [false, false]);
      const [nulls] = await h.sql(`SELECT "organization_module_entitled"(NULL, 'ATTENDANCE') AS a, "organization_module_effective"(NULL, 'ATTENDANCE') AS b, "organization_module_entitled"($1, NULL) AS c`, orgId);
      assert.deepEqual([nulls.a, nulls.b, nulls.c], [false, false, false]);
    });

    test("one Organization's facts never leak to another: A fully entitled and activated, B has nothing, C has only a stray exception", async () => {
      const a = await arrange({ plan: "with", enabled: true });
      const b = await bare();
      const c = await arrange({ exception: "active" });
      assert.deepEqual(await verdict(a.orgId), [true, true]);
      assert.deepEqual(await verdict(b.orgId), [false, false]);
      assert.deepEqual(await verdict(c.orgId), [false, false]);
    });

    test("every change takes effect at the very next statement: suspend, reactivate, drop the entitlement, restore it", async () => {
      const { orgId } = await arrange({ plan: "with", enabled: true });
      assert.deepEqual(await verdict(orgId), [true, true]);
      await setStatus(h.ctx.prisma, orgId, "SUSPENDED");
      assert.deepEqual(await verdict(orgId), [false, false]);
      await setStatus(h.ctx.prisma, orgId, "ACTIVE");
      assert.deepEqual(await verdict(orgId), [true, true], "the activation was kept");
      await h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, orgId);
      assert.deepEqual(await verdict(orgId), [false, false]);
      await h.exec(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, orgId);
      assert.deepEqual(await verdict(orgId), [true, true]);
    });

    test("the restricted application role gets the same answers from both functions", async () => {
      const { orgId } = await arrange({ plan: "with", enabled: true });
      const ask = async () => (await rt.$queryRawUnsafe(`SELECT "organization_module_entitled"($1, 'ATTENDANCE') AS a, "organization_module_effective"($1, 'ATTENDANCE') AS b`, orgId))[0];
      assert.deepEqual({ ...(await ask()) }, { a: true, b: true });
      await setStatus(h.ctx.prisma, orgId, "SUSPENDED");
      assert.deepEqual({ ...(await ask()) }, { a: false, b: false });
    });
  });

  // ---- an activation needs the entitlement ------------------------------------------------------------------------------------------------------
  describe("OrganizationModule_activation_requires_entitlement: only an ENTITLED organization can be given the activation", () => {
    const refused = (error, label = "") => {
      assert.ok(error, `refused ${label}`);
      assert.equal(error.code, "23514", `${label}: ${error.message}`);
      assert.match(error.message, NOT_ENTITLED, label);
    };

    test("INSERT of an ACTIVATED row: refused with no subscription, with a plan without the module, with a plan-less subscription - and nothing is stored", async () => {
      const none = await bare();
      refused(await h.failure(activation(h.ctx.prisma, none.orgId, true)), "no subscription");
      const without = await arrange({ plan: "without" });
      refused(await h.failure(activation(h.ctx.prisma, without.orgId, true)), "plan without the module");
      const planless = await arrange({ plan: "none" });
      refused(await h.failure(activation(h.ctx.prisma, planless.orgId, true)), "subscription without a plan");
      assert.equal(await count("OrganizationModule"), 0);
    });

    test("a row that is switched OFF is always accepted, and so is switching it OFF - entitled or not", async () => {
      const { orgId } = await bare();
      assert.equal(await h.failure(activation(h.ctx.prisma, orgId, false)), null, "an 'off' row for an organization that is not entitled");
      assert.equal(await h.failure(setActivation(h.ctx.prisma, orgId, false)), null, "off -> off");
      const kept = await arrange({ plan: "with", enabled: true });
      await changePlan(h.ctx.prisma, kept.orgId, null); // the entitlement is gone
      assert.equal(await h.failure(setActivation(h.ctx.prisma, kept.orgId, false)), null, "switching OFF an activation that is no longer entitled");
    });

    test("UPDATE to ON is refused while the organization is not entitled, and accepted the moment it is (a plan with the module, or an exception)", async () => {
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, await makePlan(h.ctx.prisma, []));
      await activation(h.ctx.prisma, orgId, false);
      refused(await h.failure(setActivation(h.ctx.prisma, orgId, true)), "plan without the module");
      await grant(h.ctx.prisma, orgId); // an exception entitles
      assert.equal(await h.failure(setActivation(h.ctx.prisma, orgId, true)), null, "entitled by the exception");
      assert.deepEqual(await verdict(orgId), [true, true]);

      const viaPlan = await bare();
      await subscribe(h.ctx.prisma, viaPlan.orgId, await makePlan(h.ctx.prisma, [attendanceId]));
      await activation(h.ctx.prisma, viaPlan.orgId, false);
      assert.equal(await h.failure(setActivation(h.ctx.prisma, viaPlan.orgId, true)), null, "entitled by the plan");
    });

    test("every fact that fails the entitlement refuses the activation: suspended subscription, inactive organization, inactive module, an entitlement switched off, a revoked exception", async () => {
      const suspended = await arrange({ plan: "with", enabled: false, status: "SUSPENDED" });
      refused(await h.failure(setActivation(h.ctx.prisma, suspended.orgId, true)), "suspended subscription");

      const inactiveOrg = await arrange({ plan: "with", enabled: false, orgActive: false });
      refused(await h.failure(setActivation(h.ctx.prisma, inactiveOrg.orgId, true)), "inactive organization");

      const switchedOff = await arrange({ plan: "with", enabled: false, planModuleActive: false });
      refused(await h.failure(setActivation(h.ctx.prisma, switchedOff.orgId, true)), "the plan's entitlement is switched off");

      const revoked = await arrange({ plan: "without", enabled: false, exception: "revoked" });
      refused(await h.failure(setActivation(h.ctx.prisma, revoked.orgId, true)), "revoked exception");

      const entitled = await arrange({ plan: "with", enabled: false });
      try {
        await setModuleActive(false);
        refused(await h.failure(setActivation(h.ctx.prisma, entitled.orgId, true)), "inactive module");
      } finally {
        await setModuleActive(true);
      }
      assert.equal(await h.failure(setActivation(h.ctx.prisma, entitled.orgId, true)), null, "and once the module is offered again it is accepted");
    });

    test("an activation that LOST its entitlement keeps its row: unrelated changes to it are accepted, switching it on again is not", async () => {
      const { orgId } = await arrange({ plan: "with", enabled: true });
      await changePlan(h.ctx.prisma, orgId, null);
      const admin = await h.createUser("SUPER_ADMIN");
      assert.equal(await h.failure(h.exec(`UPDATE "OrganizationModule" SET "changedById" = $2, "updatedAt" = now() WHERE "organizationId" = $1`, orgId, admin.id)), null, "bookkeeping of an activation that stays on");
      assert.equal(await h.failure(h.exec(`UPDATE "OrganizationModule" SET "isEnabled" = true WHERE "organizationId" = $1`, orgId)), null, "ON -> ON is not an activation");
      await setActivation(h.ctx.prisma, orgId, false);
      refused(await h.failure(setActivation(h.ctx.prisma, orgId, true)), "OFF -> ON while not entitled");
    });

    test("the application role cannot bypass it (23514), and the database says no without leaking more than the organization id", async () => {
      const { orgId } = await bare();
      const error = await h.failure(activation(rt, orgId, true));
      refused(error, "application role");
      assert.doesNotMatch(error.message, /password|token|secret|hash/i);
      assert.equal(await count("OrganizationModule"), 0);
    });
  });

  // ---- only an ACTIVE plan can be assigned ------------------------------------------------------------------------------------------------------
  describe("OrganizationSubscription_plan_must_be_active: a NEW assignment is an active plan", () => {
    const refused = (error, label = "") => {
      assert.ok(error, `refused ${label}`);
      assert.equal(error.code, "23514", `${label}: ${error.message}`);
      assert.match(error.message, PLAN_NOT_ACTIVE, label);
    };

    test("INSERT of a subscription on an inactive plan, and moving an organization TO one, are refused - for the owner and for the application role", async () => {
      const inactive = await makePlan(h.ctx.prisma, [attendanceId], { isActive: false });
      const a = await bare();
      refused(await h.failure(subscribe(h.ctx.prisma, a.orgId, inactive)), "owner INSERT");
      const b = await bare();
      refused(await h.failure(subscribe(rt, b.orgId, inactive)), "application role INSERT");
      const c = await bare();
      await subscribe(h.ctx.prisma, c.orgId, await makePlan(h.ctx.prisma, []));
      refused(await h.failure(changePlan(h.ctx.prisma, c.orgId, inactive)), "owner UPDATE");
      refused(await h.failure(changePlan(rt, c.orgId, inactive)), "application role UPDATE");
      assert.equal(await count("OrganizationSubscription", `"planId" = '${inactive}'`), 0);
    });

    test("a plan that is deactivated AFTER the assignment leaves the organization on it; unrelated updates of that subscription are fine; moving away is fine", async () => {
      const plan = await makePlan(h.ctx.prisma, [attendanceId]);
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, plan);
      await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = false, "updatedAt" = now() WHERE "id" = $1`, plan);
      assert.equal(await h.failure(setStatus(h.ctx.prisma, orgId, "SUSPENDED")), null, "a status change");
      assert.equal(await h.failure(setStatus(h.ctx.prisma, orgId, "ACTIVE")), null);
      assert.equal(await h.failure(changePlan(h.ctx.prisma, orgId, plan)), null, "the same plan again is not a new assignment");
      assert.equal(await h.failure(changePlan(h.ctx.prisma, orgId, null)), null, "removing the plan");
      refused(await h.failure(changePlan(h.ctx.prisma, orgId, plan)), "moving back to the inactive plan");
      assert.equal(await h.failure(changePlan(h.ctx.prisma, orgId, await makePlan(h.ctx.prisma, []))), null, "moving to an active plan");
    });

    test("a subscription with NO plan (NULL) is always accepted - it simply entitles nothing", async () => {
      const { orgId } = await bare();
      assert.equal(await h.failure(subscribe(h.ctx.prisma, orgId, null)), null);
      assert.deepEqual(await verdict(orgId), [false, false]);
    });

    test("an inactive plan that is REACTIVATED can be assigned again", async () => {
      const plan = await makePlan(h.ctx.prisma, [], { isActive: false });
      const { orgId } = await bare();
      refused(await h.failure(subscribe(h.ctx.prisma, orgId, plan)));
      await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = true, "updatedAt" = now() WHERE "id" = $1`, plan);
      assert.equal(await h.failure(subscribe(h.ctx.prisma, orgId, plan)), null);
    });
  });

  // ---- columns, defaults and CHECKs --------------------------------------------------------------------------------------------------------------
  describe("the new columns: defaults, CHECK constraints", () => {
    test("a subscription inserted without a status is ACTIVE, with the time it was assigned, nobody recorded and no status change", async () => {
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, await makePlan(h.ctx.prisma, []));
      const [row] = await h.sql(`SELECT "status", "assignedAt", "assignedById", "statusChangedAt", "statusChangedById", abs(extract(epoch FROM (now() AT TIME ZONE 'UTC') - "assignedAt")) AS "seconds" FROM "OrganizationSubscription" WHERE "organizationId" = $1`, orgId);
      assert.equal(row.status, "ACTIVE");
      assert.ok(row.assignedAt, "assignedAt has a default");
      assert.ok(Number(row.seconds) < 24 * 3600 + 5, "it is 'now' (the zone of the session may shift a stored default by hours, never days)");
      assert.deepEqual([row.assignedById, row.statusChangedAt, row.statusChangedById], [null, null, null]);
    });

    test("the status is exactly ACTIVE or SUSPENDED (OrganizationSubscription_status_check): anything else - another word, another case, empty - is refused", async () => {
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, await makePlan(h.ctx.prisma, []));
      for (const bad of ["CANCELLED", "EXPIRED", "active", "Suspended", "", " ACTIVE"]) {
        const error = await h.failure(h.exec(`UPDATE "OrganizationSubscription" SET "status" = $2 WHERE "organizationId" = $1`, orgId, bad));
        assert.equal(error?.code, "23514", JSON.stringify(bad));
        assert.equal(error.constraint, "OrganizationSubscription_status_check", JSON.stringify(bad));
      }
      assert.equal(await h.failure(h.exec(`UPDATE "OrganizationSubscription" SET "status" = NULL WHERE "organizationId" = $1`, orgId)).then((e) => e?.code), "23502", "NOT NULL");
      assert.equal((await h.sql(`SELECT "status" FROM "OrganizationSubscription" WHERE "organizationId" = $1`, orgId))[0].status, "ACTIVE");
    });

    test("an ENABLED activation carries its time (OrganizationModule_activated_has_time); an 'off' row may have none, and keeps the time of its last activation", async () => {
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, await makePlan(h.ctx.prisma, [attendanceId])); // entitled, so only the CHECK can say no
      const noTime = await h.failure(h.exec(`INSERT INTO "OrganizationModule" ("id", "organizationId", "moduleId", "isEnabled", "updatedAt") VALUES ($1, $2, $3, true, now())`, id("om"), orgId, attendanceId));
      assert.equal(noTime?.code, "23514");
      assert.equal(noTime.constraint, "OrganizationModule_activated_has_time");
      assert.equal(await h.failure(activation(h.ctx.prisma, orgId, false)), null, "an off row without a time");
      const updateNoTime = await h.failure(h.exec(`UPDATE "OrganizationModule" SET "isEnabled" = true WHERE "organizationId" = $1`, orgId));
      assert.equal(updateNoTime?.constraint, "OrganizationModule_activated_has_time", "switching on without a time");
      await setActivation(h.ctx.prisma, orgId, true);
      const [on] = await h.sql(`SELECT "activatedAt" FROM "OrganizationModule" WHERE "organizationId" = $1`, orgId);
      assert.ok(on.activatedAt);
      await setActivation(h.ctx.prisma, orgId, false);
      const [off] = await h.sql(`SELECT "isEnabled", "activatedAt" FROM "OrganizationModule" WHERE "organizationId" = $1`, orgId);
      assert.equal(off.isEnabled, false);
      assert.deepEqual(off.activatedAt, on.activatedAt, "switching off keeps the time of the last activation");
    });

    test("catalog rows are active by default: a module, a plan and an entitlement of a plan inserted without isActive are on", async () => {
      const moduleId = id("module");
      await h.exec(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, $2, 'Reports', now())`, moduleId, code("REPORTS"));
      try {
        const planId = id("plan");
        await h.exec(`INSERT INTO "SubscriptionPlan" ("id", "code", "name", "updatedAt") VALUES ($1, $2, 'Basic', now())`, planId, code("BASIC"));
        await h.exec(`INSERT INTO "PlanModule" ("planId", "moduleId", "updatedAt") VALUES ($1, $2, now())`, planId, moduleId);
        const [row] = await h.sql(`SELECT (SELECT "isActive" FROM "Module" WHERE "id" = $1) AS m, (SELECT "isActive" FROM "SubscriptionPlan" WHERE "id" = $2) AS p, (SELECT "isActive" FROM "PlanModule" WHERE "planId" = $2) AS pm`, moduleId, planId);
        assert.deepEqual({ ...row }, { m: true, p: true, pm: true });
      } finally {
        await dropModule(moduleId);
      }
    });

    test("PlanModule.updatedAt is required (no default): a writer that forgets it is refused (23502)", async () => {
      const planId = await makePlan(h.ctx.prisma, []);
      const error = await h.failure(h.exec(`INSERT INTO "PlanModule" ("planId", "moduleId") VALUES ($1, $2)`, planId, attendanceId));
      assert.equal(error?.code, "23502");
    });
  });

  // ---- stable codes -------------------------------------------------------------------------------------------------------------------------------
  describe("Module_code_is_stable and SubscriptionPlan_code_is_stable: a catalog code is an identifier", () => {
    test("the code of a module and of a plan cannot be changed - not even by the owner role (23514) - and nothing else about them is blocked", async () => {
      const moduleId = id("module");
      await h.exec(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, $2, 'Reports', now())`, moduleId, code("REPORTS"));
      try {
        await assertCodesAreStable(moduleId);
      } finally {
        await dropModule(moduleId);
      }
    });

    async function assertCodesAreStable(moduleId) {
      const planId = await makePlan(h.ctx.prisma, []);

      const moduleError = await h.failure(h.exec(`UPDATE "Module" SET "code" = 'RENAMED_CODE' WHERE "id" = $1`, moduleId));
      assert.equal(moduleError?.code, "23514");
      assert.match(moduleError.message, MODULE_CODE_STABLE);
      const planError = await h.failure(h.exec(`UPDATE "SubscriptionPlan" SET "code" = 'RENAMED_CODE' WHERE "id" = $1`, planId));
      assert.equal(planError?.code, "23514");
      assert.match(planError.message, PLAN_CODE_STABLE);

      // together with other changes: still refused, and nothing of it is applied
      const together = await h.failure(h.exec(`UPDATE "Module" SET "code" = 'RENAMED_CODE', "name" = 'Renamed' WHERE "id" = $1`, moduleId));
      assert.match(together?.message ?? "", MODULE_CODE_STABLE);
      assert.equal((await h.sql(`SELECT "name" FROM "Module" WHERE "id" = $1`, moduleId))[0].name, "Reports");

      // what is NOT the code is free: names, descriptions, the active flags, and "setting" the same code again
      assert.equal(await h.failure(h.exec(`UPDATE "Module" SET "name" = 'Renamed', "description" = 'Another text', "isActive" = false, "updatedAt" = now() WHERE "id" = $1`, moduleId)), null);
      assert.equal(await h.failure(h.exec(`UPDATE "SubscriptionPlan" SET "name" = 'Renamed', "description" = 'Another text', "isActive" = false, "updatedAt" = now() WHERE "id" = $1`, planId)), null);
      assert.equal(await h.failure(h.exec(`UPDATE "Module" SET "code" = "code" WHERE "id" = $1`, moduleId)), null, "the same code again is not a change");
      assert.equal(await h.failure(h.exec(`UPDATE "SubscriptionPlan" SET "code" = "code" WHERE "id" = $1`, planId)), null);
    }

    test("the code format is a CHECK (upper case, digits, underscore) and a code is unique", async () => {
      const lower = await h.failure(h.exec(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, 'reports', 'Reports', now())`, id("m")));
      assert.equal(lower?.constraint, "Module_code_format_check");
      const badPlan = await h.failure(h.exec(`INSERT INTO "SubscriptionPlan" ("id", "code", "name", "updatedAt") VALUES ($1, 'basic plan', 'Basic', now())`, id("p")));
      assert.equal(badPlan?.constraint, "SubscriptionPlan_code_format_check");
      const duplicate = await h.failure(h.exec(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, 'ATTENDANCE', 'Again', now())`, id("m")));
      assert.equal(duplicate?.code, "23505");
      const plan = await makePlan(h.ctx.prisma, []);
      const duplicatePlan = await h.failure(h.exec(`INSERT INTO "SubscriptionPlan" ("id", "code", "name", "updatedAt") SELECT $2, "code", 'Again', now() FROM "SubscriptionPlan" WHERE "id" = $1`, plan, id("p")));
      assert.equal(duplicatePlan?.code, "23505");
    });
  });

  // ---- uniqueness and foreign keys -------------------------------------------------------------------------------------------------------------------
  describe("uniqueness and referential integrity of the six tables", () => {
    test("a plan lists a module once (PlanModule_pkey); one subscription per organization; one activation row per organization and module; one ACTIVE exception per organization and module", async () => {
      const plan = await makePlan(h.ctx.prisma, [attendanceId]);
      const dup = await h.failure(h.exec(`INSERT INTO "PlanModule" ("planId", "moduleId", "updatedAt") VALUES ($1, $2, now())`, plan, attendanceId));
      assert.equal(dup?.code, "23505");
      assert.equal(dup.key, '"planId", "moduleId"', "the primary key of PlanModule is the pair");

      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, plan);
      const secondSubscription = await h.failure(subscribe(h.ctx.prisma, orgId, plan));
      assert.equal(secondSubscription?.code, "23505");
      await activation(h.ctx.prisma, orgId, true);
      const secondActivation = await h.failure(activation(h.ctx.prisma, orgId, false));
      assert.equal(secondActivation?.code, "23505");
      await grant(h.ctx.prisma, orgId);
      const secondException = await h.failure(grant(h.ctx.prisma, orgId, { reason: "Granted twice" }));
      assert.equal(secondException?.code, "23505");
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${orgId}'`), 1);
      assert.equal(await count("OrganizationModule", `"organizationId" = '${orgId}'`), 1);
      assert.equal(await count("OrganizationModuleException", `"organizationId" = '${orgId}'`), 1);
    });

    test("the foreign keys of the NEW columns point at real users (assignedById, statusChangedById, changedById: 23503), and a user that is referenced cannot be deleted", async () => {
      const admin = await h.createUser("SUPER_ADMIN");
      const { orgId } = await bare();
      await subscribe(h.ctx.prisma, orgId, await makePlan(h.ctx.prisma, [attendanceId]));
      await activation(h.ctx.prisma, orgId, false);
      for (const [table, column, where] of [
        ["OrganizationSubscription", "assignedById", `"organizationId"`],
        ["OrganizationSubscription", "statusChangedById", `"organizationId"`],
        ["OrganizationModule", "changedById", `"organizationId"`],
      ]) {
        const unknown = await h.failure(h.exec(`UPDATE "${table}" SET "${column}" = $2 WHERE ${where} = $1`, orgId, id("nobody")));
        assert.equal(unknown?.code, "23503", `${table}.${column}`);
        assert.equal(unknown.constraint, `${table}_${column}_fkey`);
        assert.equal(await h.failure(h.exec(`UPDATE "${table}" SET "${column}" = $2 WHERE ${where} = $1`, orgId, admin.id)), null, `${table}.${column} with a real user`);
      }
      const deleted = await h.failure(h.exec(`DELETE FROM "User" WHERE "id" = $1`, admin.id));
      assert.equal(deleted?.code, "23001", "RESTRICT: a user that a subscription or an activation refers to is never deleted");
    });

    test("an activation, an entitlement and a subscription cannot point at a plan, a module or an organization that does not exist (23503)", async () => {
      const { orgId } = await bare();
      // an unknown plan is refused by the trigger that only lets an ACTIVE plan be assigned (23514: a plan that does not exist is not active) or by the foreign key (23503)
      assert.ok(["23503", "23514"].includes((await h.failure(subscribe(h.ctx.prisma, orgId, id("nope"))))?.code));
      assert.equal((await h.failure(h.exec(`INSERT INTO "PlanModule" ("planId", "moduleId", "updatedAt") VALUES ($1, $2, now())`, id("nope"), attendanceId)))?.code, "23503");
      assert.equal((await h.failure(h.exec(`INSERT INTO "OrganizationModule" ("id", "organizationId", "moduleId", "isEnabled", "updatedAt") VALUES ($1, $2, $3, false, now())`, id("om"), orgId, id("nope"))))?.code, "23503");
      assert.equal((await h.failure(subscribe(h.ctx.prisma, id("nobody"), null)))?.code, "23503");
    });

    test("an exception is never deleted and is revoked once (the guard is unchanged)", async () => {
      const { orgId } = await bare();
      const exceptionId = await grant(h.ctx.prisma, orgId);
      assert.match((await h.failure(h.exec(`DELETE FROM "OrganizationModuleException" WHERE "id" = $1`, exceptionId)))?.message ?? "", EXCEPTION_NEVER_DELETED);
      assert.equal(await h.failure(revoke(h.ctx.prisma, exceptionId)), null);
      const again = await h.failure(revoke(h.ctx.prisma, exceptionId, "Revoked twice"));
      assert.equal(again?.code, "23514");
      assert.match(again.message, EXCEPTION_REVOKE_ONCE);
    });
  });

  // ---- the application role ------------------------------------------------------------------------------------------------------------------------
  describe("the application role on the six tables: exactly the columns it is granted, and no DELETE", () => {
    const denied = async (promise, label) => assert.equal((await h.failure(promise))?.code, "42501", label);
    // table -> the ONLY columns the application role may UPDATE (prisma/db-roles.sql)
    const UPDATABLE = {
      Module: ["description", "isActive", "name", "updatedAt"],
      SubscriptionPlan: ["description", "isActive", "name", "updatedAt"],
      PlanModule: ["isActive", "updatedAt"],
      OrganizationSubscription: ["assignedAt", "assignedById", "planId", "status", "statusChangedAt", "statusChangedById", "updatedAt"],
      OrganizationModule: ["activatedAt", "changedById", "isEnabled", "updatedAt"],
      OrganizationModuleException: ["revokeReason", "revokedAt", "revokedById"],
    };

    for (const [table, columns] of Object.entries(UPDATABLE)) {
      test(`${table}: UPDATE on exactly ${columns.join(", ")} - every other column, and the whole table, is refused`, async () => {
        const granted = await h.sql(
          `SELECT a.attname AS name FROM pg_attribute a WHERE a.attrelid = '"${table}"'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, '"${table}"', a.attname, 'UPDATE') ORDER BY 1`,
          h.ctx.runtimeRole,
        );
        assert.deepEqual(granted.map((c) => c.name), columns);
        assert.equal((await h.sql(`SELECT has_table_privilege($1, '"${table}"', 'UPDATE') AS whole`, h.ctx.runtimeRole))[0].whole, false, "no table-level UPDATE");
      });
    }

    test("the columns that identify a row or tie it to an organization, a plan or a module are refused in a real statement (42501)", async () => {
      const { orgId } = await bare();
      const planId = await makePlan(h.ctx.prisma, [attendanceId]);
      await subscribe(h.ctx.prisma, orgId, planId);
      await activation(h.ctx.prisma, orgId, true);
      const exceptionId = await grant(h.ctx.prisma, orgId);
      await denied(rt.$executeRawUnsafe(`UPDATE "Module" SET "code" = 'X_CODE' WHERE "id" = $1`, attendanceId), "Module.code");
      await denied(rt.$executeRawUnsafe(`UPDATE "SubscriptionPlan" SET "code" = 'X_CODE' WHERE "id" = $1`, planId), "SubscriptionPlan.code");
      await denied(rt.$executeRawUnsafe(`UPDATE "PlanModule" SET "moduleId" = "moduleId" WHERE "planId" = $1`, planId), "PlanModule.moduleId");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationSubscription" SET "organizationId" = $2 WHERE "organizationId" = $1`, orgId, id("other")), "OrganizationSubscription.organizationId");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationModule" SET "organizationId" = $2 WHERE "organizationId" = $1`, orgId, id("other")), "OrganizationModule.organizationId");
      await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationModule" SET "moduleId" = "moduleId" WHERE "organizationId" = $1`, orgId), "OrganizationModule.moduleId");
      for (const column of ["reason", "organizationId", "moduleId", "grantedById", "createdAt"]) {
        await denied(rt.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "${column}" = "${column}" WHERE "id" = $1`, exceptionId), `OrganizationModuleException.${column}`);
      }
    });

    test("no DELETE and no TRUNCATE on any of them (42501); the TABLE-level privileges are SELECT (and INSERT where rows are created) - UPDATE exists only on the columns above", async () => {
      for (const table of SIX_TABLES) {
        await denied(rt.$executeRawUnsafe(`DELETE FROM "${table}"`), `DELETE ${table}`);
        await denied(rt.$executeRawUnsafe(`TRUNCATE "${table}" CASCADE`), `TRUNCATE ${table}`);
      }
      const rows = await h.sql(
        `SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges FROM information_schema.table_privileges
          WHERE grantee = $1 AND table_schema = current_schema() AND table_name = ANY($2::text[]) GROUP BY table_name ORDER BY table_name`,
        h.ctx.runtimeRole,
        SIX_TABLES,
      );
      assert.deepEqual(Object.fromEntries(rows.map((r) => [r.table_name, r.privileges])), {
        Module: "SELECT", // the catalog is read; a release adds a module (no INSERT)
        OrganizationModule: "INSERT,SELECT",
        OrganizationModuleException: "INSERT,SELECT",
        OrganizationSubscription: "INSERT,SELECT",
        PlanModule: "INSERT,SELECT",
        SubscriptionPlan: "INSERT,SELECT",
      });
    });

    test("it cannot add a module to the catalog (INSERT on Module: 42501), but it can create a plan and its entitlements", async () => {
      await denied(rt.$executeRawUnsafe(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ($1, 'SNEAKY', 'Sneaky', now())`, id("m")), "INSERT Module");
      const planId = await makePlan(rt, [attendanceId]);
      assert.equal(await count("PlanModule", `"planId" = '${planId}'`), 1);
    });

    test("it can do the whole lifecycle through its own columns: assign, activate, suspend, switch an entitlement off, deactivate a module, revoke an exception", async () => {
      const admin = await h.createUser("SUPER_ADMIN");
      const { orgId } = await bare();
      const planId = await makePlan(rt, [attendanceId]);
      assert.equal(await h.failure(subscribe(rt, orgId, planId)), null);
      assert.equal(await h.failure(activation(rt, orgId, true)), null);
      assert.deepEqual(await verdict(orgId), [true, true]);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrganizationSubscription" SET "status" = 'SUSPENDED', "statusChangedAt" = now(), "statusChangedById" = $2, "updatedAt" = now() WHERE "organizationId" = $1`, orgId, admin.id)), null);
      assert.deepEqual(await verdict(orgId), [false, false]);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrganizationSubscription" SET "status" = 'ACTIVE', "statusChangedAt" = now(), "statusChangedById" = $2, "updatedAt" = now() WHERE "organizationId" = $1`, orgId, admin.id)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "PlanModule" SET "isActive" = false, "updatedAt" = now() WHERE "planId" = $1`, planId)), null);
      assert.deepEqual(await verdict(orgId), [false, false]);
      const exceptionId = await grant(rt, orgId);
      assert.deepEqual(await verdict(orgId), [true, true], "the exception entitles while the plan's entitlement is off");
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "revokedAt" = now(), "revokedById" = $2, "revokeReason" = 'The pilot ended' WHERE "id" = $1`, exceptionId, admin.id)), null);
      assert.deepEqual(await verdict(orgId), [false, false]);
      assert.equal(await h.failure(setActivation(rt, orgId, false)), null);
    });
  });

  // ---- the data shape that the live database has -------------------------------------------------------------------------------------------------
  describe("the data shape of an installation that existed before subscriptions", () => {
    test("an organization given the LEGACY_FULL plan and ATTENDANCE activated (what the backfill did, and what the test fixtures do) is entitled, activated and effective", async () => {
      const { organization } = await h.createOrganization(`Legacy ${id("o")}`, "HQ");
      assert.deepEqual(await verdict(organization.id), [true, true]);
      const [subscription] = await h.sql(`SELECT s."status", s."assignedAt", p."code" AS "plan" FROM "OrganizationSubscription" s JOIN "SubscriptionPlan" p ON p."id" = s."planId" WHERE s."organizationId" = $1`, organization.id);
      assert.equal(subscription.status, "ACTIVE");
      assert.equal(subscription.plan, "LEGACY_FULL");
      assert.ok(subscription.assignedAt);
      const [module] = await h.sql(`SELECT "isEnabled", "activatedAt" FROM "OrganizationModule" WHERE "organizationId" = $1`, organization.id);
      assert.equal(module.isEnabled, true);
      assert.ok(module.activatedAt, "an activation carries its time");
    });

    test("the catalog the installation ships with: ATTENDANCE (active) and the plan LEGACY_FULL (active) that includes it through an ACTIVE entitlement", async () => {
      const [row] = await h.sql(
        `SELECT m."isActive" AS "module", p."isActive" AS "plan", pm."isActive" AS "entitlement"
           FROM "Module" m JOIN "PlanModule" pm ON pm."moduleId" = m."id" JOIN "SubscriptionPlan" p ON p."id" = pm."planId" WHERE m."code" = 'ATTENDANCE' AND p."code" = 'LEGACY_FULL'`,
      );
      assert.deepEqual({ ...row }, { module: true, plan: true, entitlement: true });
    });

    test("the structure carries the new objects: the two functions, the four triggers, the two CHECKs and the columns", async () => {
      const [objects] = await h.sql(`SELECT
          (SELECT count(*)::int FROM pg_proc WHERE pronamespace = current_schema()::regnamespace AND proname IN ('organization_module_entitled', 'organization_module_effective')) AS functions,
          (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = current_schema()::regnamespace AND NOT t.tgisinternal
             AND t.tgname IN ('Module_code_is_stable', 'SubscriptionPlan_code_is_stable', 'OrganizationSubscription_plan_must_be_active', 'OrganizationModule_activation_requires_entitlement')) AS triggers,
          (SELECT count(*)::int FROM pg_constraint WHERE connamespace = current_schema()::regnamespace AND conname IN ('OrganizationSubscription_status_check', 'OrganizationModule_activated_has_time')) AS checks,
          (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = current_schema() AND (table_name, column_name) IN
             (('Module', 'isActive'), ('SubscriptionPlan', 'isActive'), ('PlanModule', 'isActive'), ('PlanModule', 'updatedAt'), ('OrganizationSubscription', 'status'), ('OrganizationSubscription', 'assignedAt'),
              ('OrganizationSubscription', 'assignedById'), ('OrganizationSubscription', 'statusChangedAt'), ('OrganizationSubscription', 'statusChangedById'), ('OrganizationModule', 'activatedAt'), ('OrganizationModule', 'changedById'))) AS columns`);
      assert.deepEqual({ ...objects }, { functions: 2, triggers: 4, checks: 2, columns: 11 });
    });
  });
});
