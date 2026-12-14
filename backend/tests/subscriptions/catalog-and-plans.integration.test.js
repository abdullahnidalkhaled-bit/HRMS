// THE MODULE CATALOG AND THE SUBSCRIPTION PLANS (Subscription & Module Management). The platform's own data: only a SUPER_ADMIN reads or changes it, every change is audited in its transaction
// (no Organization: the audit rows of a module or a plan belong to none), nothing is ever deleted - a module, a plan and an entitlement are SWITCHED on and off - and a code, the
// identifier of a module or a plan, never changes. A module that is not offered is available to nobody, at once, and its activations are KEPT; a plan that is not offered cannot be
// assigned any more, and leaves the organizations already on it as they are; an entitlement of a plan that is switched off takes effect for EVERY organization on the plan, at once.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

let planCounter = 0;
const GHOST = "00000000-0000-4000-8000-000000000000";

describe("module catalog and subscription plans", () => {
  let w;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset(); // truncates the Organizations and, with them, every subscription / activation / exception row; the catalog and the plans stay
    // what earlier tests made: the plans that are not part of the installation go (the owner role can: the application role can never delete one) ...
    await h.exec(`DELETE FROM "PlanModule" WHERE "planId" IN (SELECT "id" FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL')`);
    await h.exec(`DELETE FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL'`);
    // ... and what they changed of the installation's own rows is put back
    await h.exec(`UPDATE "Module" SET "isActive" = true, "name" = 'Attendance', "description" = 'Check-in, check-out and attendance records'`);
    await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = true, "name" = 'Legacy full access' WHERE "code" = 'LEGACY_FULL'`);
    await h.exec(`UPDATE "PlanModule" SET "isActive" = true`);
    w = await seedWorld({ passwords: false });
  });

  const sa = () => w.superAdmin;
  const newCode = (prefix = "PLAN") => `${prefix}_${++planCounter}`;
  const createPlan = (moduleCodes, code = newCode(), extra = {}) => h.req(sa(), "post", "/api/subscription-plans", { code, name: `Plan ${code}`, moduleCodes, ...extra });
  const patchPlan = (id, body) => h.req(sa(), "patch", `/api/subscription-plans/${id}`, body);
  const setPlanModule = (planId, isIncluded, code = "ATTENDANCE") => h.req(sa(), "put", `/api/subscription-plans/${planId}/modules/${code}`, { isIncluded });
  const patchModule = (body, code = "ATTENDANCE") => h.req(sa(), "patch", `/api/modules/${code}`, body);
  const assign = (organizationId, planId) => h.req(sa(), "put", `/api/organizations/${organizationId}/subscription`, { planId });
  const enable = (organizationId, isEnabled, code = "ATTENDANCE") => h.req(sa(), "put", `/api/organizations/${organizationId}/modules/${code}`, { isEnabled });
  const grant = (organizationId, reason = "Pilot customer: attendance for 2026") => h.req(sa(), "post", `/api/organizations/${organizationId}/modules/ATTENDANCE/exception`, { reason });
  const modulesOf = async (organizationId) => (await h.req(sa(), "get", `/api/organizations/${organizationId}/modules`)).body.data.find((m) => m.code === "ATTENDANCE");
  const effective = async (organizationId) => (await h.sql(`SELECT "organization_module_effective"($1, 'ATTENDANCE') AS "effective"`, organizationId))[0].effective;
  const audit = (where = {}) => h.ctx.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const count = async (table, where = "true") => (await h.sql(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`))[0].n;
  const planModuleRows = (planId) => h.sql(`SELECT pm."isActive", m."code" FROM "PlanModule" pm JOIN "Module" m ON m."id" = pm."moduleId" WHERE pm."planId" = $1 ORDER BY m."code"`, planId);

  // An Organization with a unit, an ADMIN and an EMPLOYEE and NO plan and NO activated module.
  async function bareOrganization(name = "Bare Company") {
    const { organization, unit } = await h.createOrganization(name, "HQ", { modules: false });
    return {
      organization,
      unit,
      admin: await h.createUser("ADMIN", null, { organizationId: organization.id }),
      employee: await h.createUser("EMPLOYEE", unit.id),
    };
  }
  // An organization ENTITLED by a plan and ACTIVATED: attendance is available to its people.
  async function organizationOn(plan, name) {
    const company = await bareOrganization(name);
    assert.equal((await assign(company.organization.id, plan.id)).status, 200);
    assert.equal((await enable(company.organization.id, true)).status, 200);
    return company;
  }
  const attendanceOf = (company) => h.req(company.employee, "get", "/api/attendance/me");

  // ================================================================================================================================================
  describe("the module catalog", () => {
    test("it is listed and read one by one with the fields of the catalog; an unknown code is 404 and a malformed one 400", async () => {
      const list = await h.req(sa(), "get", "/api/modules");
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.data.map((m) => m.code), ["ATTENDANCE"], "today the catalog has one optional module");
      const [module] = list.body.data;
      assert.deepEqual(Object.keys(module).sort(), ["code", "createdAt", "description", "id", "isActive", "name", "updatedAt"]);
      assert.deepEqual([module.name, module.isActive], ["Attendance", true]);
      const one = await h.req(sa(), "get", "/api/modules/ATTENDANCE");
      assert.equal(one.status, 200);
      assert.deepEqual(one.body, module);
      assert.equal((await h.req(sa(), "get", "/api/modules/PAYROLL")).status, 404);
      assert.equal((await h.req(sa(), "get", "/api/modules/attendance")).status, 400, "a code is upper case");
      assert.equal((await h.req(sa(), "get", "/api/modules/A")).status, 400);
    });

    test("only a SUPER_ADMIN reaches the catalog: ADMIN, MANAGER and EMPLOYEE get 403 and an anonymous caller 401; nothing changes", async () => {
      const before = JSON.stringify(await h.ctx.prisma.module.findMany());
      for (const actor of [w.admin, w.manager, w.employee]) {
        assert.equal((await h.req(actor, "get", "/api/modules")).status, 403, actor.role);
        assert.equal((await h.req(actor, "get", "/api/modules/ATTENDANCE")).status, 403, actor.role);
        assert.equal((await h.req(actor, "patch", "/api/modules/ATTENDANCE", { isActive: false })).status, 403, actor.role);
      }
      assert.equal((await h.req(null, "get", "/api/modules")).status, 401);
      assert.equal((await h.req(null, "patch", "/api/modules/ATTENDANCE", { isActive: false })).status, 401);
      assert.equal(JSON.stringify(await h.ctx.prisma.module.findMany()), before);
      assert.ok(await effective(w.organization.id), "and attendance is still available");
    });

    test("the name and the description are changed and audited (MODULE_UPDATED: no Organization, the SUPER_ADMIN as the actor, before and after); a change that changes nothing writes nothing", async () => {
      const renamed = await patchModule({ name: "Time and attendance", description: "Who is at work, and when" });
      assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
      assert.deepEqual([renamed.body.name, renamed.body.description, renamed.body.isActive], ["Time and attendance", "Who is at work, and when", true]);
      const [row, ...others] = await audit({ entity: "Module" });
      assert.equal(others.length, 0, "one row for one change");
      assert.equal(row.action, "MODULE_UPDATED");
      assert.deepEqual([row.organizationId, row.actorId, row.entityId], [null, sa().id, renamed.body.id]);
      assert.deepEqual(row.before, { code: "ATTENDANCE", name: "Attendance", description: "Check-in, check-out and attendance records", isActive: true });
      assert.deepEqual(row.after, { code: "ATTENDANCE", name: "Time and attendance", description: "Who is at work, and when", isActive: true });
      assert.ok(row.requestId, "tied to its request");
      // the new name is what every organization is shown
      assert.equal((await modulesOf(w.organization.id)).name, "Time and attendance");
      // the description can be cleared
      const cleared = await patchModule({ description: null });
      assert.equal(cleared.body.description, null);
      // nothing changes: nothing is written, nothing is audited
      const rows = (await audit({ entity: "Module" })).length;
      const same = await patchModule({ name: "Time and attendance", description: null, isActive: true });
      assert.equal(same.status, 200);
      assert.equal((await audit({ entity: "Module" })).length, rows);
      const text = JSON.stringify(await audit({ entity: "Module" }));
      assert.ok(!/scrypt|passwordHash|authorization|bearer|token/i.test(text), "no secret of any kind");
    });

    test("the request is validated (strict): an unknown field, the code, an empty body, a name that is too short, a flag that is not a boolean are 400 and change nothing", async () => {
      const before = JSON.stringify(await h.ctx.prisma.module.findMany());
      for (const bad of [{}, { code: "OTHER" }, { id: GHOST }, { name: "x" }, { name: "" }, { isActive: "no" }, { isActive: null }, { description: "" }, { description: "d".repeat(501) }, { name: "Fine name", extra: 1 }]) {
        const res = await patchModule(bad);
        assert.equal(res.status, 400, JSON.stringify(bad));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
      assert.equal(JSON.stringify(await h.ctx.prisma.module.findMany()), before);
      assert.equal((await patchModule({ isActive: false }, "PAYROLL")).status, 404);
      assert.equal((await audit({ entity: "Module" })).length, 0);
    });

    test("a module that is NOT OFFERED is unavailable to every organization at once - activations kept, nothing deleted - and returns, with no one activating anything, when it is offered again", async () => {
      const plan = (await createPlan(["ATTENDANCE"])).body;
      const other = await organizationOn(plan, "Other Company");
      const firstActivation = await h.ctx.prisma.organizationModule.findFirst({ where: { organizationId: w.organization.id } });
      assert.deepEqual([await effective(w.organization.id), await effective(other.organization.id)], [true, true]);
      assert.equal((await attendanceOf(w)).status, 200);
      const sessions = await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 8 });

      const off = await patchModule({ isActive: false });
      assert.equal(off.status, 200, JSON.stringify(off.body));
      assert.equal(off.body.isActive, false);
      for (const organizationId of [w.organization.id, other.organization.id]) {
        assert.equal(await effective(organizationId), false, "unavailable at once");
        const m = await modulesOf(organizationId);
        assert.deepEqual([m.catalogActive, m.entitled, m.enabled, m.effective], [false, false, true, false], "the activation is still ON; only the availability is gone");
      }
      for (const company of [w, other]) {
        const refused = await attendanceOf(company);
        assert.deepEqual([refused.status, refused.body.error.code], [403, "MODULE_NOT_AVAILABLE"]);
      }
      assert.deepEqual((await h.req(w.employee, "get", "/api/auth/me")).body.user.modules, [], "the session no longer lists it");
      const kept = await h.ctx.prisma.organizationModule.findFirst({ where: { organizationId: w.organization.id } });
      assert.deepEqual([kept.isEnabled, kept.updatedAt.getTime()], [true, firstActivation.updatedAt.getTime()], "the activation row is untouched");
      assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: sessions.id } })).checkOutAt !== null, true, "no data was touched");

      const on = await patchModule({ isActive: true });
      assert.equal(on.status, 200);
      assert.deepEqual([await effective(w.organization.id), await effective(other.organization.id)], [true, true], "back at once, nothing re-activated");
      assert.equal((await attendanceOf(w)).status, 200);
      assert.equal((await attendanceOf(other)).status, 200);

      const rows = await audit({ entity: "Module" });
      assert.deepEqual(rows.map((r) => r.action), ["MODULE_CATALOG_DEACTIVATED", "MODULE_CATALOG_ACTIVATED"]);
      assert.deepEqual(rows.map((r) => [r.before.isActive, r.after.isActive, r.organizationId, r.actorId]), [[true, false, null, sa().id], [false, true, null, sa().id]]);
    });

    test("while it is not offered it cannot be activated, granted by an exception or put into a plan (409 MODULE_INACTIVE) - but it can be taken out of a plan and deactivated", async () => {
      const plan = (await createPlan(["ATTENDANCE"])).body;
      const empty = (await createPlan([])).body;
      const candidate = await bareOrganization("Candidate Co");
      await assign(candidate.organization.id, plan.id);
      const active = await organizationOn(plan, "Active Co");
      await patchModule({ isActive: false });

      const activation = await enable(candidate.organization.id, true);
      assert.deepEqual([activation.status, activation.body.error.code], [409, "MODULE_INACTIVE"]);
      const exception = await grant(candidate.organization.id);
      assert.deepEqual([exception.status, exception.body.error.code], [409, "MODULE_INACTIVE"]);
      const newPlan = await createPlan(["ATTENDANCE"], "AFTER_THE_WITHDRAWAL");
      assert.deepEqual([newPlan.status, newPlan.body.error.code], [409, "MODULE_INACTIVE"]);
      assert.equal(await count("SubscriptionPlan", `"code" = 'AFTER_THE_WITHDRAWAL'`), 0, "nothing was left behind");
      const included = await setPlanModule(empty.id, true);
      assert.deepEqual([included.status, included.body.error.code], [409, "MODULE_INACTIVE"]);
      // the database refuses the activation for every writer too
      const direct = await h.failure(h.exec(`INSERT INTO "OrganizationModule" ("id", "organizationId", "moduleId", "isEnabled", "activatedAt", "updatedAt") SELECT gen_random_uuid()::text, $1, "id", true, now(), now() FROM "Module" WHERE "code" = 'ATTENDANCE'`, candidate.organization.id));
      assert.equal(direct?.code, "23514");
      // taking an entitlement out and switching an activation off are always possible
      assert.equal((await setPlanModule(plan.id, false)).status, 200);
      assert.equal((await enable(active.organization.id, false)).status, 200);
      assert.equal(await count("OrganizationModule", `"organizationId" = '${candidate.organization.id}'`), 0);
    });

    test("the code never changes: not through the API (400), not for the owner role (the trigger), not for the application role (42501); and nothing in the catalog is created or deleted by the application", async () => {
      const code = async () => (await h.sql(`SELECT "code" FROM "Module"`)).map((r) => r.code);
      assert.equal((await patchModule({ code: "ATTENDANCE_V2" })).status, 400);
      const asOwner = await h.failure(h.exec(`UPDATE "Module" SET "code" = 'ATTENDANCE_V2' WHERE "code" = 'ATTENDANCE'`));
      assert.equal(asOwner?.code, "23514");
      assert.match(asOwner.message, /code of a Module is its identifier and cannot change/);
      const rt = h.runtimeClient("catalog");
      for (const statement of [
        `UPDATE "Module" SET "code" = 'ATTENDANCE_V2' WHERE "code" = 'ATTENDANCE'`,
        `UPDATE "Module" SET "createdAt" = now()`,
        `INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES ('m-new', 'PAYROLL', 'Payroll', now())`,
        `DELETE FROM "Module"`,
      ]) {
        assert.equal((await h.failure(rt.$executeRawUnsafe(statement)))?.code, "42501", statement);
      }
      assert.deepEqual(await code(), ["ATTENDANCE"]);
      // what the application role MAY change is what a SUPER_ADMIN changes: the name, the description, whether it is offered
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Module" SET "name" = 'Attendance'`)), null);
    });

    test("a module is not created through the API: POST /api/modules, and PUT and DELETE of one, are 404 - the catalog is managed by releases", async () => {
      assert.equal((await h.req(sa(), "post", "/api/modules", { code: "PAYROLL", name: "Payroll" })).status, 404);
      assert.equal((await h.req(sa(), "put", "/api/modules/ATTENDANCE", { name: "Attendance" })).status, 404);
      assert.equal((await h.req(sa(), "delete", "/api/modules/ATTENDANCE")).status, 404);
      assert.deepEqual((await h.sql(`SELECT "code" FROM "Module"`)).map((r) => r.code), ["ATTENDANCE"]);
    });

    test("a change of the catalog is one transaction with its audit row: when the audit row cannot be written the change is undone (500) - and once it can, the same request works", async () => {
      const role = `"${h.ctx.runtimeRole}"`;
      const before = JSON.stringify(await h.ctx.prisma.module.findMany());
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      let res;
      try {
        res = await patchModule({ isActive: false });
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      assert.equal(res.status, 500);
      assert.equal(JSON.stringify(await h.ctx.prisma.module.findMany()), before, "the module is as it was");
      assert.ok(await effective(w.organization.id), "and attendance is still available");
      assert.equal((await patchModule({ isActive: false })).status, 200);
    });
  });

  // ================================================================================================================================================
  describe("subscription plans", () => {
    test("a plan is created with the modules it includes (none, or ATTENDANCE), offered, and read back by its id with its entitlements", async () => {
      const bare = await createPlan([], "BARE_CORE", { description: "Only the core capabilities" });
      const full = await createPlan(["ATTENDANCE"], "WITH_ATTENDANCE");
      assert.deepEqual([bare.status, full.status], [201, 201]);
      assert.deepEqual([bare.body.code, bare.body.moduleCodes, bare.body.entitlements, bare.body.description, bare.body.isActive], ["BARE_CORE", [], [], "Only the core capabilities", true]);
      assert.deepEqual([full.body.moduleCodes, full.body.entitlements, full.body.description], [["ATTENDANCE"], [{ code: "ATTENDANCE", isActive: true }], null]);
      const read = await h.req(sa(), "get", `/api/subscription-plans/${full.body.id}`);
      assert.equal(read.status, 200);
      assert.deepEqual(read.body, full.body);
      assert.equal((await h.req(sa(), "get", `/api/subscription-plans/${GHOST}`)).status, 404);
      assert.equal((await h.req(sa(), "get", "/api/subscription-plans/not-a-uuid")).status, 400);
      assert.deepEqual(await planModuleRows(full.body.id), [{ isActive: true, code: "ATTENDANCE" }]);
      // creating a plan activates nothing for anybody
      assert.equal(await count("OrganizationModule", `"organizationId" <> '${w.organization.id}'`), 0);
    });

    test("a duplicate code is 409 PLAN_CODE_EXISTS, an unknown module is 400 INVALID_MODULE (naming it), and nothing is left behind by either", async () => {
      await createPlan(["ATTENDANCE"], "TAKEN_CODE");
      const before = [await count("SubscriptionPlan"), await count("PlanModule")];
      const duplicate = await createPlan([], "TAKEN_CODE");
      assert.deepEqual([duplicate.status, duplicate.body.error.code], [409, "PLAN_CODE_EXISTS"]);
      const unknown = await createPlan(["ATTENDANCE", "PAYROLL"], "NO_SUCH_MODULE");
      assert.deepEqual([unknown.status, unknown.body.error.code], [400, "INVALID_MODULE"]);
      assert.deepEqual(unknown.body.error.details?.unknown ?? unknown.body.error.details, ["PAYROLL"], "it names the module that does not exist");
      assert.deepEqual([await count("SubscriptionPlan"), await count("PlanModule")], before, "the plan and its rows are one transaction");
    });

    test("the list is paginated and can be filtered by whether the plan is offered", async () => {
      const codes = ["LIST_A", "LIST_B", "LIST_C", "LIST_D", "LIST_E"];
      const created = [];
      for (const code of codes) created.push((await createPlan([], code)).body);
      await patchPlan(created[1].id, { isActive: false });
      await patchPlan(created[3].id, { isActive: false });

      const all = await h.req(sa(), "get", "/api/subscription-plans?limit=100");
      assert.deepEqual(all.body.data.map((p) => p.code), ["LEGACY_FULL", ...codes]);
      assert.deepEqual(all.body.meta, { page: 1, limit: 100, total: 6, totalPages: 1 });
      const inactive = await h.req(sa(), "get", "/api/subscription-plans?isActive=false");
      assert.deepEqual(inactive.body.data.map((p) => p.code), ["LIST_B", "LIST_D"]);
      assert.equal(inactive.body.meta.total, 2);
      const active = await h.req(sa(), "get", "/api/subscription-plans?isActive=true&limit=100");
      assert.deepEqual(active.body.data.map((p) => p.code), ["LEGACY_FULL", "LIST_A", "LIST_C", "LIST_E"]);
      const second = await h.req(sa(), "get", "/api/subscription-plans?limit=2&page=2");
      assert.deepEqual(second.body.data.map((p) => p.code), ["LIST_B", "LIST_C"], "page 1 is LEGACY_FULL and LIST_A");
      assert.deepEqual(second.body.meta, { page: 2, limit: 2, total: 6, totalPages: 3 });
      assert.deepEqual((await h.req(sa(), "get", "/api/subscription-plans?limit=2&page=9")).body.data, []);
      for (const query of ["limit=0", "limit=101", "page=0", "isActive=maybe", "limit=abc"]) assert.equal((await h.req(sa(), "get", `/api/subscription-plans?${query}`)).status, 400, query);
    });

    test("a plan's name, description and whether it is offered are changed and audited (one row per kind of change: SUBSCRIPTION_PLAN_UPDATED, _DEACTIVATED, _ACTIVATED); a change that changes nothing writes nothing", async () => {
      const plan = (await createPlan(["ATTENDANCE"], "EDITED_PLAN")).body;
      const rows = async () => audit({ entity: "SubscriptionPlan", entityId: plan.id, action: { not: "SUBSCRIPTION_PLAN_CREATED" } });

      const renamed = await patchPlan(plan.id, { name: "Edited plan, new name", description: "Now with a description" });
      assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
      assert.deepEqual([renamed.body.name, renamed.body.description, renamed.body.code, renamed.body.isActive], ["Edited plan, new name", "Now with a description", "EDITED_PLAN", true]);
      assert.deepEqual((await rows()).map((r) => r.action), ["SUBSCRIPTION_PLAN_UPDATED"]);

      const both = await patchPlan(plan.id, { name: "Edited again", isActive: false });
      assert.deepEqual([both.status, both.body.isActive], [200, false]);
      assert.deepEqual((await rows()).map((r) => r.action), ["SUBSCRIPTION_PLAN_UPDATED", "SUBSCRIPTION_PLAN_UPDATED", "SUBSCRIPTION_PLAN_DEACTIVATED"], "a rename and a withdrawal are two facts, two rows");
      assert.equal((await patchPlan(plan.id, { isActive: true })).status, 200);
      const [updated, , deactivated, activated] = await rows();
      assert.deepEqual(updated.before, { code: "EDITED_PLAN", name: "Plan EDITED_PLAN", description: null, isActive: true });
      assert.deepEqual(updated.after, { code: "EDITED_PLAN", name: "Edited plan, new name", description: "Now with a description", isActive: true });
      assert.deepEqual([deactivated.before.isActive, deactivated.after.isActive, activated.before.isActive, activated.after.isActive], [true, false, false, true]);
      for (const row of await rows()) assert.deepEqual([row.organizationId, row.actorId, row.entityId], [null, sa().id, plan.id]);

      const count0 = (await rows()).length;
      assert.equal((await patchPlan(plan.id, { name: "Edited again", description: "Now with a description", isActive: true })).status, 200);
      assert.equal((await rows()).length, count0, "nothing changes: nothing is audited");
      assert.equal((await patchPlan(plan.id, { description: null })).body.description, null);
    });

    test("the request is validated (strict): the code, an unknown field, an empty body, a short name, a flag that is not a boolean are 400; an unknown plan is 404", async () => {
      const plan = (await createPlan([], "STRICT_PLAN")).body;
      const before = JSON.stringify(await h.ctx.prisma.subscriptionPlan.findUnique({ where: { id: plan.id } }));
      for (const bad of [{}, { code: "OTHER_CODE" }, { id: GHOST }, { moduleCodes: ["ATTENDANCE"] }, { name: "x" }, { isActive: "false" }, { description: "" }, { name: "Fine name", extra: true }]) {
        const res = await patchPlan(plan.id, bad);
        assert.equal(res.status, 400, JSON.stringify(bad));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
      assert.equal(JSON.stringify(await h.ctx.prisma.subscriptionPlan.findUnique({ where: { id: plan.id } })), before);
      assert.equal((await patchPlan(GHOST, { name: "Nobody's plan" })).status, 404);
      assert.equal((await patchPlan("not-a-uuid", { name: "Nobody's plan" })).status, 400);
    });

    test("a plan's code never changes: not through the API (400), not for the owner role (the trigger), not for the application role (42501)", async () => {
      const plan = (await createPlan([], "STABLE_CODE")).body;
      assert.equal((await patchPlan(plan.id, { code: "OTHER_CODE" })).status, 400);
      const asOwner = await h.failure(h.exec(`UPDATE "SubscriptionPlan" SET "code" = 'OTHER_CODE' WHERE "id" = $1`, plan.id));
      assert.equal(asOwner?.code, "23514");
      assert.match(asOwner.message, /code of a SubscriptionPlan is its identifier and cannot change/);
      const rt = h.runtimeClient("plan-code");
      assert.equal((await h.failure(rt.$executeRawUnsafe(`UPDATE "SubscriptionPlan" SET "code" = 'OTHER_CODE' WHERE "id" = $1`, plan.id)))?.code, "42501");
      assert.equal((await h.ctx.prisma.subscriptionPlan.findUnique({ where: { id: plan.id } })).code, "STABLE_CODE");
    });

    test("a plan is never deleted: PUT and DELETE of one are 404, the application role cannot delete a plan or an entitlement (42501), and what an organization points at cannot be deleted by anybody (23001)", async () => {
      const plan = (await createPlan(["ATTENDANCE"], "KEPT_FOR_EVER")).body;
      assert.equal((await h.req(sa(), "put", `/api/subscription-plans/${plan.id}`, { name: "Replaced", moduleCodes: [] })).status, 404);
      assert.equal((await h.req(sa(), "delete", `/api/subscription-plans/${plan.id}`)).status, 404);
      assert.equal((await h.req(sa(), "delete", `/api/subscription-plans/${plan.id}/modules/ATTENDANCE`)).status, 404, "an entitlement is switched off, not deleted");
      const rt = h.runtimeClient("plans-delete");
      for (const statement of [`DELETE FROM "SubscriptionPlan" WHERE "id" = $1`, `DELETE FROM "PlanModule" WHERE "planId" = $1`]) {
        assert.equal((await h.failure(rt.$executeRawUnsafe(statement, plan.id)))?.code, "42501", statement);
      }
      assert.deepEqual(await planModuleRows(plan.id), [{ isActive: true, code: "ATTENDANCE" }]);
      await assign((await bareOrganization("Points At It")).organization.id, plan.id);
      assert.equal((await h.failure(h.exec(`DELETE FROM "SubscriptionPlan" WHERE "id" = $1`, plan.id)))?.code, "23001", "RESTRICT: the plan an organization is on cannot be deleted");
    });
  });

  // ================================================================================================================================================
  describe("a plan that is not offered: it cannot be assigned any more, and the organizations already on it are left as they are", () => {
    test("assigning it is 409 PLAN_INACTIVE and changes nothing; the database refuses it for every writer; re-offering it makes it assignable again", async () => {
      const plan = (await createPlan(["ATTENDANCE"], "WITHDRAWN_PLAN")).body;
      const company = await bareOrganization("Wants It");
      assert.equal((await patchPlan(plan.id, { isActive: false })).status, 200);

      const refused = await assign(company.organization.id, plan.id);
      assert.deepEqual([refused.status, refused.body.error.code], [409, "PLAN_INACTIVE"]);
      assert.equal(await count("OrganizationSubscription", `"organizationId" = '${company.organization.id}'`), 0, "no subscription row");
      assert.equal(await count("AuditLog", `"entity" = 'OrganizationSubscription'`), 0, "and nothing audited");
      // direct writes: a NEW assignment of an inactive plan is refused by the trigger, whoever writes it
      const insert = await h.failure(h.exec(`INSERT INTO "OrganizationSubscription" ("id", "organizationId", "planId", "updatedAt") VALUES (gen_random_uuid()::text, $1, $2, now())`, company.organization.id, plan.id));
      assert.equal(insert?.code, "23514");
      assert.match(insert.message, /not active cannot be assigned/);

      assert.equal((await patchPlan(plan.id, { isActive: true })).status, 200);
      assert.equal((await assign(company.organization.id, plan.id)).status, 200);
    });

    test("an organization already on it is GRANDFATHERED: its availability, its attendance and even a new activation keep working; moving it away is possible, moving it back is not", async () => {
      const plan = (await createPlan(["ATTENDANCE"], "GRANDFATHER")).body;
      const other = (await createPlan(["ATTENDANCE"], "THE_OTHER_PLAN")).body;
      const company = await organizationOn(plan, "Already On It");
      const id = company.organization.id;
      assert.equal((await patchPlan(plan.id, { isActive: false })).status, 200);

      assert.equal(await effective(id), true, "nothing an organization may use changed");
      assert.equal((await attendanceOf(company)).status, 200);
      const m = await modulesOf(id);
      assert.deepEqual([m.planIncludes, m.entitled, m.enabled, m.effective], [true, true, true, true]);
      assert.equal((await h.req(sa(), "get", `/api/organizations/${id}/subscription`)).body.plan.isActive, false, "the subscription says that its plan is withdrawn");
      assert.equal((await enable(id, false)).status, 200);
      assert.equal((await enable(id, true)).status, 200, "it is still entitled, so it can be activated again");

      // re-assigning its CURRENT plan is a no-op, although the plan is withdrawn: nothing is written, nothing is audited
      const rows = await count("AuditLog", `"entity" = 'OrganizationSubscription'`);
      const again = await assign(id, plan.id);
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.equal(await count("AuditLog", `"entity" = 'OrganizationSubscription'`), rows);
      // the database does not judge an unrelated change of a subscription that sits on a withdrawn plan
      assert.equal(await h.failure(h.exec(`UPDATE "OrganizationSubscription" SET "updatedAt" = now() WHERE "organizationId" = $1`, id)), null);

      // moving away is fine, moving back to the withdrawn plan is not (the trigger says so for the owner role as well)
      assert.equal((await assign(id, other.id)).status, 200);
      const back = await assign(id, plan.id);
      assert.deepEqual([back.status, back.body.error.code], [409, "PLAN_INACTIVE"]);
      const direct = await h.failure(h.exec(`UPDATE "OrganizationSubscription" SET "planId" = $1 WHERE "organizationId" = $2`, plan.id, id));
      assert.equal(direct?.code, "23514");
      // taking the plan away entirely is always possible
      assert.equal((await assign(id, null)).status, 200);
    });
  });

  // ================================================================================================================================================
  describe("the entitlements of a plan: switched on and off, never deleted, effective for EVERY organization on the plan at once", () => {
    test("adding creates the entitlement, removing switches it OFF (the row stays), adding again switches the same row on; each is audited with the plan's code and the module's", async () => {
      const plan = (await createPlan([], "SWITCHED_PLAN")).body;
      assert.deepEqual(await planModuleRows(plan.id), []);

      const added = await setPlanModule(plan.id, true);
      assert.equal(added.status, 200, JSON.stringify(added.body));
      assert.deepEqual([added.body.moduleCodes, added.body.entitlements], [["ATTENDANCE"], [{ code: "ATTENDANCE", isActive: true }]]);
      assert.deepEqual(await planModuleRows(plan.id), [{ isActive: true, code: "ATTENDANCE" }]);

      const removed = await setPlanModule(plan.id, false);
      assert.equal(removed.status, 200);
      assert.deepEqual([removed.body.moduleCodes, removed.body.entitlements], [[], [{ code: "ATTENDANCE", isActive: false }]], "the plan still knows the entitlement: it is switched off");
      assert.deepEqual(await planModuleRows(plan.id), [{ isActive: false, code: "ATTENDANCE" }], "the row stays");

      assert.equal((await setPlanModule(plan.id, true)).status, 200);
      assert.deepEqual(await planModuleRows(plan.id), [{ isActive: true, code: "ATTENDANCE" }], "the SAME row, switched on again: the pair stays unique");
      assert.equal(await count("PlanModule", `"planId" = '${plan.id}'`), 1);

      const rows = await audit({ entity: "SubscriptionPlan", entityId: plan.id, action: { in: ["SUBSCRIPTION_PLAN_MODULE_ADDED", "SUBSCRIPTION_PLAN_MODULE_REMOVED"] } });
      assert.deepEqual(rows.map((r) => r.action), ["SUBSCRIPTION_PLAN_MODULE_ADDED", "SUBSCRIPTION_PLAN_MODULE_REMOVED", "SUBSCRIPTION_PLAN_MODULE_ADDED"]);
      assert.deepEqual(rows.map((r) => [r.before.isIncluded, r.after.isIncluded]), [[false, true], [true, false], [false, true]]);
      for (const row of rows) {
        assert.deepEqual([row.organizationId, row.actorId, row.before.code, row.before.moduleCode, row.after.code, row.after.moduleCode], [null, sa().id, "SWITCHED_PLAN", "ATTENDANCE", "SWITCHED_PLAN", "ATTENDANCE"]);
      }
      assert.ok(!/scrypt|passwordHash|authorization|bearer|token/i.test(JSON.stringify(rows)), "no secret of any kind");
    });

    test("a request that changes nothing writes nothing: adding what is included, removing what never was (no row is created for it), audited by no one", async () => {
      const included = (await createPlan(["ATTENDANCE"], "ALREADY_IN")).body;
      const never = (await createPlan([], "NEVER_IN")).body;
      const rows = async () => count("AuditLog", `"action" LIKE 'SUBSCRIPTION_PLAN_MODULE_%'`);
      assert.equal((await setPlanModule(included.id, true)).status, 200);
      assert.equal((await setPlanModule(never.id, false)).status, 200);
      assert.equal(await rows(), 0);
      assert.deepEqual(await planModuleRows(included.id), [{ isActive: true, code: "ATTENDANCE" }]);
      assert.deepEqual(await planModuleRows(never.id), [], "removing what was never included created no row");
      // two identical requests at once: one change, one audit row
      const answers = await Promise.all([setPlanModule(never.id, true), setPlanModule(never.id, true), setPlanModule(never.id, true)]);
      assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
      assert.equal(await rows(), 1);
      assert.equal(await count("PlanModule", `"planId" = '${never.id}'`), 1);
    });

    test("the request is validated: an unknown plan or module is 404, a malformed code or id and a flag that is not a boolean are 400, an unknown field is 400", async () => {
      const plan = (await createPlan([], "VALIDATED")).body;
      assert.equal((await setPlanModule(GHOST, true)).status, 404);
      assert.equal((await setPlanModule(plan.id, true, "PAYROLL")).status, 404);
      assert.equal((await h.req(sa(), "put", `/api/subscription-plans/${plan.id}/modules/attendance`, { isIncluded: true })).status, 400);
      assert.equal((await h.req(sa(), "put", `/api/subscription-plans/not-a-uuid/modules/ATTENDANCE`, { isIncluded: true })).status, 400);
      for (const body of [{}, { isIncluded: "yes" }, { isIncluded: 1 }, { isIncluded: true, extra: 1 }]) {
        assert.equal((await h.req(sa(), "put", `/api/subscription-plans/${plan.id}/modules/ATTENDANCE`, body)).status, 400, JSON.stringify(body));
      }
      assert.deepEqual(await planModuleRows(plan.id), []);
      assert.equal(await count("AuditLog", `"action" LIKE 'SUBSCRIPTION_PLAN_MODULE_%'`), 0);
    });

    test("it takes effect at once for EVERY organization on the plan - their activations are kept and untouched - and for no other: removing it makes attendance unavailable to all of them, adding it back restores it without activating anything", async () => {
      const shared = (await createPlan(["ATTENDANCE"], "SHARED_PLAN")).body;
      const elsewhere = (await createPlan(["ATTENDANCE"], "SOMEWHERE_ELSE")).body;
      const a = await organizationOn(shared, "Company A");
      const b = await organizationOn(shared, "Company B");
      const c = await organizationOn(elsewhere, "Company C");
      const activations = async () => JSON.stringify(await h.ctx.prisma.organizationModule.findMany({ orderBy: { id: "asc" } }));
      const before = await activations();
      for (const company of [a, b, c]) assert.equal((await attendanceOf(company)).status, 200);

      assert.equal((await setPlanModule(shared.id, false)).status, 200);
      assert.deepEqual([await effective(a.organization.id), await effective(b.organization.id), await effective(c.organization.id)], [false, false, true], "A and B lose it, C is on another plan");
      for (const company of [a, b]) {
        const refused = await attendanceOf(company);
        assert.deepEqual([refused.status, refused.body.error.code], [403, "MODULE_NOT_AVAILABLE"]);
        const m = await modulesOf(company.organization.id);
        assert.deepEqual([m.planIncludes, m.entitled, m.enabled, m.effective], [false, false, true, false], "activation kept, entitlement gone");
      }
      assert.equal((await attendanceOf(c)).status, 200);
      assert.equal(await activations(), before, "not one activation row was touched by a change of the plan");

      assert.equal((await setPlanModule(shared.id, true)).status, 200);
      assert.deepEqual([await effective(a.organization.id), await effective(b.organization.id)], [true, true], "back at once, with no one activating anything");
      for (const company of [a, b]) assert.equal((await attendanceOf(company)).status, 200);
      assert.equal(await activations(), before);
    });

    test("an exception keeps an organization available when its plan loses the module; a plan that is changed away from the module leaves the activation kept", async () => {
      const plan = (await createPlan(["ATTENDANCE"], "LOSES_IT")).body;
      const company = await organizationOn(plan, "Excepted Co");
      assert.equal((await grant(company.organization.id)).status, 201);
      assert.equal((await setPlanModule(plan.id, false)).status, 200);
      const m = await modulesOf(company.organization.id);
      assert.deepEqual([m.planIncludes, m.activeException !== null, m.entitled, m.effective], [false, true, true, true], "the exception entitles, the activation was kept");
      assert.equal((await attendanceOf(company)).status, 200);
    });

    test("only a SUPER_ADMIN changes a plan or its entitlements: ADMIN, MANAGER and EMPLOYEE get 403 on every route, an anonymous caller 401; nothing changes", async () => {
      const plan = (await createPlan(["ATTENDANCE"], "PLATFORM_ONLY")).body;
      const snapshot = async () => JSON.stringify([await h.ctx.prisma.subscriptionPlan.findMany({ orderBy: { id: "asc" } }), await h.ctx.prisma.planModule.findMany({ orderBy: [{ planId: "asc" }, { moduleId: "asc" }] }), await h.ctx.prisma.auditLog.count({ where: { action: { not: { endsWith: "_DENIED" } } } })]);
      const before = await snapshot();
      const routes = [
        ["get", `/api/subscription-plans/${plan.id}`],
        ["patch", `/api/subscription-plans/${plan.id}`, { isActive: false }],
        ["put", `/api/subscription-plans/${plan.id}/modules/ATTENDANCE`, { isIncluded: false }],
        ["post", "/api/subscription-plans", { code: "SNEAKY_PLAN", name: "Sneaky", moduleCodes: [] }],
      ];
      for (const actor of [w.admin, w.manager, w.employee]) {
        for (const [method, route, body] of routes) assert.equal((await h.req(actor, method, route, body)).status, 403, `${actor.role} ${method} ${route}`);
      }
      for (const [method, route, body] of routes) assert.equal((await h.req(null, method, route, body)).status, 401, `anonymous ${method} ${route}`);
      assert.equal(await snapshot(), before);
    });

    test("a change of an entitlement is one transaction with its audit row: when the audit row cannot be written the change is undone (500), and once it can, the same request works", async () => {
      const plan = (await createPlan(["ATTENDANCE"], "ATOMIC_ENTITLEMENT")).body;
      const company = await organizationOn(plan, "Atomic Entitlement Co");
      const role = `"${h.ctx.runtimeRole}"`;
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      let res;
      try {
        res = await setPlanModule(plan.id, false);
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      assert.equal(res.status, 500);
      assert.deepEqual(await planModuleRows(plan.id), [{ isActive: true, code: "ATTENDANCE" }], "the entitlement is as it was");
      assert.equal(await effective(company.organization.id), true, "and so is the availability");
      assert.equal((await setPlanModule(plan.id, false)).status, 200);
      assert.equal(await effective(company.organization.id), false);
    });
  });
});
