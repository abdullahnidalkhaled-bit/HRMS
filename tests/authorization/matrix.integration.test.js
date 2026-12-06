const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

// ONE table for the whole API: every route x every kind of caller (anonymous, EMPLOYEE, MANAGER, ADMIN) with
// the status it must answer. Each case starts from a fresh database and calls the real route over HTTP.
// A refused request (401/403/...) must also leave the database exactly as it was.
//
//   path / body   functions of (world, actor): `world` is the organisation of tests/support/world.js
//   prepare       extra data the case needs
//   expect        status per caller;  verify  what a permitted call must have done
const ok = (status) => ({ anonymous: 401, employee: status, manager: status, admin: status });
const adminOnly = (status) => ({ anonymous: 401, employee: 403, manager: 403, admin: status });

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
  { route: "GET /api/users", method: "get", path: () => "/api/users", expect: { anonymous: 401, employee: 403, manager: 200, admin: 200 } },
  { route: "GET /api/users/:id (a colleague)", method: "get", path: (w) => `/api/users/${w.peer.id}`, expect: { anonymous: 401, employee: 403, manager: 200, admin: 200 } },
  { route: "GET /api/users/:id (themselves)", method: "get", path: (w, actor) => `/api/users/${(actor ?? w.employee).id}`, expect: ok(200) },
  { route: "GET /api/users/:id (outside the manager's unit)", method: "get", path: (w) => `/api/users/${w.outsider.id}`, expect: { anonymous: 401, employee: 403, manager: 403, admin: 200 } },
  {
    route: "PATCH /api/users/:id (a colleague)",
    method: "patch",
    path: (w) => `/api/users/${w.peer.id}`,
    body: () => ({ name: "Renamed By Test" }),
    expect: adminOnly(200),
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
    expect: adminOnly(200),
    verify: async (w) => assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.peer.id } })).isActive, false),
  },

  // ---- organizational units -------------------------------------------------------------------------------
  {
    route: "POST /api/org-units",
    method: "post",
    path: () => "/api/org-units",
    body: () => ({ name: "Brand New Unit" }),
    expect: adminOnly(201),
    verify: async () => assert.ok(await h.ctx.prisma.orgUnit.findFirst({ where: { name: "Brand New Unit" } })),
  },
  { route: "GET /api/org-units/tree", method: "get", path: () => "/api/org-units/tree", expect: ok(200) },
  { route: "GET /api/org-units/:id (own unit)", method: "get", path: (w) => `/api/org-units/${w.units.sales.id}`, expect: ok(200) },
  { route: "GET /api/org-units/:id (another unit)", method: "get", path: (w) => `/api/org-units/${w.units.ops.id}`, expect: { anonymous: 401, employee: 403, manager: 403, admin: 200 } },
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
    verify: async (w) => assert.equal(await h.ctx.prisma.orgUnit.findUnique({ where: { id: w.units.empty.id } }), null),
  },

  // ---- attendance -----------------------------------------------------------------------------------------
  {
    route: "POST /api/attendance/check-in",
    method: "post",
    path: () => "/api/attendance/check-in",
    expect: ok(201),
    verify: async (w, res, actor) => assert.equal((await h.rows(actor.id)).length, 1),
  },
  {
    route: "POST /api/attendance/check-out (with an open session)",
    method: "post",
    path: () => "/api/attendance/check-out",
    prepare: (w, actor) => (actor ? h.seedSession(actor, { checkedInHoursAgo: 1 }) : null),
    expect: ok(200),
    verify: async (w, res, actor) => assert.ok((await h.rows(actor.id))[0].checkOutAt),
  },
  { route: "GET /api/attendance/me", method: "get", path: () => "/api/attendance/me", expect: ok(200) },
  { route: "GET /api/attendance (team records)", method: "get", path: () => "/api/attendance", expect: { anonymous: 401, employee: 403, manager: 200, admin: 200 } },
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
];

describe("authorization matrix: every route x anonymous / EMPLOYEE / MANAGER / ADMIN", () => {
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
          const before = await h.snapshot();

          const res = await h.req(actor, row.method, row.path(world, actor), row.body?.(world, actor));

          assert.equal(res.status, expected, JSON.stringify(res.body));
          if (expected >= 400) {
            assert.equal(await h.snapshot(), before, "a refused request must not change anything");
          } else if (row.verify) {
            await row.verify(world, res, actor);
          }
        });
      }
    });
  }

  describe("public endpoints", () => {
    test("GET /health needs no token", async () => {
      const res = await h.req(null, "get", "/health");
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { status: "ok" });
    });

    test("POST /api/auth/login needs no token (an empty body is a validation error, not a 401)", async () => {
      assert.equal((await h.req(null, "post", "/api/auth/login", {})).status, 400);
    });

    test("unknown routes answer 404 in the API's error format", async () => {
      const res = await h.req(null, "get", "/api/does-not-exist");
      assert.equal(res.status, 404);
      assert.equal(res.body.error.code, "NOT_FOUND");
    });
  });

  describe("what each role is allowed to SEE", () => {
    test("a MANAGER lists only their own unit tree, an ADMIN lists everybody", async () => {
      const w = await seedWorld();
      const emails = (res) => res.body.data.map((u) => u.email).sort();

      const asManager = await h.req(w.manager, "get", "/api/users?limit=100");
      assert.deepEqual(emails(asManager), [w.manager.email, w.employee.email, w.peer.email].sort());

      const asAdmin = await h.req(w.admin, "get", "/api/users?limit=100");
      assert.equal(asAdmin.body.meta.total, 6);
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
