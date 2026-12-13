const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

// ONE table for the whole API: every route x every kind of caller (anonymous, EMPLOYEE, MANAGER, ADMIN, SUPER_ADMIN) with
// the status it must answer. Phase 10: the SUPER_ADMIN is a PLATFORM identity - it has no access to the operational data of any Organization (units, employees,
// managers, assignments, transfers, attendance): 403 on every operational route, and 404 for an operational ACCOUNT, which does not exist for the platform. Each case starts from a fresh database and calls the real route over HTTP.
// A refused request (401/403/...) must also leave the database exactly as it was - except that a refused PRIVILEGED operation is written to
// the audit trail (Phase 2): the rows that record a refusal (*_DENIED) are the one thing a refusal may add, and at most one per request.
//
//   path / body   functions of (world, actor): `world` is the organisation of tests/support/world.js
//   prepare       extra data the case needs
//   expect        status per caller;  verify  what a permitted call must have done
const ok = (status) => ({ anonymous: 401, employee: status, manager: status, admin: status, superAdmin: status });
// an operational resource of an Organization: only its ADMIN (the platform identity is refused by the route: 403)
const adminOnly = (status) => ({ anonymous: 401, employee: 403, manager: 403, admin: status, superAdmin: 403 });
// the account of a MANAGER or EMPLOYEE: the platform identity manages ADMIN accounts only, so an operational account does not exist for it (404, as for an unknown id)
const adminOnlyAccount = (status) => ({ anonymous: 401, employee: 403, manager: 403, admin: status, superAdmin: 404 });
// Phase 2: attendance is recorded by the people who work in a unit; an ADMIN and a SUPER_ADMIN do not check in or out
const membersOnly = (status) => ({ anonymous: 401, employee: status, manager: status, admin: 403, superAdmin: 403 });

const hours = (session, n) => new Date(session.checkInAt.getTime() + n * h.HOUR).toISOString();

const MATRIX = [
  // ---- authentication -------------------------------------------------------------------------------------
  { route: "GET /api/auth/me", method: "get", path: () => "/api/auth/me", expect: ok(200) },

  // ---- users ----------------------------------------------------------------------------------------------
  {
    route: "POST /api/users",
    method: "post",
    path: () => "/api/users",
    body: (w) => ({ name: "New Hire", email: "new.hire@hr.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id }),
    expect: adminOnly(201),
    verify: async (w) => {
      const created = await h.ctx.prisma.user.findUnique({ where: { email: "new.hire@hr.test" } });
      assert.equal(created.role, "EMPLOYEE");
      assert.equal(created.orgUnitId, w.units.sales.id);
    },
  },
  { route: "GET /api/users", method: "get", path: () => "/api/users", expect: { anonymous: 401, employee: 403, manager: 200, admin: 200, superAdmin: 200 } }, // a SUPER_ADMIN's list holds ADMIN accounts only (tested below)
  { route: "GET /api/users/:id (a colleague)", method: "get", path: (w) => `/api/users/${w.peer.id}`, expect: { anonymous: 401, employee: 403, manager: 200, admin: 200, superAdmin: 404 } },
  { route: "GET /api/users/:id (themselves)", method: "get", path: (w, actor) => `/api/users/${(actor ?? w.employee).id}`, expect: ok(200) },
  { route: "GET /api/users/:id (outside the manager's unit)", method: "get", path: (w) => `/api/users/${w.outsider.id}`, expect: { anonymous: 401, employee: 403, manager: 403, admin: 200, superAdmin: 404 } },
  {
    route: "PATCH /api/users/:id (a colleague)",
    method: "patch",
    path: (w) => `/api/users/${w.peer.id}`,
    body: () => ({ name: "Renamed By Test" }),
    expect: adminOnlyAccount(200),
    verify: async (w) => assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.peer.id } })).name, "Renamed By Test"),
  },
  {
    route: "PATCH /api/users/:id (themselves, name only)",
    method: "patch",
    path: (w, actor) => `/api/users/${(actor ?? w.employee).id}`,
    body: () => ({ name: "My New Name" }),
    expect: ok(200),
  },
  {
    route: "DELETE /api/users/:id (deactivate)",
    method: "delete",
    path: (w) => `/api/users/${w.peer.id}`,
    expect: adminOnlyAccount(200),
    verify: async (w) => assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.peer.id } })).isActive, false),
  },

  // ---- organizational units -------------------------------------------------------------------------------
  {
    route: "POST /api/org-units",
    method: "post",
    path: () => "/api/org-units",
    // the Organization of a unit is the caller's own: there is no field to name another one (and the platform identity has none)
    body: () => ({ name: "Brand New Unit" }),
    expect: adminOnly(201),
    verify: async () => assert.ok(await h.ctx.prisma.orgUnit.findFirst({ where: { name: "Brand New Unit" } })),
  },
  { route: "GET /api/org-units/tree", method: "get", path: () => "/api/org-units/tree", expect: { anonymous: 401, employee: 200, manager: 200, admin: 200, superAdmin: 403 } },
  { route: "GET /api/org-units/:id (own unit)", method: "get", path: (w) => `/api/org-units/${w.units.sales.id}`, expect: { anonymous: 401, employee: 200, manager: 200, admin: 200, superAdmin: 403 } },
  { route: "GET /api/org-units/:id (another unit)", method: "get", path: (w) => `/api/org-units/${w.units.ops.id}`, expect: { anonymous: 401, employee: 403, manager: 403, admin: 200, superAdmin: 403 } },
  {
    route: "PATCH /api/org-units/:id",
    method: "patch",
    path: (w) => `/api/org-units/${w.units.empty.id}`,
    body: () => ({ name: "Renamed Unit" }),
    expect: adminOnly(200),
    verify: async (w) => assert.equal((await h.ctx.prisma.orgUnit.findUnique({ where: { id: w.units.empty.id } })).name, "Renamed Unit"),
  },
  {
    route: "DELETE /api/org-units/:id (empty unit)",
    method: "delete",
    path: (w) => `/api/org-units/${w.units.empty.id}`,
    expect: adminOnly(204),
    // a unit is never physically deleted: the row stays, inactive
    verify: async (w) => {
      const unit = await h.ctx.prisma.orgUnit.findUnique({ where: { id: w.units.empty.id } });
      assert.ok(unit, "the row was NOT deleted");
      assert.equal(unit.isActive, false, "it was deactivated");
    },
  },

  // ---- managers: assignment and its history (Phase 3) ------------------------------------------------------
  {
    route: "GET /api/org-units/:id/managers (the caller's own unit)",
    method: "get",
    path: (w) => `/api/org-units/${w.units.sales.id}/managers`,
    // an EMPLOYEE has no business with the list of managers (the route refuses them), a MANAGER reads their unit's
    expect: { anonymous: 401, employee: 403, manager: 200, admin: 200, superAdmin: 403 },
  },
  {
    route: "GET /api/org-units/:id/managers (a unit outside the manager's subtree)",
    method: "get",
    path: (w) => `/api/org-units/${w.units.ops.id}/managers`,
    expect: { anonymous: 401, employee: 403, manager: 403, admin: 200, superAdmin: 403 },
  },
  {
    route: "PUT /api/managers/:id/assignment",
    method: "put",
    path: (w) => `/api/managers/${w.outsiderManager.id}/assignment`,
    body: (w) => ({ orgUnitId: w.units.empty.id, reason: "Matrix test assignment" }),
    expect: adminOnly(200),
    verify: async (w, res, actor) => {
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.outsiderManager.id } })).orgUnitId, w.units.empty.id);
      const [last] = await h.ctx.prisma.managerAssignmentHistory.findMany({ where: { managerId: w.outsiderManager.id }, orderBy: { effectiveAt: "desc" }, take: 1 });
      assert.deepEqual([last.previousUnitId, last.newUnitId, last.actorId, last.reason], [w.units.ops.id, w.units.empty.id, actor.id, "Matrix test assignment"]);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "MANAGER_REASSIGNED", entityId: last.id } }), 1, "and exactly one audit entry that points at the history row");
    },
  },
  {
    route: "PUT /api/managers/:id/assignment (a manager assigning themselves)",
    method: "put",
    path: (w, actor) => `/api/managers/${(actor ?? w.manager).id}/assignment`,
    body: (w) => ({ orgUnitId: w.units.empty.id }),
    // a MANAGER, an EMPLOYEE and the platform identity never get past the route (403); the ADMIN who names themselves is let in and refused by the policy: nobody assigns themselves (400)
    expect: { anonymous: 401, employee: 403, manager: 403, admin: 400, superAdmin: 403 },
  },
  {
    route: "GET /api/managers/:id/assignments",
    method: "get",
    path: (w) => `/api/managers/${w.manager.id}/assignments`,
    expect: adminOnly(200),
  },

  // ---- employees: transfer and its history (Phase 4) -------------------------------------------------------
  {
    route: "POST /api/users/:id/transfer",
    method: "post",
    path: (w) => `/api/users/${w.peer.id}/transfer`,
    body: (w) => ({ orgUnitId: w.units.empty.id, reason: "Matrix test transfer" }),
    expect: adminOnly(200), // a MANAGER or an EMPLOYEE never initiates a transfer, not even of someone in their own unit
    verify: async (w, res, actor) => {
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.peer.id } })).orgUnitId, w.units.empty.id);
      const [last] = await h.ctx.prisma.employeeUnitHistory.findMany({ where: { userId: w.peer.id }, orderBy: { effectiveAt: "desc" }, take: 1 });
      assert.deepEqual([last.fromUnitId, last.toUnitId, last.actorId, last.reason], [w.units.sales.id, w.units.empty.id, actor.id, "Matrix test transfer"]);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "EMPLOYEE_TRANSFERRED", subjectUserId: w.peer.id } }), 1, "and exactly one audit entry");
    },
  },
  {
    route: "GET /api/users/:id/transfers (a colleague's)",
    method: "get",
    path: (w) => `/api/users/${w.peer.id}/transfers`,
    expect: adminOnly(200),
  },
  {
    route: "GET /api/users/:id/transfers (their own)",
    method: "get",
    path: (w, actor) => `/api/users/${(actor ?? w.employee).id}/transfers`,
    // an EMPLOYEE reads their own; a MANAGER has no access to any transfer history, their own included (no policy grants it); neither has the platform identity
    expect: { anonymous: 401, employee: 200, manager: 403, admin: 200, superAdmin: 403 },
  },

  // ---- attendance -----------------------------------------------------------------------------------------
  {
    route: "POST /api/attendance/check-in",
    method: "post",
    path: () => "/api/attendance/check-in",
    expect: membersOnly(201),
    verify: async (w, res, actor) => assert.equal((await h.rows(actor.id)).length, 1),
  },
  {
    route: "POST /api/attendance/check-out (with an open session)",
    method: "post",
    path: () => "/api/attendance/check-out",
    // an ADMIN's open session is the shape the refusal must hold against; a SUPER_ADMIN has no Organization, so no session can exist for them at all (the database says so)
    prepare: (w, actor) => (actor && actor.role !== "SUPER_ADMIN" ? h.seedSession(actor, { checkedInHoursAgo: 1 }) : null),
    expect: membersOnly(200),
    verify: async (w, res, actor) => assert.ok((await h.rows(actor.id))[0].checkOutAt),
  },
  // Phase 10: "my attendance" exists for the people who record it - an ADMIN and a SUPER_ADMIN have none (403, not an empty list)
  { route: "GET /api/attendance/me", method: "get", path: () => "/api/attendance/me", expect: membersOnly(200) },
  { route: "GET /api/attendance (team records)", method: "get", path: () => "/api/attendance", expect: { anonymous: 401, employee: 403, manager: 200, admin: 200, superAdmin: 403 } },
  {
    route: "PATCH /api/attendance/:id (admin correction)",
    method: "patch",
    path: (w) => `/api/attendance/${w.session.id}`,
    prepare: async (w) => {
      w.session = await h.seedSession(w.peer, { checkedInHoursAgo: 3 });
    },
    body: (w) => ({ checkOutAt: hours(w.session, 1), reason: "Matrix test correction" }),
    expect: adminOnly(200),
    verify: async (w) => {
      assert.equal((await h.ctx.prisma.auditLog.count({ where: { entityId: w.session.id } })), 1, "an audit entry exists");
      assert.ok((await h.ctx.prisma.attendance.findUnique({ where: { id: w.session.id } })).correctedAt);
    },
  },
];

const CALLERS = [
  ["anonymous", null],
  ["EMPLOYEE", "employee"],
  ["MANAGER", "manager"],
  ["ADMIN", "admin"],
  ["SUPER_ADMIN", "superAdmin"],
];

describe("authorization matrix: every route x anonymous / EMPLOYEE / MANAGER / ADMIN / SUPER_ADMIN", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);

  for (const row of MATRIX) {
    describe(row.route, () => {
      for (const [label, key] of CALLERS) {
        const expected = row.expect[key ?? "anonymous"];
        test(`${label} -> ${expected}`, async () => {
          const world = await seedWorld();
          const actor = key ? world[key] : null;
          if (row.prepare) await row.prepare(world, actor);
          const before = await h.snapshot({ ignoreDenials: true });
          const denialsBefore = await h.ctx.prisma.auditLog.count({ where: { action: { endsWith: "_DENIED" } } });

          const res = await h.req(actor, row.method, row.path(world, actor), row.body?.(world, actor));

          assert.equal(res.status, expected, JSON.stringify(res.body));
          if (expected >= 400) {
            assert.equal(await h.snapshot({ ignoreDenials: true }), before, "a refused request must not change anything");
            const denials = (await h.ctx.prisma.auditLog.count({ where: { action: { endsWith: "_DENIED" } } })) - denialsBefore;
            assert.ok(denials <= 1, `a refusal is recorded at most once (${denials} rows)`);
          } else if (row.verify) {
            await row.verify(world, res, actor);
          }
        });
      }
    });
  }

  describe("public endpoints", () => {
    test("POST /api/auth/login needs no token (an empty body is a validation error, not a 401)", async () => {
      assert.equal((await h.req(null, "post", "/api/auth/login", {})).status, 400);
    });

    test("unknown routes answer 404 in the API's error format", async () => {
      const res = await h.req(null, "get", "/api/does-not-exist");
      assert.equal(res.status, 404);
      assert.equal(res.body.error.code, "NOT_FOUND");
    });
  });

  describe("Phase 2: a SUPER_ADMIN is system-level, and administrators do not check in", () => {
    test("GET /api/auth/me tells a SUPER_ADMIN apart: no unit, no Organization (null), no modules - and never an Organization id", async () => {
      const w = await seedWorld();
      const res = await h.req(w.superAdmin, "get", "/api/auth/me");
      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys(res.body.user).sort(), ["id", "isActive", "modules", "mustChangePassword", "orgUnitId", "organization", "role"], "the shape: the old fields plus organization and modules");
      assert.equal(res.body.user.role, "SUPER_ADMIN");
      assert.equal(res.body.user.orgUnitId, null);
      assert.equal(res.body.user.organization, null);
      assert.deepEqual(res.body.user.modules, []);
      assert.ok(!("organizationId" in res.body.user));
    });

    test("an ADMIN and a SUPER_ADMIN who send the check-in anyway are refused (403) and nothing is recorded", async () => {
      const w = await seedWorld();
      for (const actor of [w.admin, w.superAdmin]) {
        const res = await h.req(actor, "post", "/api/attendance/check-in");
        assert.equal(res.status, 403);
        assert.equal(res.body.error.code, "FORBIDDEN");
        assert.equal((await h.rows(actor.id)).length, 0);
      }
    });
  });

  describe("what each role is allowed to SEE", () => {
    test("a MANAGER lists their own unit tree and the other MANAGERS of the Organization (account information only), an ADMIN lists everybody", async () => {
      const w = await seedWorld();
      const emails = (res) => res.body.data.map((u) => u.email).sort();

      const asManager = await h.req(w.manager, "get", "/api/users?limit=100");
      assert.deepEqual(emails(asManager), [w.manager.email, w.employee.email, w.peer.email, w.outsiderManager.email].sort(), "the subtree, and the other manager - never the employee of another unit");
      const other = asManager.body.data.find((u) => u.id === w.outsiderManager.id);
      assert.deepEqual(Object.keys(other).sort(), ["email", "id", "isActive", "name", "role"], "of a manager outside their unit a manager sees the account information, never the unit");

      const asAdmin = await h.req(w.admin, "get", "/api/users?limit=100");
      assert.equal(asAdmin.body.meta.total, 6);
    });

    test("a SUPER_ADMIN's user list holds ADMIN accounts only - never a MANAGER or an EMPLOYEE, whatever it asks for", async () => {
      const w = await seedWorld();
      const asPlatform = await h.req(w.superAdmin, "get", "/api/users?limit=100");
      assert.equal(asPlatform.status, 200);
      assert.deepEqual(asPlatform.body.data.map((u) => u.role), ["ADMIN"]);
      for (const query of ["role=EMPLOYEE", "role=MANAGER", `orgUnitId=${w.units.sales.id}`, "search=Employee"]) {
        const res = await h.req(w.superAdmin, "get", `/api/users?limit=100&${query}`);
        assert.equal(res.status, 200, query);
        assert.ok(res.body.data.every((u) => u.role === "ADMIN"), `${query}: only ADMIN accounts`);
        assert.equal(res.body.data.some((u) => [w.employee.id, w.peer.id, w.manager.id, w.outsider.id].includes(u.id)), false, query);
      }
    });

    test("the org tree shows an EMPLOYEE only their unit, a MANAGER their unit tree, an ADMIN everything", async () => {
      const w = await seedWorld();
      const names = (nodes) => nodes.map((n) => [n.name, names(n.children)]);

      const employee = await h.req(w.employee, "get", "/api/org-units/tree");
      assert.deepEqual(names(employee.body), [["Sales", []]]);

      const manager = await h.req(w.manager, "get", "/api/org-units/tree");
      assert.deepEqual(names(manager.body), [["Sales", []]]);

      const admin = await h.req(w.admin, "get", "/api/org-units/tree");
      assert.deepEqual(names(admin.body), [["Empty", []], ["HQ", [["Sales", []]]], ["Ops", []]]);
    });
  });
});
