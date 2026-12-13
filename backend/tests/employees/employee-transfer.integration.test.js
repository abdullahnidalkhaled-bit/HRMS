// EMPLOYEE TRANSFER (Phase 4), through the HTTP API: POST /api/users/:id/transfer { orgUnitId, reason? }. An EMPLOYEE belongs to exactly one unit; transferring them sets that
// unit, to another ACTIVE unit of THEIR Organization. PostgreSQL records every real change in the employee unit history (tests/database/employee-unit-history); here: who may,
// what is a valid transfer, what a refusal leaves behind (nothing), that the unit, the history row and the audit row are one transaction, and what concurrent requests do.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

describe("employee transfer", () => {
  let w;
  let o;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  const transfer = (actor, employee, unit, extra = {}) => h.req(actor, "post", `/api/users/${employee.id}/transfer`, { orgUnitId: unit.id, ...extra });
  const history = (userId) => h.ctx.prisma.employeeUnitHistory.findMany({ where: { userId }, orderBy: { effectiveAt: "asc" } });
  const unitOf = async (userId) => (await h.ctx.prisma.user.findUnique({ where: { id: userId } })).orgUnitId;
  const audits = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  const TRANSFER_AUDITS = { action: { in: ["EMPLOYEE_TRANSFERRED", "EMPLOYEE_UNIT_ASSIGNED"] } };
  const shape = (list) => list.map((r) => [r.fromUnitId, r.toUnitId]);

  describe("the rules", () => {
    test("an ADMIN transfers an employee to another active unit of their Organization: the unit changes, ONE history row says from where, to where, by whom and why", async () => {
      const res = await transfer(w.admin, w.employee, w.units.empty, { reason: "Opening the new branch" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.changed, res.body.userId, res.body.orgUnitId], [true, w.employee.id, w.units.empty.id]);
      const t = res.body.transfer;
      assert.deepEqual([t.fromUnitId, t.toUnitId, t.actorId, t.reason, t.userId], [w.units.sales.id, w.units.empty.id, w.admin.id, "Opening the new branch", w.employee.id]);
      assert.deepEqual([t.fromUnit, t.toUnit], [{ id: w.units.sales.id, name: "Sales" }, { id: w.units.empty.id, name: "Empty" }]);
      assert.ok(!Number.isNaN(Date.parse(t.effectiveAt)));
      assert.ok(!("organizationId" in t), "an ADMIN's answer hides the Organization, as everywhere in this API");

      assert.equal(await unitOf(w.employee.id), w.units.empty.id);
      const rows = await history(w.employee.id);
      assert.deepEqual(shape(rows), [[null, w.units.sales.id], [w.units.sales.id, w.units.empty.id]], "the fixture's own placement, and the transfer");
      assert.equal(rows[1].organizationId, w.organization.id);
    });

    test("Phase 10: a SUPER_ADMIN (a platform identity) transfers NOBODY, in any Organization: 403 and nothing changes - each Organization's own ADMIN transfers their employee, and the answer hides the Organization", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      for (const [employee, unit] of [[w.employee, w.units.ops], [o.employee, o.units.root], [w.employee, o.units.team]]) {
        const res = await transfer(w.superAdmin, employee, unit);
        assert.deepEqual([res.status, res.body.error.code], [403, "FORBIDDEN"], JSON.stringify(res.body));
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing was written but, at most, a refusal");

      const mine = await transfer(w.admin, w.employee, w.units.ops);
      assert.equal(mine.status, 200, JSON.stringify(mine.body));
      assert.ok(!("organizationId" in mine.body.transfer));
      const theirs = await transfer(o.admin, o.employee, o.units.root);
      assert.equal(theirs.status, 200, JSON.stringify(theirs.body));
      assert.equal(await unitOf(w.employee.id), w.units.ops.id);
      assert.equal(await unitOf(o.employee.id), o.units.root.id);
      assert.equal((await history(o.employee.id)).at(-1).organizationId, o.organization.id, "the row belongs to the employee's own Organization");
    });

    test("an ADMIN cannot move an employee into a unit of ANOTHER Organization: for them it does not exist (400 INVALID_ORG_UNIT), and nothing changes", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      for (const [admin, employee, unit] of [[w.admin, w.employee, o.units.team], [o.admin, o.employee, w.units.empty]]) {
        const res = await transfer(admin, employee, unit);
        assert.deepEqual([res.status, res.body.error.code], [400, "INVALID_ORG_UNIT"]);
        assert.match(res.body.error.message, /does not exist/);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });

    test("the request cannot change the Organization of the employee: there is no field for it (400), and the Organization is the same after every transfer", async () => {
      for (const extra of [{ organizationId: o.organization.id }, { newOrganizationId: o.organization.id }]) {
        const res = await transfer(w.admin, w.employee, w.units.empty, extra);
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], JSON.stringify(extra));
      }
      assert.equal((await transfer(w.admin, w.employee, w.units.ops)).status, 200);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } })).organizationId, w.organization.id);
    });

    test("a transfer to the unit the employee is already in is a NO-OP: 200, changed false, no history row, no audit row", async () => {
      const before = await h.snapshot();
      const res = await transfer(w.admin, w.employee, w.units.sales, { reason: "No change at all" });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { changed: false, userId: w.employee.id, orgUnitId: w.units.sales.id, transfer: null });
      assert.equal(await h.snapshot(), before);
    });

    test("a repeated request is the same no-op; a move away and back is two real transfers with three rows in all", async () => {
      assert.equal((await transfer(w.admin, w.employee, w.units.empty)).body.changed, true);
      assert.equal((await transfer(w.admin, w.employee, w.units.empty)).body.changed, false);
      assert.equal((await transfer(w.admin, w.employee, w.units.sales)).body.changed, true);
      assert.deepEqual(shape(await history(w.employee.id)), [[null, w.units.sales.id], [w.units.sales.id, w.units.empty.id], [w.units.empty.id, w.units.sales.id]]);
    });

    test("an employee can be transferred to any active unit of the Organization: a child, a root, the unit of a colleague, the first unit", async () => {
      for (const unit of [w.units.hq, w.units.ops, w.units.sales, w.units.empty]) assert.equal((await transfer(w.admin, w.employee, unit)).status, 200, unit.name);
    });

    test("the transfer routes sit BEFORE the users router: a request to them is authenticated and counted by the per-user rate limit ONCE, like a request to any other route of /api/users", async () => {
      const remaining = async (path) => Number((await h.req(w.admin, "get", path)).get("ratelimit-remaining"));
      const step = async (path) => (await remaining(path)) - (await remaining(path)); // what one request costs: the budget before minus the budget after
      assert.equal(await step(`/api/users/${w.employee.id}/transfers`), 1, "the history route");
      assert.equal(await step(`/api/users/${w.employee.id}`), 1, "the yardstick: a route of the users router itself");
      const post = async () => Number((await h.req(w.admin, "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: w.units.sales.id })).get("ratelimit-remaining"));
      assert.equal((await post()) - (await post()), 1, "the transfer route (a no-op each time)");
    });

    test("one request, one transfer: the employee ends in the unit, the audit says EMPLOYEE_TRANSFERRED once, and USER_ORG_UNIT_CHANGED (the old event of a unit change) is not written by this endpoint", async () => {
      await transfer(w.admin, w.employee, w.units.empty);
      assert.equal((await audits({ action: "EMPLOYEE_TRANSFERRED" })).length, 1);
      assert.equal((await audits({ action: "USER_ORG_UNIT_CHANGED" })).length, 0);
    });
  });

  describe("what is not a valid transfer (and leaves nothing behind)", () => {
    const refusedLeavesNothing = async (request, expectedStatus, expectedCode) => {
      const before = await h.snapshot({ ignoreDenials: true });
      const res = await request();
      assert.equal(res.status, expectedStatus, JSON.stringify(res.body));
      if (expectedCode) assert.equal(res.body.error.code, expectedCode);
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "no unit, history row or audit row changed");
      assert.equal(await h.ctx.prisma.auditLog.count({ where: TRANSFER_AUDITS }), 0, "and no transfer was audited");
      return res;
    };

    test("an INACTIVE destination unit: 400 INVALID_ORG_UNIT; an unknown unit: the same", async () => {
      assert.equal((await h.req(w.admin, "delete", `/api/org-units/${w.units.empty.id}`)).status, 204);
      await refusedLeavesNothing(() => transfer(w.admin, w.employee, w.units.empty), 400, "INVALID_ORG_UNIT");
      await refusedLeavesNothing(() => transfer(w.admin, w.employee, { id: "00000000-0000-4000-8000-000000000000" }), 400, "INVALID_ORG_UNIT");
    });

    test("an INACTIVE employee is 409 EMPLOYEE_INACTIVE: they are brought back by the ordinary re-activation, never silently moved", async () => {
      await h.req(w.admin, "delete", `/api/users/${w.employee.id}`);
      await refusedLeavesNothing(() => transfer(w.admin, w.employee, w.units.empty), 409, "EMPLOYEE_INACTIVE");
    });

    test("somebody who is not an EMPLOYEE - a manager (they have the manager assignment), an ADMIN of the Organization - is 400 NOT_AN_EMPLOYEE; a SUPER_ADMIN is no member of the Organization at all: 404, the answer for an id that was never used", async () => {
      const secondAdmin = await h.createUser("ADMIN");
      for (const target of [w.manager, w.admin, secondAdmin]) {
        const res = await refusedLeavesNothing(() => transfer(w.admin, target, w.units.empty), 400, "NOT_AN_EMPLOYEE");
        assert.match(res.body.error.message, /manager assignment/);
      }
      const unknown = await h.req(w.admin, "post", "/api/users/00000000-0000-4000-8000-000000000000/transfer", { orgUnitId: w.units.empty.id });
      const platform = await refusedLeavesNothing(() => transfer(w.admin, w.superAdmin, w.units.empty), 404, "NOT_FOUND");
      assert.deepEqual(platform.body.error, { ...unknown.body.error, requestId: platform.body.error.requestId }, "the same answer as for an unknown id");
    });

    test("an employee that does not exist: 404; a malformed id, a missing unit, a malformed unit, a short or long reason and any unknown field are 400", async () => {
      await refusedLeavesNothing(() => h.req(w.admin, "post", "/api/users/00000000-0000-4000-8000-000000000000/transfer", { orgUnitId: w.units.empty.id }), 404, "NOT_FOUND");
      await refusedLeavesNothing(() => h.req(w.admin, "post", "/api/users/not-a-uuid/transfer", { orgUnitId: w.units.empty.id }), 400, "VALIDATION_ERROR");
      await refusedLeavesNothing(() => h.req(w.admin, "post", `/api/users/${w.employee.id}/transfer`, {}), 400, "VALIDATION_ERROR");
      await refusedLeavesNothing(() => h.req(w.admin, "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: "not-a-uuid" }), 400, "VALIDATION_ERROR");
      for (const extra of [{ userId: w.peer.id }, { effectiveAt: "2020-01-01T00:00:00Z" }, { actorId: w.superAdmin.id }, { changedBy: w.superAdmin.id }, { role: "ADMIN" }, { fromUnitId: w.units.sales.id }]) {
        await refusedLeavesNothing(() => transfer(w.admin, w.employee, w.units.empty, extra), 400, "VALIDATION_ERROR");
      }
      await refusedLeavesNothing(() => transfer(w.admin, w.employee, w.units.empty, { reason: "ab" }), 400, "VALIDATION_ERROR");
      await refusedLeavesNothing(() => transfer(w.admin, w.employee, w.units.empty, { reason: "x".repeat(501) }), 400, "VALIDATION_ERROR");
    });

    test("the client cannot choose WHEN or BY WHOM: the moment is the database's and the actor the caller's, whatever the body says", async () => {
      const res = await transfer(w.admin, w.employee, w.units.empty, { reason: "Honest request" });
      const row = (await history(w.employee.id)).at(-1);
      assert.equal(row.actorId, w.admin.id);
      assert.ok(Math.abs(row.effectiveAt.getTime() - Date.now()) < 60_000, "now, by the database clock");
      assert.equal(res.body.transfer.actorId, w.admin.id);
    });
  });

  describe("who may transfer", () => {
    const refusedLeavesNothing = async (request, expectedStatus) => {
      const before = await h.snapshot({ ignoreDenials: true });
      const res = await request();
      assert.equal(res.status, expectedStatus, JSON.stringify(res.body));
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      return res;
    };

    test("a MANAGER, an EMPLOYEE and the platform's SUPER_ADMIN cannot transfer anybody - not an employee of their own unit, not themselves, not each other: 403; anonymous is 401", async () => {
      for (const actor of [w.manager, w.employee, w.outsiderManager, w.superAdmin]) {
        for (const target of [w.employee, w.peer, w.outsider, o.employee]) await refusedLeavesNothing(() => transfer(actor, target, w.units.empty), 403);
      }
      await refusedLeavesNothing(() => transfer(null, w.employee, w.units.empty), 401);
    });

    test("a MANAGER cannot get an employee moved through the ordinary user update either (403)", async () => {
      await refusedLeavesNothing(() => h.req(w.manager, "patch", `/api/users/${w.employee.id}`, { orgUnitId: w.units.empty.id }), 403);
      await refusedLeavesNothing(() => h.req(w.employee, "patch", `/api/users/${w.employee.id}`, { orgUnitId: w.units.empty.id }), 403);
    });

    test("an ADMIN is confined to their own Organization: the employee of another Organization does not exist for them (404), and so does a unit of another one (400) - both audited", async () => {
      const unknown = await h.req(w.admin, "post", "/api/users/00000000-0000-4000-8000-000000000000/transfer", { orgUnitId: w.units.empty.id });
      const foreignEmployee = await refusedLeavesNothing(() => transfer(w.admin, o.employee, o.units.root), 404);
      assert.deepEqual([foreignEmployee.body.error.code, foreignEmployee.body.error.message], [unknown.body.error.code, unknown.body.error.message], "the answer for an id that was never used");
      const foreignUnit = await refusedLeavesNothing(() => transfer(w.admin, w.employee, o.units.team), 400);
      assert.equal(foreignUnit.body.error.code, "INVALID_ORG_UNIT");
      assert.match(foreignUnit.body.error.message, /does not exist/, "for an ADMIN it does not exist: no hint that it belongs to somebody else");
      const denied = await audits({ action: "EMPLOYEE_TRANSFER_DENIED" });
      assert.deepEqual(denied.map((r) => [r.actorId, r.subjectUserId, r.entity, r.entityId, r.reason, r.organizationId, r.before, r.after]), [
        [w.admin.id, o.employee.id, "User", o.employee.id, "CROSS_ORGANIZATION", w.organization.id, null, null],
        [w.admin.id, w.employee.id, "User", w.employee.id, "CROSS_ORGANIZATION", w.organization.id, null, null],
      ]);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: TRANSFER_AUDITS }), 0);
    });

    test("another Organization's ADMIN has the same limits in their turn", async () => {
      await refusedLeavesNothing(() => transfer(o.admin, w.employee, w.units.empty), 404);
      assert.equal((await transfer(o.admin, o.employee, o.units.root)).status, 200);
    });

    test("an ADMIN of a deactivated Organization is not authenticated at all (401)", async () => {
      await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`);
      assert.equal((await transfer(w.admin, w.employee, w.units.empty)).status, 401);
    });
  });

  describe("the unit, the history row and the audit row are ONE transaction", () => {
    test("when the AUDIT write fails, nothing is kept: the employee keeps their unit and there is no history row", async () => {
      const role = `"${h.ctx.runtimeRole}"`;
      const before = await h.snapshot();
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      try {
        const res = await transfer(w.admin, w.employee, w.units.empty);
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
      await h.exec(`REVOKE INSERT ON "EmployeeUnitHistory" FROM ${role}`);
      try {
        const res = await transfer(w.admin, w.employee, w.units.empty);
        assert.equal(res.status, 500);
        assert.ok(!JSON.stringify(res.body).includes("EmployeeUnitHistory"));
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "EmployeeUnitHistory" TO ${role}`);
      }
      assert.equal(await h.snapshot(), before);
    });

    test("when the UNIT UPDATE itself fails (the application role's column privilege is withdrawn), nothing is kept: no history row, no audit row", async () => {
      const role = `"${h.ctx.runtimeRole}"`;
      const before = await h.snapshot();
      await h.exec(`REVOKE UPDATE ON "User" FROM ${role}`);
      try {
        const res = await transfer(w.admin, w.employee, w.units.empty);
        assert.equal(res.status, 500);
      } finally {
        await h.exec(`GRANT UPDATE ON "User" TO ${role}`);
      }
      assert.equal(await h.snapshot(), before);
    });

    test("when the transfer succeeds all three exist, and they agree: the unit, the last history row, and the audit row that points at it", async () => {
      const res = await transfer(w.admin, w.employee, w.units.empty, { reason: "Because of the move" });
      const row = (await history(w.employee.id)).at(-1);
      const [audit] = await audits(TRANSFER_AUDITS);
      assert.equal(await unitOf(w.employee.id), row.toUnitId);
      assert.deepEqual(
        [audit.action, audit.entity, audit.entityId, audit.subjectUserId, audit.organizationId, audit.actorId, audit.reason],
        ["EMPLOYEE_TRANSFERRED", "User", w.employee.id, w.employee.id, w.organization.id, w.admin.id, "Because of the move"],
      );
      assert.deepEqual([audit.before, audit.after], [{ orgUnitId: w.units.sales.id }, { orgUnitId: w.units.empty.id, transferId: row.id }]);
      assert.ok(audit.requestId?.length > 0, "it can be matched with the application log");
      assert.ok(Math.abs(audit.createdAt.getTime() - row.effectiveAt.getTime()) < 5_000, "the audit row and the history row are about the same moment");
      assert.equal(res.body.transfer.id, row.id);
    });

    test("the audit row holds no secret and nothing of the request but the reason: no password, no token, no hash", async () => {
      await transfer(w.admin, w.employee, w.units.empty, { reason: "A plain reason" });
      const [audit] = await audits(TRANSFER_AUDITS);
      assert.ok(!/pass|token|secret|hash/i.test(JSON.stringify([audit.before, audit.after])));
      assert.deepEqual(Object.keys(audit.after).sort(), ["orgUnitId", "transferId"]);
    });
  });

  describe("concurrent requests", () => {
    test("the SAME employee sent to two DIFFERENT units at the same moment: both are applied one after the other, the chain is continuous, and the last row is the real unit", async () => {
      for (let round = 0; round < 6; round += 1) {
        const e = await h.createUser("EMPLOYEE", w.units.hq.id);
        const [a, b] = await Promise.all([transfer(w.admin, e, w.units.empty), transfer(w.admin, e, w.units.ops)]);
        assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]));
        assert.deepEqual([a.body.changed, b.body.changed], [true, true]);
        const rows = await history(e.id);
        assert.equal(rows.length, 3, "the initial row and one row per request");
        for (let i = 1; i < rows.length; i += 1) assert.equal(rows[i].fromUnitId, rows[i - 1].toUnitId, `round ${round}: row ${i} continues row ${i - 1}`);
        assert.equal(rows.at(-1).toUnitId, await unitOf(e.id));
        assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "EMPLOYEE_TRANSFERRED", subjectUserId: e.id } }), 2);
      }
    });

    test("the SAME transfer sent six times at the same moment: exactly ONE changes the unit, one history row, one audit row; the others are no-ops", async () => {
      const results = await Promise.all(Array.from({ length: 6 }, () => transfer(w.admin, w.employee, w.units.empty)));
      assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.status)));
      assert.equal(results.filter((r) => r.body.changed).length, 1);
      assert.equal((await history(w.employee.id)).length, 2);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { ...TRANSFER_AUDITS, subjectUserId: w.employee.id } }), 1);
    });

    test("a transfer through this endpoint and a unit change through the ordinary user update of the SAME employee at the same moment: one history, no fork", async () => {
      for (let round = 0; round < 6; round += 1) {
        const e = await h.createUser("EMPLOYEE", w.units.hq.id);
        const [a, b] = await Promise.all([transfer(w.admin, e, w.units.empty), h.req(w.admin, "patch", `/api/users/${e.id}`, { orgUnitId: w.units.ops.id })]);
        assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]));
        const rows = await history(e.id);
        assert.equal(rows.length, 3);
        for (let i = 1; i < rows.length; i += 1) assert.equal(rows[i].fromUnitId, rows[i - 1].toUnitId, `round ${round}`);
        assert.equal(rows.at(-1).toUnitId, await unitOf(e.id));
      }
    });

    test("many employees transferred into the same unit at the same moment: all of them are, each with one new row", async () => {
      const employees = await Promise.all(Array.from({ length: 8 }, () => h.createUser("EMPLOYEE", w.units.hq.id)));
      const results = await Promise.all(employees.map((e) => transfer(w.admin, e, w.units.empty)));
      assert.ok(results.every((r) => r.status === 200 && r.body.changed), JSON.stringify(results.map((r) => r.status)));
      for (const e of employees) assert.equal((await history(e.id)).length, 2);
      assert.equal((await h.req(w.admin, "get", `/api/users?orgUnitId=${w.units.empty.id}&limit=100`)).body.meta.total, 8);
    });

    test("a transfer INTO a unit and the deactivation of that unit at the same moment: one of them wins, the other is refused cleanly - never an active employee in a deactivated unit", async () => {
      for (let round = 0; round < 10; round += 1) {
        const unit = (await h.req(w.admin, "post", "/api/org-units", { name: `Race unit ${round}` })).body;
        const e = await h.createUser("EMPLOYEE", w.units.hq.id);
        const [put, del] = await Promise.all([transfer(w.admin, e, unit), h.req(w.admin, "delete", `/api/org-units/${unit.id}`)]);
        const outcome = `${put.status}/${del.status}`;
        assert.ok(["200/409", "400/204"].includes(outcome), `round ${round}: ${outcome} ${JSON.stringify([put.body, del.body])}`);
        if (outcome === "200/409") assert.equal(del.body.error.code, "UNIT_NOT_EMPTY");
        const orphans = await h.sql(`SELECT u."id" FROM "User" u JOIN "OrgUnit" o ON o."id" = u."orgUnitId" WHERE u."isActive" AND NOT o."isActive"`);
        assert.deepEqual(orphans, [], `round ${round}`);
        assert.equal((await history(e.id)).at(-1).toUnitId, await unitOf(e.id));
      }
    });

    test("a transfer OUT of a unit and the deactivation of that unit at the same moment: the unit is deactivated only when it is empty by then - either answer is consistent", async () => {
      for (let round = 0; round < 10; round += 1) {
        const unit = (await h.req(w.admin, "post", "/api/org-units", { name: `Leaving unit ${round}` })).body;
        const e = await h.createUser("EMPLOYEE", unit.id);
        const [moved, del] = await Promise.all([transfer(w.admin, e, w.units.empty), h.req(w.admin, "delete", `/api/org-units/${unit.id}`)]);
        assert.equal(moved.status, 200, JSON.stringify(moved.body));
        assert.ok([204, 409].includes(del.status), `round ${round}: ${del.status} ${JSON.stringify(del.body)}`);
        const orphans = await h.sql(`SELECT u."id" FROM "User" u JOIN "OrgUnit" o ON o."id" = u."orgUnitId" WHERE u."isActive" AND NOT o."isActive"`);
        assert.deepEqual(orphans, [], `round ${round}`);
        assert.equal(await unitOf(e.id), w.units.empty.id);
      }
    });

    test("NO DEADLOCK: a burst of transfers, ordinary unit updates, unit moves and deactivations over the same employees and units - every request is answered, none with 500", async () => {
      const units = [w.units.hq, w.units.sales, w.units.ops, w.units.empty];
      const employees = await Promise.all(Array.from({ length: 6 }, (_, n) => h.createUser("EMPLOYEE", units[n % units.length].id)));
      const spare = await Promise.all(Array.from({ length: 3 }, async (_, n) => (await h.req(w.admin, "post", "/api/org-units", { name: `Burst ${n}` })).body));
      const requests = [];
      for (let round = 0; round < 4; round += 1) {
        for (const [n, e] of employees.entries()) {
          requests.push(transfer(w.admin, e, units[(n + round + 1) % units.length]));
          requests.push(h.req(w.admin, "patch", `/api/users/${e.id}`, { orgUnitId: units[(n + round + 2) % units.length].id }));
        }
        for (const unit of spare) {
          requests.push(h.req(w.admin, "patch", `/api/org-units/${unit.id}`, { parentId: units[round % units.length].id }));
          requests.push(h.req(w.admin, "delete", `/api/org-units/${unit.id}`));
        }
      }
      const results = await Promise.all(requests);
      const unexpected = results.filter((r) => ![200, 204, 400, 404, 409].includes(r.status));
      assert.deepEqual(unexpected.map((r) => [r.status, r.body?.error?.code]), [], "every request was answered, none with a server error");
      // PostgreSQL's deadlock (40P01) and serialization failure (40001) are answered 409 CONFLICT with details.retryable (utils/toAppError.js): none may have happened
      const retryable = results.filter((r) => r.body?.error?.details?.retryable === true);
      assert.deepEqual(retryable.map((r) => r.body.error.message), [], "no deadlock, no serialization failure: the lock order holds");
      for (const e of employees) {
        const rows = await history(e.id);
        for (let i = 1; i < rows.length; i += 1) assert.equal(rows[i].fromUnitId, rows[i - 1].toUnitId, `employee ${e.id}: row ${i} continues row ${i - 1}`);
        assert.equal(rows.at(-1).toUnitId, await unitOf(e.id));
      }
      const orphans = await h.sql(`SELECT u."id" FROM "User" u JOIN "OrgUnit" o ON o."id" = u."orgUnitId" WHERE u."isActive" AND NOT o."isActive"`);
      assert.deepEqual(orphans, []);
    });
  });
});
