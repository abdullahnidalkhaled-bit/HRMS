// AUTHORIZATION of Subscription & Module Management. Every endpoint of the specification against EVERY role (and against no token at all), with valid ids and bodies, so that the
// answer is the policy's and never a validation error or a missing resource:
//   - the platform routes (the module catalog, the plans, the subscription / modules / exceptions of an Organization) belong to a SUPER_ADMIN alone: an ADMIN, a MANAGER and an
//     EMPLOYEE are refused (403) even to READ, an anonymous caller is 401, and a refused request changes nothing (a refusal may be audited);
//   - GET /api/subscription is the ONE route an ADMIN has: their OWN Organization, from the authenticated identity, read only, with nothing in it that is not theirs;
//   - the services decide for themselves: called directly, they refuse the wrong caller and write the refusal to the audit trail with the name of the rule and never the request body;
//   - a SUPER_ADMIN is a platform identity: it has no operational route (attendance) and no organization-scoped one (GET /api/subscription).
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const BODY_MARKER = "secret-body-marker"; // a value that only a request body carries: it must never reach an audit row

describe("subscription & module management: authorization", () => {
  let w; // the Organization of the tests
  let other; // a second, independent Organization
  let service;

  before(async () => {
    await h.start();
    service = require(path.join(h.ROOT, "src", "modules", "subscriptions", "subscriptions.service.js"));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset(); // truncates the Organizations and with them every subscription / activation / exception row; the catalog stays
    // what an earlier test did to the catalog is undone (the owner role can; the application role can never delete a plan)
    await h.exec(`DELETE FROM "PlanModule" WHERE "planId" IN (SELECT "id" FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL')`);
    await h.exec(`DELETE FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL'`);
    await h.exec(`UPDATE "Module" SET "isActive" = true`);
    await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = true`);
    await h.exec(`UPDATE "PlanModule" SET "isActive" = true`);
    w = await seedWorld({ passwords: false });
    other = await seedOtherOrganization({ passwords: false });
  });

  const sa = () => w.superAdmin;
  const actorOf = async (user) => {
    const row = await h.ctx.prisma.user.findUnique({ where: { id: user.id } });
    return { id: row.id, role: row.role, organizationId: row.organizationId, orgUnitId: row.orgUnitId, isActive: row.isActive, mustChangePassword: row.mustChangePassword };
  };

  // EVERYTHING the subscription system stores or audits, as one string: compare before and after to prove that a refused request changed nothing. The audit rows that RECORD a refusal
  // (*_DENIED) are left out: a refusal may be written to the trail, and the tests that say so assert the row.
  const platformState = async () => {
    const p = h.ctx.prisma;
    return JSON.stringify({
      modules: await p.module.findMany({ orderBy: { id: "asc" } }),
      plans: await p.subscriptionPlan.findMany({ orderBy: { id: "asc" } }),
      planModules: await p.planModule.findMany({ orderBy: [{ planId: "asc" }, { moduleId: "asc" }] }),
      subscriptions: await p.organizationSubscription.findMany({ orderBy: { id: "asc" } }),
      activations: await p.organizationModule.findMany({ orderBy: { id: "asc" } }),
      exceptions: await p.organizationModuleException.findMany({ orderBy: { id: "asc" } }),
      audit: await p.auditLog.findMany({ where: { NOT: { action: { endsWith: "_DENIED" } } }, orderBy: { id: "asc" } }),
    });
  };
  const everything = async () => `${await platformState()}|${await h.snapshot({ ignoreDenials: true })}`;
  const effective = async (organizationId) => (await h.sql(`SELECT "organization_module_effective"($1, 'ATTENDANCE') AS "effective"`, organizationId))[0].effective;
  const denials = (action) => h.ctx.prisma.auditLog.findMany({ where: { action }, orderBy: { createdAt: "asc" } });

  // An Organization on a plan of its own, with ATTENDANCE activated and an ACTIVE exception with a reason that nobody but a SUPER_ADMIN may read: every platform route then has a
  // real target (a plan, a subscription, an activation, an exception to revoke).
  async function fixture() {
    const plan = (await h.req(sa(), "post", "/api/subscription-plans", { code: "AUTH_PLAN", name: "Authorization plan", moduleCodes: ["ATTENDANCE"] })).body;
    assert.equal((await h.req(sa(), "put", `/api/organizations/${w.organization.id}/subscription`, { planId: plan.id })).status, 200);
    assert.equal((await h.req(sa(), "post", `/api/organizations/${w.organization.id}/modules/ATTENDANCE/exception`, { reason: "SECRET REASON TEXT of the exception" })).status, 201);
    assert.equal(await effective(w.organization.id), true, "the fixture: the module is available");
    return { planId: plan.id };
  }

  // The platform routes of the specification, each with a VALID id and body. [label, method, path, body]
  const platformRoutes = ({ planId }) => {
    const org = `/api/organizations/${w.organization.id}`;
    return [
      ["catalog: list", "get", "/api/modules"],
      ["catalog: read", "get", "/api/modules/ATTENDANCE"],
      ["catalog: update", "patch", "/api/modules/ATTENDANCE", { name: "Hacked name" }],
      ["plans: list", "get", "/api/subscription-plans"],
      ["plans: create", "post", "/api/subscription-plans", { code: "SNEAKY_PLAN", name: "Sneaky", moduleCodes: ["ATTENDANCE"] }],
      ["plans: read", "get", `/api/subscription-plans/${planId}`],
      ["plans: update", "patch", `/api/subscription-plans/${planId}`, { name: "Hacked", isActive: false }],
      ["plans: entitlement", "put", `/api/subscription-plans/${planId}/modules/ATTENDANCE`, { isIncluded: false }],
      ["subscription: read", "get", `${org}/subscription`],
      ["subscription: assign / change / remove", "put", `${org}/subscription`, { planId: null }],
      ["subscription: suspend", "patch", `${org}/subscription`, { status: "SUSPENDED", reason: "not mine to suspend" }],
      ["subscription: history", "get", `${org}/subscription/history`],
      ["modules: list", "get", `${org}/modules`],
      ["modules: activate / deactivate", "put", `${org}/modules/ATTENDANCE`, { isEnabled: false }],
      ["modules: activation history", "get", `${org}/modules/ATTENDANCE/history`],
      ["exceptions: list", "get", `${org}/modules/ATTENDANCE/exceptions`],
      ["exceptions: grant", "post", `${org}/modules/ATTENDANCE/exception`, { reason: "an exception I may not grant" }],
      ["exceptions: revoke", "delete", `${org}/modules/ATTENDANCE/exception`, { reason: "an exception I may not revoke" }],
    ];
  };

  describe("the platform routes belong to a SUPER_ADMIN alone", () => {
    const REFUSED = [
      ["anonymous (no token)", () => null, 401, "UNAUTHENTICATED"],
      ["ADMIN", () => w.admin, 403, "FORBIDDEN"],
      ["MANAGER", () => w.manager, 403, "FORBIDDEN"],
      ["EMPLOYEE", () => w.employee, 403, "FORBIDDEN"],
      ["ADMIN of ANOTHER organization", () => other.admin, 403, "FORBIDDEN"],
      ["MANAGER of another organization", () => other.manager, 403, "FORBIDDEN"],
    ];
    for (const [label, actor, status, code] of REFUSED) {
      test(`${label}: every platform route answers ${status} ${code} - reads too - and nothing changes`, async () => {
        const target = await fixture();
        const before = await everything();
        const routes = platformRoutes(target);
        assert.equal(routes.length, 18, "the inventory covers every operation of the specification");
        for (const [name, method, route, body] of routes) {
          const res = await h.req(actor(), method, route, body);
          assert.equal(res.status, status, `${label} ${name}: ${JSON.stringify(res.body)}`);
          assert.equal(res.body.error.code, code, `${label} ${name}`);
        }
        assert.equal(await everything(), before, "a refused request changes nothing");
        assert.equal(await effective(w.organization.id), true, "and the module is still available");
      });
    }

    test("a refused caller learns nothing about the target: the same answer for a real id and for an id that does not exist", async () => {
      const target = await fixture();
      const unknown = "00000000-0000-4000-8000-000000000000";
      for (const actor of [w.admin, w.manager, w.employee]) {
        for (const [real, never] of [
          [`/api/organizations/${w.organization.id}/subscription`, `/api/organizations/${unknown}/subscription`],
          [`/api/organizations/${w.organization.id}/modules`, `/api/organizations/${unknown}/modules`],
          [`/api/subscription-plans/${target.planId}`, `/api/subscription-plans/${unknown}`],
        ]) {
          const a = await h.req(actor, "get", real);
          const b = await h.req(actor, "get", never);
          assert.deepEqual([a.status, a.body.error.code, a.body.error.message], [b.status, b.body.error.code, b.body.error.message]);
        }
      }
    });

    test("a SUPER_ADMIN reaches EVERY operation (the positive control): each answers its success status", async () => {
      const org = `/api/organizations/${w.organization.id}`;
      const created = await h.req(sa(), "post", "/api/subscription-plans", { code: "CONTROL_PLAN", name: "Control plan", moduleCodes: [] });
      assert.equal(created.status, 201);
      const planId = created.body.id;
      const steps = [
        ["catalog: list", "get", "/api/modules", undefined, 200],
        ["catalog: read", "get", "/api/modules/ATTENDANCE", undefined, 200],
        ["catalog: update", "patch", "/api/modules/ATTENDANCE", { description: "Check-in, check-out and attendance records (control)" }, 200],
        ["plans: list", "get", "/api/subscription-plans", undefined, 200],
        ["plans: read", "get", `/api/subscription-plans/${planId}`, undefined, 200],
        ["plans: update", "patch", `/api/subscription-plans/${planId}`, { name: "Control plan, renamed" }, 200],
        ["plans: entitlement", "put", `/api/subscription-plans/${planId}/modules/ATTENDANCE`, { isIncluded: true }, 200],
        ["subscription: read", "get", `${org}/subscription`, undefined, 200],
        ["subscription: assign / change", "put", `${org}/subscription`, { planId }, 200],
        ["subscription: status (no change)", "patch", `${org}/subscription`, { status: "ACTIVE", reason: "authorization control" }, 200],
        ["subscription: history", "get", `${org}/subscription/history`, undefined, 200],
        ["modules: list", "get", `${org}/modules`, undefined, 200],
        ["modules: activate", "put", `${org}/modules/ATTENDANCE`, { isEnabled: true }, 200],
        ["modules: activation history", "get", `${org}/modules/ATTENDANCE/history`, undefined, 200],
        ["exceptions: grant", "post", `${org}/modules/ATTENDANCE/exception`, { reason: "authorization control" }, 201],
        ["exceptions: list", "get", `${org}/modules/ATTENDANCE/exceptions`, undefined, 200],
        ["exceptions: revoke", "delete", `${org}/modules/ATTENDANCE/exception`, { reason: "authorization control ended" }, 200],
      ];
      for (const [name, method, route, body, status] of steps) {
        const res = await h.req(sa(), method, route, body);
        assert.equal(res.status, status, `${name}: ${JSON.stringify(res.body).slice(0, 200)}`);
      }
    });

    test("a plan has no PUT and no DELETE: it is never replaced and never deleted (404 for the platform, 403 for everybody else)", async () => {
      const target = await fixture();
      const before = await everything();
      for (const method of ["put", "delete"]) {
        assert.equal((await h.req(sa(), method, `/api/subscription-plans/${target.planId}`, method === "put" ? { name: "Replaced" } : undefined)).status, 404, `SUPER_ADMIN ${method}`);
        for (const actor of [w.admin, w.manager, w.employee]) {
          assert.equal((await h.req(actor, method, `/api/subscription-plans/${target.planId}`, method === "put" ? { name: "Replaced" } : undefined)).status, 403, `${actor.role} ${method}`);
        }
      }
      assert.equal(await everything(), before);
    });
  });

  describe("GET /api/subscription: what an ADMIN may read about THEIR OWN organization", () => {
    const own = (user, query = "") => h.req(user, "get", `/api/subscription${query}`);

    test("the shape is exactly the permitted one: the plan (code, name, module codes), the state, the assignment time and the modules (code, name, entitled, enabled, effective)", async () => {
      await fixture();
      const res = await own(w.admin);
      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys(res.body).sort(), ["assignedAt", "modules", "plan", "status"]);
      assert.deepEqual(Object.keys(res.body.plan).sort(), ["code", "moduleCodes", "name"]);
      assert.deepEqual({ ...res.body.plan }, { code: "AUTH_PLAN", name: "Authorization plan", moduleCodes: ["ATTENDANCE"] });
      assert.equal(res.body.status, "ACTIVE");
      assert.ok(res.body.assignedAt);
      assert.equal(res.body.modules.length, 1);
      assert.deepEqual(Object.keys(res.body.modules[0]).sort(), ["code", "effective", "enabled", "entitled", "name"]);
      assert.deepEqual({ ...res.body.modules[0] }, { code: "ATTENDANCE", name: "Attendance", entitled: true, enabled: true, effective: true });
    });

    test("NOTHING that is not theirs is in it: no organization id, no exception reason or id, no name or id of whoever assigned the plan, no other organization", async () => {
      await fixture();
      await h.req(sa(), "post", `/api/organizations/${other.organization.id}/modules/ATTENDANCE/exception`, { reason: "THE OTHER ORGANIZATION'S SECRET REASON" });
      const text = JSON.stringify((await own(w.admin)).body);
      for (const forbidden of [w.organization.id, other.organization.id, "SECRET REASON", "SECRET", w.superAdmin.id, w.superAdmin.name, other.admin.id, other.organization.name, w.organization.name, "assignedBy", "grantedBy", "activeException", "organizationId", "LEGACY_FULL"]) {
        assert.ok(!text.includes(forbidden), `the answer must not contain ${forbidden}: ${text}`);
      }
    });

    test("the organization comes ONLY from the authenticated identity: a query parameter naming another organization is ignored, and each ADMIN reads their own", async () => {
      await fixture(); // A is on AUTH_PLAN; B stays on LEGACY_FULL
      const a = await own(w.admin);
      const b = await own(other.admin);
      assert.equal(a.body.plan.code, "AUTH_PLAN");
      assert.equal(b.body.plan.code, "LEGACY_FULL");
      for (const query of [`?organizationId=${other.organization.id}`, `?organizationId=${w.organization.id}`, `?id=${other.organization.id}`, "?organizationId=not-a-uuid"]) {
        const asA = await own(w.admin, query);
        assert.equal(asA.status, 200, query);
        assert.deepEqual(asA.body, a.body, `A's ADMIN still reads A's: ${query}`);
        assert.equal((await own(other.admin, query)).body.plan.code, "LEGACY_FULL", `B's ADMIN still reads B's: ${query}`);
      }
    });

    test("an ADMIN reads their own subscription and NOTHING else: not the platform route of their own organization, not another organization's, not the catalog", async () => {
      await fixture();
      for (const route of [`/api/organizations/${w.organization.id}/subscription`, `/api/organizations/${other.organization.id}/subscription`, `/api/organizations/${other.organization.id}/modules`, "/api/modules", "/api/subscription-plans"]) {
        const res = await h.req(w.admin, "get", route);
        assert.equal(res.status, 403, route);
        assert.equal(res.body.error.code, "FORBIDDEN", route);
      }
    });

    test("it is READ ONLY: there is no write on /api/subscription (404 for an ADMIN), and nothing changes", async () => {
      await fixture();
      const before = await everything();
      for (const [method, body] of [["put", { planId: null }], ["patch", { status: "SUSPENDED", reason: "no way" }], ["post", { planId: null }], ["delete", undefined]]) {
        const res = await h.req(w.admin, method, "/api/subscription", body);
        assert.equal(res.status, 404, `ADMIN ${method}`);
      }
      assert.equal(await everything(), before);
      assert.equal(await effective(w.organization.id), true);
    });

    test("SUPER_ADMIN, MANAGER and EMPLOYEE are refused (403), an anonymous caller is 401", async () => {
      await fixture();
      for (const actor of [w.superAdmin, w.manager, w.employee, other.manager, other.employee]) {
        const res = await own(actor);
        assert.equal(res.status, 403, actor.role);
        assert.equal(res.body.error.code, "FORBIDDEN", actor.role);
      }
      const anonymous = await own(null);
      assert.equal(anonymous.status, 401);
      assert.equal(anonymous.body.error.code, "UNAUTHENTICATED");
    });

    test("an ADMIN whose organization is still being SET UP is refused by the onboarding gate (the route is not on the allow-list)", async () => {
      const pending = await h.createPendingOrganization("Pending Co");
      const admin = await h.createUser("ADMIN", null, { organizationId: pending.id });
      const res = await own(admin);
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, "ORGANIZATION_SETUP_REQUIRED");
    });

    test("an organization with no subscription reads as no plan: plan null, status null, every module unavailable", async () => {
      const bare = await h.createOrganization("Bare Co", "HQ", { modules: false });
      const admin = await h.createUser("ADMIN", null, { organizationId: bare.organization.id });
      const res = await own(admin);
      assert.equal(res.status, 200);
      assert.deepEqual({ plan: res.body.plan, status: res.body.status, assignedAt: res.body.assignedAt }, { plan: null, status: null, assignedAt: null });
      assert.deepEqual({ ...res.body.modules[0] }, { code: "ATTENDANCE", name: "Attendance", entitled: false, enabled: false, effective: false });
    });

    test("what SUPER_ADMIN changes is what the ADMIN reads, at once (the same database verdict)", async () => {
      await fixture();
      assert.equal((await own(w.admin)).body.modules[0].effective, true);
      assert.equal((await h.req(sa(), "patch", `/api/organizations/${w.organization.id}/subscription`, { status: "SUSPENDED", reason: "payment review" })).status, 200);
      const suspended = (await own(w.admin)).body;
      assert.deepEqual({ status: suspended.status, entitled: suspended.modules[0].entitled, enabled: suspended.modules[0].enabled, effective: suspended.modules[0].effective }, { status: "SUSPENDED", entitled: false, enabled: true, effective: false });
      assert.equal((await h.req(sa(), "patch", `/api/organizations/${w.organization.id}/subscription`, { status: "ACTIVE", reason: "payment received" })).status, 200);
      assert.equal((await own(w.admin)).body.modules[0].effective, true);
    });
  });

  describe("the services decide for themselves: a caller that gets past the route is refused, and the refusal is audited without the request", () => {
    // [function, arguments (after the actor), the audit action of its refusal]
    const calls = (planId) => [
      ["listCatalog", [], "MODULE_CATALOG_READ_DENIED"],
      ["getCatalogModule", ["ATTENDANCE"], "MODULE_CATALOG_READ_DENIED"],
      ["updateCatalogModule", ["ATTENDANCE", { name: BODY_MARKER }], "MODULE_CATALOG_UPDATE_DENIED"],
      ["listPlans", [{ page: 1, limit: 20 }], "SUBSCRIPTION_PLAN_LIST_DENIED"],
      ["getPlan", [planId], "SUBSCRIPTION_PLAN_READ_DENIED"],
      ["createPlan", [{ code: "SNEAKY_PLAN", name: BODY_MARKER, description: BODY_MARKER, moduleCodes: [] }], "SUBSCRIPTION_PLAN_CREATE_DENIED"],
      ["updatePlan", [planId, { name: BODY_MARKER }], "SUBSCRIPTION_PLAN_UPDATE_DENIED"],
      ["setPlanModule", [planId, "ATTENDANCE", { isIncluded: false }], "SUBSCRIPTION_PLAN_MODULE_CHANGE_DENIED"],
      ["getSubscription", [w.organization.id], "SUBSCRIPTION_READ_DENIED"],
      ["setSubscription", [w.organization.id, { planId: null }], "SUBSCRIPTION_CHANGE_DENIED"],
      ["setSubscriptionStatus", [w.organization.id, { status: "SUSPENDED", reason: BODY_MARKER }], "SUBSCRIPTION_STATUS_CHANGE_DENIED"],
      ["getSubscriptionHistory", [w.organization.id, { page: 1, limit: 20 }], "SUBSCRIPTION_HISTORY_READ_DENIED"],
      ["listModules", [w.organization.id], "ORGANIZATION_MODULES_READ_DENIED"],
      ["setModuleEnabled", [w.organization.id, "ATTENDANCE", { isEnabled: false }], "ORGANIZATION_MODULE_CHANGE_DENIED"],
      ["getModuleHistory", [w.organization.id, "ATTENDANCE", { page: 1, limit: 20 }], "MODULE_HISTORY_READ_DENIED"],
      ["grantException", [w.organization.id, "ATTENDANCE", { reason: BODY_MARKER }], "MODULE_EXCEPTION_GRANT_DENIED"],
      ["revokeException", [w.organization.id, "ATTENDANCE", { reason: BODY_MARKER }], "MODULE_EXCEPTION_REVOKE_DENIED"],
      ["listExceptions", [w.organization.id, "ATTENDANCE", { status: "all", page: 1, limit: 20 }], "MODULE_EXCEPTIONS_READ_DENIED"],
    ];
    const refusal = async (promise) => {
      try {
        await promise;
      } catch (err) {
        return { status: err.status, code: err.code };
      }
      return null;
    };

    for (const [label, user] of [["ADMIN", () => w.admin], ["MANAGER", () => w.manager], ["EMPLOYEE", () => w.employee], ["ADMIN of another organization", () => other.admin]]) {
      test(`${label}: every service function answers 403, changes nothing, and writes a *_DENIED row with the rule's name and no request content`, async () => {
        const target = await fixture();
        const actor = await actorOf(user());
        const before = await everything();
        const list = calls(target.planId);
        assert.equal(list.length, 18);
        for (const [fn, args, action] of list) {
          const before1 = (await denials(action)).length;
          const refused = await refusal(service[fn](actor, ...args));
          assert.deepEqual(refused, { status: 403, code: "FORBIDDEN" }, `${label} ${fn}`);
          const rows = await denials(action);
          assert.equal(rows.length, before1 + 1, `${fn}: one denial row`);
          const row = rows.at(-1);
          assert.equal(row.actorId, actor.id, `${fn}: who asked`);
          assert.equal(row.reason, "NOT_A_PLATFORM_ADMIN", `${fn}: which rule said no`);
          assert.equal(row.before, null);
          assert.equal(row.after, null);
          assert.ok(!JSON.stringify(row).includes(BODY_MARKER), `${fn}: the request body is never copied into the trail`);
        }
        assert.equal(await everything(), before, "nothing but the refusals was written");
        assert.equal(await effective(w.organization.id), true);
      });
    }

    test("a SUPER_ADMIN is not refused by the same calls (the positive control of the service level)", async () => {
      const target = await fixture();
      const actor = await actorOf(sa());
      for (const [fn, args] of calls(target.planId).filter(([name]) => ["listCatalog", "getCatalogModule", "listPlans", "getPlan", "getSubscription", "getSubscriptionHistory", "listModules", "getModuleHistory", "listExceptions"].includes(name))) {
        assert.equal(await refusal(service[fn](actor, ...args)), null, fn);
      }
    });

    test("getOwnSubscription: refused for a SUPER_ADMIN, a MANAGER and an EMPLOYEE (audited with the rule), allowed for an ADMIN - and it reads the organization of the ACTOR only", async () => {
      await fixture();
      for (const user of [w.superAdmin, w.manager, w.employee]) {
        const actor = await actorOf(user);
        const before = (await denials("OWN_SUBSCRIPTION_READ_DENIED")).length;
        assert.deepEqual(await refusal(service.getOwnSubscription(actor)), { status: 403, code: "FORBIDDEN" }, user.role);
        const rows = await denials("OWN_SUBSCRIPTION_READ_DENIED");
        assert.equal(rows.length, before + 1, user.role);
        assert.deepEqual([rows.at(-1).actorId, rows.at(-1).reason], [user.id, "NOT_AN_ORGANIZATION_ADMIN"], user.role);
      }
      const mine = await service.getOwnSubscription(await actorOf(w.admin));
      const theirs = await service.getOwnSubscription(await actorOf(other.admin));
      assert.equal(mine.plan.code, "AUTH_PLAN");
      assert.equal(theirs.plan.code, "LEGACY_FULL");
    });
  });

  describe("an ADMIN can change NO entitlement, by any road", () => {
    test("every write route and every write service, with a valid body: the plan, the activation and the exceptions stay exactly as they were", async () => {
      const target = await fixture();
      const subscriptionBefore = await h.ctx.prisma.organizationSubscription.findFirst({ where: { organizationId: w.organization.id } });
      const before = await everything();
      const org = `/api/organizations/${w.organization.id}`;
      const writes = [
        ["put", `${org}/subscription`, { planId: null }],
        ["patch", `${org}/subscription`, { status: "SUSPENDED", reason: "an admin suspends himself" }],
        ["put", `${org}/modules/ATTENDANCE`, { isEnabled: false }],
        ["post", `${org}/modules/ATTENDANCE/exception`, { reason: "an admin grants himself" }],
        ["delete", `${org}/modules/ATTENDANCE/exception`, { reason: "an admin revokes" }],
        ["patch", "/api/modules/ATTENDANCE", { isActive: false }],
        ["patch", `/api/subscription-plans/${target.planId}`, { isActive: false }],
        ["put", `/api/subscription-plans/${target.planId}/modules/ATTENDANCE`, { isIncluded: false }],
        ["post", "/api/subscription-plans", { code: "ADMIN_PLAN", name: "Admin plan", moduleCodes: ["ATTENDANCE"] }],
        // the ordinary routes that carry an organization id or a plan are not a way in either
        ["patch", `/api/organizations/${w.organization.id}`, { name: "Renamed by an admin" }],
        ["post", "/api/organizations", { name: "Another company", admin: { name: "Another Admin", email: "another.admin@example.com", password: "Passw0rd-1" } }],
        ["put", "/api/subscription", { planId: null }],
      ];
      for (const [method, route, body] of writes) {
        const res = await h.req(w.admin, method, route, body);
        assert.ok([403, 404].includes(res.status), `ADMIN ${method} ${route}: ${res.status} ${JSON.stringify(res.body)}`);
      }
      const actor = await actorOf(w.admin);
      for (const [fn, args] of [
        ["setSubscription", [w.organization.id, { planId: null }]],
        ["setSubscriptionStatus", [w.organization.id, { status: "SUSPENDED", reason: "an admin suspends himself" }]],
        ["setModuleEnabled", [w.organization.id, "ATTENDANCE", { isEnabled: false }]],
        ["grantException", [w.organization.id, "ATTENDANCE", { reason: "an admin grants himself" }]],
        ["revokeException", [w.organization.id, "ATTENDANCE", { reason: "an admin revokes" }]],
        ["updateCatalogModule", ["ATTENDANCE", { isActive: false }]],
        ["updatePlan", [target.planId, { isActive: false }]],
        ["setPlanModule", [target.planId, "ATTENDANCE", { isIncluded: false }]],
        ["createPlan", [{ code: "ADMIN_PLAN", name: "Admin plan", moduleCodes: ["ATTENDANCE"] }]],
      ]) {
        await assert.rejects(() => service[fn](actor, ...args), (err) => err.status === 403, fn);
      }
      assert.equal(await everything(), before);
      const subscriptionAfter = await h.ctx.prisma.organizationSubscription.findFirst({ where: { organizationId: w.organization.id } });
      assert.deepEqual(subscriptionAfter, subscriptionBefore);
      assert.equal(await effective(w.organization.id), true);
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 200, "and the people of the organization still work");
    });
  });

  describe("a SUPER_ADMIN is a platform identity: no operational route and no organization-scoped one", () => {
    test("attendance: every route is 403 FORBIDDEN for it (the role, not the module), also while the module is available, and nothing changes", async () => {
      const session = await h.seedSession(w.peer, { checkedInHoursAgo: 2, workedHours: 1 });
      const before = await everything();
      const routes = [
        ["post", "/api/attendance/check-in"],
        ["post", "/api/attendance/check-out"],
        ["get", "/api/attendance/me"],
        ["get", "/api/attendance"],
        ["patch", `/api/attendance/${session.id}`, { checkOutAt: new Date(session.checkInAt.getTime() + 30 * 60_000).toISOString(), reason: "corrected by the platform" }],
      ];
      for (const [method, route, body] of routes) {
        const res = await h.req(sa(), method, route, body);
        assert.equal(res.status, 403, `${method} ${route}`);
        assert.equal(res.body.error.code, "FORBIDDEN", `${method} ${route}`);
      }
      assert.equal(await everything(), before);
    });

    test("the organization-scoped and operational routes of the rest of the system are closed to it too", async () => {
      for (const route of ["/api/subscription", "/api/org-units/tree", `/api/org-units/${w.units.sales.id}`, `/api/managers/${w.manager.id}/assignments`, `/api/users/${w.employee.id}/transfers`]) {
        const res = await h.req(sa(), "get", route);
        assert.ok([403, 404].includes(res.status), `SUPER_ADMIN ${route}: ${res.status}`);
        assert.ok(res.status !== 200, route);
      }
    });
  });
});
