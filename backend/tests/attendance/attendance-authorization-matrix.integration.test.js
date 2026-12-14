// THE ATTENDANCE AUTHORIZATION MATRIX: every identity against every attendance endpoint, in one place, with the exact status and error code of each answer - so that a change of the
// policy (above all a silent widening of it) fails here, next to the cell it changed. Identities: nobody (anonymous), a token that is not one, the platform SUPER_ADMIN, an ADMIN,
// a MANAGER, an EMPLOYEE (several, in and out of the manager's subtree) and an ADMIN, a MANAGER and an EMPLOYEE of ANOTHER Organization. Endpoints: POST /check-in, POST /check-out,
// GET /me, GET /, GET /?includeVoided=true, PATCH /:id. For every refused cell it is proved that nothing changed (the whole database, but for the audit rows that RECORD a refusal)
// and that no success event was written; for every allowed cell, a positive control shows that the same request does work for the right identity. Then the same decisions are asked
// of the SERVICE directly (a caller that gets past the route): refused, and audited as *_DENIED with the name of the rule and nothing of the request. Then the order of the gates
// (role before module before validation), the refusals of an inactive account / unit / Organization, and the proof that no id in a body or a query is ever believed.
// What the other attendance tests already prove is not repeated here (tests/attendance/attendance-permissions, -snapshots, -visibility, -audit, -corrections, tests/subscriptions/enforcement).
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const UNAUTHENTICATED = "UNAUTHENTICATED";
const FORBIDDEN = "FORBIDDEN";
const NOT_FOUND = "NOT_FOUND";
const MODULE = "MODULE_NOT_AVAILABLE";
const GARBAGE = "garbage"; // a bearer token that was never issued
const CHECK_IN = "/api/attendance/check-in";
const CHECK_OUT = "/api/attendance/check-out";
const ME = "/api/attendance/me";
const TEAM = "/api/attendance";
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

describe("attendance authorization matrix", () => {
  let w; // the first Organization: admin, superAdmin, manager + employee + peer (Sales), outsider + outsiderManager (Ops)
  let o; // the other Organization: admin, manager, employee
  let who; // every identity by name
  let service;

  before(async () => {
    await h.start();
    service = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.service.js"));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
    who = {
      anonymous: null,
      garbage: GARBAGE,
      superAdmin: w.superAdmin,
      admin: w.admin,
      manager: w.manager,
      employee: w.employee,
      peer: w.peer,
      outsider: w.outsider,
      outsiderManager: w.outsiderManager,
      otherAdmin: o.admin,
      otherManager: o.manager,
      otherEmployee: o.employee,
    };
  });

  // ---- helpers ------------------------------------------------------------------------------------------------------------------------------------
  const send = (name, method, route, body) => {
    const identity = who[name];
    return identity === GARBAGE ? h.call("not.a.valid.jwt", method, route, body) : h.req(identity, method, route, body);
  };
  const asActor = (user) => ({ id: user.id, role: user.role, organizationId: user.organizationId ?? null, orgUnitId: user.orgUnitId ?? null });
  const countAudit = (where) => h.sql(`SELECT count(*)::int AS n FROM "AuditLog" WHERE ${where}`).then((rows) => rows[0].n);
  const successEvents = () => countAudit(`"action" LIKE 'ATTENDANCE_%' AND "action" NOT LIKE '%DENIED'`);
  const denials = () => h.ctx.prisma.auditLog.findMany({ where: { action: { endsWith: "_DENIED" } }, orderBy: { createdAt: "asc" } });
  const audits = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  const sessionsOf = (user) => h.ctx.prisma.attendance.findMany({ where: { userId: user.id }, orderBy: { checkInAt: "asc" } });
  const ids = (res) => res.body.data.map((row) => row.id).sort();
  const sortIds = (...sessions) => sessions.map((s) => s.id).sort();
  const describeAnswer = (name, res) => `${name}: ${res.status} ${JSON.stringify(res.body)}`;

  // The session of the history of each member: closed, a day and a bit ago (so that today's check-in is a different work date); and the VOIDED ones, still older. Returns them by name.
  async function seedBook() {
    const closed = async (user, hoursAgo = 30) => h.seedSession(user, { checkedInHoursAgo: hoursAgo, workedHours: 2 });
    const voided = async (user, hoursAgo = 55) => {
      const session = await h.seedSession(user, { checkedInHoursAgo: hoursAgo });
      // what an accidental check-out leaves: closed a few seconds after the check-in, and voided by that very closing (the database allows it for the owner role as for the application)
      await h.exec(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '3 seconds', "voidedAt" = "checkInAt" + interval '3 seconds', "voidReason" = 'ACCIDENTAL_CHECK_OUT' WHERE "id" = $1`, session.id);
      return session;
    };
    // the voided ones FIRST: until the statement above closes it, a session is an OPEN one, and an open session runs to infinity (no later session of the same user may exist yet)
    const peerVoided = await voided(w.peer);
    const managerVoided = await voided(w.manager);
    const otherEmployeeVoided = await voided(o.employee);
    return {
      employee: await closed(w.employee),
      peer: await closed(w.peer),
      manager: await closed(w.manager),
      outsider: await closed(w.outsider),
      outsiderManager: await closed(w.outsiderManager),
      otherManager: await closed(o.manager),
      otherEmployee: await closed(o.employee),
      peerVoided,
      managerVoided,
      otherEmployeeVoided,
    };
  }

  // Every refused cell of one endpoint: the answer is exactly [status, error code], the body is the error and nothing else, and when all of them are through NOTHING has changed - no row of
  // any table (but the audit rows that RECORD a refusal), and no attendance event of success. `denied` is the number of refusal rows the policy of the SERVICE is expected to have
  // written meanwhile (a refusal of the ROUTE writes none).
  async function assertRefused(cells, method, route, { body, denied = 0 } = {}) {
    const before = await h.snapshot({ ignoreDenials: true });
    const successBefore = await successEvents();
    const deniedBefore = (await denials()).length;
    for (const [name, status, code] of cells) {
      const res = await send(name, method, route, body);
      assert.deepEqual([res.status, res.body?.error?.code], [status, code], describeAnswer(name, res));
      assert.deepEqual(Object.keys(res.body), ["error"], `${name}: the answer is the error and nothing else`);
    }
    assert.equal(await h.snapshot({ ignoreDenials: true }), before, "a refused request changes nothing");
    assert.equal(await successEvents(), successBefore, "and writes no success event");
    assert.equal((await denials()).length - deniedBefore, denied, "refusals recorded by the policy");
  }

  // The identities the ROUTE refuses before any record is looked at (no unit, no Organization, no session is needed to say no).
  const NOBODY = [["anonymous", 401, UNAUTHENTICATED], ["garbage", 401, UNAUTHENTICATED]];

  // ================================================================ POST /check-in ===========================================================================
  describe("POST /api/attendance/check-in", () => {
    test("the cells: nobody and a bad token 401, SUPER_ADMIN, ADMIN and another Organization's ADMIN 403 - and nothing is recorded for any of them", async () => {
      await assertRefused([...NOBODY, ["superAdmin", 403, FORBIDDEN], ["admin", 403, FORBIDDEN], ["otherAdmin", 403, FORBIDDEN]], "post", CHECK_IN);
      assert.equal(await h.ctx.prisma.attendance.count(), 0);
    });

    test("positive controls: a MANAGER and an EMPLOYEE - of either Organization - get 201 and ONE session of their own, in their own unit and Organization, with one audit row each", async () => {
      for (const name of ["manager", "employee", "peer", "outsider", "outsiderManager", "otherManager", "otherEmployee"]) {
        const user = who[name];
        const res = await send(name, "post", CHECK_IN);
        assert.equal(res.status, 201, describeAnswer(name, res));
        assert.equal(res.body.userId, user.id, name);
        assert.equal(res.body.orgUnitId, user.orgUnitId, `${name}: the unit is the caller's`);
        assert.equal(res.body.checkOutAt, null);
        const stored = await sessionsOf(user);
        assert.deepEqual(stored.map((s) => [s.id, s.organizationId]), [[res.body.id, user.organizationId]], name);
        const [event, ...more] = await audits({ action: "ATTENDANCE_CHECKED_IN", subjectUserId: user.id });
        assert.equal(more.length, 0, name);
        assert.deepEqual([event.actorId, event.organizationId, event.entityId], [user.id, user.organizationId, res.body.id], name);
      }
      assert.equal(await h.ctx.prisma.attendance.count(), 7);
      assert.equal((await denials()).length, 0);
    });
  });

  // ================================================================ POST /check-out ==========================================================================
  describe("POST /api/attendance/check-out", () => {
    const MEMBERS = ["manager", "employee", "peer", "outsider", "outsiderManager", "otherManager", "otherEmployee"];
    const openSessions = async () => Object.fromEntries(await Promise.all(MEMBERS.map(async (name) => [name, await h.seedSession(who[name], { checkedInHoursAgo: 3 })])));

    test("the cells: nobody and a bad token 401, SUPER_ADMIN, ADMIN and another Organization's ADMIN 403 - and every open session stays open", async () => {
      await openSessions();
      await assertRefused([...NOBODY, ["superAdmin", 403, FORBIDDEN], ["admin", 403, FORBIDDEN], ["otherAdmin", 403, FORBIDDEN]], "post", CHECK_OUT);
      assert.equal(await h.ctx.prisma.attendance.count({ where: { checkOutAt: null } }), 7);
    });

    test("positive controls: each member closes THEIR OWN session (200, voided false), the others stay open, and the event is theirs", async () => {
      const open = await openSessions();
      for (const name of MEMBERS) {
        const user = who[name];
        const res = await send(name, "post", CHECK_OUT);
        assert.equal(res.status, 200, describeAnswer(name, res));
        assert.equal(res.body.id, open[name].id, name);
        assert.equal(res.body.voided, false, name);
        assert.notEqual(res.body.checkOutAt, null);
        const [event, ...more] = await audits({ action: "ATTENDANCE_CHECKED_OUT", subjectUserId: user.id });
        assert.equal(more.length, 0, name);
        assert.deepEqual([event.actorId, event.entityId], [user.id, open[name].id], name);
        const stillOpen = await h.ctx.prisma.attendance.findMany({ where: { checkOutAt: null }, select: { userId: true } });
        assert.ok(!stillOpen.some((row) => row.userId === user.id), `${name} is closed`);
      }
      assert.equal(await h.ctx.prisma.attendance.count({ where: { checkOutAt: null } }), 0);
    });
  });

  // ================================================================ GET /me ==================================================================================
  describe("GET /api/attendance/me", () => {
    test("the cells: nobody and a bad token 401, SUPER_ADMIN, ADMIN and another Organization's ADMIN 403 (they have no attendance of their own)", async () => {
      await seedBook();
      await assertRefused([...NOBODY, ["superAdmin", 403, FORBIDDEN], ["admin", 403, FORBIDDEN], ["otherAdmin", 403, FORBIDDEN]], "get", ME);
      await assertRefused([["admin", 403, FORBIDDEN], ["superAdmin", 403, FORBIDDEN]], "get", `${ME}?includeVoided=true&page=1&limit=5`);
    });

    test("positive controls: a MANAGER and an EMPLOYEE read exactly their own sessions - never a colleague's, never another Organization's - with a total that counts the same set", async () => {
      const book = await seedBook();
      for (const [name, own] of [["employee", book.employee], ["peer", book.peer], ["manager", book.manager], ["outsider", book.outsider], ["outsiderManager", book.outsiderManager], ["otherManager", book.otherManager], ["otherEmployee", book.otherEmployee]]) {
        const res = await send(name, "get", ME);
        assert.equal(res.status, 200, describeAnswer(name, res));
        assert.deepEqual(Object.keys(res.body).sort(), ["data", "meta"]);
        assert.deepEqual(ids(res), [own.id], name);
        assert.ok(res.body.data.every((row) => row.userId === who[name].id), name);
        assert.deepEqual([res.body.meta.total, res.body.meta.page, res.body.meta.limit, res.body.meta.totalPages], [1, 1, 20, 1], name);
      }
    });

    test("includeVoided on /me: an EMPLOYEE sees their own voided session (with when and why), a MANAGER never does (I2), and nobody sees another person's", async () => {
      const book = await seedBook();
      const peer = await send("peer", "get", `${ME}?includeVoided=true`);
      assert.deepEqual(ids(peer), sortIds(book.peer, book.peerVoided));
      const voided = peer.body.data.find((row) => row.id === book.peerVoided.id);
      assert.deepEqual([voided.voidReason, typeof voided.voidedAt], ["ACCIDENTAL_CHECK_OUT", "string"]);
      assert.equal(peer.body.meta.total, 2);
      assert.deepEqual(ids(await send("peer", "get", ME)), [book.peer.id], "not asked for: not shown");

      const manager = await send("manager", "get", `${ME}?includeVoided=true`);
      assert.deepEqual(ids(manager), [book.manager.id], "the manager's own voided session is not shown to the manager");
      assert.equal(manager.body.meta.total, 1);
      assert.ok(manager.body.data.every((row) => !("voidedAt" in row) && !("voidReason" in row)));

      assert.deepEqual(ids(await send("otherEmployee", "get", `${ME}?includeVoided=true`)), sortIds(book.otherEmployee, book.otherEmployeeVoided));
      assert.deepEqual(ids(await send("employee", "get", `${ME}?includeVoided=true`)), [book.employee.id], "an employee without a voided session sees no one else's");
    });
  });

  // ================================================================ GET / and GET /?includeVoided=true ======================================================
  describe("GET /api/attendance (the attendance of others)", () => {
    const REFUSED = [
      ...NOBODY,
      ["superAdmin", 403, FORBIDDEN],
      ["employee", 403, FORBIDDEN],
      ["peer", 403, FORBIDDEN],
      ["outsider", 403, FORBIDDEN],
      ["otherEmployee", 403, FORBIDDEN],
    ];

    test("the cells, with and without includeVoided=true: nobody and a bad token 401; SUPER_ADMIN and every EMPLOYEE (of either Organization) 403", async () => {
      await seedBook();
      await assertRefused(REFUSED, "get", TEAM);
      await assertRefused(REFUSED, "get", `${TEAM}?includeVoided=true`);
      await assertRefused(REFUSED, "get", `${TEAM}?includeVoided=true&userId=${w.employee.id}&organizationId=${w.organization.id}&page=1&limit=100&from=2020-01-01&to=2030-01-01`);
    });

    test("an ADMIN reads EVERY non-voided session of their Organization and none of another's; the total is that set", async () => {
      const book = await seedBook();
      const res = await send("admin", "get", TEAM);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(ids(res), sortIds(book.employee, book.peer, book.manager, book.outsider, book.outsiderManager));
      assert.equal(res.body.meta.total, 5);
      const foreign = await send("otherAdmin", "get", TEAM);
      assert.deepEqual(ids(foreign), sortIds(book.otherManager, book.otherEmployee));
      assert.equal(foreign.body.meta.total, 2);
    });

    test("an ADMIN with includeVoided=true also reads the voided sessions of THEIR Organization - with when and why - and still none of another's", async () => {
      const book = await seedBook();
      const res = await send("admin", "get", `${TEAM}?includeVoided=true`);
      assert.deepEqual(ids(res), sortIds(book.employee, book.peer, book.manager, book.outsider, book.outsiderManager, book.peerVoided, book.managerVoided));
      assert.equal(res.body.meta.total, 7);
      for (const voided of [book.peerVoided, book.managerVoided]) {
        const row = res.body.data.find((r) => r.id === voided.id);
        assert.deepEqual([row.voidReason, typeof row.voidedAt], ["ACCIDENTAL_CHECK_OUT", "string"]);
      }
      const foreign = await send("otherAdmin", "get", `${TEAM}?includeVoided=true`);
      assert.deepEqual(ids(foreign), sortIds(book.otherManager, book.otherEmployee, book.otherEmployeeVoided));
      assert.ok(!ids(foreign).includes(book.peerVoided.id));
      assert.equal(ids(await send("admin", "get", `${TEAM}?includeVoided=false`)).length, 5, "false is false");
    });

    test("a MANAGER reads their own sessions and the EMPLOYEES' of their subtree (I1) - not another manager's, not another unit's, not another Organization's - and NEVER a voided one, asked for or not (I2)", async () => {
      const book = await seedBook();
      for (const query of ["", "?includeVoided=true", "?includeVoided=true&userId=" + w.peer.id]) {
        const res = await send("manager", "get", `${TEAM}${query}`);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const expected = query.includes("userId") ? [book.peer.id] : sortIds(book.manager, book.employee, book.peer);
        assert.deepEqual(ids(res), expected, query || "(plain)");
        assert.equal(res.body.meta.total, expected.length, `${query || "(plain)"}: the total counts the same set`);
        assert.ok(res.body.data.every((row) => !("voidedAt" in row) && !("voidReason" in row)), "no voiding column");
      }
      assert.deepEqual(ids(await send("outsiderManager", "get", `${TEAM}?includeVoided=true`)), sortIds(book.outsiderManager, book.outsider));
      assert.deepEqual(ids(await send("otherManager", "get", `${TEAM}?includeVoided=true`)), sortIds(book.otherManager, book.otherEmployee), "the other Organization's manager: their own and their employee's, voided or not");
    });

    test("a filter can only NARROW: userId of a person outside the caller's scope - another unit, another manager, another Organization - is an empty page, never that person's sessions", async () => {
      const book = await seedBook();
      const empty = async (name, userId) => {
        const res = await send(name, "get", `${TEAM}?userId=${userId}&includeVoided=true`);
        assert.equal(res.status, 200, describeAnswer(name, res));
        assert.deepEqual([res.body.data, res.body.meta.total], [[], 0], `${name} asking for ${userId}`);
      };
      await empty("admin", o.employee.id);
      await empty("admin", UNKNOWN_ID);
      await empty("manager", w.outsider.id);
      await empty("manager", w.outsiderManager.id);
      await empty("manager", o.employee.id);
      await empty("otherAdmin", w.employee.id);
      await empty("otherManager", w.manager.id);
      assert.deepEqual(ids(await send("admin", "get", `${TEAM}?userId=${w.outsider.id}`)), [book.outsider.id], "within their Organization an ADMIN may name anyone");
    });

    test("naming an Organization: your own is harmless, any other is 403 FORBIDDEN (ADMIN or MANAGER) - and the platform identity and an EMPLOYEE are refused first, by their role", async () => {
      await seedBook();
      for (const [name, own, other] of [["admin", w.organization.id, o.organization.id], ["manager", w.organization.id, o.organization.id], ["otherAdmin", o.organization.id, w.organization.id], ["otherManager", o.organization.id, w.organization.id]]) {
        assert.equal((await send(name, "get", `${TEAM}?organizationId=${own}`)).status, 200, `${name}: own`);
        const refused = await send(name, "get", `${TEAM}?organizationId=${other}`);
        assert.deepEqual([refused.status, refused.body.error.code], [403, FORBIDDEN], `${name}: another Organization's`);
      }
      await assertRefused(
        [["superAdmin", 403, FORBIDDEN], ["employee", 403, FORBIDDEN], ["otherEmployee", 403, FORBIDDEN], ["anonymous", 401, UNAUTHENTICATED]],
        "get",
        `${TEAM}?organizationId=${o.organization.id}`,
      );
    });
  });

  // ================================================================ PATCH /:id ===============================================================================
  describe("PATCH /api/attendance/:id (a correction)", () => {
    const fix = (session, hours = 5) => ({ checkOutAt: new Date(session.checkInAt.getTime() + hours * h.HOUR).toISOString(), reason: "A reasoned correction" });

    test("the cells: ONLY an ADMIN of the session's Organization corrects. Nobody 401; SUPER_ADMIN, MANAGER, EMPLOYEE - own session or anyone's, own subtree or not - 403; another Organization's ADMIN 404 as for an unknown id", async () => {
      const book = await seedBook();
      const sessions = [book.employee, book.manager, book.peer, book.otherEmployee];
      const routeRefusals = [...NOBODY, ["superAdmin", 403, FORBIDDEN], ["manager", 403, FORBIDDEN], ["employee", 403, FORBIDDEN], ["peer", 403, FORBIDDEN], ["outsider", 403, FORBIDDEN], ["outsiderManager", 403, FORBIDDEN], ["otherManager", 403, FORBIDDEN], ["otherEmployee", 403, FORBIDDEN]];
      for (const session of sessions) await assertRefused(routeRefusals, "patch", `${TEAM}/${session.id}`, { body: fix(session) });

      // the other Organization's ADMIN, against the first Organization's sessions: 404 - and the policy RECORDS it (one row each); the ADMIN of the first, against the other's, likewise
      const unknown = await send("admin", "patch", `${TEAM}/${UNKNOWN_ID}`, fix(book.employee));
      await assertRefused([["otherAdmin", 404, NOT_FOUND]], "patch", `${TEAM}/${book.employee.id}`, { body: fix(book.employee), denied: 1 });
      await assertRefused([["otherAdmin", 404, NOT_FOUND]], "patch", `${TEAM}/${book.manager.id}`, { body: fix(book.manager), denied: 1 });
      await assertRefused([["admin", 404, NOT_FOUND]], "patch", `${TEAM}/${book.otherEmployee.id}`, { body: fix(book.otherEmployee), denied: 1 });
      const cross = await send("otherAdmin", "patch", `${TEAM}/${book.employee.id}`, fix(book.employee));
      const bare = (res) => [res.status, res.body.error.code, res.body.error.message, res.body.error.details]; // the request id is per request: the only thing that may differ
      assert.deepEqual(bare(cross), bare(unknown), "indistinguishable from an id that does not exist");
      assert.equal(unknown.status, 404);

      const recorded = await denials();
      assert.equal(recorded.length, 4, "the three above, and the one just made");
      assert.ok(recorded.every((row) => row.action === "ATTENDANCE_CORRECTION_DENIED" && row.reason === "CROSS_ORGANIZATION"), JSON.stringify(recorded.map((row) => [row.action, row.reason])));
      assert.deepEqual(recorded.map((row) => [row.actorId, row.organizationId, row.entityId]), [
        [o.admin.id, o.organization.id, book.employee.id],
        [o.admin.id, o.organization.id, book.manager.id],
        [w.admin.id, w.organization.id, book.otherEmployee.id],
        [o.admin.id, o.organization.id, book.employee.id],
      ], "who asked, from which Organization, about which session");
    });

    test("the role is judged BEFORE the request: an EMPLOYEE or a MANAGER with an invalid body or a malformed id is 403 (not 400); an ADMIN with the same is 400 - and a valid correction is 200", async () => {
      const book = await seedBook();
      const bad = { checkOutAt: "yesterday", reason: "x", userId: w.manager.id };
      for (const name of ["employee", "manager", "peer", "otherManager"]) {
        for (const [route, body] of [[`${TEAM}/${book.employee.id}`, bad], [`${TEAM}/not-a-uuid`, fix(book.employee)], [`${TEAM}/${book.employee.id}`, undefined]]) {
          const res = await send(name, "patch", route, body);
          assert.deepEqual([res.status, res.body.error.code], [403, FORBIDDEN], `${name} ${route}`);
        }
      }
      for (const [route, body] of [[`${TEAM}/${book.employee.id}`, bad], [`${TEAM}/not-a-uuid`, fix(book.employee)], [`${TEAM}/${book.employee.id}`, undefined]]) {
        const res = await send("admin", "patch", route, body);
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], route);
      }
      const ok = await send("admin", "patch", `${TEAM}/${book.employee.id}`, fix(book.employee));
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
    });

    test("positive control: the ADMIN's correction changes the session and writes ONE ATTENDANCE_CORRECTED row naming the ADMIN as the actor - the refused attempts before it wrote none", async () => {
      const book = await seedBook();
      for (const name of ["employee", "manager", "otherManager", "superAdmin"]) await send(name, "patch", `${TEAM}/${book.employee.id}`, fix(book.employee));
      assert.equal(await successEvents(), 0);
      const res = await send("admin", "patch", `${TEAM}/${book.employee.id}`, fix(book.employee, 6));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.checkOutAt, fix(book.employee, 6).checkOutAt);
      const [event, ...more] = await audits({ action: "ATTENDANCE_CORRECTED" });
      assert.equal(more.length, 0);
      assert.deepEqual([event.actorId, event.organizationId, event.entityId, event.subjectUserId], [w.admin.id, w.organization.id, book.employee.id, w.employee.id]);
      assert.equal(await successEvents(), 1);
    });

    test("an EMPLOYEE or a MANAGER cannot CLOSE their own open session through a correction either: 403, the session stays open, nothing is written", async () => {
      const open = { employee: await h.seedSession(w.employee, { checkedInHoursAgo: 3 }), manager: await h.seedSession(w.manager, { checkedInHoursAgo: 3 }) };
      for (const name of ["employee", "manager"]) {
        await assertRefused([[name, 403, FORBIDDEN]], "patch", `${TEAM}/${open[name].id}`, { body: fix(open[name], 1) });
        assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: open[name].id } })).checkOutAt, null, `${name}'s session is still open`);
      }
    });
  });

  // ================================================================ the SERVICE decides again =================================================================
  describe("the service refuses the same callers when they get past the route - and the policy writes down who asked, about what, and which rule said no", () => {
    const denialOf = async (action, actor) => {
      const rows = await audits({ action, actorId: actor.id });
      assert.equal(rows.length, 1, `${action} by ${actor.role}`);
      return rows[0];
    };

    test("check-in and check-out: SUPER_ADMIN, ADMIN and another Organization's ADMIN -> 403 FORBIDDEN, rule NOT_A_MEMBER, audited as the caller about the caller - no session, no event of success", async () => {
      await seedBook();
      const attendanceBefore = JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }));
      for (const [actionName, call, action] of [["check-in", service.checkIn, "ATTENDANCE_CHECK_IN_DENIED"], ["check-out", service.checkOut, "ATTENDANCE_CHECK_OUT_DENIED"]]) {
        for (const user of [w.superAdmin, w.admin, o.admin]) {
          await assert.rejects(call(asActor(user)), (err) => err.status === 403 && err.code === FORBIDDEN && err.auditReason === "NOT_A_MEMBER", `${actionName} ${user.role}`);
          const row = await denialOf(action, user);
          assert.deepEqual(
            [row.entity, row.entityId, row.subjectUserId, row.organizationId, row.reason, row.before, row.after],
            ["User", user.id, user.id, user.organizationId ?? null, "NOT_A_MEMBER", null, null],
            `${actionName} ${user.role}: the caller is the entity; the Organization is the one the caller belongs to (none for the platform identity); no before, no after`,
          );
        }
      }
      assert.equal(JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })), attendanceBefore, "no session was created, none was closed");
      assert.equal(await successEvents(), 0);
    });

    test("correction: MANAGER, EMPLOYEE and SUPER_ADMIN of either Organization -> 403, rule NOT_AN_ORGANIZATION_ADMIN; another Organization's ADMIN -> 404, rule CROSS_ORGANIZATION - each audited, and NOTHING OF THE REQUEST is in the row", async () => {
      const book = await seedBook();
      const body = { checkOutAt: new Date(book.employee.checkInAt.getTime() + 5 * h.HOUR), reason: "Highly-recognisable-reason-text-9a7c" };
      const before = JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }));
      const cells = [
        [w.manager, 403, "NOT_AN_ORGANIZATION_ADMIN"],
        [w.employee, 403, "NOT_AN_ORGANIZATION_ADMIN"],
        [w.peer, 403, "NOT_AN_ORGANIZATION_ADMIN"],
        [w.outsiderManager, 403, "NOT_AN_ORGANIZATION_ADMIN"],
        [o.manager, 403, "NOT_AN_ORGANIZATION_ADMIN"],
        [o.employee, 403, "NOT_AN_ORGANIZATION_ADMIN"],
        [w.superAdmin, 403, "NOT_AN_ORGANIZATION_ADMIN"],
        [o.admin, 404, "CROSS_ORGANIZATION"],
      ];
      for (const [user, status, rule] of cells) {
        await assert.rejects(service.correctAttendance(asActor(user), book.employee.id, body), (err) => err.status === status && err.auditReason === rule, `${user.role} of ${user.organizationId}`);
        const row = await denialOf("ATTENDANCE_CORRECTION_DENIED", user);
        assert.deepEqual(
          [row.entity, row.entityId, row.subjectUserId, row.organizationId, row.reason, row.before, row.after],
          ["Attendance", book.employee.id, w.employee.id, user.organizationId ?? null, rule, null, null],
          `${user.role}`,
        );
        const text = JSON.stringify(row);
        assert.ok(!text.includes("recognisable"), "the reason the caller wrote is not stored");
        assert.ok(!text.includes(body.checkOutAt.toISOString()), "nor the time they asked for");
        assert.ok(!/password|token|secret|hash/i.test(text), "no secret");
      }
      assert.equal(JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })), before);
      assert.equal(await successEvents(), 0);
      assert.equal((await denials()).length, cells.length);
    });

    test("correction of an id that does not exist is a plain 404 (there is no record to attach a refusal to: nothing is audited)", async () => {
      await assert.rejects(service.correctAttendance(asActor(w.admin), UNKNOWN_ID, { checkOutAt: new Date(), reason: "No such session" }), (err) => err.status === 404 && err.code === NOT_FOUND);
      assert.equal((await denials()).length, 0);
    });

    test("the lists: GET /me for an ADMIN or SUPER_ADMIN -> NOT_A_MEMBER; GET / for an EMPLOYEE or SUPER_ADMIN -> NOT_ALLOWED_TO_LIST_ATTENDANCE; naming another Organization -> CROSS_ORGANIZATION. Reads change and write nothing", async () => {
      await seedBook();
      const before = await h.snapshot({ ignoreDenials: true });
      const refused = async (fn, status, rule) => assert.rejects(fn(), (err) => err.status === status && err.code === FORBIDDEN && err.auditReason === rule, rule);
      for (const user of [w.admin, w.superAdmin, o.admin]) await refused(() => service.listMine(asActor(user), { page: 1, limit: 20 }), 403, "NOT_A_MEMBER");
      for (const user of [w.employee, w.peer, o.employee, w.superAdmin]) await refused(() => service.listTeam(asActor(user), { page: 1, limit: 20 }), 403, "NOT_ALLOWED_TO_LIST_ATTENDANCE");
      for (const user of [w.admin, w.manager]) await refused(() => service.listTeam(asActor(user), { page: 1, limit: 20, organizationId: o.organization.id }), 403, "CROSS_ORGANIZATION");
      for (const user of [o.admin, o.manager]) await refused(() => service.listTeam(asActor(user), { page: 1, limit: 20, organizationId: w.organization.id }), 403, "CROSS_ORGANIZATION");
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "a refused read changes nothing");
      assert.equal(await successEvents(), 0);
    });
  });

  // ================================================================ the order of the gates ===================================================================
  describe("the order of the gates: authentication, then the role, then the module, then the request, then the record", () => {
    test("with the module switched OFF for an Organization: a role that may not call the route is told so (403 FORBIDDEN), a role that may is told MODULE_NOT_AVAILABLE - on every endpoint - and the other Organization is unaffected", async () => {
      const book = await seedBook();
      const off = await h.req(w.superAdmin, "put", `/api/organizations/${w.organization.id}/modules/ATTENDANCE`, { isEnabled: false });
      assert.equal(off.status, 200, JSON.stringify(off.body));
      const bad = { checkOutAt: "not a time", reason: "x", userId: "y" }; // invalid on purpose: the gate must answer before the validation does
      const cells = [
        // [identity, method, route, body, status, code]
        ["anonymous", "post", CHECK_IN, undefined, 401, UNAUTHENTICATED],
        ["superAdmin", "post", CHECK_IN, undefined, 403, FORBIDDEN],
        ["admin", "post", CHECK_IN, undefined, 403, FORBIDDEN],
        ["manager", "post", CHECK_IN, undefined, 403, MODULE],
        ["employee", "post", CHECK_IN, undefined, 403, MODULE],
        ["admin", "post", CHECK_OUT, undefined, 403, FORBIDDEN],
        ["manager", "post", CHECK_OUT, undefined, 403, MODULE],
        ["employee", "post", CHECK_OUT, undefined, 403, MODULE],
        ["admin", "get", ME, undefined, 403, FORBIDDEN],
        ["manager", "get", ME, undefined, 403, MODULE],
        ["employee", "get", `${ME}?includeVoided=true`, undefined, 403, MODULE],
        ["employee", "get", `${ME}?page=0`, undefined, 403, MODULE], // an invalid query: still the gate first
        ["employee", "get", TEAM, undefined, 403, FORBIDDEN],
        ["superAdmin", "get", TEAM, undefined, 403, FORBIDDEN],
        ["admin", "get", TEAM, undefined, 403, MODULE],
        ["manager", "get", `${TEAM}?includeVoided=true`, undefined, 403, MODULE],
        ["admin", "get", `${TEAM}?page=0&limit=1000`, undefined, 403, MODULE],
        ["employee", "patch", `${TEAM}/${book.employee.id}`, bad, 403, FORBIDDEN],
        ["manager", "patch", `${TEAM}/${book.employee.id}`, bad, 403, FORBIDDEN],
        ["admin", "patch", `${TEAM}/${book.employee.id}`, { checkOutAt: new Date(book.employee.checkInAt.getTime() + 5 * h.HOUR).toISOString(), reason: "Module is off" }, 403, MODULE],
        ["admin", "patch", `${TEAM}/${book.employee.id}`, bad, 403, MODULE],
        ["admin", "patch", `${TEAM}/not-a-uuid`, bad, 403, MODULE],
        ["admin", "patch", `${TEAM}/${UNKNOWN_ID}`, bad, 403, MODULE], // not even "no such record": the module answers first
      ];
      const before = await h.snapshot({ ignoreDenials: true });
      for (const [name, method, route, body, status, code] of cells) {
        const res = await send(name, method, route, body);
        assert.deepEqual([res.status, res.body?.error?.code], [status, code], `${name} ${method} ${route}: ${JSON.stringify(res.body)}`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing changed");
      assert.equal((await denials()).length, 0, "a refusal of the route is not audited");

      // another Organization has its module: its people work, and its ADMIN still cannot touch the first Organization's session (404, not 403: THEIR gate is open)
      assert.equal((await send("otherEmployee", "post", CHECK_IN)).status, 201);
      assert.equal((await send("otherAdmin", "get", TEAM)).status, 200);
      const cross = await send("otherAdmin", "patch", `${TEAM}/${book.employee.id}`, { checkOutAt: new Date(book.employee.checkInAt.getTime() + 5 * h.HOUR).toISOString(), reason: "Another Organization" });
      assert.deepEqual([cross.status, cross.body.error.code], [404, NOT_FOUND]);
    });

    test("the service asks again: with the module OFF every operation is refused MODULE_NOT_AVAILABLE and the policy writes it down (check-in, check-out, correction); reads are refused and change nothing", async () => {
      const book = await seedBook();
      await h.seedSession(w.employee, { checkedInHoursAgo: 3 }); // something to close
      assert.equal((await h.req(w.superAdmin, "put", `/api/organizations/${w.organization.id}/modules/ATTENDANCE`, { isEnabled: false })).status, 200);
      const before = await h.snapshot({ ignoreDenials: true });
      const unavailable = (err) => err.status === 403 && err.code === MODULE && err.auditReason === "MODULE_NOT_AVAILABLE";
      await assert.rejects(service.checkIn(asActor(w.manager)), unavailable);
      await assert.rejects(service.checkOut(asActor(w.employee)), unavailable);
      await assert.rejects(service.correctAttendance(asActor(w.admin), book.employee.id, { checkOutAt: new Date(book.employee.checkInAt.getTime() + 5 * h.HOUR), reason: "Module is off" }), unavailable);
      await assert.rejects(service.listMine(asActor(w.employee), { page: 1, limit: 20 }), unavailable);
      await assert.rejects(service.listTeam(asActor(w.admin), { page: 1, limit: 20 }), unavailable);
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      const rows = await denials();
      assert.deepEqual(rows.map((r) => [r.action, r.actorId, r.organizationId, r.reason, r.before, r.after]), [
        ["ATTENDANCE_CHECK_IN_DENIED", w.manager.id, w.organization.id, "MODULE_NOT_AVAILABLE", null, null],
        ["ATTENDANCE_CHECK_OUT_DENIED", w.employee.id, w.organization.id, "MODULE_NOT_AVAILABLE", null, null],
        ["ATTENDANCE_CORRECTION_DENIED", w.admin.id, w.organization.id, "MODULE_NOT_AVAILABLE", null, null],
      ]);
      assert.equal(await successEvents(), 0);
    });
  });

  // ================================================================ inactive accounts, units, Organizations ==================================================
  describe("an inactive account, unit or Organization", () => {
    test("an INACTIVE account: its token stops working on EVERY endpoint (401), the others of its unit are unaffected - and the service, if reached, refuses the check-in with rule INACTIVE_ACCOUNT, audited", async () => {
      await seedBook();
      const deactivated = await h.req(w.admin, "delete", `/api/users/${w.employee.id}`);
      assert.ok(deactivated.status < 300, JSON.stringify(deactivated.body));
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } })).isActive, false);
      const before = await h.snapshot({ ignoreDenials: true });
      for (const [method, route, body] of [["post", CHECK_IN], ["post", CHECK_OUT], ["get", ME], ["get", TEAM], ["patch", `${TEAM}/${UNKNOWN_ID}`, { checkOutAt: new Date().toISOString(), reason: "Inactive" }]]) {
        const res = await send("employee", method, route, body);
        assert.deepEqual([res.status, res.body.error.code], [401, UNAUTHENTICATED], `${method} ${route}`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      assert.equal((await send("peer", "post", CHECK_IN)).status, 201, "a colleague in the same unit is unaffected");

      await assert.rejects(service.checkIn(asActor(w.employee)), (err) => err.status === 403 && err.code === FORBIDDEN && err.auditReason === "INACTIVE_ACCOUNT");
      const [row] = await audits({ action: "ATTENDANCE_CHECK_IN_DENIED", actorId: w.employee.id });
      assert.deepEqual([row.reason, row.organizationId, row.subjectUserId, row.before, row.after], ["INACTIVE_ACCOUNT", w.organization.id, w.employee.id, null, null]);
      assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: w.employee.id, checkOutAt: null } }), 0);
    });

    test("an INACTIVE Organization: EVERYBODY in it - the ADMIN too - is 401 on every endpoint; the other Organization is unaffected; the service refuses the check-in (INACTIVE_ORGANIZATION, audited)", async () => {
      await seedBook();
      assert.equal((await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`)).status, 200);
      const before = await h.snapshot({ ignoreDenials: true });
      for (const name of ["admin", "manager", "employee", "peer", "outsider", "outsiderManager"]) {
        for (const [method, route] of [["post", CHECK_IN], ["post", CHECK_OUT], ["get", ME], ["get", TEAM], ["patch", `${TEAM}/${UNKNOWN_ID}`]]) {
          const res = await send(name, method, route, method === "patch" ? { checkOutAt: new Date().toISOString(), reason: "Inactive" } : undefined);
          assert.deepEqual([res.status, res.body.error.code], [401, UNAUTHENTICATED], `${name} ${method} ${route}`);
        }
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      assert.equal((await send("otherEmployee", "post", CHECK_IN)).status, 201, "another Organization works");
      assert.equal((await send("otherAdmin", "get", TEAM)).status, 200);

      await assert.rejects(service.checkIn(asActor(w.employee)), (err) => err.status === 403 && err.auditReason === "INACTIVE_ORGANIZATION");
      const [row] = await audits({ action: "ATTENDANCE_CHECK_IN_DENIED", actorId: w.employee.id });
      assert.deepEqual([row.reason, row.organizationId, row.before, row.after], ["INACTIVE_ORGANIZATION", w.organization.id, null, null]);
    });

    test("an INACTIVE unit (an operator left the employee in it): the route's answer to the check-in is 403 and it is AUDITED (rule INACTIVE_UNIT); every other endpoint, and everybody else, is unaffected", async () => {
      const book = await seedBook();
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, w.units.sales.id);
      const before = await h.snapshot({ ignoreDenials: true });
      for (const name of ["employee", "peer", "manager"]) {
        const res = await send(name, "post", CHECK_IN);
        assert.deepEqual([res.status, res.body.error.code], [403, FORBIDDEN], name);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "no session was created");
      const rows = await denials();
      assert.deepEqual(rows.map((r) => [r.action, r.actorId, r.reason, r.organizationId, r.before, r.after]).sort(), [
        ["ATTENDANCE_CHECK_IN_DENIED", w.employee.id, "INACTIVE_UNIT", w.organization.id, null, null],
        ["ATTENDANCE_CHECK_IN_DENIED", w.manager.id, "INACTIVE_UNIT", w.organization.id, null, null],
        ["ATTENDANCE_CHECK_IN_DENIED", w.peer.id, "INACTIVE_UNIT", w.organization.id, null, null],
      ].sort());
      assert.equal((await send("outsider", "post", CHECK_IN)).status, 201, "a unit that is active is unaffected");
      assert.equal((await send("employee", "get", ME)).status, 200, "history stays readable");
      assert.ok(ids(await send("admin", "get", TEAM)).includes(book.employee.id), "the ADMIN still reads the unit's sessions");
    });

    test("a member WITHOUT a unit cannot start a session: the database does not let such an active account exist, so the service's own refusal (NO_UNIT) is a second line of defence that real data never reaches", async () => {
      const error = await h.failure(h.exec(`UPDATE "User" SET "orgUnitId" = NULL WHERE "id" = $1`, w.employee.id));
      assert.equal(error?.code, "23514", `PostgreSQL refuses it: ${error?.message}`);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } })).orgUnitId, w.units.sales.id, "unchanged");
      assert.equal((await send("employee", "post", CHECK_IN)).status, 201, "and the account still checks in");
    });
  });

  // ================================================================ nothing in the request is believed ========================================================
  describe("no id, role or Organization in a body or a query is believed", () => {
    test("check-in: a body naming another user, a session, an Organization, a unit, a role or a time records the CALLER's own session, in the CALLER's unit, at the database's time", async () => {
      const hostile = { userId: w.peer.id, sessionId: UNKNOWN_ID, organizationId: o.organization.id, orgUnitId: w.units.ops.id, role: "ADMIN", checkInAt: "2000-01-01T00:00:00Z", workDate: "2000-01-01", timeZoneSnapshot: "Asia/Tokyo", voidedAt: "2000-01-01T00:00:00Z" };
      const res = await send("employee", "post", CHECK_IN, hostile);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.userId, w.employee.id);
      assert.equal(res.body.orgUnitId, w.units.sales.id);
      assert.equal(res.body.timeZoneSnapshot, "UTC");
      assert.ok(Math.abs(Date.parse(res.body.checkInAt) - Date.now()) < 60_000, "the database's clock, not the body's");
      assert.equal(res.body.workDate.slice(0, 10) === "2000-01-01", false);
      const all = await h.ctx.prisma.attendance.findMany();
      assert.deepEqual(all.map((row) => [row.userId, row.organizationId, row.orgUnitId, row.voidedAt]), [[w.employee.id, w.organization.id, w.units.sales.id, null]]);
    });

    test("check-out: a body or a query naming another user or session closes only the CALLER's own open session; with none of their own the answer is 409 NOT_CHECKED_IN and the named session stays open", async () => {
      const peerOpen = await h.seedSession(w.peer, { checkedInHoursAgo: 3 });
      const hostile = { userId: w.peer.id, sessionId: peerOpen.id, id: peerOpen.id, organizationId: w.organization.id };
      const none = await send("employee", "post", `${CHECK_OUT}?userId=${w.peer.id}&sessionId=${peerOpen.id}`, hostile);
      assert.deepEqual([none.status, none.body.error.code], [409, "NOT_CHECKED_IN"]);
      assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: peerOpen.id } })).checkOutAt, null, "the colleague's session is untouched");

      const own = await h.seedSession(w.employee, { checkedInHoursAgo: 4 });
      const res = await send("employee", "post", `${CHECK_OUT}?userId=${w.peer.id}`, hostile);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.id, own.id);
      assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: peerOpen.id } })).checkOutAt, null, "still the colleague's, still open");
      assert.deepEqual((await audits({ action: "ATTENDANCE_CHECKED_OUT" })).map((row) => [row.actorId, row.entityId]), [[w.employee.id, own.id]]);
    });

    test("/me: userId and organizationId in the query never widen it - the caller's own sessions, whoever and wherever is named", async () => {
      const book = await seedBook();
      for (const query of [`userId=${w.peer.id}`, `userId=${o.employee.id}`, `organizationId=${o.organization.id}`, `userId=${w.manager.id}&organizationId=${w.organization.id}&includeVoided=true`]) {
        const res = await send("employee", "get", `${ME}?${query}`);
        assert.equal(res.status, 200, `${query}: ${JSON.stringify(res.body)}`);
        assert.deepEqual(ids(res), [book.employee.id], query);
      }
      const foreign = await send("otherEmployee", "get", `${ME}?userId=${w.employee.id}&organizationId=${w.organization.id}`);
      assert.deepEqual(ids(foreign), [book.otherEmployee.id], "another Organization's employee, naming ours: their own");
    });

    test("a correction: the body cannot say whose session it is, where, or when it began (400, strict), and the URL is the only id - of the caller's own Organization", async () => {
      const book = await seedBook();
      const before = await h.snapshot({ ignoreDenials: true });
      for (const extra of [{ userId: w.manager.id }, { organizationId: o.organization.id }, { orgUnitId: w.units.ops.id }, { workDate: "2000-01-01" }, { checkInAt: "2000-01-01T00:00:00Z" }, { id: book.manager.id }]) {
        const res = await send("admin", "patch", `${TEAM}/${book.employee.id}`, { checkOutAt: new Date(book.employee.checkInAt.getTime() + 5 * h.HOUR).toISOString(), reason: "Extra field", ...extra });
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], JSON.stringify(extra));
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });
  });
});
