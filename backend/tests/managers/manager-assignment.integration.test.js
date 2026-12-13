// MANAGER ASSIGNMENT (Phase 3), through the HTTP API: PUT /api/managers/:id/assignment { orgUnitId, reason? }. A MANAGER belongs to exactly one unit and several managers may
// share it; assigning means setting that unit. PostgreSQL records every real change in the history (tests/database/manager-assignment-history); here: who may, what is a
// valid assignment, what a refusal leaves behind (nothing), that the unit, the history row and the audit row are one transaction, and what concurrent requests do.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

describe("manager assignment", () => {
  let w;
  let o;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  const assign = (actor, manager, unit, extra = {}) => h.req(actor, "put", `/api/managers/${manager.id}/assignment`, { orgUnitId: unit.id, ...extra });
  const history = (managerId) => h.ctx.prisma.managerAssignmentHistory.findMany({ where: { managerId }, orderBy: { effectiveAt: "asc" } });
  const unitOf = async (userId) => (await h.ctx.prisma.user.findUnique({ where: { id: userId } })).orgUnitId;
  const audits = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  const ASSIGNMENT_AUDITS = { action: { in: ["MANAGER_ASSIGNED", "MANAGER_REASSIGNED"] } };

  describe("the lifecycle", () => {
    test("an ADMIN assigns a manager to another active unit: the unit changes, ONE history row says from where, to where, by whom and why", async () => {
      const res = await assign(w.admin, w.manager, w.units.empty, { reason: "Opening the new branch" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.changed, res.body.managerId, res.body.orgUnitId], [true, w.manager.id, w.units.empty.id]);
      const a = res.body.assignment;
      assert.deepEqual([a.previousUnitId, a.newUnitId, a.actorId, a.reason, a.managerId], [w.units.sales.id, w.units.empty.id, w.admin.id, "Opening the new branch", w.manager.id]);
      assert.deepEqual([a.previousUnit, a.newUnit], [{ id: w.units.sales.id, name: "Sales" }, { id: w.units.empty.id, name: "Empty" }]);
      assert.ok(!Number.isNaN(Date.parse(a.effectiveAt)));
      assert.ok(!("organizationId" in a), "an ADMIN's answer hides the Organization, as everywhere in this API");

      assert.equal(await unitOf(w.manager.id), w.units.empty.id);
      const rows = await history(w.manager.id);
      assert.deepEqual(rows.map((r) => [r.previousUnitId, r.newUnitId]), [[null, w.units.sales.id], [w.units.sales.id, w.units.empty.id]]);
      assert.equal(rows[1].organizationId, w.organization.id);
    });

    test("Phase 10: a SUPER_ADMIN (platform identity) assigns NO manager, in any Organization: 403, nothing changes - the other Organization's own ADMIN assigns theirs, and the answer hides the Organization", async () => {
      const second = await h.createUser("MANAGER", o.units.root.id, { organizationId: o.organization.id });
      const before = await h.snapshot({ ignoreDenials: true });
      for (const [manager, unit] of [[second, o.units.team], [w.manager, w.units.empty], [second, w.units.empty]]) {
        const refused = await assign(w.superAdmin, manager, unit);
        assert.deepEqual([refused.status, refused.body.error.code], [403, "FORBIDDEN"], JSON.stringify(refused.body));
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      const res = await assign(o.admin, second, o.units.team);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(!("organizationId" in res.body.assignment));
      assert.equal(await unitOf(second.id), o.units.team.id);
      assert.equal((await history(second.id)).at(-1).organizationId, o.organization.id);
    });

    test("SEVERAL managers can be assigned to one unit: each has their own timeline, and the unit lists them all", async () => {
      assert.equal((await assign(w.admin, w.manager, w.units.empty)).status, 200);
      assert.equal((await assign(w.admin, w.outsiderManager, w.units.empty)).status, 200);
      const third = await h.createUser("MANAGER", w.units.hq.id);
      assert.equal((await assign(w.admin, third, w.units.empty)).status, 200);
      const list = await h.req(w.admin, "get", `/api/org-units/${w.units.empty.id}/managers`);
      assert.deepEqual(list.body.data.map((m) => m.id).sort(), [w.manager.id, w.outsiderManager.id, third.id].sort());
      for (const m of [w.manager, w.outsiderManager, third]) {
        const rows = await history(m.id);
        assert.equal(rows.at(-1).newUnitId, w.units.empty.id, "each timeline ends in the shared unit");
        assert.equal(rows.length, 2, "and has its own two rows");
      }
    });

    test("assigning a manager to the unit they are already in changes NOTHING: 200, changed false, no history row, no audit row", async () => {
      const before = await h.snapshot();
      const res = await assign(w.admin, w.manager, w.units.sales, { reason: "No change at all" });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { changed: false, managerId: w.manager.id, orgUnitId: w.units.sales.id, assignment: null });
      assert.equal(await h.snapshot(), before);
    });

    test("the answer to a second identical request is the same no-op; and a move away and back is two real changes with three rows in all", async () => {
      assert.equal((await assign(w.admin, w.manager, w.units.empty)).body.changed, true);
      assert.equal((await assign(w.admin, w.manager, w.units.empty)).body.changed, false);
      assert.equal((await assign(w.admin, w.manager, w.units.sales)).body.changed, true);
      assert.deepEqual((await history(w.manager.id)).map((r) => [r.previousUnitId, r.newUnitId]), [[null, w.units.sales.id], [w.units.sales.id, w.units.empty.id], [w.units.empty.id, w.units.sales.id]]);
    });

    test("a manager can be assigned to a unit anywhere in the Organization's hierarchy: a child, a root, the unit of a colleague", async () => {
      for (const unit of [w.units.hq, w.units.ops, w.units.sales, w.units.empty]) assert.equal((await assign(w.admin, w.manager, unit)).status, 200, unit.name);
    });
  });

  describe("what is not a valid assignment (and leaves nothing behind)", () => {
    const refusedLeavesNothing = async (request, expectedStatus, expectedCode) => {
      const before = await h.snapshot({ ignoreDenials: true });
      const res = await request();
      assert.equal(res.status, expectedStatus, JSON.stringify(res.body));
      if (expectedCode) assert.equal(res.body.error.code, expectedCode);
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "no unit, history row or audit row changed");
      assert.equal(await h.ctx.prisma.auditLog.count({ where: ASSIGNMENT_AUDITS }), 0, "and no assignment was audited");
      return res;
    };

    test("an INACTIVE unit: 400 INVALID_ORG_UNIT; an unknown unit: the same", async () => {
      assert.equal((await h.req(w.admin, "delete", `/api/org-units/${w.units.empty.id}`)).status, 204);
      await refusedLeavesNothing(() => assign(w.admin, w.manager, w.units.empty), 400, "INVALID_ORG_UNIT");
      await refusedLeavesNothing(() => assign(w.admin, w.manager, { id: "00000000-0000-4000-8000-000000000000" }), 400, "INVALID_ORG_UNIT");
    });

    test("a unit of ANOTHER Organization does not exist for an ADMIN - the manager does not move (and, in Phase 10, the SUPER_ADMIN is refused before any unit is looked at: 403)", async () => {
      for (const [admin, manager, unit] of [[w.admin, w.manager, o.units.team], [o.admin, o.manager, w.units.empty]]) {
        const res = await refusedLeavesNothing(() => assign(admin, manager, unit), 400, "INVALID_ORG_UNIT");
        assert.match(res.body.error.message, /does not exist/);
      }
      await refusedLeavesNothing(() => assign(w.superAdmin, w.manager, o.units.team), 403, "FORBIDDEN");
    });

    test("somebody who is not a MANAGER - an EMPLOYEE, another ADMIN of the Organization - is 400 NOT_A_MANAGER; a SUPER_ADMIN is no member of the Organization: 404, the answer for an id that was never used", async () => {
      const secondAdmin = await h.createUser("ADMIN"); // not the actor: assigning oneself is refused by its own rule, first
      for (const target of [w.employee, secondAdmin]) {
        await refusedLeavesNothing(() => assign(w.admin, target, w.units.sales), 400, "NOT_A_MANAGER");
      }
      const unknown = await h.req(w.admin, "put", "/api/managers/00000000-0000-4000-8000-000000000000/assignment", { orgUnitId: w.units.sales.id });
      const platform = await refusedLeavesNothing(() => assign(w.admin, w.superAdmin, w.units.sales), 404, "NOT_FOUND");
      assert.equal(platform.body.error.message, unknown.body.error.message);
    });

    test("an INACTIVE manager is 409 MANAGER_INACTIVE - they are brought back through the ordinary re-activation, which is recorded the same way", async () => {
      await h.req(w.admin, "delete", `/api/users/${w.manager.id}`);
      const before = (await history(w.manager.id)).length;
      await refusedLeavesNothing(() => assign(w.admin, w.manager, w.units.empty), 409, "MANAGER_INACTIVE");
      const back = await h.req(w.admin, "patch", `/api/users/${w.manager.id}`, { isActive: true, orgUnitId: w.units.empty.id });
      assert.equal(back.status, 200, JSON.stringify(back.body));
      const rows = await history(w.manager.id);
      assert.equal(rows.length, before + 1);
      assert.deepEqual([rows.at(-1).previousUnitId, rows.at(-1).newUnitId, rows.at(-1).actorId], [w.units.sales.id, w.units.empty.id, w.admin.id]);
    });

    test("a manager that does not exist: 404; a malformed id, a missing unit and any unknown field (organizationId, userId, effectiveAt, actorId) are 400", async () => {
      await refusedLeavesNothing(() => h.req(w.admin, "put", "/api/managers/00000000-0000-4000-8000-000000000000/assignment", { orgUnitId: w.units.empty.id }), 404, "NOT_FOUND");
      await refusedLeavesNothing(() => h.req(w.admin, "put", "/api/managers/not-a-uuid/assignment", { orgUnitId: w.units.empty.id }), 400, "VALIDATION_ERROR");
      await refusedLeavesNothing(() => h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, {}), 400, "VALIDATION_ERROR");
      for (const extra of [{ organizationId: o.organization.id }, { userId: w.employee.id }, { effectiveAt: "2020-01-01T00:00:00Z" }, { actorId: w.superAdmin.id }, { role: "ADMIN" }]) {
        await refusedLeavesNothing(() => assign(w.admin, w.manager, w.units.empty, extra), 400, "VALIDATION_ERROR");
      }
      await refusedLeavesNothing(() => assign(w.admin, w.manager, w.units.empty, { reason: "ab" }), 400, "VALIDATION_ERROR");
      await refusedLeavesNothing(() => assign(w.admin, w.manager, w.units.empty, { reason: "x".repeat(501) }), 400, "VALIDATION_ERROR");
    });
  });

  describe("who may assign", () => {
    const refusedLeavesNothing = async (request, expectedStatus) => {
      const before = await h.snapshot({ ignoreDenials: true });
      const res = await request();
      assert.equal(res.status, expectedStatus, JSON.stringify(res.body));
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      return res;
    };

    test("a MANAGER, an EMPLOYEE and the platform's SUPER_ADMIN cannot assign anybody - not another manager, not themselves, not an employee: 403, and anonymous is 401", async () => {
      for (const actor of [w.manager, w.employee, w.outsiderManager, w.superAdmin]) {
        for (const target of [w.manager, w.outsiderManager, w.employee, o.manager]) await refusedLeavesNothing(() => assign(actor, target, w.units.empty), 403);
      }
      await refusedLeavesNothing(() => assign(null, w.manager, w.units.empty), 401);
    });

    test("a MANAGER cannot move THEMSELVES or another manager through the ordinary user update either (privilege escalation, 403)", async () => {
      await refusedLeavesNothing(() => h.req(w.manager, "patch", `/api/users/${w.manager.id}`, { orgUnitId: w.units.empty.id }), 403);
      await refusedLeavesNothing(() => h.req(w.manager, "patch", `/api/users/${w.outsiderManager.id}`, { orgUnitId: w.units.sales.id }), 403);
      await refusedLeavesNothing(() => h.req(w.employee, "patch", `/api/users/${w.manager.id}`, { orgUnitId: w.units.ops.id }), 403);
    });

    test("an ADMIN is confined to their own Organization: the manager of another Organization does not exist for them (404, audited), and nothing changes", async () => {
      await refusedLeavesNothing(() => assign(w.admin, o.manager, o.units.root), 404);
      await refusedLeavesNothing(() => assign(w.admin, o.manager, w.units.empty), 404);
      const denied = await audits({ action: "MANAGER_ASSIGN_DENIED" });
      assert.deepEqual(denied.map((r) => [r.actorId, r.subjectUserId, r.reason, r.organizationId, r.before, r.after]), [
        [w.admin.id, o.manager.id, "CROSS_ORGANIZATION", w.organization.id, null, null],
        [w.admin.id, o.manager.id, "CROSS_ORGANIZATION", w.organization.id, null, null],
      ]);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: ASSIGNMENT_AUDITS }), 0);
    });

    test("the body cannot name the Organization or the actor: they are the caller's and the manager's, read from the database", async () => {
      await refusedLeavesNothing(() => assign(w.admin, w.manager, w.units.empty, { organizationId: o.organization.id }), 400);
      const res = await assign(w.admin, w.manager, w.units.empty);
      assert.equal(res.body.assignment.actorId, w.admin.id);
      assert.equal((await history(w.manager.id)).at(-1).organizationId, w.organization.id);
    });

    test("an administrator cannot assign THEMSELVES: 400 INVALID_OPERATION, audited as a refusal (the route lets administrators in, the policy refuses this)", async () => {
      const res = await refusedLeavesNothing(() => assign(w.admin, w.admin, w.units.sales), 400);
      assert.equal(res.body.error.code, "INVALID_OPERATION");
      assert.equal((await audits({ action: "MANAGER_ASSIGN_DENIED" }))[0].reason, "SELF_MODIFICATION");
    });

    test("a deactivated Organization's ADMIN cannot reach it at all (401): authentication refuses before authorization is asked", async () => {
      await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`);
      assert.equal((await assign(w.admin, w.manager, w.units.empty)).status, 401);
    });
  });

  describe("the unit, the history row and the audit row are ONE transaction", () => {
    test("when the AUDIT write fails, nothing is kept: the manager keeps their unit and there is no history row", async () => {
      const role = `"${h.ctx.runtimeRole}"`;
      const before = await h.snapshot();
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      try {
        const res = await assign(w.admin, w.manager, w.units.empty);
        assert.equal(res.status, 500);
        assert.ok(!JSON.stringify(res.body).includes("AuditLog"), "the cause is logged, not shown to the client");
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      assert.equal(await h.snapshot(), before, "the unit, the history and the audit trail are exactly as before");
    });

    test("when the HISTORY write fails (the trigger's insert is refused), nothing is kept either: no unit change, no audit row", async () => {
      const role = `"${h.ctx.runtimeRole}"`;
      const before = await h.snapshot();
      await h.exec(`REVOKE INSERT ON "ManagerAssignmentHistory" FROM ${role}`);
      try {
        const res = await assign(w.admin, w.manager, w.units.empty);
        assert.equal(res.status, 500);
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "ManagerAssignmentHistory" TO ${role}`);
      }
      assert.equal(await h.snapshot(), before);
    });

    test("when the assignment succeeds all three exist, and they agree: the unit, the last history row, and the audit row that points at it", async () => {
      const res = await assign(w.admin, w.manager, w.units.empty, { reason: "Because of the move" });
      const row = (await history(w.manager.id)).at(-1);
      const [audit] = await audits(ASSIGNMENT_AUDITS);
      assert.equal(await unitOf(w.manager.id), row.newUnitId);
      assert.deepEqual([audit.action, audit.entity, audit.entityId, audit.subjectUserId, audit.organizationId, audit.actorId, audit.reason], ["MANAGER_REASSIGNED", "ManagerAssignment", row.id, w.manager.id, w.organization.id, w.admin.id, "Because of the move"]);
      assert.deepEqual([audit.before, audit.after], [{ unitId: w.units.sales.id }, { unitId: w.units.empty.id }]);
      assert.equal(audit.requestId?.length > 0, true, "it can be matched with the application log");
      assert.equal(res.body.assignment.id, row.id);
    });
  });

  describe("concurrent requests", () => {
    test("the SAME manager sent to two DIFFERENT units at the same moment: both are applied one after the other, the chain is continuous, and the last row is the real unit", async () => {
      for (let round = 0; round < 6; round += 1) {
        const m = await h.createUser("MANAGER", w.units.hq.id);
        const [a, b] = await Promise.all([assign(w.admin, m, w.units.empty), assign(w.admin, m, w.units.sales)]);
        assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]));
        assert.deepEqual([a.body.changed, b.body.changed], [true, true]);
        const rows = await history(m.id);
        assert.equal(rows.length, 3, "the initial row and one row per request");
        for (let i = 1; i < rows.length; i += 1) assert.equal(rows[i].previousUnitId, rows[i - 1].newUnitId, `round ${round}: row ${i} continues row ${i - 1}`);
        assert.equal(rows.at(-1).newUnitId, await unitOf(m.id));
        assert.equal(await h.ctx.prisma.auditLog.count({ where: { ...ASSIGNMENT_AUDITS, subjectUserId: m.id, action: "MANAGER_REASSIGNED" } }), 2);
      }
    });

    test("the SAME assignment sent six times at the same moment: exactly ONE changes the unit, one history row, one audit row; the others are no-ops", async () => {
      const results = await Promise.all(Array.from({ length: 6 }, () => assign(w.admin, w.manager, w.units.empty)));
      assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.status)));
      assert.equal(results.filter((r) => r.body.changed).length, 1);
      assert.equal((await history(w.manager.id)).length, 2);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { ...ASSIGNMENT_AUDITS, subjectUserId: w.manager.id } }), 1);
    });

    test("many managers assigned to the same unit at the same moment: all of them are, each with one row", async () => {
      const managers = await Promise.all(Array.from({ length: 8 }, () => h.createUser("MANAGER", w.units.hq.id)));
      const results = await Promise.all(managers.map((m) => assign(w.admin, m, w.units.empty)));
      assert.ok(results.every((r) => r.status === 200 && r.body.changed), JSON.stringify(results.map((r) => r.status)));
      for (const m of managers) assert.equal((await history(m.id)).length, 2);
      assert.equal((await h.req(w.admin, "get", `/api/org-units/${w.units.empty.id}/managers?limit=100`)).body.meta.total, 8);
    });

    test("an assignment INTO a unit and its deactivation at the same moment: one of them wins, the other is refused cleanly - never an active manager in a deactivated unit", async () => {
      for (let round = 0; round < 10; round += 1) {
        const unit = (await h.req(w.admin, "post", "/api/org-units", { name: `Race unit ${round}` })).body;
        const m = await h.createUser("MANAGER", w.units.hq.id);
        const [put, del] = await Promise.all([assign(w.admin, m, unit), h.req(w.admin, "delete", `/api/org-units/${unit.id}`)]);
        const outcome = `${put.status}/${del.status}`;
        assert.ok(["200/409", "400/204"].includes(outcome), `round ${round}: ${outcome} ${JSON.stringify([put.body, del.body])}`);
        if (outcome === "200/409") assert.equal(del.body.error.code, "UNIT_NOT_EMPTY");
        const orphans = await h.sql(`SELECT u."id" FROM "User" u JOIN "OrgUnit" o ON o."id" = u."orgUnitId" WHERE u."isActive" AND NOT o."isActive"`);
        assert.deepEqual(orphans, [], `round ${round}`);
        assert.equal((await history(m.id)).at(-1).newUnitId, await unitOf(m.id));
      }
    });

    test("a mix: one manager reassigned back and forth by several requests at once - every history row is a real change, in order", async () => {
      const m = await h.createUser("MANAGER", w.units.hq.id);
      const targets = [w.units.empty, w.units.sales, w.units.ops, w.units.hq, w.units.empty, w.units.sales];
      const results = await Promise.all(targets.map((unit) => assign(w.admin, m, unit)));
      assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.status)));
      const rows = await history(m.id);
      assert.equal(rows.length, 1 + results.filter((r) => r.body.changed).length);
      for (let i = 1; i < rows.length; i += 1) {
        assert.equal(rows[i].previousUnitId, rows[i - 1].newUnitId);
        assert.notEqual(rows[i].previousUnitId, rows[i].newUnitId);
        assert.ok(rows[i].effectiveAt > rows[i - 1].effectiveAt);
      }
      assert.equal(rows.at(-1).newUnitId, await unitOf(m.id));
    });
  });
});
