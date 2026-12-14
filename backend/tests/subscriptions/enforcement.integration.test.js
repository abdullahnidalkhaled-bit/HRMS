// ENFORCEMENT of the module gate (the reference module is ATTENDANCE). An optional module that is not AVAILABLE to an organization - it has no subscription, no plan, a plan without
// the module, a suspended subscription, the module is withdrawn from the catalog, it is not activated, its exception was revoked - blocks EVERY operation of the module, historical
// reads included, at THREE levels that cannot be skipped one by one:
//   1. the route (middleware, after the role: a role that may not call a route is told so, not about modules);
//   2. the service (a service called directly asks again, in its transaction, under the organization's row lock);
//   3. PostgreSQL (a new session is refused for ANY writer, the owner role included; history is not judged).
// The check FAILS CLOSED: when it cannot be made, nothing is granted. The CORE capabilities (accounts, units, manager assignments, transfers and their histories) are never gated, and
// the cleanup job is not a request. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const MODULE = "MODULE_NOT_AVAILABLE";
const ROLE = "FORBIDDEN";
const PASSWORD = "Passw0rd-1";

describe("module enforcement: the gate cannot be bypassed", () => {
  let w;
  let attendance; // the attendance service, called directly
  let logger;

  before(async () => {
    await h.start();
    attendance = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.service.js"));
    logger = require(path.join(h.ROOT, "src", "config", "logger")).logger;
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    await h.exec(`DELETE FROM "PlanModule" WHERE "planId" IN (SELECT "id" FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL')`);
    await h.exec(`DELETE FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL'`);
    await h.exec(`DELETE FROM "Module" WHERE "code" <> 'ATTENDANCE'`);
    await h.exec(`UPDATE "Module" SET "isActive" = true`);
    await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = true`);
    await h.exec(`UPDATE "PlanModule" SET "isActive" = true`);
    w = await seedWorld({ passwords: false });
  });

  // ---- helpers ---------------------------------------------------------------------------------------------------------------------------------------
  const sa = () => w.superAdmin;
  let planCounter = 0;
  const createPlan = async (moduleCodes = []) => {
    const res = await h.req(sa(), "post", "/api/subscription-plans", { code: `GATE_PLAN_${++planCounter}`, name: `Gate plan ${planCounter}`, moduleCodes });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };
  const assign = async (organizationId, planId) => assert.equal((await h.req(sa(), "put", `/api/organizations/${organizationId}/subscription`, { planId })).status, 200);
  const setStatus = async (organizationId, status) =>
    assert.equal((await h.req(sa(), "patch", `/api/organizations/${organizationId}/subscription`, { status, reason: "module gate test" })).status, 200);
  const setEnabled = (organizationId, isEnabled) => h.req(sa(), "put", `/api/organizations/${organizationId}/modules/ATTENDANCE`, { isEnabled });
  const effective = async (organizationId) => (await h.sql(`SELECT "organization_module_effective"($1, 'ATTENDANCE') AS "effective"`, organizationId))[0].effective;
  const actorOf = async (user) => {
    const row = await h.ctx.prisma.user.findUnique({ where: { id: user.id } });
    return { id: row.id, role: row.role, organizationId: row.organizationId, orgUnitId: row.orgUnitId, isActive: row.isActive, mustChangePassword: row.mustChangePassword };
  };
  const auditRows = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  // the attendance events that mean "something happened" (not the refusals)
  const successEvents = () => h.sql(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "action" LIKE 'ATTENDANCE_%' AND "action" NOT LIKE '%DENIED'`).then((rows) => rows[0].n);

  // The sessions the gate must protect: an OPEN session of the employee, a closed one of a peer (to correct) and one of the manager (history to read) - made while the module is available.
  async function sessions(world, hoursAgo = 1) {
    return {
      open: await h.seedSession(world.employee, { checkedInHoursAgo: hoursAgo }),
      peer: await h.seedSession(world.peer, { checkedInHoursAgo: hoursAgo + 2, workedHours: 1 }),
      manager: await h.seedSession(world.manager, { checkedInHoursAgo: hoursAgo + 4, workedHours: 1 }),
    };
  }

  // Every attendance route against every role, with VALID ids and bodies. [role, actor, method, path, body, the code the answer must carry]
  const matrix = (world, s) => {
    const correction = { checkOutAt: new Date(s.peer.checkInAt.getTime() + 30 * 60_000).toISOString(), reason: "corrected while the module is unavailable" };
    return [
      ["EMPLOYEE", world.employee, "post", "/api/attendance/check-in", undefined, MODULE],
      ["EMPLOYEE", world.employee, "post", "/api/attendance/check-out", undefined, MODULE],
      ["EMPLOYEE", world.employee, "get", "/api/attendance/me", undefined, MODULE],
      ["EMPLOYEE", world.employee, "get", "/api/attendance", undefined, ROLE],
      ["EMPLOYEE", world.employee, "patch", `/api/attendance/${s.peer.id}`, correction, ROLE],
      ["MANAGER", world.manager, "post", "/api/attendance/check-in", undefined, MODULE],
      ["MANAGER", world.manager, "post", "/api/attendance/check-out", undefined, MODULE],
      ["MANAGER", world.manager, "get", "/api/attendance/me", undefined, MODULE],
      ["MANAGER", world.manager, "get", "/api/attendance", undefined, MODULE],
      ["MANAGER", world.manager, "patch", `/api/attendance/${s.peer.id}`, correction, ROLE],
      ["ADMIN", world.admin, "post", "/api/attendance/check-in", undefined, ROLE],
      ["ADMIN", world.admin, "post", "/api/attendance/check-out", undefined, ROLE],
      ["ADMIN", world.admin, "get", "/api/attendance/me", undefined, ROLE],
      ["ADMIN", world.admin, "get", "/api/attendance", undefined, MODULE],
      ["ADMIN", world.admin, "get", "/api/attendance?includeVoided=true", undefined, MODULE],
      ["ADMIN", world.admin, "patch", `/api/attendance/${s.peer.id}`, correction, MODULE],
      ["SUPER_ADMIN", world.superAdmin, "post", "/api/attendance/check-in", undefined, ROLE],
      ["SUPER_ADMIN", world.superAdmin, "post", "/api/attendance/check-out", undefined, ROLE],
      ["SUPER_ADMIN", world.superAdmin, "get", "/api/attendance/me", undefined, ROLE],
      ["SUPER_ADMIN", world.superAdmin, "get", "/api/attendance", undefined, ROLE],
      ["SUPER_ADMIN", world.superAdmin, "patch", `/api/attendance/${s.peer.id}`, correction, ROLE],
      ["anonymous", null, "get", "/api/attendance/me", undefined, "UNAUTHENTICATED"],
    ];
  };

  async function assertGated(world, s) {
    const before = await h.snapshot({ ignoreDenials: true });
    const events = await successEvents();
    for (const [role, actor, method, route, body, code] of matrix(world, s)) {
      const res = await h.req(actor, method, route, body);
      const status = code === "UNAUTHENTICATED" ? 401 : 403;
      assert.equal(res.status, status, `${role} ${method} ${route}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, code, `${role} ${method} ${route}`);
    }
    assert.equal(await h.snapshot({ ignoreDenials: true }), before, "a refused request changes nothing (the open session is still open, the past session is as it was)");
    assert.equal(await successEvents(), events, "and it is not an attendance event: nothing was checked in, out or corrected");
  }

  // The ways a module becomes unavailable to an organization that HAD it. Each makes it so through the platform's own API.
  const SCENARIOS = [
    ["the subscription has NO plan", async (world) => assign(world.organization.id, null)],
    [
      "the plan does not include the module (the activation is kept)",
      async (world) => {
        await assign(world.organization.id, (await createPlan([])).id);
        assert.equal((await h.ctx.prisma.organizationModule.findFirst({ where: { organizationId: world.organization.id } })).isEnabled, true, "the activation was kept");
      },
    ],
    ["the subscription is SUSPENDED", async (world) => setStatus(world.organization.id, "SUSPENDED")],
    [
      "the module is deactivated in the CATALOG",
      async () => assert.equal((await h.req(sa(), "patch", "/api/modules/ATTENDANCE", { isActive: false })).status, 200),
    ],
    ["the module is not ACTIVATED", async (world) => assert.equal((await setEnabled(world.organization.id, false)).status, 200)],
    [
      "the EXCEPTION that entitled it was revoked",
      async (world) => {
        const org = world.organization.id;
        await assign(org, (await createPlan([])).id); // the plan lacks the module ...
        assert.equal(await effective(org), false);
        assert.equal((await h.req(sa(), "post", `/api/organizations/${org}/modules/ATTENDANCE/exception`, { reason: "pilot customer" })).status, 201); // ... an exception entitles ...
        assert.equal(await effective(org), true);
        assert.equal((await h.req(sa(), "delete", `/api/organizations/${org}/modules/ATTENDANCE/exception`, { reason: "the pilot ended" })).status, 200); // ... and ends
      },
    ],
  ];

  // An organization that never had a subscription (what POST /api/organizations gives, plus its first unit), with the same people.
  async function bareWorld() {
    const { organization, unit } = await h.createOrganization("Bare Company", "HQ", { modules: false });
    return {
      organization,
      unit,
      superAdmin: w.superAdmin,
      admin: await h.createUser("ADMIN", null, { organizationId: organization.id, password: PASSWORD }),
      manager: await h.createUser("MANAGER", unit.id, { password: PASSWORD }),
      employee: await h.createUser("EMPLOYEE", unit.id, { password: PASSWORD }),
      peer: await h.createUser("EMPLOYEE", unit.id, { password: PASSWORD }),
    };
  }

  describe("an organization that HAD the module loses it: every route of every role is gated", () => {
    test("the control: while the module is available the same reads answer 200 (so the refusals below are the gate, not the routes)", async () => {
      await sessions(w);
      assert.equal(await effective(w.organization.id), true);
      for (const [actor, route] of [[w.employee, "/api/attendance/me"], [w.manager, "/api/attendance/me"], [w.manager, "/api/attendance"], [w.admin, "/api/attendance"]]) {
        assert.equal((await h.req(actor, "get", route)).status, 200, `${actor.role} ${route}`);
      }
    });

    for (const [label, makeUnavailable] of SCENARIOS) {
      test(`${label}: every attendance route answers 403 - the role's own 403 where the role may not call it, MODULE_NOT_AVAILABLE where it may - and nothing changes`, async () => {
        const s = await sessions(w);
        await makeUnavailable(w);
        assert.equal(await effective(w.organization.id), false, "the scenario really made it unavailable");
        await assertGated(w, s);
      });
    }

    test("an organization that NEVER had a subscription is gated the same way (new sessions cannot exist for it; its history is still gated)", async () => {
      const bare = await bareWorld();
      const s = await sessions(bare, 30); // before the cutover of the snapshots: history, which the database does not judge
      assert.equal(await effective(bare.organization.id), false);
      await assertGated(bare, s);
    });

    test("the answer for an organization WITH the module is untouched by all of this: the other organization keeps working while this one is gated", async () => {
      const second = await seedOtherOrganization();
      await sessions(w);
      await assign(w.organization.id, null);
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).body.error.code, MODULE);
      assert.equal((await h.req(second.employee, "post", "/api/attendance/check-in")).status, 201);
      assert.equal((await h.req(second.admin, "get", "/api/attendance")).status, 200);
    });
  });

  describe("the services called DIRECTLY are gated too, and a refusal is audited as a refusal", () => {
    const refusal = async (promise) => {
      try {
        await promise;
      } catch (err) {
        return { status: err.status, code: err.code };
      }
      return null;
    };

    for (const [label, makeUnavailable] of SCENARIOS) {
      test(`${label}: checkIn, checkOut, correctAttendance, listMine and listTeam all refuse (403 ${MODULE}); the refusals are written as *_DENIED, never as attendance events`, async () => {
        const s = await sessions(w);
        await makeUnavailable(w);
        const employee = await actorOf(w.employee);
        const manager = await actorOf(w.manager);
        const admin = await actorOf(w.admin);
        const before = await h.snapshot({ ignoreDenials: true });
        const events = await successEvents();
        const query = { page: 1, limit: 20 };
        const gated = { status: 403, code: MODULE };

        assert.deepEqual(await refusal(attendance.checkIn(employee)), gated, "checkIn (employee)");
        assert.deepEqual(await refusal(attendance.checkIn(manager)), gated, "checkIn (manager)");
        assert.deepEqual(await refusal(attendance.checkOut(employee)), gated, "checkOut (employee, who has an open session)");
        assert.deepEqual(await refusal(attendance.checkOut(manager)), gated, "checkOut (manager)");
        assert.deepEqual(await refusal(attendance.correctAttendance(admin, s.peer.id, { checkOutAt: new Date(s.peer.checkInAt.getTime() + 20 * 60_000), reason: "corrected directly" })), gated, "correctAttendance (admin)");
        assert.deepEqual(await refusal(attendance.listMine(employee, query)), gated, "listMine (employee)");
        assert.deepEqual(await refusal(attendance.listMine(manager, query)), gated, "listMine (manager)");
        assert.deepEqual(await refusal(attendance.listTeam(admin, query)), gated, "listTeam (admin)");
        assert.deepEqual(await refusal(attendance.listTeam(admin, { ...query, includeVoided: true })), gated, "listTeam (admin, voided)");
        assert.deepEqual(await refusal(attendance.listTeam(manager, query)), gated, "listTeam (manager)");

        // the role still comes first: an ADMIN does not check in, whatever the module says
        assert.deepEqual(await refusal(attendance.checkIn(admin)), { status: 403, code: ROLE }, "checkIn (admin): the role, not the module");

        // the refusals of the transactional operations are decisions of the policy: audited with the rule, the actor and nobody else's request
        for (const [action, user] of [["ATTENDANCE_CHECK_IN_DENIED", employee], ["ATTENDANCE_CHECK_IN_DENIED", manager], ["ATTENDANCE_CHECK_OUT_DENIED", employee], ["ATTENDANCE_CHECK_OUT_DENIED", manager], ["ATTENDANCE_CORRECTION_DENIED", admin]]) {
          const rows = (await auditRows({ action, actorId: user.id })).filter((row) => row.reason === MODULE);
          assert.ok(rows.length >= 1, `${action} by ${user.role}: the refusal is on the trail with the rule ${MODULE}`);
          assert.equal(rows[0].organizationId, w.organization.id);
        }
        assert.equal(await h.snapshot({ ignoreDenials: true }), before, "the open session is still open, nothing was recorded or corrected");
        assert.equal(await successEvents(), events, "no ATTENDANCE_* event of success was written");
        const stillOpen = await h.ctx.prisma.attendance.findUnique({ where: { id: s.open.id } });
        assert.equal(stillOpen.checkOutAt, null);
      });
    }
  });

  describe("the DATABASE refuses a new session for ANY writer while the module is unavailable", () => {
    // a session written by hand: no service, no route
    async function insertAs(client, user, at) {
      const row = await h.ctx.prisma.user.findUnique({ where: { id: user.id }, select: { organizationId: true, orgUnitId: true } });
      return client.$executeRawUnsafe(
        `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "checkInAt", "workDate", "timeZoneSnapshot")
         SELECT gen_random_uuid()::text, $1, $2, $3, $4::timestamp, "hr_work_date"($4::timestamp, c."businessTimeZone"), c."businessTimeZone" FROM "SystemConfiguration" c WHERE c."id" = 1`,
        user.id,
        row.organizationId,
        row.orgUnitId,
        at.toISOString().slice(0, 23),
      );
    }
    const count = async () => (await h.sql(`SELECT count(*)::int AS n FROM "Attendance"`))[0].n;

    test("with the module available the application role and the owner role can record a session (the control)", async () => {
      assert.equal(await h.failure(insertAs(h.runtimeClient("gate-control"), w.employee, new Date())), null);
      assert.equal(await h.failure(insertAs(h.ctx.prisma, w.manager, new Date())), null);
      assert.equal(await count(), 2);
    });

    for (const [label, makeUnavailable] of SCENARIOS) {
      test(`${label}: the owner role and the application role are both refused (23514, "attendance module is not available"), and nothing is written`, async () => {
        await makeUnavailable(w);
        for (const [who, client] of [["owner role", h.ctx.prisma], ["application role", h.runtimeClient("gate")]]) {
          const error = await h.failure(insertAs(client, w.employee, new Date()));
          assert.ok(error, `${who}: a session was accepted`);
          assert.equal(error.code, "23514", `${who}: ${error.message}`);
          assert.match(error.message, /attendance module is not available/, who);
        }
        assert.equal(await count(), 0);
        const viaFixture = await h.failure(h.seedSession(w.peer, { checkedInHoursAgo: 0 }));
        assert.equal(viaFixture?.code, "23514");
      });
    }

    test("a session from BEFORE the cutover of the snapshots is history: it is not judged, for the owner role and the application role alike", async () => {
      await assign(w.organization.id, null);
      const [{ since }] = await h.sql(`SELECT "attendanceSnapshotsSince" AS since FROM "SystemConfiguration" WHERE "id" = 1`);
      const past = new Date(since.getTime() - 3 * 86_400_000);
      assert.equal(await h.failure(insertAs(h.ctx.prisma, w.employee, past)), null, "owner role");
      assert.equal(await h.failure(insertAs(h.runtimeClient("gate-history"), w.manager, past)), null, "application role");
      assert.equal(await count(), 2);
      // ... and a new one is still refused
      assert.equal((await h.failure(insertAs(h.ctx.prisma, w.peer, new Date())))?.code, "23514");
    });

    test("an organization that never had a subscription: refused as well", async () => {
      const bare = await bareWorld();
      const error = await h.failure(insertAs(h.ctx.prisma, bare.employee, new Date()));
      assert.equal(error?.code, "23514");
      assert.match(error.message, /attendance module is not available/);
    });
  });

  describe("the check FAILS CLOSED: when the entitlement cannot be determined, nothing is granted", () => {
    // Replace the database's verdict with a function that fails with a message that must never reach a client or a log, run `fn`, and ALWAYS put the real function back.
    async function withBrokenEntitlement(fn) {
      const [{ def }] = await h.sql(`SELECT pg_get_functiondef('organization_module_effective(text,text)'::regprocedure) AS def`);
      await h.exec(
        `CREATE OR REPLACE FUNCTION organization_module_effective(org text, module_code text) RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'SECRET_SQL_DETAIL simulated entitlement failure'; END $f$`,
      );
      try {
        return await fn();
      } finally {
        await h.exec(def);
      }
    }
    // what the module logs when it cannot decide, without touching the real log
    function captureErrorLog() {
      const calls = [];
      const original = logger.error;
      const spy = (...args) => {
        calls.push(args);
      };
      Object.defineProperty(logger, "error", { value: spy, configurable: true, writable: true });
      return { calls, restore: () => Object.defineProperty(logger, "error", { value: original, configurable: true, writable: true }) };
    }
    const leaks = ["SECRET_SQL_DETAIL", "simulated", "RAISE", "SELECT", "organization_module_effective", "plpgsql", "prisma", "Prisma"];

    test("every attendance route answers a generic 500 MODULE_CHECK_FAILED (no SQL, no detail), grants nothing, and writes nothing - the role's own 403 still comes first", async () => {
      const s = await sessions(w);
      const before = await h.snapshot({ ignoreDenials: true });
      const events = await successEvents();
      const log = captureErrorLog();
      try {
        await withBrokenEntitlement(async () => {
          for (const [role, actor, method, route, body] of [
            ["EMPLOYEE", w.employee, "post", "/api/attendance/check-in"],
            ["EMPLOYEE", w.employee, "post", "/api/attendance/check-out"],
            ["EMPLOYEE", w.employee, "get", "/api/attendance/me"],
            ["MANAGER", w.manager, "get", "/api/attendance"],
            ["ADMIN", w.admin, "get", "/api/attendance"],
            ["ADMIN", w.admin, "patch", `/api/attendance/${s.peer.id}`, { checkOutAt: new Date(s.peer.checkInAt.getTime() + 20 * 60_000).toISOString(), reason: "corrected while the check fails" }],
          ]) {
            const res = await h.req(actor, method, route, body);
            assert.equal(res.status, 500, `${role} ${method} ${route}: ${JSON.stringify(res.body)}`);
            assert.equal(res.body.error.code, "MODULE_CHECK_FAILED", `${role} ${route}`);
            const text = JSON.stringify(res.body);
            for (const leak of leaks) assert.ok(!text.includes(leak), `${role} ${route}: the body must not contain ${leak}: ${text}`);
          }
          // a role that may not call the route is refused by its role, before any lookup
          const role = await h.req(w.employee, "get", "/api/attendance");
          assert.equal(role.status, 403);
          assert.equal(role.body.error.code, ROLE);
          assert.equal((await h.req(w.superAdmin, "get", "/api/attendance/me")).body.error.code, ROLE);
          assert.equal((await h.req(null, "get", "/api/attendance/me")).status, 401);
        });
      } finally {
        log.restore();
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing was checked in, out or corrected while the check failed");
      assert.equal(await successEvents(), events);
      // the failure was LOGGED, without the SQL, the message of the database or anything else the request carried
      const mine = log.calls.filter((args) => /could not be determined/.test(String(args[1])));
      assert.ok(mine.length >= 1, "the failed lookup was logged");
      for (const args of mine) {
        const text = JSON.stringify(args);
        for (const leak of ["SECRET_SQL_DETAIL", "simulated", "RAISE", "SELECT"]) assert.ok(!text.includes(leak), `the log line must not contain ${leak}: ${text}`);
        assert.equal(args[0].module, "ATTENDANCE");
      }
    });

    test("a service called directly fails closed as well (500 MODULE_CHECK_FAILED): checkIn creates no session, checkOut closes none, a list returns no row", async () => {
      const s = await sessions(w);
      const employee = await actorOf(w.employee);
      const admin = await actorOf(w.admin);
      const before = await h.snapshot({ ignoreDenials: true });
      const failed = { status: 500, code: "MODULE_CHECK_FAILED" };
      const refusal = async (promise) => {
        try {
          return { granted: await promise };
        } catch (err) {
          return { status: err.status, code: err.code };
        }
      };
      await withBrokenEntitlement(async () => {
        assert.deepEqual(await refusal(attendance.checkIn(employee)), failed, "checkIn");
        assert.deepEqual(await refusal(attendance.checkOut(employee)), failed, "checkOut");
        assert.deepEqual(await refusal(attendance.listMine(employee, { page: 1, limit: 20 })), failed, "listMine");
        assert.deepEqual(await refusal(attendance.listTeam(admin, { page: 1, limit: 20 })), failed, "listTeam");
        assert.deepEqual(await refusal(attendance.correctAttendance(admin, s.peer.id, { checkOutAt: new Date(s.peer.checkInAt.getTime() + 20 * 60_000), reason: "corrected while the check fails" })), failed, "correctAttendance");
      });
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: s.open.id } })).checkOutAt, null, "the open session was not closed");
    });

    test("the real function is back after the simulation: everything works again, nothing was left broken", async () => {
      await sessions(w);
      await withBrokenEntitlement(async () => assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 500));
      assert.equal(await effective(w.organization.id), true);
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 200);
      assert.equal((await h.req(w.admin, "get", "/api/attendance")).status, 200);
    });
  });

  describe("the CORE capabilities are never gated: an organization with NO module keeps accounts, units, manager assignments, transfers and their histories", () => {
    test("each of them works for an organization created without any subscription, and GET /api/auth/me says it has no module", async () => {
      const bare = await bareWorld();
      assert.equal(await effective(bare.organization.id), false);

      const me = await h.req(bare.admin, "get", "/api/auth/me");
      assert.equal(me.status, 200);
      assert.deepEqual(me.body.user.modules, []);
      assert.equal(me.body.user.organization.setupComplete, true);

      // accounts
      const created = await h.req(bare.admin, "post", "/api/users", { name: "A New Person", email: "core.person@core.test", password: PASSWORD, role: "EMPLOYEE", orgUnitId: bare.unit.id });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal((await h.req(bare.admin, "get", "/api/users")).status, 200);
      assert.equal((await h.req(bare.manager, "get", "/api/users")).status, 200);
      assert.equal((await h.req(bare.employee, "get", `/api/users/${bare.employee.id}`)).status, 200);
      assert.equal((await h.req(bare.admin, "patch", `/api/users/${created.body.id}`, { isActive: false })).status, 200);

      // units
      const unit = await h.req(bare.admin, "post", "/api/org-units", { name: "Second unit" });
      assert.equal(unit.status, 201, JSON.stringify(unit.body));
      assert.equal((await h.req(bare.admin, "get", "/api/org-units/tree")).status, 200);
      assert.equal((await h.req(bare.manager, "get", `/api/org-units/${bare.unit.id}`)).status, 200);

      // manager assignments and their history
      const assigned = await h.req(bare.admin, "put", `/api/managers/${bare.manager.id}/assignment`, { orgUnitId: unit.body.id, reason: "core capability" });
      assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
      assert.equal((await h.req(bare.admin, "get", `/api/managers/${bare.manager.id}/assignments`)).status, 200);

      // transfers and their histories (the employee reads their OWN)
      const transferred = await h.req(bare.admin, "post", `/api/users/${bare.employee.id}/transfer`, { orgUnitId: unit.body.id, reason: "core capability" });
      assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
      assert.equal((await h.req(bare.admin, "get", `/api/users/${bare.employee.id}/transfers`)).status, 200);
      assert.equal((await h.req(bare.employee, "get", `/api/users/${bare.employee.id}/transfers`)).status, 200);

      // ... while the module of the same organization is gated
      assert.equal((await h.req(bare.employee, "get", "/api/attendance/me")).body.error.code, MODULE);
    });

    test("a module that is gated does not take the core with it: the same holds when an organization LOSES its module", async () => {
      await sessions(w);
      await assign(w.organization.id, null);
      assert.equal((await h.req(w.admin, "get", "/api/users")).status, 200);
      assert.equal((await h.req(w.admin, "get", "/api/org-units/tree")).status, 200);
      assert.equal((await h.req(w.admin, "get", `/api/users/${w.employee.id}/transfers`)).status, 200);
      assert.equal((await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.ops.id, reason: "still core" })).status, 200);
      assert.equal((await h.req(w.employee, "get", "/api/auth/me")).status, 200);
    });
  });

  describe("the cleanup job is not a request: it keeps closing forgotten sessions of an organization without the module", () => {
    test("a session forgotten 40 hours ago is closed by the system and audited, and nothing else is touched", async () => {
      const bare = await bareWorld();
      const forgotten = await h.seedSession(bare.employee, { checkedInHoursAgo: 40 });
      assert.equal(await effective(bare.organization.id), false);
      const result = await attendance.closeStaleSessions();
      assert.equal(result.closed, 1);
      const row = await h.ctx.prisma.attendance.findUnique({ where: { id: forgotten.id } });
      assert.equal(row.autoClosed, true);
      assert.equal(row.checkOutAt.getTime(), forgotten.checkInAt.getTime() + 8 * h.HOUR);
      assert.equal((await auditRows({ action: "ATTENDANCE_AUTO_CLOSED", entityId: forgotten.id })).length, 1);
    });

    test("also after a subscription was suspended: the data is kept and the job still runs", async () => {
      const s = await sessions(w, 40);
      await setStatus(w.organization.id, "SUSPENDED");
      assert.equal((await attendance.closeStaleSessions()).closed >= 1, true);
      assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: s.open.id } })).autoClosed, true);
      assert.equal((await h.ctx.prisma.attendance.count({ where: { organizationId: w.organization.id } })), 3, "nothing was deleted");
    });
  });

  describe("regression: an organization WITH the module behaves as it always did", () => {
    test("check-in, the open session in the list, check-out; the lists of the manager and the administrator", async () => {
      const checkedIn = await h.req(w.peer, "post", "/api/attendance/check-in");
      assert.equal(checkedIn.status, 201, JSON.stringify(checkedIn.body));
      const mine = await h.req(w.peer, "get", "/api/attendance/me");
      assert.equal(mine.status, 200);
      assert.equal(mine.body.meta.total, 1);
      assert.equal((await h.req(w.manager, "get", "/api/attendance")).body.meta.total, 1, "the manager sees the employee of the subtree");
      assert.equal((await h.req(w.admin, "get", "/api/attendance")).body.meta.total, 1);
      const out = await h.req(w.peer, "post", "/api/attendance/check-out");
      assert.equal(out.status, 200, JSON.stringify(out.body));
    });

    test("a correction by the administrator works while the module is available", async () => {
      const s = await sessions(w);
      const res = await h.req(w.admin, "patch", `/api/attendance/${s.peer.id}`, { checkOutAt: new Date(s.peer.checkInAt.getTime() + 45 * 60_000).toISOString(), reason: "the employee forgot to log out" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    });

    test("onboarding still works: SUPER_ADMIN creates an organization (pending, no plan), its ADMIN creates the first unit, the setup completes and the core works - without the module", async () => {
      const created = await h.req(sa(), "post", "/api/organizations", { name: "Onboarding Co", admin: { name: "New Admin", email: "new.admin@onboarding.test", password: PASSWORD } });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const admin = await h.createUser("ADMIN", null, { organizationId: created.body.id });
      assert.equal((await h.req(admin, "get", "/api/subscription")).body.error.code, "ORGANIZATION_SETUP_REQUIRED", "pending: the gate");
      assert.equal((await h.req(admin, "get", "/api/users")).body.error.code, "ORGANIZATION_SETUP_REQUIRED");
      const unit = await h.req(admin, "post", "/api/org-units", { name: "Headquarters" });
      assert.equal(unit.status, 201, JSON.stringify(unit.body));
      assert.equal((await h.req(admin, "get", "/api/users")).status, 200, "complete: the core works");
      const own = await h.req(admin, "get", "/api/subscription");
      assert.equal(own.status, 200);
      assert.deepEqual({ plan: own.body.plan, status: own.body.status, effective: own.body.modules[0].effective }, { plan: null, status: null, effective: false });
      // the platform gives it a plan and activates the module: it then has attendance
      const plan = await createPlan(["ATTENDANCE"]);
      await assign(created.body.id, plan.id);
      assert.equal((await setEnabled(created.body.id, true)).status, 200);
      assert.equal((await h.req(admin, "get", "/api/subscription")).body.modules[0].effective, true);
    });

    test("GET /api/auth/me lists ONLY the modules that are effective, and it changes at once when the platform changes the plan or the subscription", async () => {
      // a second module in the catalog that nobody has activated or been entitled to
      await h.exec(`INSERT INTO "Module" ("id", "code", "name", "updatedAt") VALUES (gen_random_uuid()::text, 'REPORTS', 'Reports', now())`);
      const modules = async () => (await h.req(w.employee, "get", "/api/auth/me")).body.user.modules;
      assert.deepEqual(await modules(), ["ATTENDANCE"], "REPORTS is in the catalog but not effective");
      await setStatus(w.organization.id, "SUSPENDED");
      assert.deepEqual(await modules(), [], "suspended: nothing, at once, with the token the employee already has");
      await setStatus(w.organization.id, "ACTIVE");
      assert.deepEqual(await modules(), ["ATTENDANCE"]);
      const without = await createPlan([]);
      await assign(w.organization.id, without.id);
      assert.deepEqual(await modules(), [], "a plan without the module: unavailable at once");
      const legacy = (await h.req(sa(), "get", "/api/subscription-plans")).body.data.find((plan) => plan.code === "LEGACY_FULL");
      await assign(w.organization.id, legacy.id);
      assert.deepEqual(await modules(), ["ATTENDANCE"], "the plan that includes it again: back, with the activation that was kept");
      assert.equal((await h.req(sa(), "patch", "/api/modules/ATTENDANCE", { isActive: false })).status, 200);
      assert.deepEqual(await modules(), [], "withdrawn from the catalog: unavailable to everybody at once");
      const platformAdmin = await h.req(sa(), "get", "/api/auth/me");
      assert.deepEqual(platformAdmin.body.user.modules, [], "the platform identity has no modules");
    });

    test("an ADMIN of another organization still has nothing to do with this one: its module state is its own", async () => {
      const second = await seedOtherOrganization();
      await sessions(w);
      await assign(w.organization.id, null);
      assert.equal((await h.req(w.admin, "get", "/api/attendance")).body.error.code, MODULE);
      assert.equal((await h.req(second.admin, "get", "/api/attendance")).status, 200);
      assert.equal((await h.req(second.employee, "get", "/api/auth/me")).body.user.modules[0], "ATTENDANCE");
    });
  });
});
