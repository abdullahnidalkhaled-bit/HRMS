// SUBSCRIPTION PLANS AND OPTIONAL MODULES (Phase 10). Three SEPARATE facts decide whether an Organization can use an optional module (today only ATTENDANCE):
// its plan (or an explicit exception) ENTITLES it, and a SUPER_ADMIN has ACTIVATED it. Assigning a plan activates nothing; an exception entitles without activating; a plan
// that drops the module makes it unavailable AT ONCE and keeps the activation; an unavailable module blocks EVERY operation of it - historical reads included - while the data
// is never deleted and the cleanup job keeps running. Everything is SUPER_ADMIN-only and audited in the transaction of the change. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

let planCounter = 0;

describe("subscription plans and modules", () => {
  let w;
  let service;

  before(async () => {
    await h.start();
    service = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.service.js"));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset(); // truncates the Organizations and, with them, every subscription / activation / exception row; the catalog (Module, plans) stays
    // the plans that earlier tests made are removed (the owner role can: the application role can never delete one); LEGACY_FULL is part of the installation
    await h.exec(`DELETE FROM "PlanModule" WHERE "planId" IN (SELECT "id" FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL')`);
    await h.exec(`DELETE FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL'`);
    w = await seedWorld({ passwords: false });
  });

  const sa = () => w.superAdmin;
  const newCode = (prefix = "PLAN") => `${prefix}_${++planCounter}`;
  const createPlan = (moduleCodes, code = newCode(), extra = {}) => h.req(sa(), "post", "/api/subscription-plans", { code, name: `Plan ${code}`, moduleCodes, ...extra });
  const assign = (organizationId, planId) => h.req(sa(), "put", `/api/organizations/${organizationId}/subscription`, { planId });
  const enable = (organizationId, isEnabled, code = "ATTENDANCE") => h.req(sa(), "put", `/api/organizations/${organizationId}/modules/${code}`, { isEnabled });
  const grant = (organizationId, reason = "Pilot customer: attendance for 2026", code = "ATTENDANCE") => h.req(sa(), "post", `/api/organizations/${organizationId}/modules/${code}/exception`, { reason });
  const revoke = (organizationId, reason = "The pilot ended", code = "ATTENDANCE") => h.req(sa(), "delete", `/api/organizations/${organizationId}/modules/${code}/exception`, { reason });
  const modulesOf = async (organizationId) => (await h.req(sa(), "get", `/api/organizations/${organizationId}/modules`)).body.data.find((m) => m.code === "ATTENDANCE");
  const effective = async (organizationId) => (await h.sql(`SELECT "organization_module_effective"($1, 'ATTENDANCE') AS "effective"`, organizationId))[0].effective;
  const audit = (where = {}) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  const count = async (table, where = "true") => (await h.sql(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`))[0].n;

  // An Organization with a unit, an ADMIN, a MANAGER and an EMPLOYEE and NO plan and NO activated module - what POST /api/organizations plus the first unit gives.
  async function bareOrganization(name = "Bare Company") {
    const { organization, unit } = await h.createOrganization(name, "HQ", { modules: false });
    return {
      organization,
      unit,
      admin: await h.createUser("ADMIN", null, { organizationId: organization.id }),
      manager: await h.createUser("MANAGER", unit.id),
      employee: await h.createUser("EMPLOYEE", unit.id),
    };
  }
  const checkIn = (user) => h.req(user, "post", "/api/attendance/check-in");

  describe("only a SUPER_ADMIN reaches any of it", () => {
    const routes = (organizationId) => [
      ["get", "/api/subscription-plans"],
      ["post", "/api/subscription-plans", { code: "SNEAKY_PLAN", name: "Sneaky", moduleCodes: ["ATTENDANCE"] }],
      ["get", `/api/organizations/${organizationId}/subscription`],
      ["put", `/api/organizations/${organizationId}/subscription`, { planId: null }],
      ["get", `/api/organizations/${organizationId}/modules`],
      ["put", `/api/organizations/${organizationId}/modules/ATTENDANCE`, { isEnabled: false }],
      ["post", `/api/organizations/${organizationId}/modules/ATTENDANCE/exception`, { reason: "Because I say so" }],
      ["delete", `/api/organizations/${organizationId}/modules/ATTENDANCE/exception`, { reason: "Because I say so" }],
    ];
    const state = async () =>
      JSON.stringify({
        plans: await h.ctx.prisma.subscriptionPlan.findMany({ orderBy: { id: "asc" } }),
        planModules: await h.ctx.prisma.planModule.findMany({ orderBy: [{ planId: "asc" }, { moduleId: "asc" }] }),
        subscriptions: await h.ctx.prisma.organizationSubscription.findMany({ orderBy: { id: "asc" } }),
        modules: await h.ctx.prisma.organizationModule.findMany({ orderBy: { id: "asc" } }),
        exceptions: await h.ctx.prisma.organizationModuleException.findMany({ orderBy: { id: "asc" } }),
        audit: JSON.stringify(await h.snapshot({ ignoreDenials: true })),
      });

    test("an ADMIN, a MANAGER and an EMPLOYEE - of the very Organization - get 403 on every route, and an anonymous caller 401; nothing changes", async () => {
      const before = await state();
      for (const actor of [w.admin, w.manager, w.employee]) {
        for (const [method, route, body] of routes(w.organization.id)) {
          const res = await h.req(actor, method, route, body);
          assert.equal(res.status, 403, `${actor.role} ${method} ${route}`);
          assert.equal(res.body.error.code, "FORBIDDEN");
        }
      }
      for (const [method, route, body] of routes(w.organization.id)) assert.equal((await h.req(null, method, route, body)).status, 401, `anonymous ${method} ${route}`);
      assert.equal(await state(), before, "not one row changed");
    });

    test("an ADMIN of ANOTHER Organization gets the same 403, for any Organization id; the routes never confirm that an Organization exists to a caller who may not use them", async () => {
      const other = await bareOrganization("Other Company");
      for (const target of [w.organization.id, other.organization.id, "00000000-0000-4000-8000-000000000000"]) {
        for (const [method, route, body] of routes(target)) assert.equal((await h.req(other.admin, method, route, body)).status, 403, `${method} ${route}`);
      }
    });

    test("the SUPER_ADMIN is answered on all of them (the platform identity is the only caller)", async () => {
      const other = await bareOrganization("Platform Target");
      const plan = (await createPlan(["ATTENDANCE"])).body;
      assert.equal((await h.req(sa(), "get", "/api/subscription-plans")).status, 200);
      assert.equal((await h.req(sa(), "get", `/api/organizations/${other.organization.id}/subscription`)).status, 200);
      assert.equal((await assign(other.organization.id, plan.id)).status, 200);
      assert.equal((await h.req(sa(), "get", `/api/organizations/${other.organization.id}/modules`)).status, 200);
      assert.equal((await enable(other.organization.id, true)).status, 200);
      assert.equal((await grant(other.organization.id)).status, 201);
      assert.equal((await revoke(other.organization.id)).status, 200);
    });

    test("an ADMIN is refused at the route (403, nothing happens); a caller that gets past the route is refused by the policy, audited with the rule - and no body is copied into it", async () => {
      assert.equal((await h.req(w.admin, "put", `/api/organizations/${w.organization.id}/modules/ATTENDANCE`, { isEnabled: false })).status, 403);
      assert.ok(await effective(w.organization.id), "the module is still available");
      // the service decides for itself too: the same refusal, written to the audit trail
      const subscriptions = require(path.join(h.ROOT, "src", "modules", "subscriptions", "subscriptions.service.js"));
      const actor = { id: w.admin.id, role: "ADMIN", organizationId: w.organization.id };
      let refusal;
      try {
        await subscriptions.setModuleEnabled(actor, w.organization.id, "ATTENDANCE", { isEnabled: false });
      } catch (err) {
        refusal = err;
      }
      assert.equal(refusal?.status, 403);
      const [row] = await audit({ action: "ORGANIZATION_MODULE_CHANGE_DENIED" });
      assert.ok(row, "the refusal is on the trail");
      assert.deepEqual([row.actorId, row.reason], [w.admin.id, "NOT_A_PLATFORM_ADMIN"]);
      assert.equal(row.before, null);
      assert.equal(row.after, null);
      assert.ok(await effective(w.organization.id), "and the module is still available");
    });
  });

  describe("plans", () => {
    test("a plan is created with the modules it includes (none, or ATTENDANCE), listed, and read back with them", async () => {
      const bare = (await createPlan([], "BARE_CORE", { description: "Only the core capabilities" })).body;
      const full = (await createPlan(["ATTENDANCE"], "WITH_ATTENDANCE")).body;
      assert.deepEqual([bare.code, bare.moduleCodes, bare.description], ["BARE_CORE", [], "Only the core capabilities"]);
      assert.deepEqual(full.moduleCodes, ["ATTENDANCE"]);
      const listed = (await h.req(sa(), "get", "/api/subscription-plans")).body;
      const list = listed.data;
      assert.deepEqual(list.map((p) => p.code), ["BARE_CORE", "LEGACY_FULL", "WITH_ATTENDANCE"]);
      assert.equal(listed.meta.total, 3, "the list is paginated");
      assert.deepEqual([bare.isActive, full.isActive], [true, true], "a new plan is offered");
      assert.deepEqual(full.entitlements, [{ code: "ATTENDANCE", isActive: true }]);
      assert.deepEqual(list.find((p) => p.code === "LEGACY_FULL").moduleCodes, ["ATTENDANCE"], "the plan that existing Organizations keep");
    });

    test("a duplicate code is 409 PLAN_CODE_EXISTS, an unknown module is 400 INVALID_MODULE, and nothing is left behind by either", async () => {
      await createPlan(["ATTENDANCE"], "TAKEN_CODE");
      const before = [await count("SubscriptionPlan"), await count("PlanModule")];
      const duplicate = await createPlan([], "TAKEN_CODE");
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.body.error.code, "PLAN_CODE_EXISTS");
      const unknown = await createPlan(["ATTENDANCE", "PAYROLL"], "NO_SUCH_MODULE");
      assert.equal(unknown.status, 400);
      assert.equal(unknown.body.error.code, "INVALID_MODULE");
      assert.deepEqual([await count("SubscriptionPlan"), await count("PlanModule")], before, "the plan and its rows are one transaction");
    });

    test("the request is validated (strict): a lower-case or malformed code, a missing name or module list, an unknown field are 400", async () => {
      for (const bad of [
        { code: "lower_case", name: "x y", moduleCodes: [] },
        { code: "1STARTS_WITH_DIGIT", name: "x y", moduleCodes: [] },
        { code: "A", name: "x y", moduleCodes: [] },
        { code: "OK_CODE", moduleCodes: [] },
        { code: "OK_CODE", name: "x y" },
        { code: "OK_CODE", name: "x y", moduleCodes: [], id: "00000000-0000-4000-8000-000000000000" },
        { code: "OK_CODE", name: "x y", moduleCodes: ["lower"] },
      ]) {
        const res = await h.req(sa(), "post", "/api/subscription-plans", bad);
        assert.equal(res.status, 400, JSON.stringify(bad));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
    });

    test("a plan is NEVER DELETED and its code never changes: the API has no PUT or DELETE for one (404), the application role cannot delete or re-code it (42501) - nor can anybody delete what an Organization points at", async () => {
      const plan = (await createPlan(["ATTENDANCE"], "FIXED_PLAN")).body;
      // a plan is described and offered or withdrawn (PATCH, see the plans file), never replaced or removed
      for (const [method, body] of [["put", { name: "Changed", moduleCodes: [] }], ["delete", undefined]]) {
        assert.equal((await h.req(sa(), method, `/api/subscription-plans/${plan.id}`, body)).status, 404, method);
      }
      const rt = h.runtimeClient("plans");
      for (const statement of [
        `UPDATE "SubscriptionPlan" SET "code" = 'OTHER_CODE' WHERE "id" = $1`, // the code is an identifier: not a column it may change
        `UPDATE "SubscriptionPlan" SET "createdAt" = now() WHERE "id" = $1`,
        `DELETE FROM "SubscriptionPlan" WHERE "id" = $1`,
        `DELETE FROM "PlanModule" WHERE "planId" = $1`,
        `UPDATE "PlanModule" SET "moduleId" = "moduleId" WHERE "planId" = $1`, // an entitlement is switched on and off, never re-pointed
      ]) {
        assert.equal((await h.failure(rt.$executeRawUnsafe(statement, plan.id)))?.code, "42501", statement);
      }
      const stored = await h.ctx.prisma.subscriptionPlan.findUnique({ where: { id: plan.id } });
      assert.deepEqual([stored.name, stored.code], ["Plan FIXED_PLAN", "FIXED_PLAN"]);
      // an Organization on it: the foreign key keeps the plan even for the owner role
      const company = await bareOrganization("Fixed Plan Co");
      await assign(company.organization.id, plan.id);
      // RESTRICT (not NO ACTION): PostgreSQL answers restrict_violation, 23001
      assert.equal((await h.failure(h.exec(`DELETE FROM "SubscriptionPlan" WHERE "id" = $1`, plan.id)))?.code, "23001");
    });

    test("creating a plan is audited (no Organization, the SUPER_ADMIN as the actor, the code and the module codes)", async () => {
      const plan = (await createPlan(["ATTENDANCE"], "AUDITED_PLAN")).body;
      const [row] = await audit({ action: "SUBSCRIPTION_PLAN_CREATED" });
      assert.deepEqual([row.entityId, row.actorId, row.organizationId, row.after.code, row.after.moduleCodes], [plan.id, sa().id, null, "AUDITED_PLAN", ["ATTENDANCE"]]);
    });
  });

  describe("the subscription of an Organization: assigning a plan ACTIVATES NOTHING", () => {
    test("a new Organization has no plan and no module: nothing is entitled, activated or available", async () => {
      const company = await bareOrganization();
      const subscription = (await h.req(sa(), "get", `/api/organizations/${company.organization.id}/subscription`)).body;
      assert.equal(subscription.plan, null);
      assert.equal(subscription.status, null, "no subscription row at all");
      assert.deepEqual(subscription.modules, [
        { code: "ATTENDANCE", name: "Attendance", catalogActive: true, planIncludes: false, activeException: null, entitled: false, enabled: false, activatedAt: null, effective: false },
      ]);
    });

    test("assigning a plan that INCLUDES attendance entitles the Organization and nothing more: attendance stays unavailable until a SUPER_ADMIN activates it", async () => {
      const company = await bareOrganization();
      const plan = (await createPlan(["ATTENDANCE"])).body;
      const assigned = await assign(company.organization.id, plan.id);
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
      assert.equal(assigned.body.plan.code, plan.code);
      assert.equal(assigned.body.status, "ACTIVE", "a first assignment creates an ACTIVE subscription");
      assert.deepEqual([assigned.body.assignedBy.id, assigned.body.assignedAt instanceof Date || typeof assigned.body.assignedAt === "string"], [sa().id, true], "who and when");
      assert.deepEqual(assigned.body.modules[0], { code: "ATTENDANCE", name: "Attendance", catalogActive: true, planIncludes: true, activeException: null, entitled: true, enabled: false, activatedAt: null, effective: false });
      assert.equal(await count("OrganizationModule", `"organizationId" = '${company.organization.id}'`), 0, "no activation row was written by the assignment");
      const refused = await checkIn(company.employee);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error.code, "MODULE_NOT_AVAILABLE");

      assert.equal((await enable(company.organization.id, true)).status, 200);
      const activated = await modulesOf(company.organization.id);
      assert.deepEqual([activated.effective, activated.enabled, activated.activatedAt !== null], [true, true, true]);
      const stored = await h.ctx.prisma.organizationModule.findFirst({ where: { organizationId: company.organization.id } });
      assert.equal(stored.changedById, sa().id, "the activation records who made it");
      assert.equal((await checkIn(company.employee)).status, 201, "now attendance works");
    });

    test("activating a module the plan does NOT include is refused (409 MODULE_NOT_ENTITLED): nothing is written, it stays unavailable - and only an exception makes it possible", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      const plan = (await createPlan([])).body;
      await assign(id, plan.id);
      const auditBefore = await count("AuditLog", `"entity" = 'OrganizationModule'`);
      const refused = await enable(id, true);
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.error.code, "MODULE_NOT_ENTITLED");
      assert.equal(await count("OrganizationModule", `"organizationId" = '${id}'`), 0, "no activation row was written");
      assert.equal(await count("AuditLog", `"entity" = 'OrganizationModule'`), auditBefore, "and none audited");
      assert.equal((await checkIn(company.employee)).body.error.code, "MODULE_NOT_AVAILABLE");
      assert.equal(await effective(id), false);
      // the database refuses it for every writer too (the owner role included)
      const direct = await h.failure(h.exec(`INSERT INTO "OrganizationModule" ("id", "organizationId", "moduleId", "isEnabled", "activatedAt", "updatedAt") SELECT gen_random_uuid()::text, $1, "id", true, now(), now() FROM "Module" WHERE "code" = 'ATTENDANCE'`, id));
      assert.equal(direct?.code, "23514");
      // an exception ENTITLES (it activates nothing); then, and only then, the activation is accepted
      assert.equal((await grant(id)).status, 201);
      assert.deepEqual([(await modulesOf(id)).entitled, (await modulesOf(id)).enabled], [true, false]);
      assert.equal((await enable(id, true)).status, 200);
      assert.equal(await effective(id), true);
    });

    test("the refusal names the reason: no subscription or no plan, a suspended subscription, an inactive organization - each its own 409", async () => {
      const bare = await bareOrganization("Refusals Co");
      const noSubscription = await enable(bare.organization.id, true);
      assert.deepEqual([noSubscription.status, noSubscription.body.error.code], [409, "SUBSCRIPTION_REQUIRED"]);
      const withPlan = (await createPlan(["ATTENDANCE"])).body;
      await assign(bare.organization.id, withPlan.id);
      await assign(bare.organization.id, null);
      assert.equal((await enable(bare.organization.id, true)).body.error.code, "SUBSCRIPTION_REQUIRED", "a subscription row without a plan is no subscription");
      await assign(bare.organization.id, withPlan.id);
      const suspended = await h.req(sa(), "patch", `/api/organizations/${bare.organization.id}/subscription`, { status: "SUSPENDED", reason: "Payment dispute, pending review" });
      assert.equal(suspended.status, 200, JSON.stringify(suspended.body));
      assert.deepEqual([(await enable(bare.organization.id, true)).status, (await enable(bare.organization.id, true)).body.error.code], [409, "SUBSCRIPTION_SUSPENDED"]);
      await h.req(sa(), "patch", `/api/organizations/${bare.organization.id}/subscription`, { status: "ACTIVE", reason: "Dispute resolved" });
      await h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, bare.organization.id);
      assert.deepEqual([(await enable(bare.organization.id, true)).status, (await enable(bare.organization.id, true)).body.error.code], [409, "ORGANIZATION_INACTIVE"]);
      await h.exec(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, bare.organization.id);
      assert.equal((await enable(bare.organization.id, true)).status, 200, "entitled again: the activation is accepted");
    });

    test("deactivating takes attendance away at once, and re-activating brings it back", async () => {
      const company = await bareOrganization();
      await assign(company.organization.id, (await createPlan(["ATTENDANCE"])).body.id);
      await enable(company.organization.id, true);
      assert.equal((await checkIn(company.employee)).status, 201);
      await enable(company.organization.id, false);
      assert.equal((await h.req(company.employee, "post", "/api/attendance/check-out")).body.error.code, "MODULE_NOT_AVAILABLE");
      assert.equal((await h.req(company.employee, "get", "/api/attendance/me")).body.error.code, "MODULE_NOT_AVAILABLE");
      await enable(company.organization.id, true);
      assert.equal((await h.req(company.employee, "post", "/api/attendance/check-out")).status, 200, "the open session was kept, and can be closed");
    });

    test("moving to another plan, taking the plan away (planId null), and assigning the same plan again: the last two change or audit nothing", async () => {
      const company = await bareOrganization();
      const first = (await createPlan(["ATTENDANCE"])).body;
      const second = (await createPlan([])).body;
      await assign(company.organization.id, first.id);
      assert.equal((await assign(company.organization.id, first.id)).status, 200);
      assert.equal(await count("AuditLog", `"entity" = 'OrganizationSubscription'`), 1, "assigning the same plan again is a no-op");
      assert.equal((await assign(company.organization.id, second.id)).body.plan.code, second.code);
      const removed = await assign(company.organization.id, null);
      assert.equal(removed.status, 200);
      assert.equal(removed.body.plan, null);
      assert.equal((await assign(company.organization.id, null)).status, 200);
      const rows = await audit({ entity: "OrganizationSubscription" });
      assert.deepEqual(rows.map((r) => [r.action, r.before.planCode, r.after.planCode]), [
        ["ORGANIZATION_SUBSCRIPTION_ASSIGNED", null, first.code],
        ["ORGANIZATION_SUBSCRIPTION_CHANGED", first.code, second.code],
        ["ORGANIZATION_SUBSCRIPTION_REMOVED", second.code, null],
      ]);
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${company.organization.id}'`), 1, "one subscription row per Organization, ever");
    });

    test("an unknown Organization, plan or module is 404; a malformed id or flag is 400", async () => {
      const ghost = "00000000-0000-4000-8000-000000000000";
      const company = await bareOrganization();
      assert.equal((await assign(ghost, null)).status, 404);
      assert.equal((await assign(company.organization.id, ghost)).status, 404);
      assert.equal((await h.req(sa(), "get", `/api/organizations/${ghost}/subscription`)).status, 404);
      assert.equal((await h.req(sa(), "get", `/api/organizations/${ghost}/modules`)).status, 404);
      assert.equal((await enable(ghost, true)).status, 404);
      assert.equal((await enable(company.organization.id, true, "PAYROLL")).status, 404);
      assert.equal((await grant(ghost)).status, 404);
      assert.equal((await grant(company.organization.id, undefined, "PAYROLL")).status, 404);
      assert.equal((await revoke(ghost)).status, 404);
      for (const response of [
        await h.req(sa(), "put", `/api/organizations/${company.organization.id}/subscription`, {}),
        await h.req(sa(), "put", `/api/organizations/${company.organization.id}/subscription`, { planId: "not-a-uuid" }),
        await h.req(sa(), "put", `/api/organizations/${company.organization.id}/subscription`, { planId: null, plan: "x" }),
        await h.req(sa(), "put", `/api/organizations/not-a-uuid/subscription`, { planId: null }),
        await h.req(sa(), "put", `/api/organizations/${company.organization.id}/modules/ATTENDANCE`, { isEnabled: "yes" }),
        await h.req(sa(), "put", `/api/organizations/${company.organization.id}/modules/attendance`, { isEnabled: true }),
        await h.req(sa(), "put", `/api/organizations/${company.organization.id}/modules/ATTENDANCE`, {}),
      ]) {
        assert.equal(response.status, 400, JSON.stringify(response.body));
      }
    });
  });

  describe("availability = ACTIVATED and ENTITLED: the whole truth table, through the API and the database function", () => {
    const planStates = ["in-plan", "not-in-plan"];
    const activationStates = ["activated", "deactivated", "never-activated"];
    const exceptionStates = ["exception", "no-exception"];
    for (const planState of planStates) {
      for (const activationState of activationStates) {
        for (const exceptionState of exceptionStates) {
          const expected = activationState === "activated" && (planState === "in-plan" || exceptionState === "exception");
          test(`${planState} / ${activationState} / ${exceptionState} -> ${expected ? "AVAILABLE" : "unavailable"}`, async () => {
            const company = await bareOrganization(`Truth ${planState} ${activationState} ${exceptionState}`);
            const id = company.organization.id;
            await assign(id, (await createPlan(planState === "in-plan" ? ["ATTENDANCE"] : [])).body.id);
            // A module is ACTIVATED only while the organization is entitled to it, so a state "activated without entitlement" is reached the way it arises in life: activated while an
            // exception entitled it, which is then revoked (the activation is KEPT). `exception` states keep it.
            const needsExceptionToActivate = planState === "not-in-plan" && activationState !== "never-activated";
            if (exceptionState === "exception" || needsExceptionToActivate) assert.equal((await grant(id)).status, 201);
            if (activationState !== "never-activated") {
              assert.equal((await enable(id, true)).status, 200);
              if (activationState === "deactivated") assert.equal((await enable(id, false)).status, 200);
            }
            if (exceptionState === "no-exception" && needsExceptionToActivate) assert.equal((await revoke(id)).status, 200);

            const m = await modulesOf(id);
            assert.deepEqual(
              [m.planIncludes, Boolean(m.activeException), m.entitled, m.enabled, m.effective],
              [planState === "in-plan", exceptionState === "exception", planState === "in-plan" || exceptionState === "exception", activationState === "activated", expected],
            );
            assert.equal(await effective(id), expected, "the database function says the same");
            const attendance = await checkIn(company.employee);
            assert.equal(attendance.status, expected ? 201 : 403, `attendance: ${JSON.stringify(attendance.body)}`);
            if (!expected) assert.equal(attendance.body.error.code, "MODULE_NOT_AVAILABLE");
          });
        }
      }
    }
  });

  describe("exceptions", () => {
    test("an exception ENTITLES without activating: on a plan that lacks the module it makes the module entitled, still unavailable until a SUPER_ADMIN activates it - and without a subscription that has a plan it grants NOTHING (fails closed)", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      const granted = await grant(id, "Pilot customer: attendance for 2026");
      assert.equal(granted.status, 201, JSON.stringify(granted.body));
      assert.deepEqual([granted.body.moduleCode, granted.body.reason], ["ATTENDANCE", "Pilot customer: attendance for 2026"]);
      // no subscription at all: the exception is recorded, and entitles nothing
      let m = await modulesOf(id);
      assert.deepEqual([m.activeException !== null, m.entitled, m.enabled, m.effective], [true, false, false, false]);
      assert.equal((await enable(id, true)).body.error.code, "SUBSCRIPTION_REQUIRED");
      // a subscription whose plan does NOT include the module: now the exception entitles
      await assign(id, (await createPlan([])).body.id);
      m = await modulesOf(id);
      assert.deepEqual([m.planIncludes, m.entitled, m.enabled, m.effective], [false, true, false, false]);
      assert.equal((await checkIn(company.employee)).body.error.code, "MODULE_NOT_AVAILABLE", "entitled is not activated");
      assert.equal((await enable(id, true)).status, 200);
      assert.equal((await checkIn(company.employee)).status, 201);
    });

    test("one ACTIVE exception per Organization and module: a second grant is 409 MODULE_EXCEPTION_EXISTS, also under concurrency (one wins)", async () => {
      const company = await bareOrganization();
      assert.equal((await grant(company.organization.id)).status, 201);
      const again = await grant(company.organization.id, "A second pilot reason");
      assert.equal(again.status, 409);
      assert.equal(again.body.error.code, "MODULE_EXCEPTION_EXISTS");
      const racing = await bareOrganization("Racing Co");
      const answers = await Promise.all(Array.from({ length: 5 }, (_, n) => grant(racing.organization.id, `Concurrent reason ${n}`)));
      assert.deepEqual(answers.map((a) => a.status).sort(), [201, 409, 409, 409, 409]);
      assert.equal(await count("OrganizationModuleException", `"organizationId" = '${racing.organization.id}'`), 1);
    });

    test("revoking ends the entitlement but the row STAYS (who, when, why), a second revocation is 404, and a new grant is a new row", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      await assign(id, (await createPlan([])).body.id); // a subscription whose plan lacks the module: the exception is what entitles it
      const granted = (await grant(id)).body;
      assert.equal((await enable(id, true)).status, 200, "entitled by the exception: the activation is accepted");
      assert.equal(await effective(id), true);
      const revoked = await revoke(id, "The pilot ended on schedule");
      assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
      assert.equal(revoked.body.id, granted.id);
      assert.equal(await effective(id), false, "entitlement gone, activation kept");
      assert.equal((await modulesOf(id)).enabled, true);
      const stored = await h.ctx.prisma.organizationModuleException.findUnique({ where: { id: granted.id } });
      assert.deepEqual([stored.grantedById, stored.revokedById, stored.revokeReason, stored.reason], [sa().id, sa().id, "The pilot ended on schedule", "Pilot customer: attendance for 2026"]);
      assert.ok(stored.revokedAt instanceof Date);
      assert.equal((await revoke(id)).status, 404, "nothing active is left to revoke");
      assert.equal((await grant(id, "A second pilot, later")).status, 201);
      assert.equal(await count("OrganizationModuleException", `"organizationId" = '${id}'`), 2, "the history of grants is kept");
      assert.equal(await effective(id), true);
    });

    test("two concurrent revocations: one revokes, the other finds nothing (404); exactly one audit row", async () => {
      const company = await bareOrganization();
      await grant(company.organization.id);
      const answers = await Promise.all([revoke(company.organization.id, "First reason"), revoke(company.organization.id, "Second reason")]);
      assert.deepEqual(answers.map((a) => a.status).sort(), [200, 404]);
      assert.equal(await count("AuditLog", `"action" = 'MODULE_EXCEPTION_REVOKED'`), 1);
    });

    test("an exception is NEVER deleted: not by the application role (42501), not by the owner either (the trigger), and a revoked row cannot be edited again", async () => {
      const company = await bareOrganization();
      const granted = (await grant(company.organization.id)).body;
      await revoke(company.organization.id);
      const rt = h.runtimeClient("exceptions");
      assert.equal((await h.failure(rt.$executeRawUnsafe(`DELETE FROM "OrganizationModuleException" WHERE "id" = $1`, granted.id)))?.code, "42501");
      assert.equal((await h.failure(rt.$executeRawUnsafe(`UPDATE "OrganizationModuleException" SET "reason" = 'Edited' WHERE "id" = $1`, granted.id)))?.code, "42501", "the reason is not a column it may change");
      const asOwner = await h.failure(h.exec(`DELETE FROM "OrganizationModuleException" WHERE "id" = $1`, granted.id));
      assert.equal(asOwner?.code, "23514");
      assert.match(asOwner.message, /cannot be deleted/);
      const again = await h.failure(h.exec(`UPDATE "OrganizationModuleException" SET "revokeReason" = 'Rewritten history' WHERE "id" = $1`, granted.id));
      assert.equal(again?.code, "23514");
      assert.equal((await h.ctx.prisma.organizationModuleException.findUnique({ where: { id: granted.id } })).revokeReason, "The pilot ended");
    });

    test("the reason is required and bounded (3 to 500 characters) for a grant and for a revocation; nothing is written by a refused request", async () => {
      const company = await bareOrganization();
      for (const reason of [undefined, "", "ab", "x".repeat(501), 42]) {
        for (const method of ["post", "delete"]) {
          const res = await h.req(sa(), method, `/api/organizations/${company.organization.id}/modules/ATTENDANCE/exception`, reason === undefined ? {} : { reason });
          assert.equal(res.status, 400, `${method} ${JSON.stringify(reason)?.slice(0, 20)}`);
        }
      }
      assert.equal(await count("OrganizationModuleException"), 0);
    });
  });

  describe("a plan that DROPS attendance: unavailable at once - every route, historical reads included - activation kept, data never deleted, and restored without re-activating", () => {
    test("employee, manager and ADMIN are all answered 403 MODULE_NOT_AVAILABLE on every attendance route; the activation row and the data are intact; the old plan brings it all back", async () => {
      const id = w.organization.id;
      const closed = await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 8 });
      const open = await h.seedSession(w.peer, { checkedInHoursAgo: 2 });
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 200, "before: a historical read works");
      assert.equal((await h.req(w.admin, "get", "/api/attendance")).body.meta.total, 2);
      const activation = await h.ctx.prisma.organizationModule.findFirst({ where: { organizationId: id } });
      assert.equal(activation.isEnabled, true);
      const attendanceRows = JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }));
      const auditRows = await count("AuditLog");

      const without = (await createPlan([], newCode("NO_ATT"))).body;
      assert.equal((await assign(id, without.id)).status, 200);

      const blocked = async (label, response) => {
        assert.equal(response.status, 403, `${label}: ${JSON.stringify(response.body)}`);
        assert.equal(response.body.error.code, "MODULE_NOT_AVAILABLE", label);
      };
      await blocked("employee check-in", await h.req(w.outsider, "post", "/api/attendance/check-in"));
      await blocked("employee check-out", await h.req(w.peer, "post", "/api/attendance/check-out"));
      await blocked("employee reads their own history", await h.req(w.employee, "get", "/api/attendance/me"));
      await blocked("manager check-in", await h.req(w.manager, "post", "/api/attendance/check-in"));
      await blocked("manager reads their own", await h.req(w.manager, "get", "/api/attendance/me"));
      await blocked("manager reads the team's", await h.req(w.manager, "get", "/api/attendance"));
      await blocked("ADMIN reads the Organization's", await h.req(w.admin, "get", "/api/attendance"));
      await blocked("ADMIN corrects a session", await h.req(w.admin, "patch", `/api/attendance/${closed.id}`, { checkOutAt: new Date(closed.checkInAt.getTime() + 3600_000).toISOString(), reason: "Fixing the clock" }));
      await blocked("ADMIN closes an open session", await h.req(w.admin, "patch", `/api/attendance/${open.id}`, { checkOutAt: new Date().toISOString(), reason: "Closing it for the employee" }));
      for (const actor of [w.superAdmin]) assert.equal((await h.req(actor, "get", "/api/attendance")).status, 403, "the platform identity: the role refusal, as ever");

      assert.equal(JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })), attendanceRows, "not one session changed, none deleted");
      const kept = await h.ctx.prisma.organizationModule.findFirst({ where: { organizationId: id } });
      assert.deepEqual([kept.isEnabled, kept.updatedAt.getTime()], [true, activation.updatedAt.getTime()], "the ACTIVATION is kept, untouched");
      assert.equal(await effective(id), false);
      assert.equal(await count("AuditLog", `"action" LIKE 'ATTENDANCE_%' AND "action" NOT LIKE '%DENIED'`), 0, "a blocked operation is not an attendance event");
      assert.ok((await count("AuditLog")) >= auditRows, "the trail only grows");

      // the old plan again: available at once, with no one activating anything
      const legacy = (await h.req(sa(), "get", "/api/subscription-plans")).body.data.find((p) => p.code === "LEGACY_FULL");
      assert.equal((await assign(id, legacy.id)).status, 200);
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 200);
      assert.equal((await h.req(w.admin, "get", "/api/attendance")).body.meta.total, 2);
      assert.equal((await h.req(w.outsider, "post", "/api/attendance/check-in")).status, 201);
      assert.equal((await h.req(w.peer, "post", "/api/attendance/check-out")).status, 200);
    });

    test("the DATABASE refuses a NEW session while the module is unavailable, whoever writes it (the owner role included); a session of the history is not judged", async () => {
      const id = w.organization.id;
      await assign(id, (await createPlan([])).body.id);
      const refused = await h.failure(h.seedSession(w.peer, { checkedInHoursAgo: 0 }));
      assert.equal(refused?.code, "23514");
      assert.match(refused.message, /attendance module is not available/);
      assert.equal(await count("Attendance"), 0);
      await h.seedSession(w.peer, { checkedInHoursAgo: 30, workedHours: 8 }); // before the cutover of the snapshots: history
      assert.equal(await count("Attendance"), 1);
    });

    test("the CLEANUP job is not gated: a forgotten session of an Organization without the module is still closed by the system (and audited)", async () => {
      const company = await bareOrganization("No Module Co");
      const forgotten = await h.seedSession(company.employee, { checkedInHoursAgo: 40 });
      assert.equal(await effective(company.organization.id), false);
      const result = await service.closeStaleSessions();
      assert.equal(result.closed, 1);
      const row = await h.ctx.prisma.attendance.findUnique({ where: { id: forgotten.id } });
      assert.equal(row.autoClosed, true);
      assert.equal(row.checkOutAt.getTime(), forgotten.checkInAt.getTime() + 8 * h.HOUR);
      assert.equal(await count("AuditLog", `"action" = 'ATTENDANCE_AUTO_CLOSED' AND "entityId" = '${forgotten.id}' AND "organizationId" = '${company.organization.id}'`), 1);
    });

    test("an Organization created after all of this (no plan, nothing activated) has the CORE capabilities and no attendance: units, accounts and assignments work", async () => {
      const company = await bareOrganization("Core Only Co");
      const created = await h.req(company.admin, "post", "/api/users", { name: "A New Person", email: "new.person@core.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: company.unit.id });
      assert.equal(created.status, 201, "accounts are core");
      assert.equal((await h.req(company.admin, "post", "/api/org-units", { name: "A Second Unit" })).status, 201, "units are core");
      assert.equal((await h.req(company.admin, "get", "/api/org-units/tree")).status, 200);
      assert.equal((await h.req(company.admin, "get", `/api/users/${company.employee.id}/transfers`)).status, 200, "transfer history is core (not a module)");
      assert.equal((await h.req(company.admin, "get", "/api/attendance")).body.error.code, "MODULE_NOT_AVAILABLE");
      assert.equal((await h.req(company.employee, "get", "/api/auth/me")).status, 200);
    });
  });

  describe("what the session says: /api/auth/me carries the organization state and the modules that are available", () => {
    test("an Organization with attendance lists it; without it, the list is empty; the SUPER_ADMIN has none", async () => {
      const withAttendance = (await h.req(w.employee, "get", "/api/auth/me")).body.user;
      assert.deepEqual(withAttendance.modules, ["ATTENDANCE"]);
      assert.deepEqual(withAttendance.organization, { setupComplete: true });
      const company = await bareOrganization();
      assert.deepEqual((await h.req(company.employee, "get", "/api/auth/me")).body.user.modules, []);
      const platform = (await h.req(sa(), "get", "/api/auth/me")).body.user;
      assert.deepEqual([platform.modules, platform.organization], [[], null]);
    });
  });

  describe("every change is audited, in the transaction of the change, with the actor and the Organization - and with no secret", () => {
    test("the whole sequence: plan, assignment, activation, grant, revocation, deactivation", async () => {
      const company = await bareOrganization("Audited Co");
      const id = company.organization.id;
      const plan = (await createPlan(["ATTENDANCE"], "SEQUENCE_PLAN")).body;
      await assign(id, plan.id);
      await enable(id, true);
      await grant(id, "Extended trial of the module");
      await revoke(id, "The trial is over");
      await enable(id, false);
      const rows = await audit({ action: { in: ["SUBSCRIPTION_PLAN_CREATED", "ORGANIZATION_SUBSCRIPTION_ASSIGNED", "ORGANIZATION_MODULE_ENABLED", "MODULE_EXCEPTION_GRANTED", "MODULE_EXCEPTION_REVOKED", "ORGANIZATION_MODULE_DISABLED"] } });
      assert.deepEqual(rows.map((r) => r.action), ["SUBSCRIPTION_PLAN_CREATED", "ORGANIZATION_SUBSCRIPTION_ASSIGNED", "ORGANIZATION_MODULE_ENABLED", "MODULE_EXCEPTION_GRANTED", "MODULE_EXCEPTION_REVOKED", "ORGANIZATION_MODULE_DISABLED"]);
      assert.ok(rows.every((r) => r.actorId === sa().id), "the SUPER_ADMIN did every one");
      assert.deepEqual(rows.map((r) => r.organizationId), [null, id, id, id, id, id]);
      assert.deepEqual(rows.map((r) => r.entity), ["SubscriptionPlan", "OrganizationSubscription", "OrganizationModule", "OrganizationModuleException", "OrganizationModuleException", "OrganizationModule"]);
      assert.deepEqual([rows[2].before, rows[2].after], [{ moduleCode: "ATTENDANCE", isEnabled: false }, { moduleCode: "ATTENDANCE", isEnabled: true }]);
      assert.deepEqual(rows[3].after, { moduleCode: "ATTENDANCE", reason: "Extended trial of the module" });
      assert.equal(rows[4].reason, "The trial is over");
      assert.ok(rows.every((r) => r.requestId), "each is tied to its request");
      const text = JSON.stringify(rows);
      assert.ok(!/scrypt|passwordHash|authorization|bearer|token/i.test(text), "no secret of any kind");
    });

    test("it is the SAME transaction: when the audit row cannot be written the operation is undone (500, no row of any table changed) - and once it can, the same request works", async () => {
      const company = await bareOrganization("Atomic Co");
      const id = company.organization.id;
      const plan = (await createPlan(["ATTENDANCE"], "ATOMIC_PLAN")).body;
      // an entitled, ACTIVATED organization on another plan: so that each operation below is a real change (a change that changes nothing writes - and audits - nothing)
      await assign(id, (await createPlan(["ATTENDANCE"], "ATOMIC_BASE")).body.id);
      assert.equal((await enable(id, true)).status, 200);
      const operations = [
        ["assign a plan", () => assign(id, plan.id)],
        ["deactivate the module", () => enable(id, false)],
        ["grant an exception", () => grant(id, "Atomicity check reason")],
        ["create a plan", () => createPlan([], "ATOMIC_PLAN_TWO")],
      ];
      const tables = async () =>
        JSON.stringify([
          await h.ctx.prisma.subscriptionPlan.findMany({ orderBy: { id: "asc" } }),
          await h.ctx.prisma.planModule.findMany({ orderBy: [{ planId: "asc" }, { moduleId: "asc" }] }),
          await h.ctx.prisma.organizationSubscription.findMany({ orderBy: { id: "asc" } }),
          await h.ctx.prisma.organizationModule.findMany({ orderBy: { id: "asc" } }),
          await h.ctx.prisma.organizationModuleException.findMany({ orderBy: { id: "asc" } }),
          await h.snapshot(),
        ]);
      const role = `"${h.ctx.runtimeRole}"`;
      for (const [label, run] of operations) {
        const before = await tables();
        await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
        let res;
        try {
          res = await run();
        } finally {
          await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
        }
        assert.equal(res.status, 500, `${label}: ${JSON.stringify(res.body).slice(0, 200)}`);
        assert.equal(await tables(), before, `${label}: something changed although the audit row could not be written`);
      }
      for (const [label, run] of operations) {
        const res = await run();
        assert.ok(res.status >= 200 && res.status < 300, `${label} after the repair: ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
      }
    });
  });

  describe("concurrency", () => {
    test("two SUPER_ADMIN requests moving ONE Organization to two different plans at once: both succeed in turn, ONE subscription row, the trail tells the order", async () => {
      const company = await bareOrganization("Plan Race Co");
      const a = (await createPlan(["ATTENDANCE"])).body;
      const b = (await createPlan([])).body;
      const answers = await Promise.all([assign(company.organization.id, a.id), assign(company.organization.id, b.id)]);
      assert.deepEqual(answers.map((r) => r.status), [200, 200]);
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${company.organization.id}'`), 1);
      const rows = await audit({ entity: "OrganizationSubscription" });
      assert.deepEqual(rows.map((r) => r.action), ["ORGANIZATION_SUBSCRIPTION_ASSIGNED", "ORGANIZATION_SUBSCRIPTION_CHANGED"]);
      assert.equal(rows[1].before.planCode, rows[0].after.planCode, "the second change started from what the first one left");
    });

    test("a check-in racing the deactivation of the module: either the check-in committed first, or it is refused - never a session recorded AFTER the module was switched off", async () => {
      for (let round = 0; round < 6; round += 1) {
        const company = await bareOrganization(`Race Co ${round}`);
        await assign(company.organization.id, (await createPlan(["ATTENDANCE"])).body.id);
        await enable(company.organization.id, true);
        const [attempt] = await Promise.all([checkIn(company.employee), enable(company.organization.id, false)]);
        assert.ok([201, 403].includes(attempt.status), `round ${round}: ${attempt.status} ${JSON.stringify(attempt.body)}`);
        if (attempt.status === 403) assert.equal(attempt.body.error.code, "MODULE_NOT_AVAILABLE");
        assert.equal(await effective(company.organization.id), false);
        const sessions = await h.rows(company.employee.id);
        assert.equal(sessions.length, attempt.status === 201 ? 1 : 0);
      }
    });
  });
});
