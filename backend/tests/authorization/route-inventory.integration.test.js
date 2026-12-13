// THE ROUTE INVENTORY (Phase 10). matrix.integration.test.js lists the routes it knows and proves each against the roles. This file does the opposite: it ASKS THE APP which routes it has
// (it walks the router stack of the real Express app, resolving the mount paths of src/app.js), and proves the properties that must hold for EVERY route - so that a route that is
// ADDED later, and that nobody remembered to put in a list, fails here instead of going unnoticed:
//
//   (a) every route but the three public ones of authentication runs `authenticate` before anything else (structurally, and by asking: no token / a garbage token -> 401);
//   (b) the PLATFORM identity (SUPER_ADMIN) is refused by every OPERATIONAL route - units, managers, attendance, transfers, the accounts of an organization (403 or 404, never 2xx, never 500);
//   (c) the PLATFORM routes (organizations, subscription plans, modules, exceptions) are refused to every organization role (403);
//   (d) every attendance route is refused (403 MODULE_NOT_AVAILABLE) once the module is unavailable - AFTER the role is decided (a role that may not call it gets the role's 403, not the module's);
//   (e) while an organization is being SET UP, every route that is not on the short allow-list answers 403 ORGANIZATION_SETUP_REQUIRED to its ADMIN - the gate sits in `authenticate`, before
//       any route, so a new route cannot forget it, and this test drives it from the inventory to prove that.
// The failure message of each test prints the whole inventory. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

// The only routes that may be called without a token: logging in and the two steps of a forgotten password.
const PUBLIC_ROUTES = ["POST /api/auth/forgot-password", "POST /api/auth/login", "POST /api/auth/reset-password"];
// What a user of an organization that has not completed its setup may still do (middlewares/authenticate.js). PATCH /api/users/:id only for their OWN id.
const SETUP_ALLOW_LIST = ["GET /api/auth/me", "POST /api/auth/logout", "GET /api/org-units/tree", "POST /api/org-units", "PATCH /api/users/:id"];
// Every attendance route and the role that may call it: the module gate is judged for THAT role, after the role itself was accepted.
const ATTENDANCE_CALLERS = {
  "POST /api/attendance/check-in": "employee",
  "POST /api/attendance/check-out": "employee",
  "GET /api/attendance/me": "employee",
  "GET /api/attendance": "admin",
  "PATCH /api/attendance/:id": "admin",
};
const SOME_UUID = "00000000-0000-4000-8000-000000000001";

describe("the route inventory: properties of EVERY route of the app", () => {
  let routes; // [{ method, pattern, authenticated, key }]
  let w;
  let session;

  before(async () => {
    await h.start();
    routes = inventory(h.ctx.app, require(path.join(h.ROOT, "src", "middlewares", "authenticate.js")));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: false });
    session = await h.seedSession(w.peer, { checkedInHoursAgo: 3 });
  });

  // ---- the inventory --------------------------------------------------------------------------------------------------------------------------------
  // Walks app.router: every mount (router layer with its path), every route of it, and whether `authenticate` ran before it - as a router-level `use` placed before the route, or as the
  // first handler of the route itself.
  function inventory(app, authenticate) {
    const found = [];
    for (const mount of app.router.stack.filter((layer) => layer.handle && Array.isArray(layer.handle.stack))) {
      let authenticatedByUse = false;
      for (const layer of mount.handle.stack) {
        if (!layer.route) {
          if (layer.handle === authenticate) authenticatedByUse = true;
          continue;
        }
        const first = layer.route.stack[0]?.handle === authenticate;
        for (const method of Object.keys(layer.route.methods)) {
          const pattern = mount.rawPath + (layer.route.path === "/" ? "" : layer.route.path);
          found.push({ method: method.toUpperCase(), pattern, authenticated: authenticatedByUse || first, key: `${method.toUpperCase()} ${pattern}` });
        }
      }
    }
    return found.sort((a, b) => a.pattern.localeCompare(b.pattern) || a.method.localeCompare(b.method));
  }
  const table = (rows = routes) => rows.map((r) => `  ${r.authenticated ? "authenticate" : "PUBLIC      "}  ${r.method.padEnd(6)} ${r.pattern}`).join("\n");
  const describeInventory = (extra = "") => `${extra}\nTHE INVENTORY (${routes.length} routes):\n${table()}`;

  // ---- one concrete request per route -------------------------------------------------------------------------------------------------------------
  const idsFor = (pattern) => {
    if (pattern.startsWith("/api/org-units")) return w.units.sales.id;
    if (pattern.startsWith("/api/managers")) return w.manager.id;
    if (pattern.startsWith("/api/users")) return w.employee.id;
    if (pattern.startsWith("/api/attendance")) return session.id;
    if (pattern.startsWith("/api/organizations")) return w.organization.id;
    return SOME_UUID;
  };
  const BODIES = {
    "POST /api/org-units": () => ({ name: "Platform unit", parentId: w.units.hq.id }),
    "PATCH /api/org-units/:id": () => ({ name: "Renamed unit" }),
    "PUT /api/managers/:id/assignment": () => ({ orgUnitId: w.units.ops.id, reason: "Moved by the platform" }),
    "POST /api/users/:id/transfer": () => ({ orgUnitId: w.units.ops.id, reason: "Transferred by the platform" }),
    "PATCH /api/attendance/:id": () => ({ checkOutAt: new Date().toISOString(), reason: "Corrected by the platform" }),
    "PATCH /api/users/:id": () => ({ name: "Renamed person" }),
    "POST /api/users": () => ({ name: "Some Person", email: "some.person@example.com", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id }),
    "POST /api/organizations": () => ({ name: "Another Company", admin: { name: "Some Admin", email: "some.admin@example.com", password: "Passw0rd-1" } }),
    "PATCH /api/organizations/:id": () => ({ name: "Renamed company" }),
    "POST /api/subscription-plans": () => ({ code: "SNEAKY_PLAN", name: "Sneaky plan", moduleCodes: [] }),
    "PUT /api/organizations/:id/subscription": () => ({ planId: null }),
    "PUT /api/organizations/:id/modules/:code": () => ({ isEnabled: false }),
    "POST /api/organizations/:id/modules/:code/exception": () => ({ reason: "A sneaky exception" }),
    "DELETE /api/organizations/:id/modules/:code/exception": () => ({ reason: "A sneaky revocation" }),
  };
  const concrete = (route, { id } = {}) => ({
    method: route.method.toLowerCase(),
    url: route.pattern.replace(":id", id ?? idsFor(route.pattern)).replace(":code", "ATTENDANCE"),
    body: BODIES[route.key]?.(),
  });
  const send = (user, route, options) => {
    const { method, url, body } = concrete(route, options);
    return h.req(user, method, url, body);
  };
  const who = (route, res) => `${route.method} ${route.pattern} -> ${res.status} ${res.body?.error?.code ?? ""}`;

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  describe("the inventory itself", () => {
    test("it finds the routes of every module that src/app.js mounts", () => {
      for (const prefix of ["/api/auth", "/api/users", "/api/organizations", "/api/subscription-plans", "/api/managers", "/api/org-units", "/api/attendance"]) {
        assert.ok(routes.some((r) => r.pattern.startsWith(prefix)), describeInventory(`no route under ${prefix}`));
      }
      assert.ok(routes.length >= 35, describeInventory(`only ${routes.length} routes were found: the walk of the router stack is broken`));
    });

    test("the walker is not blind: a route added WITHOUT authenticate - or BEFORE a router-level authenticate - shows up as public; guarded ones do not", () => {
      const express = require("express");
      const authenticate = require(path.join(h.ROOT, "src", "middlewares", "authenticate.js"));
      const handler = (req, res) => res.end();
      const open = express.Router();
      open.get("/open", handler);
      const guarded = express.Router();
      guarded.use(authenticate);
      guarded.get("/guarded", handler);
      const routeLevel = express.Router();
      routeLevel.get("/route-level", authenticate, handler);
      const late = express.Router();
      late.get("/early", handler); // defined BEFORE the authenticate below: the request reaches it unauthenticated
      late.use(authenticate);
      late.get("/late", handler);
      const fake = express();
      fake.use("/api/a", open);
      fake.use("/api/b", guarded);
      fake.use("/api/c", routeLevel);
      fake.use("/api/d", late);

      const found = inventory(fake, authenticate);
      assert.equal(found.length, 5);
      assert.deepEqual(found.filter((r) => !r.authenticated).map((r) => r.key).sort(), ["GET /api/a/open", "GET /api/d/early"]);
    });

    test("the routes that do not authenticate are EXACTLY the three public ones of authentication", () => {
      const unauthenticated = routes.filter((r) => !r.authenticated).map((r) => r.key);
      assert.deepEqual(unauthenticated, PUBLIC_ROUTES, describeInventory("a route without `authenticate` is public: it must be one of these three"));
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  describe("(a) every protected route authenticates first", () => {
    test("without a token: 401 UNAUTHENTICATED - before validation, before the role, before anything is looked up", async () => {
      const bad = [];
      for (const route of routes.filter((r) => r.authenticated)) {
        const res = await send(null, route);
        if (res.status !== 401 || res.body?.error?.code !== "UNAUTHENTICATED") bad.push(who(route, res));
      }
      assert.deepEqual(bad, [], describeInventory("these routes answered something else than 401 to an anonymous caller"));
    });

    test("with a token that is not one (garbage, wrong scheme, a token signed by somebody else): 401 as well", async () => {
      const bad = [];
      const foreign = h.ctx.createToken({ id: w.admin.id, tokenVersion: 0 }).split(".").slice(0, 2).join(".") + ".AAAA"; // a real header and payload with a forged signature
      for (const route of routes.filter((r) => r.authenticated)) {
        for (const token of ["not-a-jwt", "a.b.c", foreign]) {
          const { method, url, body } = concrete(route);
          const res = await h.call(token, method, url, body);
          if (res.status !== 401) bad.push(`${route.key} with ${token.slice(0, 12)}... -> ${res.status}`);
        }
      }
      assert.deepEqual(bad, [], describeInventory("these routes accepted a token they should not"));
    });

    test("a correctly signed token of a user who does not exist (never did, or was removed by an operator) is refused 401 on every protected route", async () => {
      const ghost = { token: h.ctx.createToken({ id: SOME_UUID, tokenVersion: 0 }) };
      const bad = [];
      for (const route of routes.filter((r) => r.authenticated)) {
        const res = await send(ghost, route);
        if (res.status !== 401) bad.push(who(route, res));
      }
      assert.deepEqual(bad, [], describeInventory("these routes answered a deleted user"));
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  describe("(b) the platform identity is refused by every operational route", () => {
    const isOperational = (r) => /^\/api\/(org-units|managers|attendance)(\/|$)/.test(r.pattern) || /^\/api\/users\/:id\/transfers?$/.test(r.pattern);

    test("units, managers, attendance and transfers: 403 or 404 for a SUPER_ADMIN with valid ids - never 2xx, never 500 - and nothing changes", async () => {
      const operational = routes.filter(isOperational);
      assert.ok(operational.length >= 15, describeInventory(`only ${operational.length} operational routes were found`));
      const before = await h.snapshot({ ignoreDenials: true });
      const bad = [];
      for (const route of operational) {
        const res = await send(w.superAdmin, route);
        if (![403, 404].includes(res.status)) bad.push(who(route, res));
      }
      assert.deepEqual(bad, [], describeInventory("a SUPER_ADMIN got through (or broke) these operational routes"));
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "a refused request changes nothing");
    });

    test("the accounts of an organization: a SUPER_ADMIN cannot read, change, deactivate or create a MANAGER / EMPLOYEE (404 / 404 / 404 / 403)", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      for (const target of [w.employee, w.manager, w.peer]) {
        assert.equal((await h.req(w.superAdmin, "get", `/api/users/${target.id}`)).status, 404, `GET ${target.role}`);
        assert.equal((await h.req(w.superAdmin, "patch", `/api/users/${target.id}`, { name: "Renamed" })).status, 404, `PATCH ${target.role}`);
        assert.equal((await h.req(w.superAdmin, "patch", `/api/users/${target.id}`, { isActive: false })).status, 404, `PATCH isActive ${target.role}`);
        assert.equal((await h.req(w.superAdmin, "delete", `/api/users/${target.id}`)).status, 404, `DELETE ${target.role}`);
      }
      for (const role of ["EMPLOYEE", "MANAGER"]) {
        const res = await h.req(w.superAdmin, "post", "/api/users", { name: "Some Person", email: `${role.toLowerCase()}.sa@example.com`, password: "Passw0rd-1", role, orgUnitId: w.units.sales.id });
        assert.equal(res.status, 403, `POST ${role}: ${JSON.stringify(res.body)}`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing changed");
    });

    test("the one thing it may do with /api/users is the platform's own: list ADMIN accounts - and the list holds no operational account", async () => {
      const res = await h.req(w.superAdmin, "get", "/api/users?limit=100");
      assert.equal(res.status, 200);
      assert.ok(res.body.data.length >= 1);
      assert.deepEqual([...new Set(res.body.data.map((u) => u.role))], ["ADMIN"], "only ADMIN accounts: no employee list for the platform");
      const filtered = await h.req(w.superAdmin, "get", "/api/users?role=EMPLOYEE&limit=100");
      assert.deepEqual(filtered.body.data.filter((u) => u.role !== "ADMIN"), [], "asking for EMPLOYEEs does not widen it");
      assert.equal((await h.req(w.superAdmin, "get", `/api/users?organizationId=${w.organization.id}&orgUnitId=${w.units.sales.id}`)).body.data.filter((u) => u.role !== "ADMIN").length, 0);
    });

    test("an empty filter is never 'everything': a SUPER_ADMIN naming no organization, or one, still gets no unit, no tree, no attendance", async () => {
      for (const url of ["/api/org-units/tree", `/api/org-units/tree?organizationId=${w.organization.id}`, "/api/attendance", `/api/attendance?organizationId=${w.organization.id}`, "/api/attendance/me", `/api/attendance?userId=${w.peer.id}`]) {
        const res = await h.req(w.superAdmin, "get", url);
        assert.ok([400, 403].includes(res.status), `${url} -> ${res.status} ${JSON.stringify(res.body).slice(0, 120)}`);
        assert.equal(res.body.data, undefined, `${url}: no rows`);
      }
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  describe("(c) the platform routes are refused to every organization role", () => {
    const isPlatform = (r) => r.pattern.startsWith("/api/organizations") || r.pattern.startsWith("/api/subscription-plans");

    for (const role of ["admin", "manager", "employee"]) {
      test(`${role.toUpperCase()}: 403 FORBIDDEN on every organization, plan, module and exception route (the ids are real: it is the role that refuses)`, async () => {
        const platform = routes.filter(isPlatform);
        assert.ok(platform.length >= 12, describeInventory(`only ${platform.length} platform routes were found`));
        const before = await h.snapshot({ ignoreDenials: true });
        const bad = [];
        for (const route of platform) {
          const res = await send(w[role], route);
          if (res.status !== 403 || res.body?.error?.code !== "FORBIDDEN") bad.push(who(route, res));
        }
        assert.deepEqual(bad, [], describeInventory(`${role} got through (or got another answer) on these platform routes`));
        assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing changed");
      });
    }

    test("the same routes are alive for a SUPER_ADMIN (a 403 above is the role's doing, not a broken route)", async () => {
      assert.equal((await h.req(w.superAdmin, "get", "/api/organizations")).status, 200);
      assert.equal((await h.req(w.superAdmin, "get", "/api/subscription-plans")).status, 200);
      assert.equal((await h.req(w.superAdmin, "get", `/api/organizations/${w.organization.id}/subscription`)).status, 200);
      assert.equal((await h.req(w.superAdmin, "get", `/api/organizations/${w.organization.id}/modules`)).status, 200);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  describe("(d) every attendance route: the role first, then the module", () => {
    const attendanceRoutes = () => routes.filter((r) => r.pattern.startsWith("/api/attendance"));

    test("the inventory and the table of callers agree: a NEW attendance route must be added to both (and gated)", () => {
      assert.deepEqual(attendanceRoutes().map((r) => r.key).sort(), Object.keys(ATTENDANCE_CALLERS).sort(), describeInventory("the attendance routes changed"));
    });

    test("while the module is available the routes work for the role that may call them (so a 403 below is the module's doing)", async () => {
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 200);
      assert.equal((await h.req(w.admin, "get", "/api/attendance")).status, 200);
    });

    test("after a plan WITHOUT the module: every attendance route answers 403 MODULE_NOT_AVAILABLE to the role that may call it - reads of history included", async () => {
      const plan = await h.req(w.superAdmin, "post", "/api/subscription-plans", { code: "NO_ATTENDANCE_PLAN", name: "No attendance", moduleCodes: [] });
      assert.equal(plan.status, 201, JSON.stringify(plan.body));
      assert.equal((await h.req(w.superAdmin, "put", `/api/organizations/${w.organization.id}/subscription`, { planId: plan.body.id })).status, 200);

      const bad = [];
      for (const route of attendanceRoutes()) {
        const res = await send(w[ATTENDANCE_CALLERS[route.key]], route);
        if (res.status !== 403 || res.body?.error?.code !== "MODULE_NOT_AVAILABLE") bad.push(who(route, res));
      }
      assert.deepEqual(bad, [], describeInventory("these attendance routes were not gated by the module"));
    });

    test("ROLE FIRST: a SUPER_ADMIN, and a role that may not call the route at all, get the role's 403 FORBIDDEN - not MODULE_NOT_AVAILABLE - even when the module is unavailable", async () => {
      const plan = await h.req(w.superAdmin, "post", "/api/subscription-plans", { code: "NO_ATTENDANCE_PLAN", name: "No attendance", moduleCodes: [] });
      await h.req(w.superAdmin, "put", `/api/organizations/${w.organization.id}/subscription`, { planId: plan.body.id });

      const bad = [];
      for (const route of attendanceRoutes()) {
        for (const [label, user] of Object.entries({ superAdmin: w.superAdmin, admin: w.admin, manager: w.manager, employee: w.employee })) {
          const allowedCaller = ATTENDANCE_CALLERS[route.key];
          const mayCall = label === allowedCaller || (label === "manager" && allowedCaller === "employee") || (label === "manager" && route.key === "GET /api/attendance");
          if (mayCall) continue;
          const res = await send(user, route);
          if (res.status !== 403 || res.body?.error?.code !== "FORBIDDEN") bad.push(`${label}: ${who(route, res)}`);
        }
      }
      assert.deepEqual(bad, [], describeInventory("a caller that may not use the route got an answer that is not the role's refusal"));
    });

    test("an organization that never had the module (no plan, nothing activated) is gated the same way - the cleanup job is not an HTTP route and is not gated", async () => {
      const { organization, unit } = await h.createOrganization("No Module Co", "HQ", { modules: false });
      const employee = await h.createUser("EMPLOYEE", unit.id);
      const admin = await h.createUser("ADMIN", null, { organizationId: organization.id });
      assert.equal((await h.req(employee, "post", "/api/attendance/check-in")).body.error.code, "MODULE_NOT_AVAILABLE");
      assert.equal((await h.req(employee, "get", "/api/attendance/me")).body.error.code, "MODULE_NOT_AVAILABLE");
      assert.equal((await h.req(admin, "get", "/api/attendance")).body.error.code, "MODULE_NOT_AVAILABLE");
      // the core capabilities of the same organization are not gated
      assert.equal((await h.req(admin, "get", "/api/org-units/tree")).status, 200);
      assert.equal((await h.req(admin, "get", "/api/users")).status, 200);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------------------------------------------
  describe("(e) an organization that is being SET UP: every route off the allow-list answers 403 ORGANIZATION_SETUP_REQUIRED", () => {
    const pendingAdmin = async (name = "Pending Co") => {
      const organization = await h.createPendingOrganization(name);
      return { organization, admin: await h.createUser("ADMIN", null, { organizationId: organization.id }) };
    };

    test("the allow-list is what the gate says - and the inventory contains every entry of it", () => {
      for (const key of SETUP_ALLOW_LIST) assert.ok(routes.some((r) => r.key === key), describeInventory(`${key} is on the allow-list but is not a route`));
    });

    test("EVERY other protected route of the inventory is refused to the ADMIN of a pending organization - platform routes included (the gate comes before the role)", async () => {
      const { admin } = await pendingAdmin();
      const gated = routes.filter((r) => r.authenticated && !SETUP_ALLOW_LIST.includes(r.key));
      assert.ok(gated.length >= 30, describeInventory(`only ${gated.length} routes are expected to be gated`));
      const bad = [];
      for (const route of gated) {
        const res = await send(admin, route);
        if (res.status !== 403 || res.body?.error?.code !== "ORGANIZATION_SETUP_REQUIRED") bad.push(who(route, res));
      }
      assert.deepEqual(bad, [], describeInventory("these routes did not apply the onboarding gate to a pending organization"));
    });

    test("PATCH /api/users/:id is allowed for the caller's OWN id only: somebody else's id is gated", async () => {
      const { admin } = await pendingAdmin();
      const other = await h.req(admin, "patch", `/api/users/${w.employee.id}`, { name: "Not Mine" });
      assert.deepEqual([other.status, other.body.error.code], [403, "ORGANIZATION_SETUP_REQUIRED"]);
      const own = await h.req(admin, "patch", `/api/users/${admin.id}`, { name: "Renamed Admin" });
      assert.equal(own.status, 200, JSON.stringify(own.body));
      assert.equal(own.body.name, "Renamed Admin");
    });

    test("what is on the allow-list works: who you are (organization.setupComplete false), the empty tree, a root unit - and a child unit is refused for its own reason", async () => {
      const { admin } = await pendingAdmin();
      const me = await h.req(admin, "get", "/api/auth/me");
      assert.equal(me.status, 200);
      assert.equal(me.body.user.organization.setupComplete, false);
      assert.ok(!("organizationId" in me.body.user));
      assert.equal((await h.req(admin, "get", "/api/org-units/tree")).status, 200);

      const child = await h.req(admin, "post", "/api/org-units", { name: "A Child First", parentId: w.units.hq.id });
      assert.equal(child.status, 409, JSON.stringify(child.body));
      assert.equal(child.body.error.code, "ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT", "the unit service's own refusal, not the gate's");

      // the gate is still up (the child was refused and created nothing)
      assert.equal((await h.req(admin, "get", "/api/users")).body.error.code, "ORGANIZATION_SETUP_REQUIRED");

      const root = await h.req(admin, "post", "/api/org-units", { name: "Head Office" });
      assert.equal(root.status, 201, JSON.stringify(root.body));
    });

    test("logging out is allowed while pending", async () => {
      const { admin } = await pendingAdmin("Logout Co");
      const res = await h.req(admin, "post", "/api/auth/logout");
      assert.ok(res.status >= 200 && res.status < 300, `${res.status} ${JSON.stringify(res.body)}`);
    });

    test("the first root unit LIFTS the gate for every route, for the same token, and the routes that were gated now answer for themselves", async () => {
      const { admin, organization } = await pendingAdmin("Completing Co");
      assert.equal((await h.req(admin, "get", "/api/users")).body.error.code, "ORGANIZATION_SETUP_REQUIRED");
      assert.equal((await h.req(admin, "post", "/api/org-units", { name: "Head Office" })).status, 201);

      assert.equal((await h.req(admin, "get", "/api/users")).status, 200);
      assert.equal((await h.req(admin, "get", "/api/auth/me")).body.user.organization.setupComplete, true);
      // a route that does not belong to an ADMIN now answers with the ROLE's refusal, not the gate's
      const platform = await h.req(admin, "get", "/api/organizations");
      assert.deepEqual([platform.status, platform.body.error.code], [403, "FORBIDDEN"]);
      const row = (await h.sql(`SELECT "setupCompletedAt" FROM "Organization" WHERE "id" = $1`, organization.id))[0];
      assert.ok(row.setupCompletedAt, "the setup is recorded in the database");
    });

    test("the gate never touches the platform identity, and it never touches an organization that completed its setup", async () => {
      assert.equal((await h.req(w.superAdmin, "get", "/api/organizations")).status, 200);
      assert.equal((await h.req(w.superAdmin, "get", "/api/auth/me")).body.user.organization, null);
      assert.equal((await h.req(w.admin, "get", "/api/users")).status, 200, "an organization created complete, as every existing one was");
    });
  });
});
