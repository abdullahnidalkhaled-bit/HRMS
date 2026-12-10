// SERVICE-LEVEL AUTHORIZATION (Phase 7). matrix.integration.test.js proves every ROUTE x every role over HTTP. This file calls the SERVICES directly, as a caller that got
// past the router would (a future route mounted without `authorize`, a script, another service), with an actor shaped exactly like `req.user`, and asks: does the service refuse
// by itself, and does the refusal change nothing? Needs TEST_DATABASE_URL (see README, "Testing").
//
// What it found (see the last describe): users, attendance, manager assignments and employee transfers decide by themselves (central policy in utils/permissions.js);
// organizations and org-units do NOT check the role inside the service - they trust their router, as the header of organizations.service.js says. That is the approved
// design and nothing is reachable by it over HTTP, so it is recorded as a known design point, not changed.
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

describe("service-level authorization", () => {
  let w;
  let usersService;
  let managersService;
  let transfersService;
  let unitsService;
  let organizationsService;

  before(async () => {
    await h.start();
    usersService = require("../../src/modules/users/users.service");
    managersService = require("../../src/modules/manager-assignments/manager-assignments.service");
    transfersService = require("../../src/modules/employee-transfers/employee-transfers.service");
    unitsService = require("../../src/modules/org-units/org-units.service");
    organizationsService = require("../../src/modules/organizations/organizations.service");
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
  });

  // The actor the middleware would have built from the database (never from the token).
  const actorOf = async (user) => {
    const row = await h.ctx.prisma.user.findUnique({ where: { id: user.id } });
    return { id: row.id, role: row.role, organizationId: row.organizationId, orgUnitId: row.orgUnitId, isActive: row.isActive, mustChangePassword: row.mustChangePassword };
  };
  const refusal = async (promise) => {
    try {
      await promise;
    } catch (err) {
      return { status: err.status, code: err.code, name: err.name };
    }
    return null;
  };
  const unchanged = async (operation, { ignoreDenials = true } = {}) => {
    const before = await h.snapshot({ ignoreDenials });
    const result = await operation();
    assert.equal(await h.snapshot({ ignoreDenials }), before, "a refused call changes nothing (a refusal may be audited)");
    return result;
  };
  const denials = (action) => h.ctx.prisma.auditLog.count({ where: { action } });

  describe("the services that DECIDE by themselves refuse a caller whose role does not allow the operation", () => {
    for (const role of ["employee", "manager"]) {
      test(`${role.toUpperCase()}: users (create, update another, deactivate), manager assignment, employee transfer - all refused, nothing changes, the refusal is audited`, async () => {
        const actor = await actorOf(w[role]);
        const target = w.peer;
        const email = `service-level-${role}@example.com`;

        await unchanged(async () => {
          assert.deepEqual(
            await refusal(usersService.createUser(actor, { name: "Nobody", email, password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id })),
            { status: 403, code: "FORBIDDEN", name: "AppError" },
          );
          const update = await refusal(usersService.updateUser(actor, target.id, { name: "Renamed" }));
          assert.deepEqual([update.status, update.code], [403, "FORBIDDEN"]);
          const deactivate = await refusal(usersService.deactivateUser(actor, target.id));
          assert.equal(deactivate.status, 403);
          const assign = await refusal(managersService.assignManager(actor, w.manager.id, { orgUnitId: w.units.ops.id, reason: "service level" }));
          assert.equal(assign.status, 403);
          const transfer = await refusal(transfersService.transferEmployee(actor, target.id, { orgUnitId: w.units.ops.id, reason: "service level" }));
          assert.equal(transfer.status, 403);
        });

        assert.equal(await h.ctx.prisma.user.count({ where: { email } }), 0);
        assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: target.id } })).isActive, true);
        assert.equal(await denials("USER_CREATE_DENIED"), 1);
        assert.equal(await denials("MANAGER_ASSIGN_DENIED"), 1);
        assert.equal(await denials("EMPLOYEE_TRANSFER_DENIED"), 1);
      });
    }

    test("an EMPLOYEE reads their OWN transfer timeline and nobody else's", async () => {
      const actor = await actorOf(w.employee);
      assert.ok(await transfersService.listTransfers(actor, w.employee.id, { page: 1, limit: 20 }));
      const other = await refusal(transfersService.listTransfers(actor, w.peer.id, { page: 1, limit: 20 }));
      assert.equal(other.status, 403);
    });

    test("an ADMIN of another Organization does not even find the account: 404 from every service, nothing changes", async () => {
      const other = await seedOtherOrganization();
      const actor = await actorOf(other.admin);
      await unchanged(async () => {
        for (const call of [
          () => usersService.getUser(actor, w.employee.id),
          () => usersService.updateUser(actor, w.employee.id, { name: "Renamed" }),
          () => usersService.deactivateUser(actor, w.employee.id),
          () => managersService.assignManager(actor, w.manager.id, { orgUnitId: other.units.team.id, reason: "x-org" }),
          () => transfersService.transferEmployee(actor, w.employee.id, { orgUnitId: other.units.team.id, reason: "x-org" }),
          () => transfersService.listTransfers(actor, w.employee.id, { page: 1, limit: 20 }),
        ]) {
          const refused = await refusal(call());
          assert.equal(refused?.status, 404, JSON.stringify(refused));
        }
      });
    });

    test("an ADMIN cannot create, promote or manage a privileged account, whatever the route says: the service refuses", async () => {
      const actor = await actorOf(w.admin);
      await unchanged(async () => {
        for (const role of ["ADMIN", "SUPER_ADMIN"]) {
          const created = await refusal(usersService.createUser(actor, { name: "Escalated", email: `escalated-${role}@example.com`, password: "Passw0rd-1", role }));
          assert.ok(created && [400, 403].includes(created.status), `${role}: ${JSON.stringify(created)}`);
        }
        const promoted = await refusal(usersService.updateUser(actor, w.employee.id, { role: "ADMIN" }));
        assert.ok(promoted && [400, 403].includes(promoted.status), JSON.stringify(promoted));
        const reset = await refusal(usersService.updateUser(actor, w.superAdmin.id, { password: "Passw0rd-2" }));
        assert.equal(reset?.status, 404, "a SUPER_ADMIN does not exist for an ADMIN");
        const self = await refusal(usersService.updateUser(actor, w.admin.id, { role: "SUPER_ADMIN" }));
        assert.ok(self && [400, 403].includes(self.status), JSON.stringify(self));
      });
    });

    test("a MANAGER's user list is their own subtree and an EMPLOYEE's cannot be asked for through the service either way: no row of the sibling branch or of another Organization", async () => {
      const other = await seedOtherOrganization();
      const actor = await actorOf(w.manager);
      const list = await usersService.listUsers(actor, { page: 1, limit: 100 });
      const ids = list.data.map((u) => u.id);
      assert.ok(ids.includes(w.employee.id) && ids.includes(w.manager.id));
      assert.ok(!ids.includes(w.outsider.id) && !ids.includes(other.employee.id));
      const named = await refusal(usersService.listUsers(actor, { page: 1, limit: 100, organizationId: other.organization.id }));
      assert.equal(named?.status, 403, "a manager cannot name another Organization");
    });
  });

  // ---- KNOWN DESIGN ---------------------------------------------------------------------------------------------------------------
  // These two services take the Organization scope from the actor but do not look at the actor's ROLE: the router (authorize(ADMIN, SUPER_ADMIN) /
  // authorize(SUPER_ADMIN)) is the gate, and every route x role is proven closed in matrix.integration.test.js. The tests pin the current behaviour so that a future change
  // (defense in depth) is a visible decision, and so that nobody believes these services are safe to call from anywhere.
  describe("KNOWN DESIGN: org-units and organizations trust their router (reported in Phase 7, Low)", () => {
    test("org-units: a service call with a MANAGER actor is NOT refused by the service (the router refuses it over HTTP)", async () => {
      const actor = await actorOf(w.manager);
      const created = await unitsService.createUnit(actor, { name: "Created By A Manager Actor", parentId: w.units.hq.id });
      assert.equal(created.name, "Created By A Manager Actor");
      const route = await h.req(w.manager, "post", "/api/org-units", { name: "Same Thing Over HTTP", parentId: w.units.hq.id });
      assert.equal(route.status, 403, "...and over HTTP it is a 403");
      assert.equal(await h.ctx.prisma.orgUnit.count({ where: { name: "Same Thing Over HTTP" } }), 0);
    });

    test("organizations: the service has no actor check at all; over HTTP every role but SUPER_ADMIN gets 403", async () => {
      const actor = await actorOf(w.employee);
      const renamed = await organizationsService.updateOrganization(actor, w.organization.id, { name: "Renamed By An Employee Actor" });
      assert.equal(renamed.name, "Renamed By An Employee Actor");
      for (const user of [w.employee, w.manager, w.admin]) {
        const res = await h.req(user, "patch", `/api/organizations/${w.organization.id}`, { name: "Over HTTP" });
        assert.equal(res.status, 403, user.role);
      }
      assert.equal((await h.ctx.prisma.organization.findUnique({ where: { id: w.organization.id } })).name, "Renamed By An Employee Actor");
    });
  });
});
