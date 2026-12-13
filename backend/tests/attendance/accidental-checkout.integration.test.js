// THE ACCIDENTAL CHECK-OUT (Phase 10), through the real API against a real PostgreSQL. A session that its own employee closes within SystemConfiguration."accidentalCheckoutSeconds"
// (default 10 s, inclusive, to the millisecond) is VOIDED by that very check-out: the row stays as an audit record, every ordinary list, total and status leaves it out, the employee may
// check in again ONCE for that work date (a second short session is an ordinary closed one, a third check-in is refused), nobody changes or deletes it, and who may see it is exactly:
// ADMIN every one of their Organization, EMPLOYEE their own, MANAGER none (their own included: interpretation I2), SUPER_ADMIN none (it has no attendance at all).
//
// The clock is the database's now(): a test cannot choose the instant of a check-out through the API. So the EXACT boundary (10.000 s / 10.001 s) is proved on the table itself
// (tests/database/attendance-void.integration.test.js) and here the API is proved at coarse points (a session aged 3 s is voided, one aged 30 s is not, with the threshold at 10 and at 30).
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");
const { ageOpenSession } = require("./attendance-support");

describe("attendance: the accidental check-out", () => {
  let w;
  let o;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });
  // SystemConfiguration is not emptied by reset(): a test that changes the threshold puts it back
  afterEach(() => setThreshold(10));

  const checkIn = (user) => h.req(user, "post", "/api/attendance/check-in");
  const checkOut = (user) => h.req(user, "post", "/api/attendance/check-out");
  const setThreshold = (seconds) => h.exec(`UPDATE "SystemConfiguration" SET "accidentalCheckoutSeconds" = $1`, seconds);
  const sessions = (user) => h.rows(user.id);
  const audits = (where = {}) => h.ctx.prisma.auditLog.findMany({ where: { entity: "Attendance", ...where }, orderBy: { createdAt: "asc" } });
  const actionsOf = async (user) => (await audits({ subjectUserId: user.id })).map((r) => r.action);
  const ids = (res) => res.body.data.map((s) => s.id);
  // check-in then an immediate check-out: well within the threshold
  const accidental = async (user) => {
    const opened = await checkIn(user);
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const closed = await checkOut(user);
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    return { id: opened.body.id, closed };
  };
  // check-in, a minute of work, check-out: an ordinary session
  const ordinary = async (user, seconds = 60) => {
    const opened = await checkIn(user);
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    await ageOpenSession(user, seconds);
    const closed = await checkOut(user);
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    return { id: opened.body.id, closed };
  };

  describe("the void", () => {
    test("a check-out within the threshold VOIDS the session: the row is kept with voidedAt and the reason code, the response says voided, and ONE audit event records it (not a check-out)", async () => {
      const { id, closed } = await accidental(w.employee);
      assert.equal(closed.body.id, id);
      assert.equal(closed.body.voided, true);
      assert.equal(closed.body.voidReason, "ACCIDENTAL_CHECK_OUT", "an employee is told why");
      assert.ok(closed.body.voidedAt && closed.body.checkOutAt);
      assert.equal(closed.body.autoClosed, false);

      const [row] = await sessions(w.employee);
      assert.equal(row.id, id, "the session stays in the database as the record of what happened");
      assert.ok(row.voidedAt && row.checkOutAt);
      assert.equal(row.voidReason, "ACCIDENTAL_CHECK_OUT");
      assert.equal(row.correctedAt, null);
      assert.equal(row.autoClosed, false);

      assert.deepEqual(await actionsOf(w.employee), ["ATTENDANCE_CHECKED_IN", "ATTENDANCE_VOIDED"], "the check-out is audited as the void it is");
      const [voided] = await audits({ action: "ATTENDANCE_VOIDED" });
      assert.deepEqual([voided.actorId, voided.subjectUserId, voided.organizationId, voided.entityId, voided.reason], [w.employee.id, w.employee.id, w.organization.id, id, "ACCIDENTAL_CHECK_OUT"]);
      assert.equal(voided.before.checkOutAt, null, "before: the open session");
      assert.equal(voided.before.voidedAt, undefined);
      assert.ok(voided.after.checkOutAt && voided.after.voidedAt, "after: closed and voided");
      assert.equal(voided.after.voidReason, "ACCIDENTAL_CHECK_OUT");
      assert.ok(!/passw|hash|token|secret|eyJ/i.test(JSON.stringify([voided.before, voided.after])), "no credential-like text in the event");
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "ATTENDANCE_CHECKED_OUT" } }), 0);
    });

    test("a MANAGER's accidental check-out is voided too, but the answer only says THAT it was (voided: true): when and why are not for a manager (I2)", async () => {
      const { closed } = await accidental(w.manager);
      assert.equal(closed.body.voided, true);
      assert.equal(closed.body.voidedAt, undefined);
      assert.equal(closed.body.voidReason, undefined);
      assert.ok((await sessions(w.manager))[0].voidedAt, "the row is voided all the same");
      assert.deepEqual(await actionsOf(w.manager), ["ATTENDANCE_CHECKED_IN", "ATTENDANCE_VOIDED"]);
    });

    test("an ordinary session is never voided: the answer says voided: false, there is no voidedAt anywhere, and the event is a plain check-out", async () => {
      const { closed } = await ordinary(w.employee, 30);
      assert.equal(closed.body.voided, false);
      assert.equal(closed.body.voidedAt, undefined);
      const [row] = await sessions(w.employee);
      assert.deepEqual([row.voidedAt, row.voidReason], [null, null]);
      assert.deepEqual(await actionsOf(w.employee), ["ATTENDANCE_CHECKED_IN", "ATTENDANCE_CHECKED_OUT"]);
    });

    test("coarse boundary through the API: aged 3 s is voided, aged 30 s is not (threshold 10); the exact 10.000 / 10.001 s is proved on the table in tests/database/attendance-void", async () => {
      const young = await h.createUser("EMPLOYEE", w.units.sales.id);
      assert.equal((await checkIn(young)).status, 201);
      await ageOpenSession(young, 3);
      assert.equal((await checkOut(young)).body.voided, true);
      const old = await h.createUser("EMPLOYEE", w.units.sales.id);
      assert.equal((await checkIn(old)).status, 201);
      await ageOpenSession(old, 30);
      assert.equal((await checkOut(old)).body.voided, false);
    });

    test("the threshold is CONFIGURABLE (SystemConfiguration), read at every check-out: a session aged 20 s is ordinary at 10 s and accidental at 30 s", async () => {
      const first = await h.createUser("EMPLOYEE", w.units.sales.id);
      assert.equal((await checkIn(first)).status, 201);
      await ageOpenSession(first, 20);
      assert.equal((await checkOut(first)).body.voided, false, "threshold 10: 20 s counts");
      await setThreshold(30);
      const second = await h.createUser("EMPLOYEE", w.units.sales.id);
      assert.equal((await checkIn(second)).status, 201);
      await ageOpenSession(second, 20);
      assert.equal((await checkOut(second)).body.voided, true, "threshold 30: 20 s is accidental");
      const third = await h.createUser("EMPLOYEE", w.units.sales.id);
      assert.equal((await checkIn(third)).status, 201);
      await ageOpenSession(third, 40);
      assert.equal((await checkOut(third)).body.voided, false, "and 40 s is not");
    });

    test("a forgotten session closed by the system is an AUTOMATIC closure, never a void - however it is found", async () => {
      await h.seedSession(w.employee, { checkedInHoursAgo: 17 });
      const closed = await checkOut(w.employee);
      assert.equal(closed.status, 200);
      assert.equal(closed.body.autoClosed, true);
      assert.equal(closed.body.voided, false);
      const [row] = await sessions(w.employee);
      assert.equal(row.voidedAt, null);
    });
  });

  describe("a voided session is left out of every list, count and status", () => {
    test("it is not in the employee's list, an ADMIN's list, a MANAGER's list, in no total - while an ordinary session of the same people is", async () => {
      const voided = await accidental(w.employee);
      const kept = await ordinary(w.peer);
      const mineList = await h.req(w.employee, "get", "/api/attendance/me?limit=100");
      assert.deepEqual([ids(mineList), mineList.body.meta.total], [[], 0]);
      for (const actor of [w.admin, w.manager]) {
        const list = await h.req(actor, "get", "/api/attendance?limit=100");
        assert.ok(!ids(list).includes(voided.id), `${actor.role}: not listed`);
        assert.ok(ids(list).includes(kept.id), `${actor.role}: the ordinary one is`);
        assert.equal(list.body.meta.total, 1, `${actor.role}: the total is of the same set`);
        const byEmployee = await h.req(actor, "get", `/api/attendance?userId=${w.employee.id}`);
        assert.equal(byEmployee.body.meta.total, 0, `${actor.role}: filtering by the employee finds nothing`);
      }
      const today = new Date().toISOString().slice(0, 10);
      assert.equal((await h.req(w.employee, "get", `/api/attendance/me?from=${today}&to=${today}`)).body.meta.total, 0, "nor by date");
    });

    test("the STATUS CARD (the newest session of GET /me) does not show it, so the employee is simply not checked in - and can check in again", async () => {
      await accidental(w.employee);
      const card = await h.req(w.employee, "get", "/api/attendance/me?limit=1");
      assert.deepEqual(card.body.data, [], "no session: neither open nor closed");
      assert.equal((await checkIn(w.employee)).status, 201, "the retry");
      const open = await h.req(w.employee, "get", "/api/attendance/me?limit=1");
      assert.equal(open.body.data.length, 1);
      assert.equal(open.body.data[0].checkOutAt, null, "the open session of the retry is the one the card shows");
    });
  });

  describe("who may see a voided session (includeVoided=true)", () => {
    test("an EMPLOYEE sees their OWN voided session (with the reason) and never another employee's; the ordinary ones are listed with it", async () => {
      const mine = await accidental(w.employee);
      const keptOfMine = await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 5 });
      const theirs = await accidental(w.peer);
      const list = await h.req(w.employee, "get", "/api/attendance/me?includeVoided=true&limit=100");
      assert.equal(list.status, 200);
      assert.deepEqual(ids(list).sort(), [mine.id, keptOfMine.id].sort());
      assert.equal(list.body.meta.total, 2);
      const row = list.body.data.find((s) => s.id === mine.id);
      assert.ok(row.voidedAt);
      assert.equal(row.voidReason, "ACCIDENTAL_CHECK_OUT");
      assert.ok(!ids(list).includes(theirs.id));
      const plain = await h.req(w.employee, "get", "/api/attendance/me?includeVoided=false&limit=100");
      assert.deepEqual(ids(plain), [keptOfMine.id], "includeVoided=false is the default");
      assert.equal(plain.body.data[0].voidedAt, undefined, "no void fields on an ordinary list");
    });

    test("an ADMIN sees every voided session of THEIR Organization (employees and managers), and none of another Organization's", async () => {
      const a = await accidental(w.employee);
      const b = await accidental(w.manager);
      const c = await accidental(o.employee);
      const kept = await ordinary(w.peer);
      const mine = await h.req(w.admin, "get", "/api/attendance?includeVoided=true&limit=100");
      assert.deepEqual(ids(mine).sort(), [a.id, b.id, kept.id].sort());
      assert.equal(mine.body.meta.total, 3);
      const voidedRows = mine.body.data.filter((s) => s.voidedAt);
      assert.deepEqual(voidedRows.map((s) => s.voidReason), ["ACCIDENTAL_CHECK_OUT", "ACCIDENTAL_CHECK_OUT"]);
      const theirs = await h.req(o.admin, "get", "/api/attendance?includeVoided=true&limit=100");
      assert.deepEqual(ids(theirs), [c.id]);
      assert.ok(!ids(mine).includes(c.id) && !ids(theirs).includes(a.id));
      const normal = await h.req(w.admin, "get", "/api/attendance?limit=100");
      assert.deepEqual(ids(normal), [kept.id], "without the parameter an ADMIN's list leaves them out too");
    });

    test("a MANAGER never sees a voided session - not an employee's, not their OWN - and asking is not an error, it is simply ignored (I2)", async () => {
      const own = await accidental(w.manager);
      const teams = await accidental(w.employee);
      const kept = await ordinary(w.peer);
      const team = await h.req(w.manager, "get", "/api/attendance?includeVoided=true&limit=100");
      assert.equal(team.status, 200);
      assert.deepEqual(ids(team), [kept.id]);
      assert.equal(team.body.meta.total, 1);
      assert.ok(!ids(team).includes(own.id) && !ids(team).includes(teams.id));
      const me = await h.req(w.manager, "get", "/api/attendance/me?includeVoided=true&limit=100");
      assert.equal(me.status, 200);
      assert.deepEqual([ids(me), me.body.meta.total], [[], 0], "their own voided session is not theirs to see");
    });

    test("a SUPER_ADMIN has no attendance at all, whatever it asks for (403), and an ADMIN has no attendance of their own (403 on /me)", async () => {
      await accidental(w.employee);
      for (const route of ["/api/attendance?includeVoided=true", "/api/attendance/me?includeVoided=true", `/api/attendance?includeVoided=true&organizationId=${w.organization.id}`]) {
        assert.equal((await h.req(w.superAdmin, "get", route)).status, 403, route);
      }
      assert.equal((await h.req(w.admin, "get", "/api/attendance/me?includeVoided=true")).status, 403);
      for (const route of ["check-in", "check-out"]) assert.equal((await h.req(w.superAdmin, "post", `/api/attendance/${route}`)).status, 403);
    });

    test("the parameter is validated like the others: anything but true/false is a 400", async () => {
      assert.equal((await h.req(w.admin, "get", "/api/attendance?includeVoided=maybe")).status, 400);
    });
  });

  describe("one retry, then an ordinary session, then no third attempt", () => {
    test("after a void the employee checks in AGAIN; that second short session is an ORDINARY closed session (not voided); a THIRD check-in is 409 ALREADY_RECORDED_FOR_DATE", async () => {
      const first = await accidental(w.employee);
      const retry = await checkIn(w.employee);
      assert.equal(retry.status, 201, "one retry is allowed");
      assert.notEqual(retry.body.id, first.id);
      const second = await checkOut(w.employee); // again within seconds
      assert.equal(second.status, 200);
      assert.equal(second.body.voided, false, "the second short session of the day is an ordinary one");
      const third = await checkIn(w.employee);
      assert.deepEqual([third.status, third.body.error.code], [409, "ALREADY_RECORDED_FOR_DATE"]);
      assert.match(third.body.error.details.workDate, /^\d{4}-\d{2}-\d{2}$/);

      const rows = await sessions(w.employee);
      assert.equal(rows.length, 2, "nothing was created by the refused attempt");
      assert.deepEqual(rows.map((r) => r.voidedAt !== null), [true, false]);
      assert.deepEqual(await actionsOf(w.employee), ["ATTENDANCE_CHECKED_IN", "ATTENDANCE_VOIDED", "ATTENDANCE_CHECKED_IN", "ATTENDANCE_CHECKED_OUT"]);
      const visible = await h.req(w.employee, "get", "/api/attendance/me?limit=100");
      assert.deepEqual(ids(visible), [retry.body.id], "only the ordinary session is listed");
      const all = await h.req(w.employee, "get", "/api/attendance/me?includeVoided=true&limit=100");
      assert.equal(all.body.meta.total, 2);
    });

    test("an ordinary session first: a check-in the same day is refused (the retry exists only after a VOID)", async () => {
      await ordinary(w.employee);
      const again = await checkIn(w.employee);
      assert.deepEqual([again.status, again.body.error.code], [409, "ALREADY_RECORDED_FOR_DATE"]);
    });

    test("the retry belongs to ONE employee and ONE work date: another employee's void gives this one nothing, and each has their own retry", async () => {
      await accidental(w.employee);
      assert.equal((await checkIn(w.peer)).status, 201, "another employee is unaffected");
      assert.equal((await checkOut(w.peer)).body.voided, true, "their own first accidental session is voided");
      assert.equal((await checkIn(w.peer)).status, 201, "and they have their own retry");
    });

    test("while the retry session is OPEN, a further check-in is the ordinary ALREADY_CHECKED_IN", async () => {
      await accidental(w.employee);
      assert.equal((await checkIn(w.employee)).status, 201);
      const again = await checkIn(w.employee);
      assert.deepEqual([again.status, again.body.error.code], [409, "ALREADY_CHECKED_IN"]);
    });
  });

  describe("a voided session never changes", () => {
    test("an ADMIN cannot correct it (409 ATTENDANCE_VOIDED), another Organization's ADMIN does not even find it (404), a manager and an employee are refused (403): the row and the trail stay as they were", async () => {
      const { id } = await accidental(w.employee);
      const before = JSON.stringify([await h.ctx.prisma.attendance.findMany(), await h.ctx.prisma.auditLog.count()]);
      const body = { checkOutAt: new Date().toISOString(), reason: "Trying to repair a voided session" };
      const byAdmin = await h.req(w.admin, "patch", `/api/attendance/${id}`, body);
      assert.deepEqual([byAdmin.status, byAdmin.body.error.code], [409, "ATTENDANCE_VOIDED"]);
      assert.equal((await h.req(o.admin, "patch", `/api/attendance/${id}`, body)).status, 404);
      assert.equal((await h.req(w.manager, "patch", `/api/attendance/${id}`, body)).status, 403);
      assert.equal((await h.req(w.employee, "patch", `/api/attendance/${id}`, body)).status, 403);
      assert.equal((await h.req(w.superAdmin, "patch", `/api/attendance/${id}`, body)).status, 403);
      const after = JSON.stringify([await h.ctx.prisma.attendance.findMany(), await h.ctx.prisma.auditLog.count({ where: { NOT: { action: { endsWith: "_DENIED" } } } })]);
      assert.equal(after, before.replace(/"\d+\]$/, (m) => m), "sanity"); // the comparison below is the real one
      assert.equal(JSON.stringify(await h.ctx.prisma.attendance.findMany()), JSON.stringify(JSON.parse(before)[0]), "the session is exactly as it was");
    });

    test("a check-out of a voided session is a 409 NOT_CHECKED_IN: there is no open session, and the voided one is not reopened", async () => {
      const { id } = await accidental(w.employee);
      const again = await checkOut(w.employee);
      assert.deepEqual([again.status, again.body.error.code], [409, "NOT_CHECKED_IN"]);
      const [row] = await sessions(w.employee);
      assert.deepEqual([row.id, row.voidedAt !== null], [id, true]);
    });

    test("the cleanup job leaves it alone (it is closed: there is nothing to close) and never voids or changes anything it does not close", async () => {
      const service = require("../../src/modules/attendance/attendance.service.js");
      await accidental(w.employee);
      const before = JSON.stringify(await sessions(w.employee));
      await service.closeStaleSessions();
      assert.equal(JSON.stringify(await sessions(w.employee)), before);
    });
  });

  describe("concurrency", () => {
    test("two simultaneous check-outs of one open session: one 200 and one 409 NOT_CHECKED_IN, the session is voided ONCE, and ONE event is written", async () => {
      for (let round = 0; round < 5; round += 1) {
        const person = await h.createUser("EMPLOYEE", w.units.sales.id);
        assert.equal((await checkIn(person)).status, 201);
        const results = await Promise.all([checkOut(person), checkOut(person), checkOut(person)]);
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409], JSON.stringify(results.map((r) => r.body)));
        assert.ok(results.filter((r) => r.status === 409).every((r) => r.body.error.code === "NOT_CHECKED_IN"));
        assert.equal(results.find((r) => r.status === 200).body.voided, true);
        const rows = await sessions(person);
        assert.equal(rows.length, 1);
        assert.equal(rows.filter((r) => r.voidedAt).length, 1);
        assert.deepEqual(await actionsOf(person), ["ATTENDANCE_CHECKED_IN", "ATTENDANCE_VOIDED"]);
      }
    });

    test("a check-in at the same moment as the accidental check-out of the same employee: at most one open session, at most one voided and one ordinary session, and one audit row for everything that happened", async () => {
      for (let round = 0; round < 4; round += 1) {
        const person = await h.createUser("EMPLOYEE", w.units.sales.id);
        assert.equal((await checkIn(person)).status, 201);
        const results = await Promise.all([checkOut(person), checkIn(person), checkOut(person), checkIn(person)]);
        assert.ok(results.every((r) => [200, 201, 409].includes(r.status)), JSON.stringify(results.map((r) => r.status)));
        const rows = await sessions(person);
        assert.ok(rows.length >= 1 && rows.length <= 2, `rows: ${rows.length}`);
        assert.ok(rows.filter((r) => r.checkOutAt === null).length <= 1, "never two open sessions");
        assert.ok(rows.filter((r) => r.voidedAt).length <= 1, "at most one voided session per work date");
        assert.ok(rows.filter((r) => !r.voidedAt).length <= 1, "at most one non-voided session per work date");
        const actions = await actionsOf(person);
        assert.equal(actions.filter((a) => a === "ATTENDANCE_CHECKED_IN").length, rows.length, "one check-in event for each session");
        assert.equal(actions.filter((a) => a === "ATTENDANCE_VOIDED").length, rows.filter((r) => r.voidedAt).length, "one void event for each voided session");
        assert.equal(actions.filter((a) => a === "ATTENDANCE_CHECKED_OUT").length, rows.filter((r) => r.checkOutAt && !r.voidedAt && !r.autoClosed).length, "one check-out event for each ordinary closure");
      }
    });

    test("the employee's check-out and an administrator's correction of that very session at the same moment: one of them wins cleanly, a session is never both voided and corrected, and the trail matches", async () => {
      for (let round = 0; round < 6; round += 1) {
        const person = await h.createUser("EMPLOYEE", w.units.sales.id);
        const session = await h.seedSession(person, { checkedInHoursAgo: 4 / 3600 }); // open, 4 s old: inside the threshold
        const [fix, out] = await Promise.all([
          h.req(w.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: new Date(session.checkInAt.getTime() + 1000).toISOString(), reason: "Closed by the administrator" }),
          checkOut(person),
        ]);
        assert.ok([200, 409].includes(fix.status), JSON.stringify(fix.body));
        assert.ok([200, 409].includes(out.status), JSON.stringify(out.body));
        assert.ok(fix.status === 200 || out.status === 200, "somebody closed it");
        const final = await h.ctx.prisma.attendance.findUnique({ where: { id: session.id } });
        assert.ok(final.checkOutAt, "closed");
        assert.ok(!(final.voidedAt && final.correctedAt), "never both voided and corrected");
        if (final.voidedAt) assert.equal(fix.status, 409, "a voided session refuses the correction");
        const events = (await audits({ entityId: session.id })).map((r) => r.action).filter((a) => a !== "ATTENDANCE_CHECKED_IN");
        assert.equal(events.length, [fix, out].filter((r) => r.status === 200).length, `one event for each 200: ${events}`);
      }
    });
  });
});
