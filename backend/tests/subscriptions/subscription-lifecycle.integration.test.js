// SUBSCRIPTION & MODULE LIFECYCLE, through the real API, as a SUPER_ADMIN. Three SEPARATE facts decide whether an Organization can use an optional module: the plan (or an
// exception) ENTITLES it, a SUPER_ADMIN has ACTIVATED it, and "available" is both (the SQL functions organization_module_entitled / organization_module_effective are the one
// definition). This file proves the lifecycles of the subscription (assign, change, remove, suspend, reactivate), of the activation, and of the exceptions - with exact status
// codes, bodies and audit rows - and that a request that changes nothing writes nothing. Atomicity of the audit rows, concurrency and the role matrix are proved elsewhere.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

let planCounter = 0;
const UNKNOWN = () => crypto.randomUUID();
const tick = () => new Promise((resolve) => setTimeout(resolve, 6)); // audit rows are ordered by their time: two steps never share a millisecond

describe("subscription and module lifecycle", () => {
  let w;
  let attendance; // the attendance service (the cleanup job lives there)

  before(async () => {
    await h.start();
    attendance = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.service.js"));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset(); // truncates the Organizations and, with them, every subscription / activation / exception row; the catalog (Module, plans) stays
    // the plans earlier tests made are removed (the owner role can: the application role can never delete one) and the catalog is restored to "everything offered"
    await h.exec(`DELETE FROM "PlanModule" WHERE "planId" IN (SELECT "id" FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL')`);
    await h.exec(`DELETE FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL'`);
    await h.exec(`UPDATE "Module" SET "isActive" = true`);
    await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = true`);
    await h.exec(`UPDATE "PlanModule" SET "isActive" = true, "updatedAt" = now()`);
    w = await seedWorld({ passwords: false }); // the installation's Organization: LEGACY_FULL, ATTENDANCE activated
  });

  // ---- helpers ------------------------------------------------------------------------------------------------------------------------------
  const sa = () => w.superAdmin;
  const api = (method, route, body) => h.req(sa(), method, route, body);
  const orgPath = (id, suffix = "") => `/api/organizations/${id}${suffix}`;
  const newCode = (prefix = "PLAN") => `${prefix}_${++planCounter}`;
  const createPlan = async (moduleCodes, code = newCode()) => {
    const res = await api("post", "/api/subscription-plans", { code, name: `Plan ${code}`, moduleCodes });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };
  const assign = (organizationId, planId) => api("put", orgPath(organizationId, "/subscription"), { planId });
  const setStatus = (organizationId, status, reason = "Agreed with the customer") => api("patch", orgPath(organizationId, "/subscription"), { status, reason });
  const enable = (organizationId, isEnabled, code = "ATTENDANCE") => api("put", orgPath(organizationId, `/modules/${code}`), { isEnabled });
  const grant = (organizationId, reason = "Pilot customer: attendance for 2026", code = "ATTENDANCE") => api("post", orgPath(organizationId, `/modules/${code}/exception`), { reason });
  const revoke = (organizationId, reason = "The pilot ended", code = "ATTENDANCE") => api("delete", orgPath(organizationId, `/modules/${code}/exception`), { reason });
  const view = async (organizationId) => {
    const res = await api("get", orgPath(organizationId, "/subscription"));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const attendanceOf = (v) => v.modules.find((m) => m.code === "ATTENDANCE");
  // THE verdicts of the database, read directly: the API must report exactly these
  const verdict = async (organizationId) =>
    (await h.sql(`SELECT "organization_module_entitled"($1, 'ATTENDANCE') AS "entitled", "organization_module_effective"($1, 'ATTENDANCE') AS "effective"`, organizationId))[0];
  const count = async (table, where = "true") => (await h.sql(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`))[0].n;
  const auditRows = (where = {}) => h.ctx.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const subscriptionRow = (organizationId) => h.ctx.prisma.organizationSubscription.findUnique({ where: { organizationId } });
  const activationRow = (organizationId) => h.ctx.prisma.organizationModule.findFirst({ where: { organizationId, module: { code: "ATTENDANCE" } } });

  // An Organization with a unit, an ADMIN, a MANAGER and an EMPLOYEE and NO subscription, NO activated module - what POST /api/organizations plus the first unit gives.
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
  // the bare organization put on a plan that includes ATTENDANCE (entitled, not activated)
  async function entitledOrganization(name = "Entitled Company", { activate = false } = {}) {
    const company = await bareOrganization(name);
    const plan = await createPlan(["ATTENDANCE"]);
    assert.equal((await assign(company.organization.id, plan.id)).status, 200);
    if (activate) assert.equal((await enable(company.organization.id, true)).status, 200);
    return { ...company, plan };
  }
  const blocked = (label, response) => {
    assert.equal(response.status, 403, `${label}: ${JSON.stringify(response.body)}`);
    assert.equal(response.body.error.code, "MODULE_NOT_AVAILABLE", label);
  };

  // ============================================================================================================================================
  describe("ASSIGN a plan", () => {
    test("the first assignment creates an ACTIVE subscription with its time and its actor, audited - and activates NOTHING", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      const plan = await createPlan(["ATTENDANCE"]);
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${id}'`), 0);
      const before = Date.now();

      const res = await assign(id, plan.id);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.plan.code, res.body.plan.isActive, res.body.plan.moduleCodes, res.body.status], [plan.code, true, ["ATTENDANCE"], "ACTIVE"]);
      assert.deepEqual({ ...res.body.assignedBy }, { id: sa().id, name: res.body.assignedBy.name });
      assert.ok(new Date(res.body.assignedAt).getTime() >= before - 2000, "assignedAt is now");
      assert.equal(res.body.statusChangedAt, null);
      assert.equal(res.body.statusChangedBy, null);

      const row = await subscriptionRow(id);
      assert.deepEqual([row.status, row.planId, row.assignedById, row.statusChangedAt, row.statusChangedById], ["ACTIVE", plan.id, sa().id, null, null]);

      const [event, ...others] = await auditRows({ organizationId: id });
      assert.equal(others.length, 0, "exactly one audit row");
      assert.deepEqual(
        { action: event.action, entity: event.entity, entityId: event.entityId, actorId: event.actorId, organizationId: event.organizationId },
        { action: "ORGANIZATION_SUBSCRIPTION_ASSIGNED", entity: "OrganizationSubscription", entityId: row.id, actorId: sa().id, organizationId: id },
      );
      assert.deepEqual([event.before, event.after], [{ planCode: null, status: null }, { planCode: plan.code, status: "ACTIVE" }]);

      // the plan ENTITLES; nothing was activated, so nothing is available
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: true, effective: false });
      const entry = attendanceOf(res.body);
      assert.deepEqual([entry.planIncludes, entry.entitled, entry.enabled, entry.activatedAt, entry.effective], [true, true, false, null, false]);
      assert.equal(await count("OrganizationModule", `"organizationId" = '${id}'`), 0, "no activation row was written");
      assert.equal(await count("AuditLog", `"action" LIKE 'ORGANIZATION_MODULE_%'`), 0);
      blocked("an employee of the entitled-but-not-activated organization", await h.req(company.employee, "post", "/api/attendance/check-in"));
    });

    test("an organization that does not exist is 404, a plan that does not exist is 404 - and nothing is written", async () => {
      const company = await bareOrganization();
      const plan = await createPlan(["ATTENDANCE"]);
      const auditBefore = await count("AuditLog");
      assert.equal((await assign(UNKNOWN(), plan.id)).status, 404);
      const unknownPlan = await assign(company.organization.id, UNKNOWN());
      assert.equal(unknownPlan.status, 404, JSON.stringify(unknownPlan.body));
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${company.organization.id}'`), 0);
      assert.equal(await count("AuditLog"), auditBefore);
    });

    test("an INACTIVE plan cannot be assigned: 409 PLAN_INACTIVE, nothing written (the database refuses it too)", async () => {
      const company = await bareOrganization();
      const plan = await createPlan(["ATTENDANCE"]);
      assert.equal((await api("patch", `/api/subscription-plans/${plan.id}`, { isActive: false })).status, 200);
      const auditBefore = await count("AuditLog");

      const res = await assign(company.organization.id, plan.id);
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "PLAN_INACTIVE");
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${company.organization.id}'`), 0);
      assert.equal(await count("AuditLog"), auditBefore);
      const direct = await h.failure(h.exec(`INSERT INTO "OrganizationSubscription" ("id", "organizationId", "planId", "updatedAt") VALUES ('direct-sub', $1, $2, now())`, company.organization.id, plan.id));
      assert.equal(direct?.code, "23514", "PostgreSQL refuses it for every writer");
    });

    test("an invalid body is 400 and writes nothing", async () => {
      const company = await bareOrganization();
      const plan = await createPlan(["ATTENDANCE"]);
      const auditBefore = await count("AuditLog");
      for (const body of [{}, { planId: "not-a-uuid" }, { planId: 5 }, { planId: "" }, { planId: plan.id, extra: true }, { plan: plan.id }]) {
        const res = await api("put", orgPath(company.organization.id, "/subscription"), body);
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal((await api("put", orgPath("not-a-uuid", "/subscription"), { planId: plan.id })).status, 400);
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${company.organization.id}'`), 0);
      assert.equal(await count("AuditLog"), auditBefore);
    });
  });

  // ============================================================================================================================================
  describe("CHANGE the plan", () => {
    test("a change is audited with before and after, keeps the status, retains the activation - and the DATABASE recalculates availability: every attendance route answers 403 at once, and the old plan brings it all back without activating anything", async () => {
      const id = w.organization.id;
      const closed = await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 8 }); // history
      const open = await h.seedSession(w.peer, { checkedInHoursAgo: 2 });
      const activationBefore = await activationRow(id);
      const subscriptionBefore = await subscriptionRow(id);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: true, effective: true });
      const without = await createPlan([]);
      await tick();

      const res = await assign(id, without.id);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.plan.code, res.body.plan.moduleCodes, res.body.status], [without.code, [], "ACTIVE"], "the status is kept");
      assert.deepEqual({ ...res.body.assignedBy }, { id: sa().id, name: res.body.assignedBy.name }, "the actor of the change");
      assert.ok(new Date(res.body.assignedAt).getTime() > subscriptionBefore.assignedAt.getTime(), "assignedAt is the time of the change");

      const [event] = await auditRows({ organizationId: id, action: "ORGANIZATION_SUBSCRIPTION_CHANGED" });
      assert.ok(event, "audited as a CHANGE");
      assert.deepEqual([event.actorId, event.entity, event.before, event.after], [sa().id, "OrganizationSubscription", { planCode: "LEGACY_FULL", status: "ACTIVE" }, { planCode: without.code, status: "ACTIVE" }]);

      // the activation is KEPT (not one column of it changed)...
      const activationAfter = await activationRow(id);
      assert.deepEqual([activationAfter.isEnabled, activationAfter.activatedAt, activationAfter.changedById], [true, activationBefore.activatedAt, activationBefore.changedById]);
      assert.equal(await count("AuditLog", `"action" LIKE 'ORGANIZATION_MODULE_%'`), 0, "a plan change never touches an activation");
      // ...but what the database says is available has changed, at once
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: false, effective: false });
      const entry = attendanceOf(res.body);
      assert.deepEqual([entry.planIncludes, entry.entitled, entry.enabled, entry.effective], [false, false, true, false]);

      const rowsBefore = JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }));
      blocked("employee check-in", await h.req(w.outsider, "post", "/api/attendance/check-in"));
      blocked("employee check-out", await h.req(w.peer, "post", "/api/attendance/check-out"));
      blocked("employee reads their own history", await h.req(w.employee, "get", "/api/attendance/me"));
      blocked("manager reads the team", await h.req(w.manager, "get", "/api/attendance"));
      blocked("ADMIN reads the organization", await h.req(w.admin, "get", "/api/attendance"));
      blocked("ADMIN corrects a session", await h.req(w.admin, "patch", `/api/attendance/${closed.id}`, { checkOutAt: new Date(closed.checkInAt.getTime() + h.HOUR).toISOString(), reason: "Fixing the clock" }));
      assert.equal(JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })), rowsBefore, "not one session changed, none deleted");

      // the old plan again: available at once, with nobody activating anything
      await tick();
      const legacy = (await api("get", "/api/subscription-plans")).body.data.find((p) => p.code === "LEGACY_FULL");
      assert.equal((await assign(id, legacy.id)).status, 200);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: true, effective: true });
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 200);
      assert.equal((await h.req(w.admin, "get", "/api/attendance")).status, 200);
      assert.equal((await h.req(w.outsider, "post", "/api/attendance/check-in")).status, 201);
      assert.equal((await h.req(w.peer, "post", "/api/attendance/check-out")).status, 200);
      assert.equal(await count("AuditLog", `"action" LIKE 'ORGANIZATION_MODULE_%'`), 0, "and still no activation event");
      assert.equal(open.id !== undefined, true);
    });

    test("the same plan again is a no-op: 200, no audit row, no write (not even assignedAt)", async () => {
      const id = w.organization.id;
      const legacy = (await api("get", "/api/subscription-plans")).body.data.find((p) => p.code === "LEGACY_FULL");
      const before = await subscriptionRow(id);
      const auditBefore = await count("AuditLog");
      await tick();
      const res = await assign(id, legacy.id);
      assert.equal(res.status, 200);
      assert.equal(res.body.plan.code, "LEGACY_FULL");
      const after = await subscriptionRow(id);
      assert.deepEqual([after.updatedAt, after.assignedAt, after.assignedById], [before.updatedAt, before.assignedAt, before.assignedById]);
      assert.equal(await count("AuditLog"), auditBefore, "nothing audited");
    });

    test("a change of plan while the subscription is SUSPENDED keeps it suspended (and unavailable) until it is reactivated", async () => {
      const company = await entitledOrganization("Suspended Change Co", { activate: true });
      const id = company.organization.id;
      assert.equal((await setStatus(id, "SUSPENDED")).status, 200);
      const other = await createPlan(["ATTENDANCE"]);
      const res = await assign(id, other.id);
      assert.equal(res.status, 200);
      assert.deepEqual([res.body.plan.code, res.body.status], [other.code, "SUSPENDED"]);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: false, effective: false }, "a suspension outranks any plan");
      assert.equal((await setStatus(id, "ACTIVE")).status, 200);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: true, effective: true }, "reactivated: the new plan and the kept activation");
    });
  });

  // ============================================================================================================================================
  describe("REMOVE the plan (planId null)", () => {
    test("the removal is audited, the subscription row stays without a plan, nothing is entitled, activation kept", async () => {
      const id = w.organization.id;
      const activationBefore = await activationRow(id);
      await tick();
      const res = await assign(id, null);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.plan, res.body.status], [null, "ACTIVE"]);
      const row = await subscriptionRow(id);
      assert.deepEqual([row.planId, row.status, row.assignedById], [null, "ACTIVE", sa().id]);

      const [event] = await auditRows({ organizationId: id, action: "ORGANIZATION_SUBSCRIPTION_REMOVED" });
      assert.ok(event);
      assert.deepEqual([event.actorId, event.before, event.after], [sa().id, { planCode: "LEGACY_FULL", status: "ACTIVE" }, { planCode: null, status: "ACTIVE" }]);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: false, effective: false });
      assert.deepEqual([(await activationRow(id)).isEnabled, (await activationRow(id)).activatedAt], [true, activationBefore.activatedAt]);
      blocked("employee", await h.req(w.employee, "get", "/api/attendance/me"));
      blocked("ADMIN", await h.req(w.admin, "get", "/api/attendance"));
    });

    test("an exception grants nothing while there is no plan; with a plan (even one without the module) it entitles", async () => {
      const id = w.organization.id;
      assert.equal((await assign(id, null)).status, 200);
      assert.equal((await grant(id)).status, 201);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: false, effective: false }, "no plan: the exception counts for nothing");
      const without = await createPlan([]);
      assert.equal((await assign(id, without.id)).status, 200);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: true, effective: true }, "a plan without the module + the exception + the kept activation");
      const entry = attendanceOf(await view(id));
      assert.deepEqual([entry.planIncludes, entry.entitled, entry.effective], [false, true, true]);
      assert.notEqual(entry.activeException, null);
    });

    test("removing the plan of an organization that has no subscription is a no-op: no row, no audit", async () => {
      const company = await bareOrganization();
      const auditBefore = await count("AuditLog");
      const res = await assign(company.organization.id, null);
      assert.equal(res.status, 200);
      assert.deepEqual([res.body.plan, res.body.status, res.body.assignedAt, res.body.assignedBy], [null, null, null, null]);
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${company.organization.id}'`), 0);
      assert.equal(await count("AuditLog"), auditBefore);
    });

    test("a plan assigned again after a removal is an ASSIGNMENT (not a change)", async () => {
      const company = await entitledOrganization("Reassigned Co");
      const id = company.organization.id;
      assert.equal((await assign(id, null)).status, 200);
      assert.equal((await assign(id, company.plan.id)).status, 200);
      const actions = (await auditRows({ organizationId: id, entity: "OrganizationSubscription" })).map((r) => r.action);
      assert.deepEqual(actions, ["ORGANIZATION_SUBSCRIPTION_ASSIGNED", "ORGANIZATION_SUBSCRIPTION_REMOVED", "ORGANIZATION_SUBSCRIPTION_ASSIGNED"]);
    });
  });

  // ============================================================================================================================================
  describe("SUSPEND and REACTIVATE", () => {
    test("a suspension makes every optional module unavailable at once - exceptions and historical reads included - deletes nothing, and the cleanup job still works", async () => {
      const id = w.organization.id;
      const forgotten = await h.seedSession(w.employee, { checkedInHoursAgo: 40 }); // before the cutover: history, an open one that was forgotten
      const recent = await h.seedSession(w.peer, { checkedInHoursAgo: 2, workedHours: 1 });
      assert.equal((await grant(id)).status, 201); // an active exception does not override a suspension
      const attendanceBefore = JSON.stringify(await h.ctx.prisma.attendance.findMany({ where: { id: { not: forgotten.id } }, orderBy: { id: "asc" } }));
      const activationBefore = await activationRow(id);
      const subscriptionBefore = await subscriptionRow(id);
      await tick();

      const res = await setStatus(id, "SUSPENDED", "Unpaid: suspended by the platform");
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.status, "SUSPENDED");
      assert.deepEqual({ ...res.body.statusChangedBy }, { id: sa().id, name: res.body.statusChangedBy.name });
      assert.ok(res.body.statusChangedAt);
      assert.equal(res.body.plan.code, "LEGACY_FULL", "the plan stays");

      const [event] = await auditRows({ organizationId: id, action: "ORGANIZATION_SUBSCRIPTION_SUSPENDED" });
      assert.ok(event);
      assert.deepEqual(
        { actorId: event.actorId, entity: event.entity, reason: event.reason, before: event.before, after: event.after },
        { actorId: sa().id, entity: "OrganizationSubscription", reason: "Unpaid: suspended by the platform", before: { planCode: "LEGACY_FULL", status: "ACTIVE" }, after: { planCode: "LEGACY_FULL", status: "SUSPENDED" } },
      );
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: false, effective: false });
      const entry = attendanceOf(res.body);
      assert.deepEqual([entry.planIncludes, entry.entitled, entry.enabled, entry.effective], [true, false, true, false]);
      assert.notEqual(entry.activeException, null, "the exception is kept, and grants nothing while suspended");

      blocked("employee check-in", await h.req(w.outsider, "post", "/api/attendance/check-in"));
      blocked("employee check-out", await h.req(w.peer, "post", "/api/attendance/check-out"));
      blocked("employee history", await h.req(w.employee, "get", "/api/attendance/me"));
      blocked("manager team", await h.req(w.manager, "get", "/api/attendance"));
      blocked("ADMIN reads", await h.req(w.admin, "get", "/api/attendance"));
      blocked("ADMIN corrects", await h.req(w.admin, "patch", `/api/attendance/${recent.id}`, { checkOutAt: new Date(recent.checkInAt.getTime() + 2 * h.HOUR).toISOString(), reason: "Fixing the clock" }));
      // nothing was deleted or changed
      assert.equal(JSON.stringify(await h.ctx.prisma.attendance.findMany({ where: { id: { not: forgotten.id } }, orderBy: { id: "asc" } })), attendanceBefore);
      const activationAfter = await activationRow(id);
      assert.deepEqual([activationAfter.isEnabled, activationAfter.activatedAt], [activationBefore.isEnabled, activationBefore.activatedAt]);
      const subscriptionAfter = await subscriptionRow(id);
      assert.deepEqual([subscriptionAfter.planId, subscriptionAfter.assignedAt], [subscriptionBefore.planId, subscriptionBefore.assignedAt]);
      // the cleanup job is not a request and is not gated: the forgotten session of the suspended organization is closed by the system
      const job = await attendance.closeStaleSessions();
      assert.ok(job.closed >= 1, JSON.stringify(job));
      const closedRow = await h.ctx.prisma.attendance.findUnique({ where: { id: forgotten.id } });
      assert.equal(closedRow.autoClosed, true);
      assert.notEqual(closedRow.checkOutAt, null);
    });

    test("a reactivation brings back what the plan and the kept activation say - audited with its reason - and the routes work again", async () => {
      const id = w.organization.id;
      assert.equal((await setStatus(id, "SUSPENDED", "Suspended for the test")).status, 200);
      await tick();
      const res = await setStatus(id, "ACTIVE", "Paid in full: back to normal");
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.status, "ACTIVE");
      assert.ok(new Date(res.body.statusChangedAt).getTime() > 0);
      const [event] = await auditRows({ organizationId: id, action: "ORGANIZATION_SUBSCRIPTION_REACTIVATED" });
      assert.ok(event);
      assert.deepEqual([event.actorId, event.reason, event.before.status, event.after.status], [sa().id, "Paid in full: back to normal", "SUSPENDED", "ACTIVE"]);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: true, effective: true });
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 200);
      assert.equal((await h.req(w.outsider, "post", "/api/attendance/check-in")).status, 201);
      assert.equal(await count("AuditLog", `"action" LIKE 'ORGANIZATION_MODULE_%'`), 0, "nothing was re-activated: the activation was kept all along");
    });

    test("the same status again is a no-op: 200, no audit row, statusChangedAt untouched", async () => {
      const id = w.organization.id;
      const before = await subscriptionRow(id);
      let auditBefore = await count("AuditLog");
      await tick();
      assert.equal((await setStatus(id, "ACTIVE")).status, 200, "ACTIVE on an ACTIVE subscription");
      assert.deepEqual([(await subscriptionRow(id)).statusChangedAt, (await subscriptionRow(id)).updatedAt], [before.statusChangedAt, before.updatedAt]);
      assert.equal(await count("AuditLog"), auditBefore);

      assert.equal((await setStatus(id, "SUSPENDED")).status, 200);
      const suspended = await subscriptionRow(id);
      auditBefore = await count("AuditLog");
      await tick();
      assert.equal((await setStatus(id, "SUSPENDED", "Once more, for the same reason")).status, 200);
      const again = await subscriptionRow(id);
      assert.deepEqual([again.statusChangedAt, again.statusChangedById, again.updatedAt], [suspended.statusChangedAt, suspended.statusChangedById, suspended.updatedAt]);
      assert.equal(await count("AuditLog"), auditBefore, "no second SUSPENDED event");
    });

    test("an organization without a subscription row is 404; an unknown organization is 404; nothing is created", async () => {
      const company = await bareOrganization();
      const auditBefore = await count("AuditLog");
      const none = await setStatus(company.organization.id, "SUSPENDED");
      assert.equal(none.status, 404, JSON.stringify(none.body));
      assert.equal((await setStatus(UNKNOWN(), "SUSPENDED")).status, 404);
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${company.organization.id}'`), 0);
      assert.equal(await count("AuditLog"), auditBefore);
    });

    test("an invalid status or reason is 400 and changes nothing (the reason is 3 to 500 characters, the status ACTIVE or SUSPENDED)", async () => {
      const id = w.organization.id;
      const before = await subscriptionRow(id);
      const auditBefore = await count("AuditLog");
      const bodies = [
        {},
        { status: "SUSPENDED" },
        { reason: "No status here" },
        { status: "CANCELLED", reason: "Not a state" },
        { status: "suspended", reason: "Lower case" },
        { status: "SUSPENDED", reason: "" },
        { status: "SUSPENDED", reason: "ab" },
        { status: "SUSPENDED", reason: "   " },
        { status: "SUSPENDED", reason: "x".repeat(501) },
        { status: "SUSPENDED", reason: 12345 },
        { status: "SUSPENDED", reason: "A good reason", extra: 1 },
      ];
      for (const body of bodies) assert.equal((await api("patch", orgPath(id, "/subscription"), body)).status, 400, JSON.stringify(body).slice(0, 60));
      assert.deepEqual([(await subscriptionRow(id)).status, (await subscriptionRow(id)).updatedAt], [before.status, before.updatedAt]);
      assert.equal(await count("AuditLog"), auditBefore);
    });

    test("the reason boundaries are inclusive: 3 and 500 characters are accepted", async () => {
      const id = w.organization.id;
      assert.equal((await setStatus(id, "SUSPENDED", "abc")).status, 200);
      assert.equal((await setStatus(id, "ACTIVE", "y".repeat(500))).status, 200);
      const reasons = (await auditRows({ organizationId: id, entity: "OrganizationSubscription" })).map((r) => r.reason.length);
      assert.deepEqual(reasons, [3, 500]);
    });
  });

  // ============================================================================================================================================
  describe("the subscription VIEW", () => {
    test("it shows the plan with its isActive and its ACTIVE entitlements, the status, who and when - and its verdicts are exactly the database's", async () => {
      const company = await entitledOrganization("View Co");
      const id = company.organization.id;
      let v = await view(id);
      assert.deepEqual([v.plan.id, v.plan.code, v.plan.name, v.plan.isActive, v.plan.moduleCodes], [company.plan.id, company.plan.code, company.plan.name, true, ["ATTENDANCE"]]);
      assert.deepEqual(Object.keys(v).sort(), ["assignedAt", "assignedBy", "modules", "plan", "status", "statusChangedAt", "statusChangedBy"]);
      assert.deepEqual(Object.keys(v.assignedBy).sort(), ["id", "name"], "a reference, never an e-mail address or a hash");

      // every state, and in every one the view agrees with the SQL functions
      const check = async (label) => {
        const shown = attendanceOf(await view(id));
        const truth = await verdict(id);
        assert.deepEqual([shown.entitled, shown.effective], [truth.entitled, truth.effective], label);
      };
      await check("entitled, not activated");
      assert.equal((await enable(id, true)).status, 200);
      await check("activated");
      assert.equal((await api("put", `/api/subscription-plans/${company.plan.id}/modules/ATTENDANCE`, { isIncluded: false })).status, 200);
      v = await view(id);
      assert.deepEqual([v.plan.isActive, v.plan.moduleCodes], [true, []], "the plan lists only its ACTIVE entitlements");
      await check("the plan withdrew the module");
      assert.equal((await api("put", `/api/subscription-plans/${company.plan.id}/modules/ATTENDANCE`, { isIncluded: true })).status, 200);
      await check("the plan includes it again");
      assert.equal((await api("patch", `/api/subscription-plans/${company.plan.id}`, { isActive: false })).status, 200);
      v = await view(id);
      assert.equal(v.plan.isActive, false);
      assert.equal(attendanceOf(v).entitled, true, "a plan that is no longer offered still entitles the organizations already on it");
      await check("the plan is no longer offered");
      assert.equal((await setStatus(id, "SUSPENDED")).status, 200);
      await check("suspended");
      assert.equal((await setStatus(id, "ACTIVE")).status, 200);
      assert.equal((await api("patch", "/api/modules/ATTENDANCE", { isActive: false })).status, 200);
      await check("the module is withdrawn from the catalog");
      assert.equal(attendanceOf(await view(id)).catalogActive, false);
      assert.equal((await api("patch", "/api/modules/ATTENDANCE", { isActive: true })).status, 200);
      await h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, id);
      await check("the organization is inactive");
      await h.exec(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, id);
      await check("back to normal");
      assert.equal((await verdict(id)).effective, true);
    });

    test("an organization without a subscription shows no plan, no status and nothing entitled; an unknown one is 404", async () => {
      const company = await bareOrganization();
      const v = await view(company.organization.id);
      assert.deepEqual([v.plan, v.status, v.assignedAt, v.assignedBy, v.statusChangedAt, v.statusChangedBy], [null, null, null, null, null, null]);
      const entry = attendanceOf(v);
      assert.deepEqual([entry.planIncludes, entry.activeException, entry.entitled, entry.enabled, entry.activatedAt, entry.effective], [false, null, false, false, null, false]);
      assert.equal((await api("get", orgPath(UNKNOWN(), "/subscription"))).status, 404);
    });

    test("the module list of an organization carries the facts next to the verdicts (the active exception with who granted it)", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      const without = await createPlan([]);
      assert.equal((await assign(id, without.id)).status, 200);
      assert.equal((await grant(id, "Pilot customer, approved by the platform")).status, 201);
      const res = await api("get", orgPath(id, "/modules"));
      assert.equal(res.status, 200);
      const entry = res.body.data.find((m) => m.code === "ATTENDANCE");
      assert.deepEqual([entry.catalogActive, entry.planIncludes, entry.entitled, entry.enabled, entry.effective], [true, false, true, false, false]);
      assert.deepEqual(
        [entry.activeException.reason, entry.activeException.grantedBy.id, Object.keys(entry.activeException.grantedBy).sort()],
        ["Pilot customer, approved by the platform", sa().id, ["id", "name"]],
      );
    });
  });

  // ============================================================================================================================================
  describe("HISTORY of the subscription (the append-only audit trail)", () => {
    // five events on one organization, in order: assigned, changed, suspended, reactivated, removed
    async function fiveEvents(company) {
      const id = company.organization.id;
      const a = await createPlan(["ATTENDANCE"]);
      const b = await createPlan([]);
      assert.equal((await assign(id, a.id)).status, 200);
      await tick();
      assert.equal((await assign(id, b.id)).status, 200);
      await tick();
      assert.equal((await setStatus(id, "SUSPENDED", "First reason")).status, 200);
      await tick();
      assert.equal((await setStatus(id, "ACTIVE", "Second reason")).status, 200);
      await tick();
      assert.equal((await assign(id, null)).status, 200);
      return { a, b };
    }

    test("newest first, each row says what, who, before, after, why and when - and nothing else", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      const { a, b } = await fiveEvents(company);
      const res = await api("get", orgPath(id, "/subscription/history"));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.data.map((r) => r.action), [
        "ORGANIZATION_SUBSCRIPTION_REMOVED",
        "ORGANIZATION_SUBSCRIPTION_REACTIVATED",
        "ORGANIZATION_SUBSCRIPTION_SUSPENDED",
        "ORGANIZATION_SUBSCRIPTION_CHANGED",
        "ORGANIZATION_SUBSCRIPTION_ASSIGNED",
      ]);
      assert.deepEqual(res.body.meta, { page: 1, limit: 20, total: 5, totalPages: 1 });
      for (const row of res.body.data) {
        assert.deepEqual(Object.keys(row).sort(), ["action", "actor", "after", "before", "createdAt", "id", "reason"], "no ipAddress, no requestId, no organization id");
        assert.deepEqual([row.actor.id, Object.keys(row.actor).sort()], [sa().id, ["id", "name"]]);
      }
      const [removed, reactivated, suspended, changed, assigned] = res.body.data;
      assert.deepEqual([removed.before, removed.after], [{ planCode: b.code, status: "ACTIVE" }, { planCode: null, status: "ACTIVE" }]);
      assert.deepEqual([reactivated.reason, reactivated.before.status, reactivated.after.status], ["Second reason", "SUSPENDED", "ACTIVE"]);
      assert.deepEqual([suspended.reason, suspended.before.status, suspended.after.status], ["First reason", "ACTIVE", "SUSPENDED"]);
      assert.deepEqual([changed.before.planCode, changed.after.planCode], [a.code, b.code]);
      assert.deepEqual([assigned.before, assigned.after], [{ planCode: null, status: null }, { planCode: a.code, status: "ACTIVE" }]);
      const times = res.body.data.map((r) => new Date(r.createdAt).getTime());
      assert.deepEqual(times, [...times].sort((x, y) => y - x), "newest first");
    });

    test("the history of one organization never shows another's events, nor activation or exception events", async () => {
      const x = await bareOrganization("History X");
      const y = await bareOrganization("History Y");
      await fiveEvents(y);
      const plan = await createPlan(["ATTENDANCE"]);
      assert.equal((await assign(x.organization.id, plan.id)).status, 200);
      assert.equal((await enable(x.organization.id, true)).status, 200); // an activation event: not part of the subscription's history
      assert.equal((await grant(x.organization.id)).status, 201); // an exception event: neither
      const res = await api("get", orgPath(x.organization.id, "/subscription/history"));
      assert.deepEqual(res.body.data.map((r) => r.action), ["ORGANIZATION_SUBSCRIPTION_ASSIGNED"]);
      assert.equal(res.body.meta.total, 1);
      const other = await api("get", orgPath(y.organization.id, "/subscription/history"));
      assert.equal(other.body.meta.total, 5);
      const ids = new Set(res.body.data.map((r) => r.id));
      assert.ok(other.body.data.every((r) => !ids.has(r.id)));
    });

    test("pagination: pages do not overlap, the meta is exact, a bad page or limit is 400", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      await fiveEvents(company);
      const page = (n, limit = 2) => api("get", orgPath(id, `/subscription/history?page=${n}&limit=${limit}`));
      const [p1, p2, p3, p4] = [await page(1), await page(2), await page(3), await page(4)];
      assert.deepEqual([p1.body.data.length, p2.body.data.length, p3.body.data.length, p4.body.data.length], [2, 2, 1, 0]);
      assert.deepEqual(p2.body.meta, { page: 2, limit: 2, total: 5, totalPages: 3 });
      const all = [...p1.body.data, ...p2.body.data, ...p3.body.data].map((r) => r.id);
      assert.equal(new Set(all).size, 5, "no event twice, none missing");
      const everything = (await api("get", orgPath(id, "/subscription/history?limit=100"))).body.data.map((r) => r.id);
      assert.deepEqual(all, everything, "the pages are consecutive slices of the same order");
      for (const query of ["page=0", "limit=0", "limit=101", "page=x", "limit=-1"]) {
        assert.equal((await api("get", orgPath(id, `/subscription/history?${query}`))).status, 400, query);
      }
    });

    test("an unknown organization is 404; an organization that never had a subscription has an empty history; the trail only grows", async () => {
      assert.equal((await api("get", orgPath(UNKNOWN(), "/subscription/history"))).status, 404);
      const company = await bareOrganization();
      const empty = await api("get", orgPath(company.organization.id, "/subscription/history"));
      assert.deepEqual([empty.status, empty.body.data, empty.body.meta.total], [200, [], 0]);
      let previous = await count("AuditLog");
      for (const step of [() => assign(company.organization.id, null), () => setStatus(company.organization.id, "SUSPENDED"), () => enable(company.organization.id, false)]) {
        await step();
        const now = await count("AuditLog");
        assert.ok(now >= previous, "the audit trail never shrinks");
        previous = now;
      }
    });
  });

  // ============================================================================================================================================
  describe("ACTIVATE and DEACTIVATE a module", () => {
    const refusedActivation = async (company, code, label) => {
      const id = company.organization.id;
      const auditBefore = await count("AuditLog");
      const res = await enable(id, true);
      assert.equal(res.status, 409, `${label}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, code, label);
      assert.equal(await count("OrganizationModule", `"organizationId" = '${id}'`), (await activationRow(id)) ? 1 : 0, `${label}: no row was added`);
      assert.equal((await activationRow(id))?.isEnabled ?? false, false, `${label}: nothing is on`);
      assert.equal(await count("AuditLog"), auditBefore, `${label}: nothing audited`);
    };

    test("an activation is refused with the specific 409 and the precedence ORGANIZATION_INACTIVE > MODULE_INACTIVE > SUBSCRIPTION_REQUIRED > SUBSCRIPTION_SUSPENDED > MODULE_NOT_ENTITLED", async () => {
      // MODULE_NOT_ENTITLED: an active subscription whose plan lacks the module
      const lacking = await bareOrganization("Lacking");
      assert.equal((await assign(lacking.organization.id, (await createPlan([])).id)).status, 200);
      await refusedActivation(lacking, "MODULE_NOT_ENTITLED", "plan without the module");

      // SUBSCRIPTION_REQUIRED: no subscription row at all, and a subscription row with no plan
      const none = await bareOrganization("No subscription");
      await refusedActivation(none, "SUBSCRIPTION_REQUIRED", "no subscription");
      const planless = await entitledOrganization("Planless");
      assert.equal((await assign(planless.organization.id, null)).status, 200);
      await refusedActivation(planless, "SUBSCRIPTION_REQUIRED", "a subscription without a plan");

      // SUBSCRIPTION_SUSPENDED outranks MODULE_NOT_ENTITLED (the plan does not include the module either)
      const suspended = await bareOrganization("Suspended");
      assert.equal((await assign(suspended.organization.id, (await createPlan([])).id)).status, 200);
      assert.equal((await setStatus(suspended.organization.id, "SUSPENDED")).status, 200);
      await refusedActivation(suspended, "SUBSCRIPTION_SUSPENDED", "suspended, and the plan lacks the module as well");

      // MODULE_INACTIVE outranks SUBSCRIPTION_REQUIRED and SUBSCRIPTION_SUSPENDED
      assert.equal((await api("patch", "/api/modules/ATTENDANCE", { isActive: false })).status, 200);
      await refusedActivation(none, "MODULE_INACTIVE", "inactive module and no subscription");
      await refusedActivation(suspended, "MODULE_INACTIVE", "inactive module and a suspended subscription");

      // ORGANIZATION_INACTIVE outranks MODULE_INACTIVE
      await h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, none.organization.id);
      await refusedActivation(none, "ORGANIZATION_INACTIVE", "inactive organization and an inactive module");
    });

    test("with the plan's entitlement it activates: activatedAt and changedById are set, audited, and the module becomes available", async () => {
      const company = await entitledOrganization("Activating Co");
      const id = company.organization.id;
      await tick();
      const res = await enable(id, true);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.code, res.body.enabled, res.body.entitled, res.body.effective, res.body.planIncludes], ["ATTENDANCE", true, true, true, true]);
      assert.ok(res.body.activatedAt);
      const row = await activationRow(id);
      assert.deepEqual([row.isEnabled, row.changedById], [true, sa().id]);
      assert.ok(row.activatedAt);
      const [event] = await auditRows({ organizationId: id, entity: "OrganizationModule" });
      assert.deepEqual(
        { action: event.action, actorId: event.actorId, organizationId: event.organizationId, before: event.before, after: event.after },
        { action: "ORGANIZATION_MODULE_ENABLED", actorId: sa().id, organizationId: id, before: { moduleCode: "ATTENDANCE", isEnabled: false }, after: { moduleCode: "ATTENDANCE", isEnabled: true } },
      );
      assert.equal((await h.req(company.employee, "post", "/api/attendance/check-in")).status, 201, "available at once");
    });

    test("with an EXCEPTION it activates too (the plan lacks the module)", async () => {
      const company = await bareOrganization("Exception Activation");
      const id = company.organization.id;
      assert.equal((await assign(id, (await createPlan([])).id)).status, 200);
      await refusedActivation(company, "MODULE_NOT_ENTITLED", "before the exception");
      assert.equal((await grant(id)).status, 201);
      assert.equal((await activationRow(id)), null, "granting activates nothing");
      const res = await enable(id, true);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.planIncludes, res.body.entitled, res.body.enabled, res.body.effective], [false, true, true, true]);
    });

    test("deactivation is ALWAYS allowed - entitled or not - keeps the row and its activation time, takes effect at once, and is audited", async () => {
      const company = await entitledOrganization("Deactivating Co", { activate: true });
      const id = company.organization.id;
      const activated = await activationRow(id);
      assert.equal((await h.req(company.employee, "get", "/api/attendance/me")).status, 200);
      await tick();

      const res = await enable(id, false);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.enabled, res.body.entitled, res.body.effective], [false, true, false], "entitled, no longer activated, so unavailable");
      const row = await activationRow(id);
      assert.deepEqual([row.isEnabled, row.activatedAt, row.changedById], [false, activated.activatedAt, sa().id], "the row stays; activatedAt is the time of the LAST activation");
      blocked("the employee after the deactivation", await h.req(company.employee, "get", "/api/attendance/me"));
      const events = await auditRows({ organizationId: id, entity: "OrganizationModule" });
      assert.deepEqual(events.map((e) => e.action), ["ORGANIZATION_MODULE_ENABLED", "ORGANIZATION_MODULE_DISABLED"]);
      assert.deepEqual([events[1].before, events[1].after], [{ moduleCode: "ATTENDANCE", isEnabled: true }, { moduleCode: "ATTENDANCE", isEnabled: false }]);

      // allowed even when the organization is no longer entitled to anything
      assert.equal((await enable(id, true)).status, 200);
      assert.equal((await assign(id, null)).status, 200);
      assert.equal((await setStatus(id, "SUSPENDED")).status, 200);
      const off = await enable(id, false);
      assert.equal(off.status, 200, "switching OFF needs no entitlement");
      assert.equal((await activationRow(id)).isEnabled, false);
    });

    test("a request that changes nothing writes nothing: activating what is on, deactivating what is off or was never on", async () => {
      const company = await entitledOrganization("No-op Co", { activate: true });
      const id = company.organization.id;
      const before = await activationRow(id);
      let auditBefore = await count("AuditLog");
      await tick();
      assert.equal((await enable(id, true)).status, 200);
      const same = await activationRow(id);
      assert.deepEqual([same.updatedAt, same.activatedAt, same.changedById], [before.updatedAt, before.activatedAt, before.changedById]);
      assert.equal(await count("AuditLog"), auditBefore);

      const never = await bareOrganization("Never activated");
      auditBefore = await count("AuditLog");
      const res = await enable(never.organization.id, false);
      assert.equal(res.status, 200);
      assert.equal(res.body.enabled, false);
      assert.equal(await count("OrganizationModule", `"organizationId" = '${never.organization.id}'`), 0, "no row for what was never on");
      assert.equal(await count("AuditLog"), auditBefore);
    });

    test("an activation that loses its entitlement is KEPT and returns by itself when the entitlement does - with no new activation event", async () => {
      const company = await bareOrganization("Retained Co");
      const id = company.organization.id;
      assert.equal((await assign(id, (await createPlan([])).id)).status, 200);
      assert.equal((await grant(id, "Pilot customer: entitled by exception")).status, 201);
      assert.equal((await enable(id, true)).status, 200);
      assert.equal((await h.req(company.employee, "get", "/api/attendance/me")).status, 200);
      const activated = await activationRow(id);

      assert.equal((await revoke(id)).status, 200);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: false, effective: false });
      const kept = await activationRow(id);
      assert.deepEqual([kept.isEnabled, kept.activatedAt, kept.updatedAt], [true, activated.activatedAt, activated.updatedAt], "the activation row did not change at all");
      blocked("while the exception is revoked", await h.req(company.employee, "get", "/api/attendance/me"));

      assert.equal((await grant(id, "Pilot customer: granted again")).status, 201);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: true, effective: true }, "available again by itself");
      assert.equal((await h.req(company.employee, "get", "/api/attendance/me")).status, 200);
      assert.equal(await count("AuditLog", `"action" = 'ORGANIZATION_MODULE_ENABLED'`), 1, "activated once, never again");
    });

    test("a re-activation sets a NEW activatedAt and the actor", async () => {
      const company = await entitledOrganization("Reactivation Co", { activate: true });
      const id = company.organization.id;
      const first = await activationRow(id);
      assert.equal((await enable(id, false)).status, 200);
      await tick();
      assert.equal((await enable(id, true)).status, 200);
      const second = await activationRow(id);
      assert.ok(second.activatedAt.getTime() > first.activatedAt.getTime(), "the time of the LAST activation");
      assert.equal(second.changedById, sa().id);
      assert.deepEqual((await auditRows({ organizationId: id, entity: "OrganizationModule" })).map((e) => e.action), [
        "ORGANIZATION_MODULE_ENABLED",
        "ORGANIZATION_MODULE_DISABLED",
        "ORGANIZATION_MODULE_ENABLED",
      ]);
    });

    test("invalid requests: a non-boolean or a missing isEnabled and an extra field are 400; an unknown module is 404; a malformed code is 400; an unknown organization is 404", async () => {
      const company = await entitledOrganization("Invalid Co");
      const id = company.organization.id;
      const auditBefore = await count("AuditLog");
      for (const body of [{}, { isEnabled: "true" }, { isEnabled: 1 }, { isEnabled: null }, { isEnabled: true, extra: 1 }]) {
        assert.equal((await api("put", orgPath(id, "/modules/ATTENDANCE"), body)).status, 400, JSON.stringify(body));
      }
      assert.equal((await api("put", orgPath(id, "/modules/NO_SUCH_MODULE"), { isEnabled: true })).status, 404);
      assert.equal((await api("put", orgPath(id, "/modules/attendance"), { isEnabled: true })).status, 400, "codes are upper case");
      assert.equal((await api("put", orgPath(UNKNOWN(), "/modules/ATTENDANCE"), { isEnabled: true })).status, 404);
      assert.equal(await count("OrganizationModule", `"organizationId" = '${id}'`), 0);
      assert.equal(await count("AuditLog"), auditBefore);
    });

    test("the DATABASE refuses an activation for an organization that is not entitled, whoever writes it (the last guard)", async () => {
      const company = await bareOrganization("Direct Write");
      const refused = await h.failure(
        h.exec(`INSERT INTO "OrganizationModule" ("id", "organizationId", "moduleId", "isEnabled", "activatedAt", "updatedAt") SELECT 'direct-om', $1, "id", true, now(), now() FROM "Module" WHERE "code" = 'ATTENDANCE'`, company.organization.id),
      );
      assert.equal(refused?.code, "23514");
      assert.match(refused.message, /cannot be activated/);
    });
  });

  // ============================================================================================================================================
  describe("HISTORY of the activation of a module", () => {
    test("it lists the activations and deactivations of THAT module of THAT organization, newest first, with the actor - and nothing else", async () => {
      const company = await entitledOrganization("Module History Co");
      const id = company.organization.id;
      assert.equal((await enable(id, true)).status, 200);
      await tick();
      assert.equal((await grant(id)).status, 201); // an exception event: not part of the activation history
      assert.equal((await setStatus(id, "SUSPENDED")).status, 200); // a subscription event: neither
      assert.equal((await setStatus(id, "ACTIVE")).status, 200);
      await tick();
      assert.equal((await enable(id, false)).status, 200);
      await tick();
      assert.equal((await enable(id, true)).status, 200);
      const other = await entitledOrganization("Other Module History Co", { activate: true }); // another organization's activation: never shown

      const res = await api("get", orgPath(id, "/modules/ATTENDANCE/history"));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.data.map((r) => r.action), ["ORGANIZATION_MODULE_ENABLED", "ORGANIZATION_MODULE_DISABLED", "ORGANIZATION_MODULE_ENABLED"]);
      assert.deepEqual(res.body.meta, { page: 1, limit: 20, total: 3, totalPages: 1 });
      for (const row of res.body.data) {
        assert.deepEqual(Object.keys(row).sort(), ["action", "actor", "after", "before", "createdAt", "id", "reason"]);
        assert.deepEqual([row.actor.id, row.after.moduleCode], [sa().id, "ATTENDANCE"]);
      }
      const otherHistory = await api("get", orgPath(other.organization.id, "/modules/ATTENDANCE/history"));
      assert.equal(otherHistory.body.meta.total, 1);
      assert.ok(otherHistory.body.data.every((r) => !res.body.data.some((x) => x.id === r.id)));

      const page2 = await api("get", orgPath(id, "/modules/ATTENDANCE/history?page=2&limit=2"));
      assert.deepEqual([page2.body.data.length, page2.body.meta.totalPages], [1, 2]);
      assert.equal((await api("get", orgPath(id, "/modules/ATTENDANCE/history?limit=500"))).status, 400);
    });

    test("an unknown module or organization is 404, a malformed module code is 400, an organization without any activation has an empty history", async () => {
      const company = await bareOrganization();
      assert.equal((await api("get", orgPath(company.organization.id, "/modules/NO_SUCH_MODULE/history"))).status, 404);
      assert.equal((await api("get", orgPath(UNKNOWN(), "/modules/ATTENDANCE/history"))).status, 404);
      assert.equal((await api("get", orgPath(company.organization.id, "/modules/attendance/history"))).status, 400);
      const empty = await api("get", orgPath(company.organization.id, "/modules/ATTENDANCE/history"));
      assert.deepEqual([empty.status, empty.body.data, empty.body.meta.total], [200, [], 0]);
    });
  });

  // ============================================================================================================================================
  describe("EXCEPTIONS", () => {
    test("a grant needs a reason of 3 to 500 characters, returns 201, records who and when, and is audited", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      const auditBefore = await count("AuditLog");
      for (const body of [{}, { reason: "" }, { reason: "ab" }, { reason: "  a " }, { reason: "x".repeat(501) }, { reason: 7 }, { reason: "A fine reason", extra: true }]) {
        assert.equal((await api("post", orgPath(id, "/modules/ATTENDANCE/exception"), body)).status, 400, JSON.stringify(body).slice(0, 50));
      }
      assert.equal(await count("OrganizationModuleException"), 0);
      assert.equal(await count("AuditLog"), auditBefore);

      for (const reason of ["abc", "z".repeat(500)]) {
        const ok = await grant(id, reason);
        assert.equal(ok.status, 201, `${reason.length} characters: ${JSON.stringify(ok.body)}`);
        assert.equal((await revoke(id, "End of the boundary test")).status, 200);
      }
      const res = await grant(id, "Pilot customer: attendance for 2026");
      assert.equal(res.status, 201);
      assert.deepEqual([res.body.moduleCode, res.body.reason], ["ATTENDANCE", "Pilot customer: attendance for 2026"]);
      assert.ok(res.body.id && res.body.createdAt);
      const row = await h.ctx.prisma.organizationModuleException.findUnique({ where: { id: res.body.id } });
      assert.deepEqual([row.organizationId, row.grantedById, row.revokedAt, row.revokedById, row.revokeReason], [id, sa().id, null, null, null]);
      const events = await auditRows({ organizationId: id, action: "MODULE_EXCEPTION_GRANTED" });
      const event = events[events.length - 1];
      assert.deepEqual(
        { entity: event.entity, entityId: event.entityId, actorId: event.actorId, reason: event.reason, after: event.after },
        { entity: "OrganizationModuleException", entityId: res.body.id, actorId: sa().id, reason: "Pilot customer: attendance for 2026", after: { moduleCode: "ATTENDANCE", reason: "Pilot customer: attendance for 2026" } },
      );
    });

    test("a second ACTIVE exception for the same organization and module is 409 MODULE_EXCEPTION_EXISTS; one row, one event", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      assert.equal((await grant(id)).status, 201);
      const auditBefore = await count("AuditLog", `"action" = 'MODULE_EXCEPTION_GRANTED'`);
      const again = await grant(id, "A second grant of the same thing");
      assert.equal(again.status, 409, JSON.stringify(again.body));
      assert.equal(again.body.error.code, "MODULE_EXCEPTION_EXISTS");
      assert.equal(await count("OrganizationModuleException", `"organizationId" = '${id}'`), 1);
      assert.equal(await count("AuditLog", `"action" = 'MODULE_EXCEPTION_GRANTED'`), auditBefore);
    });

    test("an exception entitles ONLY while the subscription is ACTIVE and has a plan, and activates NOTHING", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      assert.equal((await grant(id)).status, 201); // recorded, but there is no subscription
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: false, effective: false }, "no subscription: nothing");
      assert.equal(await count("OrganizationModule", `"organizationId" = '${id}'`), 0, "an exception activates nothing");

      assert.equal((await assign(id, null)).status, 200); // a subscription row without a plan
      assert.equal((await verdict(id)).entitled, false, "no plan: nothing");

      const without = await createPlan([]);
      assert.equal((await assign(id, without.id)).status, 200);
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: true, effective: false }, "a plan + the exception: entitled, not activated");
      assert.equal(await count("OrganizationModule", `"organizationId" = '${id}'`), 0);

      assert.equal((await setStatus(id, "SUSPENDED")).status, 200);
      assert.equal((await verdict(id)).entitled, false, "suspended: the exception grants nothing");
      assert.equal((await setStatus(id, "ACTIVE")).status, 200);
      assert.equal((await verdict(id)).entitled, true);
    });

    test("a revocation needs a reason, keeps the row (the record of the grant), is audited, and a revoked exception grants nothing", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      assert.equal((await assign(id, (await createPlan([])).id)).status, 200);
      const granted = (await grant(id, "Pilot customer: attendance for 2026")).body;
      assert.equal((await verdict(id)).entitled, true);
      for (const body of [{}, { reason: "" }, { reason: "no" }, { reason: "x".repeat(501) }, { reason: "Fine reason", extra: 1 }]) {
        assert.equal((await api("delete", orgPath(id, "/modules/ATTENDANCE/exception"), body)).status, 400, JSON.stringify(body).slice(0, 40));
      }
      assert.equal((await verdict(id)).entitled, true, "a malformed revocation changed nothing");
      await tick();

      const res = await revoke(id, "The pilot ended on 2026-12-31");
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(
        [res.body.id, res.body.moduleCode, res.body.reason, res.body.revokeReason, Boolean(res.body.revokedAt)],
        [granted.id, "ATTENDANCE", "Pilot customer: attendance for 2026", "The pilot ended on 2026-12-31", true],
      );
      const row = await h.ctx.prisma.organizationModuleException.findUnique({ where: { id: granted.id } });
      assert.deepEqual([row.revokedById, row.revokeReason, row.grantedById, row.reason], [sa().id, "The pilot ended on 2026-12-31", sa().id, "Pilot customer: attendance for 2026"]);
      assert.ok(row.revokedAt);
      const [event] = await auditRows({ organizationId: id, action: "MODULE_EXCEPTION_REVOKED" });
      assert.deepEqual(
        { entityId: event.entityId, actorId: event.actorId, reason: event.reason, before: event.before, after: event.after },
        {
          entityId: granted.id,
          actorId: sa().id,
          reason: "The pilot ended on 2026-12-31",
          before: { moduleCode: "ATTENDANCE", reason: "Pilot customer: attendance for 2026" },
          after: { moduleCode: "ATTENDANCE", reason: "Pilot customer: attendance for 2026", revokeReason: "The pilot ended on 2026-12-31" },
        },
      );
      assert.deepEqual({ ...(await verdict(id)) }, { entitled: false, effective: false }, "a revoked exception grants nothing");
      assert.equal(attendanceOf(await view(id)).activeException, null);

      // once: a second revocation has nothing to revoke; so does an organization that never had one
      const auditBefore = await count("AuditLog");
      assert.equal((await revoke(id)).status, 404);
      assert.equal((await revoke((await bareOrganization("Never excepted")).organization.id)).status, 404);
      assert.equal((await revoke(UNKNOWN())).status, 404);
      assert.equal(await count("AuditLog"), auditBefore);
      assert.equal(await count("OrganizationModuleException", `"organizationId" = '${id}'`), 1, "the row stays");
    });

    test("an exception is never deleted: not by the API (there is no route), not by any writer (PostgreSQL refuses it)", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      const granted = (await grant(id)).body;
      assert.equal((await revoke(id)).status, 200);
      const refused = await h.failure(h.exec(`DELETE FROM "OrganizationModuleException" WHERE "id" = $1`, granted.id));
      assert.equal(refused?.code, "23514");
      assert.match(refused.message, /cannot be deleted/);
      assert.equal(await count("OrganizationModuleException", `"id" = '${granted.id}'`), 1);
      assert.equal((await api("delete", orgPath(id, `/modules/ATTENDANCE/exception/${granted.id}`))).status, 404, "no such route");
    });

    test("a new grant after a revocation is a NEW row: the first stays revoked, exactly one is active, and the list is the history (newest first, with who and why)", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      assert.equal((await assign(id, (await createPlan([])).id)).status, 200);
      const first = (await grant(id, "First pilot period")).body;
      await tick();
      assert.equal((await revoke(id, "First pilot period ended")).status, 200);
      await tick();
      const second = (await grant(id, "Second pilot period")).body;
      assert.notEqual(second.id, first.id);
      assert.equal(await count("OrganizationModuleException", `"organizationId" = '${id}'`), 2);
      assert.equal(await count("OrganizationModuleException", `"organizationId" = '${id}' AND "revokedAt" IS NULL`), 1);

      const all = await api("get", orgPath(id, "/modules/ATTENDANCE/exceptions"));
      assert.equal(all.status, 200, JSON.stringify(all.body));
      assert.deepEqual(all.body.data.map((e) => e.id), [second.id, first.id], "newest first; the default is the whole history");
      assert.deepEqual(all.body.meta, { page: 1, limit: 20, total: 2, totalPages: 1 });
      const [newest, oldest] = all.body.data;
      assert.deepEqual(Object.keys(newest).sort(), ["createdAt", "grantedBy", "id", "moduleCode", "reason", "revokeReason", "revokedAt", "revokedBy"]);
      assert.deepEqual([newest.grantedBy.id, newest.revokedAt, newest.revokedBy, newest.revokeReason], [sa().id, null, null, null]);
      assert.deepEqual([oldest.reason, oldest.grantedBy.id, oldest.revokedBy.id, oldest.revokeReason, Boolean(oldest.revokedAt)], ["First pilot period", sa().id, sa().id, "First pilot period ended", true]);
      assert.deepEqual(Object.keys(oldest.grantedBy).sort(), ["id", "name"]);

      const active = await api("get", orgPath(id, "/modules/ATTENDANCE/exceptions?status=active"));
      assert.deepEqual(active.body.data.map((e) => e.id), [second.id]);
      assert.equal(active.body.meta.total, 1);
      const explicit = await api("get", orgPath(id, "/modules/ATTENDANCE/exceptions?status=all"));
      assert.equal(explicit.body.data.length, 2);
    });

    test("the list paginates, rejects a bad status, page or limit, and shows only the organization's own exceptions", async () => {
      const x = await bareOrganization("Exceptions X");
      const y = await bareOrganization("Exceptions Y");
      for (let i = 1; i <= 3; i += 1) {
        assert.equal((await grant(x.organization.id, `Grant number ${i} for X`)).status, 201);
        assert.equal((await revoke(x.organization.id, `Revocation number ${i}`)).status, 200);
      }
      assert.equal((await grant(y.organization.id, "The only grant of Y")).status, 201);
      const page1 = await api("get", orgPath(x.organization.id, "/modules/ATTENDANCE/exceptions?page=1&limit=2"));
      const page2 = await api("get", orgPath(x.organization.id, "/modules/ATTENDANCE/exceptions?page=2&limit=2"));
      assert.deepEqual([page1.body.data.length, page2.body.data.length, page1.body.meta.total, page1.body.meta.totalPages], [2, 1, 3, 2]);
      assert.equal(new Set([...page1.body.data, ...page2.body.data].map((e) => e.id)).size, 3);
      assert.ok([...page1.body.data, ...page2.body.data].every((e) => /for X$/.test(e.reason)), "never Y's");
      assert.equal((await api("get", orgPath(x.organization.id, "/modules/ATTENDANCE/exceptions?status=active"))).body.meta.total, 0);
      for (const query of ["status=revoked", "status=", "page=0", "limit=0", "limit=101"]) {
        assert.equal((await api("get", orgPath(x.organization.id, `/modules/ATTENDANCE/exceptions?${query}`))).status, 400, query);
      }
      assert.equal((await api("get", orgPath(UNKNOWN(), "/modules/ATTENDANCE/exceptions"))).status, 404);
      assert.equal((await api("get", orgPath(x.organization.id, "/modules/NO_SUCH_MODULE/exceptions"))).status, 404);
    });

    test("an exception for a module that is not offered is 409 MODULE_INACTIVE; revoking one that exists is still allowed", async () => {
      const company = await bareOrganization();
      const id = company.organization.id;
      assert.equal((await grant(id)).status, 201);
      assert.equal((await api("patch", "/api/modules/ATTENDANCE", { isActive: false })).status, 200);
      const inactive = await grant((await bareOrganization("Second Company")).organization.id);
      assert.equal(inactive.status, 409, JSON.stringify(inactive.body));
      assert.equal(inactive.body.error.code, "MODULE_INACTIVE");
      assert.equal((await revoke(id, "Withdrawing the module altogether")).status, 200, "ending an entitlement is always possible");
    });

    test("grants and revocations of another organization's module are 404 for an unknown organization and 404 for an unknown module; nothing is written", async () => {
      const auditBefore = await count("AuditLog");
      assert.equal((await grant(UNKNOWN())).status, 404);
      assert.equal((await grant(w.organization.id, "A reason that is long enough", "NO_SUCH_MODULE")).status, 404);
      assert.equal((await revoke(w.organization.id, "A reason that is long enough", "NO_SUCH_MODULE")).status, 404);
      assert.equal(await count("OrganizationModuleException"), 0);
      assert.equal(await count("AuditLog"), auditBefore);
    });
  });

  // ============================================================================================================================================
  describe("the lifecycles do not leak between organizations", () => {
    test("suspending, changing and revoking in one organization leaves another organization's availability exactly as it was", async () => {
      const other = await seedOtherOrganization(); // its own organization: LEGACY_FULL + ATTENDANCE activated (the fixture's default)
      assert.deepEqual({ ...(await verdict(other.organization.id)) }, { entitled: true, effective: true });
      const id = w.organization.id;
      assert.equal((await setStatus(id, "SUSPENDED")).status, 200);
      assert.equal((await assign(id, null)).status, 200);
      assert.equal((await grant(id)).status, 201);
      assert.equal((await revoke(id)).status, 200);
      assert.equal((await enable(id, false)).status, 200);
      assert.deepEqual({ ...(await verdict(other.organization.id)) }, { entitled: true, effective: true });
      assert.equal((await h.req(other.employee, "get", "/api/attendance/me")).status, 200);
      assert.equal(await count("AuditLog", `"organizationId" = '${other.organization.id}' AND "action" LIKE '%SUBSCRIPTION%'`), 0);
    });
  });
});
