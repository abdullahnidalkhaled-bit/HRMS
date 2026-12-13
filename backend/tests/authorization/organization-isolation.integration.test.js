// ORGANIZATION ISOLATION (Phase 2, Phase 10): two independent Organizations in one installation. What an ADMIN, a MANAGER, an EMPLOYEE and a SUPER_ADMIN can reach
// of the other Organization's users, units and attendance - through every endpoint, by id (IDOR) and by listing - and that the server decides it from the
// database, never from what the request names. Phase 10: the SUPER_ADMIN is a platform identity and is no exception: it reaches the operational data of NO Organization. Needs TEST_DATABASE_URL (see README, "Testing").
//
// The convention: a resource of ANOTHER Organization does not exist for anybody (404, the answer for an id that was never used, so
// ids cannot be probed). A MANAGER or EMPLOYEE is told 403 about what is outside their unit subtree INSIDE their own Organization, as in Phase 1.
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const UNKNOWN = "00000000-0000-4000-8000-000000000000";

describe("Organization isolation", () => {
  let w; // Organization A: HQ > Sales (manager, employee, peer), Ops (outsider, outsiderManager), Empty; admin, superAdmin
  let o; // Organization B: Other HQ > Other Team (manager, employee); admin, secondAdmin

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  const names = (nodes) => nodes.flatMap((n) => [n.name, ...names(n.children)]).sort();
  const ids = (res) => res.body.data.map((u) => u.id);
  const noChange = async (action) => {
    const before = await h.snapshot({ ignoreDenials: true });
    const res = await action();
    assert.equal(await h.snapshot({ ignoreDenials: true }), before, "a refused request changed nothing");
    return res;
  };

  describe("an ADMIN of Organization A and the users of Organization B", () => {
    test("cannot read one by id: 404 NOT_FOUND, the same answer as for an id that never existed", async () => {
      for (const target of [o.employee, o.manager, o.admin]) {
        const res = await h.req(w.admin, "get", `/api/users/${target.id}`);
        assert.equal(res.status, 404, target.role);
        assert.equal(res.body.error.code, "NOT_FOUND");
      }
      const never = await h.req(w.admin, "get", `/api/users/${UNKNOWN}`);
      const real = await h.req(w.admin, "get", `/api/users/${o.employee.id}`);
      assert.deepEqual([real.status, real.body.error.code, real.body.error.message], [never.status, never.body.error.code, never.body.error.message]);
    });

    test("cannot update, reset the password of, deactivate or promote one: 404, nothing changes", async () => {
      for (const target of [o.employee, o.manager, o.admin]) {
        for (const body of [{ name: "Hijacked" }, { password: "Hijack-pass-1" }, { email: "hijack@hr.test" }, { role: "EMPLOYEE", orgUnitId: w.units.sales.id }, { isActive: false }]) {
          const res = await noChange(() => h.req(w.admin, "patch", `/api/users/${target.id}`, body));
          assert.equal(res.status, 404, `${target.role} ${JSON.stringify(Object.keys(body))}`);
        }
        assert.equal((await noChange(() => h.req(w.admin, "delete", `/api/users/${target.id}`))).status, 404);
      }
    });

    test("cannot move a user of THEIR Organization into a unit of B, create a user there, or name B: the unit does not exist for them / 403", async () => {
      const move = await noChange(() => h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { orgUnitId: o.units.team.id }));
      assert.equal(move.status, 400);
      assert.equal(move.body.error.code, "INVALID_ORG_UNIT");
      assert.match(move.body.error.message, /does not exist/);
      const create = await noChange(() => h.req(w.admin, "post", "/api/users", { name: "Intruder", email: "intruder@hr.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: o.units.team.id }));
      assert.equal(create.status, 400);
      assert.equal(create.body.error.code, "INVALID_ORG_UNIT");
      const named = await noChange(() => h.req(w.admin, "post", "/api/users", { name: "Intruder", email: "intruder@hr.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id, organizationId: o.organization.id }));
      assert.equal(named.status, 403);
      assert.equal(named.body.error.code, "FORBIDDEN");
    });

    test("lists only their own Organization's users, whatever the filters: another Organization's id, unit or role gives 403 / nothing", async () => {
      const all = await h.req(w.admin, "get", "/api/users?limit=100");
      assert.equal(all.body.meta.total, 6, "the six users of Organization A (the SUPER_ADMIN belongs to none, so to no Organization's list)");
      const foreign = new Set([o.admin.id, o.secondAdmin.id, o.manager.id, o.employee.id]);
      assert.ok(ids(all).every((id) => !foreign.has(id)));
      assert.ok(!ids(all).includes(w.superAdmin.id), "a SUPER_ADMIN is nobody's member");

      assert.equal((await h.req(w.admin, "get", `/api/users?organizationId=${o.organization.id}`)).status, 403);
      const byUnit = await h.req(w.admin, "get", `/api/users?orgUnitId=${o.units.team.id}`);
      assert.equal(byUnit.status, 200);
      assert.equal(byUnit.body.meta.total, 0);
      const byRole = await h.req(w.admin, "get", "/api/users?role=SUPER_ADMIN");
      assert.equal(byRole.body.meta.total, 0, "the SUPER_ADMIN account is not listed for an ADMIN");
      const own = await h.req(w.admin, "get", `/api/users?organizationId=${w.organization.id}&limit=100`);
      assert.equal(own.status, 200, "naming their own Organization is harmless");
      assert.equal(own.body.meta.total, 6);
    });

    test("never sees the SUPER_ADMIN: the account does not exist for them", async () => {
      assert.equal((await h.req(w.admin, "get", `/api/users/${w.superAdmin.id}`)).status, 404);
      assert.equal((await noChange(() => h.req(w.admin, "patch", `/api/users/${w.superAdmin.id}`, { name: "Renamed" }))).status, 404);
      assert.equal((await noChange(() => h.req(w.admin, "delete", `/api/users/${w.superAdmin.id}`))).status, 404);
    });
  });

  describe("an ADMIN of Organization A and the units of Organization B", () => {
    test("cannot read, rename, move or deactivate one: 404 (a unit of another Organization does not exist for them)", async () => {
      for (const unit of [o.units.root, o.units.team]) {
        assert.equal((await h.req(w.admin, "get", `/api/org-units/${unit.id}`)).status, 404);
        assert.equal((await noChange(() => h.req(w.admin, "patch", `/api/org-units/${unit.id}`, { name: "Hijacked" }))).status, 404);
        assert.equal((await noChange(() => h.req(w.admin, "patch", `/api/org-units/${unit.id}`, { parentId: null }))).status, 404);
        assert.equal((await noChange(() => h.req(w.admin, "delete", `/api/org-units/${unit.id}`))).status, 404);
      }
    });

    test("cannot hang a unit under one of B's, create a root in B, or name B: 400 INVALID_PARENT / 400 (the Organization is not a field of a unit)", async () => {
      const child = await noChange(() => h.req(w.admin, "post", "/api/org-units", { name: "Intruder", parentId: o.units.team.id }));
      assert.equal(child.status, 400);
      assert.equal(child.body.error.code, "INVALID_PARENT");
      const root = await noChange(() => h.req(w.admin, "post", "/api/org-units", { name: "Intruder root", organizationId: o.organization.id }));
      assert.equal(root.status, 400, "a unit's Organization is the caller's own: naming one - B's or their own - is refused by the strict schema, never believed");
      assert.equal(root.body.error.code, "VALIDATION_ERROR");
      const ownRoot = await noChange(() => h.req(w.admin, "post", "/api/org-units", { name: "Own root", organizationId: w.organization.id }));
      assert.equal(ownRoot.status, 400, "not even their own is accepted as a field");
      const move = await noChange(() => h.req(w.admin, "patch", `/api/org-units/${w.units.empty.id}`, { parentId: o.units.root.id }));
      assert.equal(move.status, 400);
      assert.equal(move.body.error.code, "INVALID_PARENT");
    });

    test("sees only their own Organization's tree, also through the cache; a tree has no Organization parameter: naming B's is a 400", async () => {
      const first = await h.req(w.admin, "get", "/api/org-units/tree");
      const second = await h.req(w.admin, "get", "/api/org-units/tree");
      assert.deepEqual(names(first.body), ["Empty", "HQ", "Ops", "Sales"]);
      assert.deepEqual(second.body, first.body);
      const theirs = await h.req(o.admin, "get", "/api/org-units/tree");
      assert.deepEqual(names(theirs.body), ["Other HQ", "Other Team"], "B's administrator gets B's tree, not the cached tree of A");
      const named = await h.req(w.admin, "get", `/api/org-units/tree?organizationId=${o.organization.id}`);
      assert.equal(named.status, 400);
      assert.equal(named.body.error.code, "VALIDATION_ERROR");
      assert.ok(!JSON.stringify(named.body).includes("Other HQ"), "and nothing of B's tree");
    });
  });

  describe("an ADMIN of Organization A and the attendance of Organization B", () => {
    test("does not see it in the list (by filter, by user id or by Organization), and cannot correct it: 404", async () => {
      const foreign = await h.seedSession(o.employee, { checkedInHoursAgo: 5, workedHours: 4 });
      const own = await h.seedSession(w.employee, { checkedInHoursAgo: 5, workedHours: 4 });
      const list = await h.req(w.admin, "get", "/api/attendance?limit=100");
      const sessionIds = list.body.data.map((row) => row.id);
      assert.ok(sessionIds.includes(own.id));
      assert.ok(!sessionIds.includes(foreign.id));
      const byUser = await h.req(w.admin, "get", `/api/attendance?userId=${o.employee.id}`);
      assert.equal(byUser.status, 200);
      assert.equal(byUser.body.meta.total, 0, "an id from another Organization finds nothing");
      assert.equal((await h.req(w.admin, "get", `/api/attendance?organizationId=${o.organization.id}`)).status, 403);

      const when = new Date(foreign.checkInAt.getTime() + h.HOUR).toISOString();
      const fix = await noChange(() => h.req(w.admin, "patch", `/api/attendance/${foreign.id}`, { checkOutAt: when, reason: "Cross-organization attempt" }));
      assert.equal(fix.status, 404);
      assert.equal(fix.body.error.code, "NOT_FOUND");
      const ownFix = await h.req(w.admin, "patch", `/api/attendance/${own.id}`, { checkOutAt: new Date(own.checkInAt.getTime() + 2 * h.HOUR).toISOString(), reason: "Their own Organization" });
      assert.equal(ownFix.status, 200, JSON.stringify(ownFix.body));
    });
  });

  describe("Organizations themselves are a SUPER_ADMIN's: an ADMIN reaches none of them, not even their own", () => {
    test("every /api/organizations route answers 403 to an ADMIN, a MANAGER and an EMPLOYEE", async () => {
      for (const actor of [w.admin, w.manager, w.employee, o.admin]) {
        for (const [method, path, body] of [
          ["get", "/api/organizations"],
          ["get", `/api/organizations/${w.organization.id}`],
          ["post", "/api/organizations", { name: "Mine", admin: { name: "Admin Name", email: "x@hr.test", password: "Passw0rd-1" } }],
          ["patch", `/api/organizations/${w.organization.id}`, { name: "Renamed" }],
          ["delete", `/api/organizations/${w.organization.id}`],
        ]) {
          const res = await noChange(() => h.req(actor, method, path, body));
          assert.equal(res.status, 403, `${actor.role} ${method} ${path}`);
          assert.equal(res.body.error.code, "FORBIDDEN");
        }
      }
    });
  });

  describe("a MANAGER and an EMPLOYEE", () => {
    test("a MANAGER sees the people of their unit subtree and the other MANAGERS of their Organization (account information only): not the other units' employees, and nothing of B", async () => {
      const list = await h.req(w.manager, "get", "/api/users?limit=100");
      assert.deepEqual([...ids(list)].sort(), [w.manager.id, w.employee.id, w.peer.id, w.outsiderManager.id].sort());
      for (const outside of [w.outsider, w.admin]) {
        assert.equal((await h.req(w.manager, "get", `/api/users/${outside.id}`)).status, 403, `${outside.role} of the same Organization, outside the subtree`);
      }
      const colleague = await h.req(w.manager, "get", `/api/users/${w.outsiderManager.id}`);
      assert.equal(colleague.status, 200, "another manager of the same Organization: their account information");
      assert.deepEqual(Object.keys(colleague.body).sort(), ["email", "id", "isActive", "name", "role"], "never their unit");
      assert.equal(colleague.body.role, "MANAGER");
      for (const foreign of [o.employee, o.manager, o.admin, w.superAdmin]) {
        assert.equal((await h.req(w.manager, "get", `/api/users/${foreign.id}`)).status, 404, `${foreign.role}: another Organization (or none) does not exist for them`);
      }
      assert.deepEqual(names((await h.req(w.manager, "get", "/api/org-units/tree")).body), ["Sales"]);
      assert.equal((await h.req(w.manager, "get", `/api/org-units/${w.units.ops.id}`)).status, 403, "a unit of their own Organization outside their subtree");
      assert.equal((await h.req(w.manager, "get", `/api/org-units/${o.units.team.id}`)).status, 404, "a unit of another Organization");
    });

    test("the subtree is the CURRENT one: a manager of HQ sees Sales' people too, and a unit moved out of their subtree disappears from it", async () => {
      const hqManager = await h.createUser("MANAGER", w.units.hq.id);
      const seen = async () => ids(await h.req(hqManager, "get", "/api/users?limit=100"));
      assert.ok((await seen()).includes(w.employee.id), "Sales is below HQ");
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${w.units.sales.id}`, { parentId: null })).status, 200);
      const after = await seen();
      assert.ok(!after.includes(w.employee.id) && !after.includes(w.peer.id), "Sales left the subtree: its employees are no longer visible");
      const listed = await h.req(hqManager, "get", "/api/users?limit=100");
      const moved = listed.body.data.find((u) => u.id === w.manager.id);
      assert.deepEqual(Object.keys(moved).sort(), ["email", "id", "isActive", "name", "role"], "the manager of Sales is still listed as a manager of the Organization - but as account information only, no unit");
      assert.ok(after.includes(hqManager.id));
    });

    test("an EMPLOYEE sees themselves only: no list, no colleague, no other Organization", async () => {
      assert.equal((await h.req(w.employee, "get", "/api/users")).status, 403);
      assert.equal((await h.req(w.employee, "get", `/api/users/${w.employee.id}`)).status, 200);
      for (const other of [w.peer, w.manager]) assert.equal((await h.req(w.employee, "get", `/api/users/${other.id}`)).status, 403);
      assert.equal((await h.req(w.employee, "get", `/api/users/${o.employee.id}`)).status, 404, "another Organization's user does not exist for them");
      assert.equal((await h.req(w.employee, "get", "/api/attendance")).status, 403);
    });
  });

  describe("a SUPER_ADMIN is a platform identity: it reaches the ADMIN accounts of every Organization and NOTHING operational in any of them", () => {
    test("lists ADMIN accounts of all Organizations (with the Organization of each), or of the one they name - never a MANAGER, an EMPLOYEE or a SUPER_ADMIN", async () => {
      const all = await h.req(w.superAdmin, "get", "/api/users?limit=100");
      assert.equal(all.status, 200);
      assert.deepEqual([...ids(all)].sort(), [w.admin.id, o.admin.id, o.secondAdmin.id].sort(), "the ADMIN accounts of both Organizations, and nobody else");
      assert.ok(all.body.data.every((u) => u.role === "ADMIN"));
      const row = all.body.data.find((u) => u.id === o.admin.id);
      assert.equal(row.organizationId, o.organization.id, "a SUPER_ADMIN's answer carries the Organization");
      const onlyB = await h.req(w.superAdmin, "get", `/api/users?organizationId=${o.organization.id}&limit=100`);
      assert.deepEqual([...ids(onlyB)].sort(), [o.admin.id, o.secondAdmin.id].sort());
      for (const hidden of [o.employee, o.manager, w.employee, w.manager, w.peer, w.outsider]) assert.ok(!ids(all).includes(hidden.id), `${hidden.role} is not listed for the platform`);
    });

    test("reads and changes an ADMIN of B; an employee or a manager of B does not exist for it (404), nothing changes", async () => {
      const read = await h.req(w.superAdmin, "get", `/api/users/${o.admin.id}`);
      assert.equal(read.status, 200);
      assert.equal(read.body.organizationId, o.organization.id);
      const renamed = await h.req(w.superAdmin, "patch", `/api/users/${o.admin.id}`, { name: "Renamed By Root" });
      assert.equal(renamed.status, 200);
      assert.equal(renamed.body.organizationId, o.organization.id);
      const viaAdmin = await h.req(o.admin, "get", `/api/users/${o.employee.id}`);
      assert.equal(viaAdmin.status, 200);
      assert.ok(!("organizationId" in viaAdmin.body), "to an ADMIN the API still hides it");

      for (const operational of [o.employee, o.manager, w.employee, w.manager]) {
        assert.equal((await h.req(w.superAdmin, "get", `/api/users/${operational.id}`)).status, 404, `read ${operational.role}`);
        for (const body of [{ name: "Hijacked" }, { isActive: false }, { password: "Hijack-pass-1" }]) {
          assert.equal((await noChange(() => h.req(w.superAdmin, "patch", `/api/users/${operational.id}`, body))).status, 404, `${operational.role} ${Object.keys(body)}`);
        }
        assert.equal((await noChange(() => h.req(w.superAdmin, "delete", `/api/users/${operational.id}`))).status, 404, `deactivate ${operational.role}`);
      }
    });

    test("every unit, tree, manager, transfer and attendance route is closed to it: 403 on each, with real ids of both Organizations, and nothing changes", async () => {
      const foreign = await h.seedSession(o.employee, { checkedInHoursAgo: 5, workedHours: 4 });
      const own = await h.seedSession(w.employee, { checkedInHoursAgo: 5, workedHours: 4 });
      const when = new Date(foreign.checkInAt.getTime() + h.HOUR).toISOString();
      const routes = [
        ["get", "/api/org-units/tree"],
        ["get", `/api/org-units/tree?organizationId=${o.organization.id}`], // refused before anything is read
        ["get", `/api/org-units/${w.units.sales.id}`],
        ["get", `/api/org-units/${o.units.team.id}`],
        ["get", `/api/org-units/${o.units.team.id}/managers`],
        ["post", "/api/org-units", { name: "Platform unit" }],
        ["post", "/api/org-units", { name: "Platform unit", organizationId: o.organization.id }],
        ["patch", `/api/org-units/${o.units.team.id}`, { name: "Renamed By Root" }],
        ["delete", `/api/org-units/${o.units.team.id}`],
        ["put", `/api/managers/${o.manager.id}/assignment`, { orgUnitId: o.units.root.id, reason: "Platform assignment" }],
        ["get", `/api/managers/${o.manager.id}/assignments`],
        ["post", `/api/users/${o.employee.id}/transfer`, { orgUnitId: o.units.root.id, reason: "Platform transfer" }],
        ["get", `/api/users/${o.employee.id}/transfers`],
        ["get", "/api/attendance?limit=100"],
        ["get", `/api/attendance?organizationId=${o.organization.id}&limit=100`],
        ["get", "/api/attendance/me"],
        ["patch", `/api/attendance/${foreign.id}`, { checkOutAt: when, reason: "Corrected by the platform" }],
        ["patch", `/api/attendance/${own.id}`, { checkOutAt: new Date(own.checkInAt.getTime() + h.HOUR).toISOString(), reason: "Corrected by the platform" }],
        ["post", "/api/attendance/check-in"],
        ["post", "/api/attendance/check-out"],
      ];
      for (const [method, path, body] of routes) {
        const res = await noChange(() => h.req(w.superAdmin, method, path, body));
        assert.equal(res.status, 403, `${method} ${path}`);
        assert.equal(res.body.error.code, "FORBIDDEN", `${method} ${path}`);
      }
    });
  });

  describe("the attempts are written to the audit trail", () => {
    test("a cross-Organization change by an ADMIN leaves one row: who, about whom, which rule - and nothing of the request", async () => {
      await h.req(w.admin, "patch", `/api/users/${o.employee.id}`, { name: "Hijacked", password: "Hijack-pass-1" });
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { action: "USER_UPDATE_DENIED" } });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actorId, w.admin.id);
      assert.equal(rows[0].subjectUserId, o.employee.id);
      assert.equal(rows[0].entityId, o.employee.id);
      assert.equal(rows[0].organizationId, w.organization.id, "the Organization the attempt came from");
      assert.equal(rows[0].reason, "CROSS_ORGANIZATION");
      assert.equal(rows[0].before, null);
      assert.equal(rows[0].after, null);
      assert.ok(!JSON.stringify(rows[0]).includes("Hijack"), "neither the new name nor the password was recorded");
    });
  });
});
