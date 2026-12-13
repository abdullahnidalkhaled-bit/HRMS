// SERVICE-LEVEL AUTHORIZATION (Phase 7). matrix.integration.test.js proves every ROUTE x every role over HTTP. This file calls the SERVICES directly, as a caller that got
// past the router would (a future route mounted without `authorize`, a script, another service), with an actor shaped exactly like `req.user`, and asks: does the service refuse
// by itself, and does the refusal change nothing? Needs TEST_DATABASE_URL (see README, "Testing").
//
// What it found in Phase 7: organizations and org-units did not check the role inside the service - they trusted their router. Phase 10 closed that: users, attendance,
// manager assignments, employee transfers, units and the creation / change of Organizations all decide by themselves (central policy in utils/permissions.js), and the
// PLATFORM identity (SUPER_ADMIN) is refused by every operational service even when it is called directly (organizationScope throws; there is no unrestricted scope). What is
// left - the reads of Organizations and the list of a unit's managers, which have no role check of their own - is pinned in the last describe.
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
  let attendanceService;

  before(async () => {
    await h.start();
    usersService = require("../../src/modules/users/users.service");
    managersService = require("../../src/modules/manager-assignments/manager-assignments.service");
    transfersService = require("../../src/modules/employee-transfers/employee-transfers.service");
    unitsService = require("../../src/modules/org-units/org-units.service");
    organizationsService = require("../../src/modules/organizations/organizations.service");
    attendanceService = require("../../src/modules/attendance/attendance.service");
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
      assert.ok(ids.includes(w.outsiderManager.id), "the other MANAGER of the Organization is listed (I6) ...");
      assert.deepEqual(Object.keys(list.data.find((u) => u.id === w.outsiderManager.id)).sort(), ["email", "id", "isActive", "name", "role"], "... as account information only");
      const named = await refusal(usersService.listUsers(actor, { page: 1, limit: 100, organizationId: other.organization.id }));
      assert.equal(named?.status, 403, "a manager cannot name another Organization");
    });
  });

  // ---- THE PLATFORM IDENTITY ----------------------------------------------------------------------------------------------------------
  // A SUPER_ADMIN is not a member of any Organization: there is no scope to build for it. Every operational service refuses it BY ITSELF - the router is not the only gate.
  describe("the SUPER_ADMIN, called directly: every operational service refuses it, and nothing changes", () => {
    test("users: it cannot create an employee or a manager, and the operational accounts do not exist for it (404)", async () => {
      const actor = await actorOf(w.superAdmin);
      await unchanged(async () => {
        for (const role of ["EMPLOYEE", "MANAGER"]) {
          const created = await refusal(usersService.createUser(actor, { name: "Nobody", email: `platform-${role}@example.com`, password: "Passw0rd-1", role, orgUnitId: w.units.sales.id, organizationId: w.organization.id }));
          assert.deepEqual([created?.status, created?.code], [403, "FORBIDDEN"], role);
        }
        for (const call of [
          () => usersService.getUser(actor, w.employee.id),
          () => usersService.updateUser(actor, w.employee.id, { name: "Renamed" }),
          () => usersService.deactivateUser(actor, w.employee.id),
          () => usersService.getUser(actor, w.manager.id),
          () => usersService.updateUser(actor, w.manager.id, { isActive: false }),
        ]) {
          assert.equal((await refusal(call()))?.status, 404);
        }
        const list = await usersService.listUsers(actor, { page: 1, limit: 100 });
        assert.ok(list.data.every((user) => user.role === "ADMIN"), "its list holds ADMIN accounts only");
        assert.equal((await refusal(usersService.listUsers(actor, { page: 1, limit: 100, role: "EMPLOYEE" })))?.status ?? 200, 200);
        assert.ok((await usersService.listUsers(actor, { page: 1, limit: 100, role: "EMPLOYEE" })).data.every((user) => user.role === "ADMIN"), "asking for another role does not widen it");
      });
      assert.equal(await h.ctx.prisma.user.count({ where: { email: { startsWith: "platform-" } } }), 0);
    });

    test("units, assignments, transfers: all 403, with a real id of the Organization", async () => {
      const actor = await actorOf(w.superAdmin);
      await unchanged(async () => {
        for (const call of [
          () => unitsService.createUnit(actor, { name: "Platform unit", parentId: w.units.hq.id }),
          () => unitsService.createUnit(actor, { name: "Platform root", organizationId: w.organization.id }),
          () => unitsService.updateUnit(actor, w.units.empty.id, { name: "Renamed By Root" }),
          () => unitsService.deleteUnit(actor, w.units.empty.id),
          () => unitsService.getTree(actor),
          () => unitsService.getUnit(actor, w.units.sales.id),
          () => unitsService.listUnitManagers(actor, w.units.sales.id, { page: 1, limit: 20 }),
          () => managersService.assignManager(actor, w.manager.id, { orgUnitId: w.units.ops.id, reason: "platform" }),
          () => managersService.listAssignments(actor, w.manager.id, { page: 1, limit: 20 }),
          () => transfersService.transferEmployee(actor, w.peer.id, { orgUnitId: w.units.ops.id, reason: "platform" }),
          () => transfersService.listTransfers(actor, w.peer.id, { page: 1, limit: 20 }),
        ]) {
          const refused = await refusal(call());
          assert.equal(refused?.status, 403, `${call}: ${JSON.stringify(refused)}`);
        }
      });
      assert.equal(await h.ctx.prisma.orgUnit.count({ where: { name: { in: ["Platform unit", "Platform root", "Renamed By Root"] } } }), 0);
    });

    test("attendance: it cannot check in or out, list anybody's sessions, ask for 'its own', or correct one", async () => {
      const actor = await actorOf(w.superAdmin);
      const session = await h.seedSession(w.peer, { checkedInHoursAgo: 3 });
      await unchanged(async () => {
        for (const call of [
          () => attendanceService.checkIn(actor),
          () => attendanceService.checkOut(actor),
          () => attendanceService.listMine(actor, { page: 1, limit: 20 }),
          () => attendanceService.listTeam(actor, { page: 1, limit: 20 }),
          () => attendanceService.listTeam(actor, { page: 1, limit: 20, includeVoided: true }),
          () => attendanceService.listTeam(actor, { page: 1, limit: 20, organizationId: w.organization.id }),
          () => attendanceService.correctAttendance(actor, session.id, { checkOutAt: new Date(session.checkInAt.getTime() + h.HOUR), reason: "Corrected by the platform" }),
        ]) {
          const refused = await refusal(call());
          assert.equal(refused?.status, 403, `${call}: ${JSON.stringify(refused)}`);
        }
      });
    });

    test("an ADMIN is refused the attendance of 'their own' and the check-in too: administrators do not record attendance", async () => {
      const actor = await actorOf(w.admin);
      for (const call of [() => attendanceService.checkIn(actor), () => attendanceService.checkOut(actor), () => attendanceService.listMine(actor, { page: 1, limit: 20 })]) {
        assert.equal((await refusal(call()))?.status, 403);
      }
    });

    test("every refusal of the platform identity that is a decision of the policy is audited with the rule that refused it, and never with the request's content", async () => {
      const actor = await actorOf(w.superAdmin);
      await refusal(usersService.createUser(actor, { name: "Nobody", email: "platform-audit@example.com", password: "Secret-pass-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id, organizationId: w.organization.id }));
      await refusal(managersService.assignManager(actor, w.manager.id, { orgUnitId: w.units.ops.id, reason: "platform" }));
      await refusal(attendanceService.checkIn(actor));
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { actorId: w.superAdmin.id, action: { endsWith: "_DENIED" } }, orderBy: { createdAt: "asc" } });
      assert.deepEqual(rows.map((r) => [r.action, r.reason]), [
        ["USER_CREATE_DENIED", "ROLE_NOT_CREATABLE"],
        ["MANAGER_ASSIGN_DENIED", "NOT_AN_ORGANIZATION_ADMIN"],
        ["ATTENDANCE_CHECK_IN_DENIED", "NOT_A_MEMBER"],
      ]);
      for (const row of rows) {
        assert.equal(row.organizationId, null, "the platform identity belongs to no Organization");
        assert.ok(!JSON.stringify(row).includes("Secret-pass"), "no password in the trail");
        assert.equal(row.before, null);
        assert.equal(row.after, null);
      }
    });
  });

  // ---- units and Organizations decide by themselves (Phase 10) --------------------------------------------------------------------------
  describe("units and Organizations no longer trust their router: a service call with the wrong role is refused by the service", () => {
    test("units: a MANAGER, an EMPLOYEE and the ADMIN of another Organization cannot create, rename, move or deactivate", async () => {
      const other = await seedOtherOrganization();
      for (const user of [w.manager, w.employee]) {
        const actor = await actorOf(user);
        await unchanged(async () => {
          for (const call of [
            () => unitsService.createUnit(actor, { name: "Created By A Member Actor", parentId: w.units.hq.id }),
            () => unitsService.updateUnit(actor, w.units.empty.id, { name: "Renamed By A Member Actor" }),
            () => unitsService.deleteUnit(actor, w.units.empty.id),
          ]) {
            assert.equal((await refusal(call()))?.status, 403, user.role);
          }
        });
      }
      const foreignAdmin = await actorOf(other.admin);
      await unchanged(async () => {
        assert.equal((await refusal(unitsService.updateUnit(foreignAdmin, w.units.empty.id, { name: "Hijacked" })))?.status, 404);
        assert.equal((await refusal(unitsService.deleteUnit(foreignAdmin, w.units.empty.id)))?.status, 404);
        assert.equal((await refusal(unitsService.createUnit(foreignAdmin, { name: "Hijack child", parentId: w.units.hq.id })))?.status, 400);
      });
      assert.equal(await h.ctx.prisma.orgUnit.count({ where: { name: { in: ["Created By A Member Actor", "Renamed By A Member Actor", "Hijacked", "Hijack child"] } } }), 0);
      // over HTTP the same calls were already 403 (matrix.integration.test.js)
      assert.equal((await h.req(w.manager, "post", "/api/org-units", { name: "Same Thing Over HTTP", parentId: w.units.hq.id })).status, 403);
    });

    test("Organizations: only the platform identity creates or changes one - an ADMIN, a MANAGER and an EMPLOYEE are refused by the service, nothing changes", async () => {
      for (const user of [w.admin, w.manager, w.employee]) {
        const actor = await actorOf(user);
        await unchanged(async () => {
          const created = await refusal(organizationsService.createOrganization(actor, { name: "Not Created", admin: { name: "Nobody Admin", email: `not-created-${user.role}@example.com`, password: "Passw0rd-1" } }));
          assert.equal(created?.status, 403, `create as ${user.role}`);
          assert.equal((await refusal(organizationsService.updateOrganization(actor, w.organization.id, { name: "Renamed By A Non-Platform Actor" })))?.status, 403, `rename as ${user.role}`);
          assert.equal((await refusal(organizationsService.deactivateOrganization(actor, w.organization.id)))?.status, 403, `deactivate as ${user.role}`);
        });
      }
      assert.equal((await h.ctx.prisma.organization.findUnique({ where: { id: w.organization.id } })).name, "Default Organization");
      assert.equal(await h.ctx.prisma.organization.count({ where: { name: "Not Created" } }), 0);
      assert.equal((await h.ctx.prisma.organization.findUnique({ where: { id: w.organization.id } })).isActive, true);
    });
  });

  // ---- KNOWN DESIGN ---------------------------------------------------------------------------------------------------------------
  // What is still gated by the ROUTER alone (no role check inside the service): the READS of Organizations (they take no actor at all) and the list of a unit's managers
  // (it scopes by Organization and by subtree, and leaves "ADMIN or MANAGER only" to its route). Nothing of it is reachable over HTTP by a role that may not - the matrix
  // proves every route x role - so it is pinned here, not changed: a future change (defense in depth) must be a visible decision.
  describe("KNOWN DESIGN: what is still gated by the router alone (Low)", () => {
    test("organizations: listOrganizations / getOrganization take no actor; over HTTP every role but SUPER_ADMIN gets 403", async () => {
      assert.equal(organizationsService.listOrganizations.length, 1, "the signature has no actor");
      assert.equal(organizationsService.getOrganization.length, 1, "the signature has no actor");
      for (const user of [w.employee, w.manager, w.admin]) {
        assert.equal((await h.req(user, "get", "/api/organizations")).status, 403, user.role);
        assert.equal((await h.req(user, "get", `/api/organizations/${w.organization.id}`)).status, 403, user.role);
      }
      assert.equal((await h.req(w.superAdmin, "get", `/api/organizations/${w.organization.id}`)).status, 200);
    });

    test("org-units: listUnitManagers does not look at the role (an EMPLOYEE actor reads the managers of their OWN unit through the service); over HTTP the router refuses it", async () => {
      const actor = await actorOf(w.employee);
      const list = await unitsService.listUnitManagers(actor, w.units.sales.id, { page: 1, limit: 20 });
      assert.deepEqual(list.data.map((m) => m.id), [w.manager.id], "still confined to the caller's own unit");
      assert.equal((await refusal(unitsService.listUnitManagers(actor, w.units.ops.id, { page: 1, limit: 20 })))?.status, 403, "and never another unit");
      assert.equal((await h.req(w.employee, "get", `/api/org-units/${w.units.sales.id}/managers`)).status, 403);
    });
  });
});
