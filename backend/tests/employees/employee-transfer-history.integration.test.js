// THE EMPLOYEE UNIT HISTORY, through the HTTP API (Phase 4): when it records (every path that gives an EMPLOYEE a unit, not only the new endpoint), what it does not record -
// above all, what it never INVENTS - what each row says, how it is read (GET /api/users/:id/transfers) and by whom, that it outlives deactivation, and that it is neither
// the audit trail nor the manager assignment history. The table's own guarantees: tests/database/employee-unit-history. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

let counter = 0;
const email = () => `transfer${++counter}@hr.test`;

describe("employee unit history", () => {
  let w;
  let o;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  const rows = (userId) => h.ctx.prisma.employeeUnitHistory.findMany({ where: { userId }, orderBy: { effectiveAt: "asc" } });
  const managerRows = (userId) => h.ctx.prisma.managerAssignmentHistory.findMany({ where: { managerId: userId }, orderBy: { effectiveAt: "asc" } });
  const shape = (list) => list.map((r) => [r.fromUnitId, r.toUnitId]);
  const create = (actor, body) => h.req(actor, "post", "/api/users", { name: "New Person", email: email(), password: "Passw0rd-1", ...body });
  const patch = (actor, id, body) => h.req(actor, "patch", `/api/users/${id}`, body);
  const transfer = (actor, employee, unit, extra = {}) => h.req(actor, "post", `/api/users/${employee.id}/transfer`, { orgUnitId: unit.id, ...extra });
  const timeline = (actor, userId, query = "") => h.req(actor, "get", `/api/users/${userId}/transfers${query}`);
  const audits = (action) => h.ctx.prisma.auditLog.findMany({ where: { action }, orderBy: { createdAt: "asc" } });
  // an employee that EXISTED BEFORE the history: created with the recording trigger off, so that nothing about them was ever recorded
  async function legacyEmployee(unit, extra = {}) {
    await h.exec(`ALTER TABLE "User" DISABLE TRIGGER "User_record_employee_unit"`);
    try {
      return await h.createUser("EMPLOYEE", unit.id, extra);
    } finally {
      await h.exec(`ALTER TABLE "User" ENABLE TRIGGER "User_record_employee_unit"`);
    }
  }

  describe("the INITIAL placement is recorded by every path that gives an EMPLOYEE a unit", () => {
    test("creating an EMPLOYEE: one row (no source unit, by whom), audited as EMPLOYEE_UNIT_ASSIGNED together with USER_CREATED", async () => {
      const res = await create(w.admin, { role: "EMPLOYEE", orgUnitId: w.units.ops.id });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const [row, ...others] = await rows(res.body.id);
      assert.equal(others.length, 0);
      assert.deepEqual([row.fromUnitId, row.toUnitId, row.organizationId, row.actorId, row.reason], [null, w.units.ops.id, w.organization.id, w.admin.id, null]);
      const [audit] = await audits("EMPLOYEE_UNIT_ASSIGNED");
      assert.deepEqual([audit.action, audit.entity, audit.entityId, audit.subjectUserId, audit.actorId, audit.organizationId], ["EMPLOYEE_UNIT_ASSIGNED", "User", res.body.id, res.body.id, w.admin.id, w.organization.id]);
      assert.deepEqual([audit.before, audit.after], [{ orgUnitId: null }, { orgUnitId: w.units.ops.id, transferId: row.id }]);
      assert.equal((await audits("USER_CREATED")).filter((a) => a.entityId === res.body.id).length, 1);
    });

    test("creating a MANAGER, an ADMIN or an EMPLOYEE (the last in another Organization, by its own ADMIN) records exactly what belongs to it: no employee row for the first two, the Organization's own for the last; the platform's SUPER_ADMIN creates no employee", async () => {
      const before = await h.ctx.prisma.employeeUnitHistory.count();
      const manager = await create(w.admin, { role: "MANAGER", orgUnitId: w.units.ops.id });
      const admin = await create(w.superAdmin, { role: "ADMIN", organizationId: w.organization.id });
      assert.equal(await h.ctx.prisma.employeeUnitHistory.count(), before);
      assert.equal((await rows(manager.body.id)).length + (await rows(admin.body.id)).length, 0);
      // Phase 10: the platform identity creates no employee (403, nothing written); the other Organization's own ADMIN does
      const refused = await create(w.superAdmin, { role: "EMPLOYEE", orgUnitId: o.units.team.id });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      const foreign = await create(o.admin, { role: "EMPLOYEE", orgUnitId: o.units.team.id });
      assert.equal(foreign.status, 201, JSON.stringify(foreign.body));
      assert.equal((await rows(foreign.body.id))[0].organizationId, o.organization.id);
    });

    test("a failed creation leaves no row and no audit row", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      assert.equal((await create(w.admin, { role: "EMPLOYEE", orgUnitId: o.units.team.id })).status, 400, "a unit of another Organization");
      assert.equal((await create(w.admin, { role: "EMPLOYEE" })).status, 400, "an employee without a unit");
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });
  });

  describe("every REAL change is recorded, whichever path made it; nothing else is", () => {
    test("the ordinary user update moves an employee: one row and EMPLOYEE_TRANSFERRED, beside USER_ORG_UNIT_CHANGED (which it always wrote)", async () => {
      const res = await patch(w.admin, w.employee.id, { orgUnitId: w.units.empty.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(shape(await rows(w.employee.id)), [[null, w.units.sales.id], [w.units.sales.id, w.units.empty.id]]);
      assert.equal((await rows(w.employee.id)).at(-1).actorId, w.admin.id);
      assert.equal((await audits("EMPLOYEE_TRANSFERRED")).length, 1);
      assert.equal((await audits("USER_ORG_UNIT_CHANGED")).filter((a) => a.subjectUserId === w.employee.id).length, 1);
    });

    test("a rename, a deactivation and a re-activation write NO row (and no transfer audit)", async () => {
      const before = (await rows(w.employee.id)).length;
      assert.equal((await patch(w.admin, w.employee.id, { name: "Renamed Employee" })).status, 200);
      assert.equal((await h.req(w.admin, "delete", `/api/users/${w.employee.id}`)).status, 200);
      assert.equal((await patch(w.admin, w.employee.id, { isActive: true })).status, 200);
      assert.equal((await rows(w.employee.id)).length, before);
      assert.equal((await audits("EMPLOYEE_TRANSFERRED")).length, 0);
    });

    test("a promotion to MANAGER writes a MANAGER row, never an employee row; the demotion back into the same unit writes nothing", async () => {
      const employeeRows = (await rows(w.employee.id)).length;
      assert.equal((await patch(w.admin, w.employee.id, { role: "MANAGER" })).status, 200);
      assert.equal((await rows(w.employee.id)).length, employeeRows, "no employee row for a manager");
      assert.equal((await managerRows(w.employee.id)).length, 1);
      assert.equal((await patch(w.admin, w.employee.id, { role: "EMPLOYEE" })).status, 200);
      assert.equal((await rows(w.employee.id)).length, employeeRows, "back into the unit of the last row: nothing");
      assert.equal((await managerRows(w.employee.id)).length, 1, "and the manager history is not touched by the demotion");
    });

    test("a MANAGER demoted into ANOTHER unit than the last employee row starts a new spell: EMPLOYEE_UNIT_ASSIGNED, never a transfer the account did not make as an employee", async () => {
      assert.equal((await patch(w.admin, w.manager.id, { role: "EMPLOYEE" })).status, 200); // a manager of Sales, never an employee: no earlier employee row
      assert.deepEqual(shape(await rows(w.manager.id)), [[null, w.units.sales.id]]);
      const [audit] = await audits("EMPLOYEE_UNIT_ASSIGNED");
      assert.deepEqual([audit.subjectUserId, audit.before, audit.after.orgUnitId], [w.manager.id, { orgUnitId: null }, w.units.sales.id]);
      assert.equal((await audits("EMPLOYEE_TRANSFERRED")).length, 0);
    });

    test("an employee that EXISTED BEFORE the history has NO row; the first real transfer records the unit they were really in - nothing is invented before it", async () => {
      const legacy = await legacyEmployee(w.units.sales, { organizationId: w.organization.id });
      assert.equal((await rows(legacy.id)).length, 0);
      assert.deepEqual((await timeline(w.admin, legacy.id)).body, { data: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0 } }, "an empty timeline, not a made-up one");
      assert.equal((await transfer(w.admin, legacy, w.units.empty, { reason: "First recorded move" })).status, 200);
      const list = await rows(legacy.id);
      assert.deepEqual(shape(list), [[w.units.sales.id, w.units.empty.id]], "one row: the real previous unit, the real new one, and no earlier row");
      assert.equal(list[0].reason, "First recorded move");
      const [audit] = await audits("EMPLOYEE_TRANSFERRED");
      assert.deepEqual([audit.subjectUserId, audit.before, audit.after.orgUnitId], [legacy.id, { orgUnitId: w.units.sales.id }, w.units.empty.id]);
      assert.equal((await audits("EMPLOYEE_UNIT_ASSIGNED")).length, 0, "it was not an initial placement");
    });

    test("a refused change - an invalid unit, a policy refusal, a failed audit write - leaves no row and no transfer audit, on this path too", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      assert.equal((await patch(w.admin, w.employee.id, { orgUnitId: "00000000-0000-4000-8000-000000000000" })).status, 400);
      assert.equal((await patch(w.admin, w.employee.id, { orgUnitId: o.units.team.id })).status, 400);
      assert.equal((await patch(w.manager, w.employee.id, { orgUnitId: w.units.empty.id })).status, 403);
      assert.equal((await patch(w.employee, w.employee.id, { orgUnitId: w.units.empty.id })).status, 403);
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      const role = `"${h.ctx.runtimeRole}"`;
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      try {
        assert.equal((await patch(w.admin, w.employee.id, { orgUnitId: w.units.empty.id })).status, 500);
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "all or nothing: the unit, the history and the audit trail");
    });
  });

  describe("the timeline is read", () => {
    async function story() {
      // Sales -> Empty (with a reason) -> Ops (by a second ADMIN of the Organization) -> back to Sales (through the ordinary update)
      const secondAdmin = await h.createUser("ADMIN");
      assert.equal((await transfer(w.admin, w.employee, w.units.empty, { reason: "Opening the branch" })).status, 200);
      assert.equal((await transfer(secondAdmin, w.employee, w.units.ops)).status, 200);
      assert.equal((await patch(w.admin, w.employee.id, { orgUnitId: w.units.sales.id })).status, 200);
      return secondAdmin;
    }

    test("newest first, one entry per placement, with the unit names, the actor and the reason; and it is the same story as the database's", async () => {
      const secondAdmin = await story();
      const res = await timeline(w.admin, w.employee.id);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.meta, { page: 1, limit: 20, total: 4, totalPages: 1 });
      assert.deepEqual(res.body.data.map((r) => [r.fromUnit?.name ?? null, r.toUnit.name]), [["Ops", "Sales"], ["Empty", "Ops"], ["Sales", "Empty"], [null, "Sales"]]);
      assert.deepEqual(res.body.data.map((r) => r.actorId), [w.admin.id, secondAdmin.id, w.admin.id, null]);
      assert.deepEqual(res.body.data.map((r) => r.reason), [null, null, "Opening the branch", null]);
      assert.deepEqual(Object.keys(res.body.data[0]).sort(), ["actorId", "createdAt", "effectiveAt", "fromUnit", "fromUnitId", "id", "reason", "toUnit", "toUnitId", "userId"], "an ADMIN's rows do not name the Organization");
      const effective = res.body.data.map((r) => Date.parse(r.effectiveAt));
      assert.ok(effective.every((t, i) => i === effective.length - 1 || t >= effective[i + 1]), "newest first");
      assert.deepEqual(res.body.data.map((r) => r.id), (await rows(w.employee.id)).map((r) => r.id).reverse());
    });

    test("it is paginated", async () => {
      await story();
      const second = await timeline(w.admin, w.employee.id, "?limit=2&page=2");
      assert.equal(second.body.data.length, 2);
      assert.deepEqual([second.body.meta.page, second.body.meta.total, second.body.meta.totalPages], [2, 4, 2]);
      assert.equal(second.body.data[1].fromUnitId, null, "the oldest row is last");
      assert.equal((await timeline(w.admin, w.employee.id, "?limit=1000")).status, 400);
      assert.equal((await timeline(w.admin, w.employee.id, "?page=0")).status, 400);
    });

    test("Phase 10: a SUPER_ADMIN (platform identity) reads NO employee's timeline - 403 whichever id, the unknown one included, so nothing can be probed; each Organization's ADMIN reads their own, and the rows do not name the Organization", async () => {
      for (const target of [o.employee.id, w.employee.id, "00000000-0000-4000-8000-000000000000"]) assert.equal((await timeline(w.superAdmin, target)).status, 403, target);
      const res = await timeline(o.admin, o.employee.id);
      assert.equal(res.status, 200);
      assert.equal(res.body.data.length, 1);
      assert.ok(!("organizationId" in res.body.data[0]));
    });

    test("an ADMIN reads their own Organization's timelines; another Organization's employee is a 404 - the answer for an id that was never used", async () => {
      assert.equal((await timeline(w.admin, w.peer.id)).status, 200);
      const foreign = await timeline(w.admin, o.employee.id);
      const unknown = await timeline(w.admin, "00000000-0000-4000-8000-000000000000");
      assert.deepEqual([foreign.status, unknown.status], [404, 404]);
      assert.deepEqual([foreign.body.error.code, foreign.body.error.message], [unknown.body.error.code, unknown.body.error.message]);
    });

    test("an EMPLOYEE reads their OWN timeline and nobody else's: 403 for a colleague and for an id that does not exist (no probing); a MANAGER has no access at all, not even to their own or their team's", async () => {
      await story();
      const own = await timeline(w.employee, w.employee.id);
      assert.equal(own.status, 200, JSON.stringify(own.body));
      assert.equal(own.body.data.length, 4);
      assert.ok(!("organizationId" in own.body.data[0]));
      for (const target of [w.peer.id, w.outsider.id, o.employee.id, "00000000-0000-4000-8000-000000000000"]) assert.equal((await timeline(w.employee, target)).status, 403, target);
      for (const target of [w.manager.id, w.employee.id, w.outsider.id]) assert.equal((await timeline(w.manager, target)).status, 403, `manager -> ${target}`);
      assert.equal((await timeline(w.outsiderManager, w.outsider.id)).status, 403);
      assert.equal((await timeline(null, w.employee.id)).status, 401);
    });

    test("somebody who never was an employee has an empty timeline (200); a malformed id is 400", async () => {
      const res = await timeline(w.admin, w.admin.id);
      assert.deepEqual([res.status, res.body.data, res.body.meta.total], [200, [], 0]);
      assert.equal((await timeline(w.admin, "not-a-uuid")).status, 400);
    });
  });

  describe("the history outlives what happens to the employee, the unit and the hierarchy", () => {
    test("a DEACTIVATED employee's timeline is still there, complete, for the people who may read it; and the employee cannot read it any more (they cannot log in)", async () => {
      await transfer(w.admin, w.employee, w.units.empty);
      await h.req(w.admin, "delete", `/api/users/${w.employee.id}`);
      const res = await timeline(w.admin, w.employee.id);
      assert.deepEqual(res.body.data.map((r) => r.toUnit.name), ["Empty", "Sales"]);
      assert.equal((await timeline(w.employee, w.employee.id)).status, 401);
    });

    test("a unit that was renamed or DEACTIVATED after the transfer is still named: the unit's id is what is historical", async () => {
      await transfer(w.admin, w.employee, w.units.empty);
      await transfer(w.admin, w.employee, w.units.ops);
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${w.units.empty.id}`, { name: "Empty, renamed" })).status, 200);
      assert.equal((await h.req(w.admin, "delete", `/api/org-units/${w.units.empty.id}`)).status, 204);
      const res = await timeline(w.admin, w.employee.id);
      assert.deepEqual(res.body.data.map((r) => [r.fromUnit?.id ?? null, r.toUnit.id]), [[w.units.empty.id, w.units.ops.id], [w.units.sales.id, w.units.empty.id], [null, w.units.sales.id]]);
      assert.equal(res.body.data[0].fromUnit.name, "Empty, renamed", "the current name of a deactivated unit");
    });

    test("moving a unit within its Organization, or deactivating a manager, does not touch any employee's history", async () => {
      const before = JSON.stringify(await h.ctx.prisma.employeeUnitHistory.findMany({ orderBy: { id: "asc" } }));
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${w.units.sales.id}`, { parentId: w.units.ops.id })).status, 200);
      assert.equal((await h.req(w.admin, "delete", `/api/users/${w.manager.id}`)).status, 200);
      assert.equal(JSON.stringify(await h.ctx.prisma.employeeUnitHistory.findMany({ orderBy: { id: "asc" } })), before);
    });
  });

  describe("the history cannot be changed through the API, and it is neither the audit trail nor the manager history", () => {
    test("there is no route that writes it: POST, PUT, PATCH and DELETE on /transfers are not found, and so is the singular path with a GET", async () => {
      const before = JSON.stringify(await h.ctx.prisma.employeeUnitHistory.findMany({ orderBy: { id: "asc" } }));
      for (const [method, path] of [["post", `/api/users/${w.employee.id}/transfers`], ["put", `/api/users/${w.employee.id}/transfers`], ["patch", `/api/users/${w.employee.id}/transfers`], ["delete", `/api/users/${w.employee.id}/transfers`], ["get", `/api/users/${w.employee.id}/transfer`]]) {
        const res = await h.req(w.admin, method, path, method === "get" || method === "delete" ? undefined : {});
        assert.equal(res.status, 404, `${method} ${path}`);
      }
      assert.equal(JSON.stringify(await h.ctx.prisma.employeeUnitHistory.findMany({ orderBy: { id: "asc" } })), before, "not a row was written, changed or removed");
    });

    test("history and audit trail are different things: the history says WHERE an employee was and from when; the audit row says that somebody did it, and points at the history row", async () => {
      await transfer(w.admin, w.employee, w.units.empty, { reason: "Because" });
      const row = (await rows(w.employee.id)).at(-1);
      const [audit] = await audits("EMPLOYEE_TRANSFERRED");
      assert.equal(audit.after.transferId, row.id);
      assert.ok(await h.ctx.prisma.employeeUnitHistory.findUnique({ where: { id: audit.after.transferId } }));
      assert.ok(!("actorId" in audit.after) && !("effectiveAt" in audit.after), "the audit row does not duplicate the history");
    });

    test("the two histories stay apart: a transfer writes no manager row, a manager assignment writes no employee row", async () => {
      const [employeeBefore, managerBefore] = [await h.ctx.prisma.employeeUnitHistory.count(), await h.ctx.prisma.managerAssignmentHistory.count()];
      assert.equal((await transfer(w.admin, w.employee, w.units.empty)).status, 200);
      assert.equal(await h.ctx.prisma.managerAssignmentHistory.count(), managerBefore);
      assert.equal(await h.ctx.prisma.employeeUnitHistory.count(), employeeBefore + 1);
      assert.equal((await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.empty.id })).status, 200);
      assert.equal(await h.ctx.prisma.managerAssignmentHistory.count(), managerBefore + 1);
      assert.equal(await h.ctx.prisma.employeeUnitHistory.count(), employeeBefore + 1);
      assert.equal((await h.req(w.admin, "get", `/api/managers/${w.manager.id}/assignments`)).body.data.length, 2, "the manager's own timeline is where it was");
    });
  });
});
