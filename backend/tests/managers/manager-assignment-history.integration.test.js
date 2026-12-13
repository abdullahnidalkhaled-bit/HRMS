// THE MANAGER ASSIGNMENT HISTORY, through the HTTP API (Phase 3): when it records (every path that gives a MANAGER a unit, not only the new endpoint), what it
// does not record, what each row says, how it is read (GET /api/managers/:id/assignments) and by whom, that it outlives deactivation, and that it is not the audit trail
// and not an employee transfer history. The table's own guarantees: tests/database/manager-assignment-history. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

let counter = 0;
const email = () => `history${++counter}@hr.test`;

describe("manager assignment history", () => {
  let w;
  let o;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  const rows = (managerId) => h.ctx.prisma.managerAssignmentHistory.findMany({ where: { managerId }, orderBy: { effectiveAt: "asc" } });
  const shape = (list) => list.map((r) => [r.previousUnitId, r.newUnitId]);
  const create = (actor, body) => h.req(actor, "post", "/api/users", { name: "New Manager", email: email(), password: "Passw0rd-1", ...body });
  const patch = (actor, id, body) => h.req(actor, "patch", `/api/users/${id}`, body);
  const timeline = (actor, managerId, query = "") => h.req(actor, "get", `/api/managers/${managerId}/assignments${query}`);
  const assignmentAudits = () => h.ctx.prisma.auditLog.findMany({ where: { action: { in: ["MANAGER_ASSIGNED", "MANAGER_REASSIGNED"] } }, orderBy: { createdAt: "asc" } });

  describe("the INITIAL assignment is recorded by every path that gives a MANAGER a unit", () => {
    test("creating a MANAGER: one row (no previous unit, by whom), audited as MANAGER_ASSIGNED together with USER_CREATED", async () => {
      const res = await create(w.admin, { role: "MANAGER", orgUnitId: w.units.ops.id });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const [row, ...others] = await rows(res.body.id);
      assert.equal(others.length, 0);
      assert.deepEqual([row.previousUnitId, row.newUnitId, row.organizationId, row.actorId, row.reason], [null, w.units.ops.id, w.organization.id, w.admin.id, null]);
      const [audit] = await assignmentAudits();
      assert.deepEqual([audit.action, audit.entity, audit.entityId, audit.subjectUserId, audit.actorId, audit.organizationId], ["MANAGER_ASSIGNED", "ManagerAssignment", row.id, res.body.id, w.admin.id, w.organization.id]);
      assert.deepEqual([audit.before, audit.after], [{ unitId: null }, { unitId: w.units.ops.id }]);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "USER_CREATED", entityId: res.body.id } }), 1);
    });

    test("creating an EMPLOYEE, an ADMIN or a SUPER_ADMIN-managed account records NOTHING: they are not managers", async () => {
      assert.equal((await create(w.admin, { role: "EMPLOYEE", orgUnitId: w.units.sales.id })).status, 201);
      assert.equal((await create(w.superAdmin, { role: "ADMIN", organizationId: w.organization.id })).status, 201);
      assert.equal(await h.ctx.prisma.managerAssignmentHistory.count({ where: { id: { notIn: (await h.ctx.prisma.managerAssignmentHistory.findMany({ where: { managerId: { in: [w.manager.id, w.outsiderManager.id, o.manager.id] } }, select: { id: true } })).map((r) => r.id) } } }), 0);
      assert.equal((await assignmentAudits()).length, 0);
    });

    test("promoting an EMPLOYEE to MANAGER records the initial assignment (by the administrator who promoted them), with USER_ROLE_CHANGED beside it", async () => {
      const res = await patch(w.admin, w.employee.id, { role: "MANAGER" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const [row, ...others] = await rows(w.employee.id);
      assert.equal(others.length, 0);
      assert.deepEqual([row.previousUnitId, row.newUnitId, row.actorId], [null, w.units.sales.id, w.admin.id]);
      assert.equal((await assignmentAudits()).length, 1);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "USER_ROLE_CHANGED", subjectUserId: w.employee.id } }), 1);
    });

    test("Phase 10: an ADMIN account cannot be made a manager by anybody - not by the SUPER_ADMIN (the platform never moves a person between roles), not by another ADMIN: 403, and no assignment row is written", async () => {
      const before = await h.ctx.prisma.managerAssignmentHistory.count();
      for (const actor of [w.superAdmin, o.secondAdmin]) {
        const res = await patch(actor, o.admin.id, { role: "MANAGER", orgUnitId: o.units.team.id });
        assert.equal(res.status, 403, JSON.stringify(res.body));
      }
      assert.equal(await h.ctx.prisma.managerAssignmentHistory.count(), before);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: o.admin.id } })).role, "ADMIN");
      assert.equal((await assignmentAudits()).length, 0);
    });

    test("a legacy INACTIVE manager with no unit gets none until a unit is given: then an initial assignment, and re-activating records nothing more", async () => {
      const legacy = await h.createUser("MANAGER", null, { isActive: false });
      assert.equal((await rows(legacy.id)).length, 0);
      assert.equal((await patch(w.admin, legacy.id, { orgUnitId: w.units.empty.id })).status, 200, "a unit alone, without re-activating");
      assert.deepEqual(shape(await rows(legacy.id)), [[null, w.units.empty.id]]);
      assert.equal((await patch(w.admin, legacy.id, { isActive: true })).status, 200);
      assert.equal((await rows(legacy.id)).length, 1, "the same unit: no new row");
    });
  });

  describe("every REAL change is recorded, whichever path made it; nothing else is", () => {
    test("the ordinary user update moves a manager: one row and MANAGER_REASSIGNED, beside USER_ORG_UNIT_CHANGED", async () => {
      const res = await patch(w.admin, w.manager.id, { orgUnitId: w.units.empty.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(shape(await rows(w.manager.id)), [[null, w.units.sales.id], [w.units.sales.id, w.units.empty.id]]);
      assert.deepEqual((await rows(w.manager.id)).at(-1).actorId, w.admin.id);
      const audits = await assignmentAudits();
      assert.deepEqual(audits.map((a) => a.action), ["MANAGER_REASSIGNED"]);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "USER_ORG_UNIT_CHANGED", subjectUserId: w.manager.id } }), 1);
    });

    test("a rename, a deactivation, a demotion and a re-promotion into the same unit write NO row (and no assignment audit)", async () => {
      const before = (await rows(w.manager.id)).length;
      assert.equal((await patch(w.admin, w.manager.id, { name: "Renamed Manager" })).status, 200);
      assert.equal((await patch(w.admin, w.manager.id, { role: "EMPLOYEE" })).status, 200);
      assert.equal((await patch(w.admin, w.manager.id, { role: "MANAGER" })).status, 200);
      assert.equal((await h.req(w.admin, "delete", `/api/users/${w.manager.id}`)).status, 200);
      assert.equal((await patch(w.admin, w.manager.id, { isActive: true })).status, 200);
      assert.equal((await rows(w.manager.id)).length, before);
      assert.equal((await assignmentAudits()).length, 0);
    });

    test("an EMPLOYEE's move is NOT a manager assignment: no history row - the manager history is not an employee transfer history", async () => {
      assert.equal((await patch(w.admin, w.employee.id, { orgUnitId: w.units.ops.id })).status, 200);
      assert.equal((await rows(w.employee.id)).length, 0);
      assert.equal((await assignmentAudits()).length, 0);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "USER_ORG_UNIT_CHANGED" } }), 1, "the transfer is in the audit trail, as before");
    });

    test("a demoted manager who is moved as an EMPLOYEE and promoted again continues their timeline from the unit of their last row", async () => {
      await patch(w.admin, w.manager.id, { role: "EMPLOYEE" });
      await patch(w.admin, w.manager.id, { orgUnitId: w.units.ops.id });
      await patch(w.admin, w.manager.id, { role: "MANAGER" });
      assert.deepEqual(shape(await rows(w.manager.id)), [[null, w.units.sales.id], [w.units.sales.id, w.units.ops.id]]);
    });

    test("a refused change - an invalid unit, a policy refusal, a failed audit write - leaves no row and no assignment audit, on this path too", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      assert.equal((await patch(w.admin, w.manager.id, { orgUnitId: "00000000-0000-4000-8000-000000000000" })).status, 400);
      assert.equal((await patch(w.admin, w.manager.id, { orgUnitId: o.units.team.id })).status, 400);
      assert.equal((await patch(w.manager, w.manager.id, { orgUnitId: w.units.empty.id })).status, 403);
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      const role = `"${h.ctx.runtimeRole}"`;
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      try {
        assert.equal((await patch(w.admin, w.manager.id, { orgUnitId: w.units.empty.id })).status, 500);
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "all or nothing: the unit, the history and the audit trail");
    });
  });

  describe("the timeline is read by administrators", () => {
    async function story() {
      // Sales -> Empty (with a reason) -> Ops (by a second ADMIN of the Organization) -> back to Sales
      const secondAdmin = await h.createUser("ADMIN");
      assert.equal((await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.empty.id, reason: "Opening the branch" })).status, 200);
      assert.equal((await h.req(secondAdmin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.ops.id })).status, 200);
      assert.equal((await patch(w.admin, w.manager.id, { orgUnitId: w.units.sales.id })).status, 200);
      return secondAdmin;
    }

    test("newest first, one entry per assignment, with the unit names, the actor and the reason; and it is the same story as the database's", async () => {
      const secondAdmin = await story();
      const res = await timeline(w.admin, w.manager.id);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.meta, { page: 1, limit: 20, total: 4, totalPages: 1 });
      assert.deepEqual(res.body.data.map((r) => [r.previousUnit?.name ?? null, r.newUnit.name]), [["Ops", "Sales"], ["Empty", "Ops"], ["Sales", "Empty"], [null, "Sales"]]);
      assert.deepEqual(res.body.data.map((r) => r.actorId), [w.admin.id, secondAdmin.id, w.admin.id, null]);
      assert.deepEqual(res.body.data.map((r) => r.reason), [null, null, "Opening the branch", null]);
      assert.deepEqual(Object.keys(res.body.data[0]).sort(), ["actorId", "createdAt", "effectiveAt", "id", "managerId", "newUnit", "newUnitId", "previousUnit", "previousUnitId", "reason"], "an ADMIN's rows do not name the Organization");
      const effective = res.body.data.map((r) => Date.parse(r.effectiveAt));
      assert.ok(effective.every((t, i) => i === effective.length - 1 || t >= effective[i + 1]), "newest first");
      assert.deepEqual(res.body.data.map((r) => r.id), (await rows(w.manager.id)).map((r) => r.id).reverse());
    });

    test("it is paginated", async () => {
      await story();
      const second = await timeline(w.admin, w.manager.id, "?limit=2&page=2");
      assert.equal(second.body.data.length, 2);
      assert.deepEqual([second.body.meta.page, second.body.meta.total, second.body.meta.totalPages], [2, 4, 2]);
      assert.equal(second.body.data[1].previousUnitId, null, "the oldest row is last");
      assert.equal((await timeline(w.admin, w.manager.id, "?limit=1000")).status, 400);
      assert.equal((await timeline(w.admin, w.manager.id, "?page=0")).status, 400);
    });

    test("Phase 10: a SUPER_ADMIN reads NO manager's timeline (403, the unknown id included: nothing to probe); an ADMIN reads their own Organization's only (the other is a 404, the unknown id's answer)", async () => {
      for (const target of [o.manager.id, w.manager.id, "00000000-0000-4000-8000-000000000000"]) assert.equal((await timeline(w.superAdmin, target)).status, 403, target);
      const own = await timeline(o.admin, o.manager.id);
      assert.equal(own.status, 200);
      assert.ok(!("organizationId" in own.body.data[0]), "an ADMIN's rows do not name the Organization");
      const foreign = await timeline(w.admin, o.manager.id);
      assert.equal(foreign.status, 404);
      const unknown = await timeline(w.admin, "00000000-0000-4000-8000-000000000000");
      assert.deepEqual([foreign.body.error.code, foreign.body.error.message], [unknown.body.error.code, unknown.body.error.message]);
    });

    test("a MANAGER - their own timeline included - an EMPLOYEE and an anonymous caller cannot read it (403 / 401)", async () => {
      for (const actor of [w.manager, w.outsiderManager, w.employee]) assert.equal((await timeline(actor, w.manager.id)).status, 403);
      assert.equal((await timeline(null, w.manager.id)).status, 401);
    });

    test("somebody who never was a manager has an empty timeline (200), an unknown or malformed id is 404 / 400", async () => {
      const res = await timeline(w.admin, w.employee.id);
      assert.deepEqual([res.status, res.body.data, res.body.meta.total], [200, [], 0]);
      assert.equal((await timeline(w.admin, "not-a-uuid")).status, 400);
    });
  });

  describe("the history outlives what happens to the manager, the unit and the hierarchy", () => {
    test("a DEACTIVATED manager's timeline is still there, complete, and a re-activation continues it", async () => {
      await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.empty.id });
      await h.req(w.admin, "delete", `/api/users/${w.manager.id}`);
      const res = await timeline(w.admin, w.manager.id);
      assert.deepEqual(res.body.data.map((r) => r.newUnit.name), ["Empty", "Sales"]);
      assert.equal((await patch(w.admin, w.manager.id, { isActive: true, orgUnitId: w.units.ops.id })).status, 200);
      assert.deepEqual((await timeline(w.admin, w.manager.id)).body.data.map((r) => r.newUnit.name), ["Ops", "Empty", "Sales"]);
    });

    test("a DEMOTED manager's timeline is still readable", async () => {
      await patch(w.admin, w.manager.id, { role: "EMPLOYEE" });
      const res = await timeline(w.admin, w.manager.id);
      assert.equal(res.status, 200);
      assert.equal(res.body.data.length, 1);
    });

    test("a unit that was renamed, moved or DEACTIVATED after the assignment is still named: the unit's id is what is historical", async () => {
      await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.empty.id });
      await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.ops.id });
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${w.units.empty.id}`, { name: "Empty, renamed" })).status, 200);
      assert.equal((await h.req(w.admin, "delete", `/api/org-units/${w.units.empty.id}`)).status, 204);
      const res = await timeline(w.admin, w.manager.id);
      assert.deepEqual(res.body.data.map((r) => [r.previousUnit?.id ?? null, r.newUnit.id]), [[w.units.empty.id, w.units.ops.id], [w.units.sales.id, w.units.empty.id], [null, w.units.sales.id]]);
      assert.equal(res.body.data[0].previousUnit.name, "Empty, renamed", "the current name of a deactivated unit");
    });

    test("an INACTIVE former manager of a deactivated unit keeps both the assignment and the timeline (a deactivation never erases history)", async () => {
      const m = await h.createUser("MANAGER", w.units.empty.id);
      await h.req(w.admin, "delete", `/api/users/${m.id}`);
      assert.equal((await h.req(w.admin, "delete", `/api/org-units/${w.units.empty.id}`)).status, 204);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: m.id } })).orgUnitId, w.units.empty.id);
      assert.equal((await timeline(w.admin, m.id)).body.data[0].newUnit.id, w.units.empty.id);
    });

    test("moving a unit within its Organization does not touch any manager's history", async () => {
      const before = JSON.stringify(await h.ctx.prisma.managerAssignmentHistory.findMany({ orderBy: { id: "asc" } }));
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${w.units.sales.id}`, { parentId: w.units.ops.id })).status, 200);
      assert.equal(JSON.stringify(await h.ctx.prisma.managerAssignmentHistory.findMany({ orderBy: { id: "asc" } })), before);
    });
  });

  describe("the history cannot be changed through the API, and is not the audit trail", () => {
    test("there is no route that writes it: PUT, POST, PATCH and DELETE on /assignments, and DELETE or PATCH of a row, are not found", async () => {
      for (const [method, path] of [["put", `/api/managers/${w.manager.id}/assignments`], ["post", `/api/managers/${w.manager.id}/assignments`], ["patch", `/api/managers/${w.manager.id}/assignments`], ["delete", `/api/managers/${w.manager.id}/assignments`], ["delete", `/api/managers/${w.manager.id}`], ["get", `/api/managers/${w.manager.id}`]]) {
        const res = await h.req(w.admin, method, path, method === "get" || method === "delete" ? undefined : {});
        assert.equal(res.status, 404, `${method} ${path}`);
        assert.equal((await h.req(w.superAdmin, method, path, method === "get" || method === "delete" ? undefined : {})).status, 403, `the platform identity is refused before any route is matched: ${method} ${path}`);
      }
      assert.equal(await h.ctx.prisma.managerAssignmentHistory.count(), 3, "the three fixtures' initial rows are all there is");
    });

    test("history and audit trail are different things: the history says WHERE a manager was and from when; the audit row says that somebody did it, and points at the history row", async () => {
      await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.empty.id, reason: "Because" });
      const [row] = (await rows(w.manager.id)).slice(-1);
      const [audit] = await assignmentAudits();
      assert.equal(audit.entityId, row.id);
      assert.ok(!("actorId" in audit.after) && !("effectiveAt" in audit.after), "the audit row does not duplicate the history");
      assert.ok(await h.ctx.prisma.managerAssignmentHistory.findUnique({ where: { id: audit.entityId } }));
    });
  });
});
