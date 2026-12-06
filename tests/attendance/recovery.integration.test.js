const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

// Check-in / check-out when a session was left open (BIZ-1). Defaults: stale after 16 h, closed at check-in + 8 h.
describe("attendance recovery: forgotten check-outs", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);


  const checkIn = (user) => h.call(user.token, "POST", "/api/attendance/check-in");
  const checkOut = (user) => h.call(user.token, "POST", "/api/attendance/check-out");

  test("1. an employee with no open session can check in", async () => {
    const ada = await h.createUser();
    const res = await checkIn(ada);
    assert.equal(res.status, 201);
    assert.equal(res.body.checkOutAt, null);
    assert.equal(res.body.autoClosed, false);
    assert.equal((await h.rows(ada.id)).length, 1);
  });

  test("2. a valid open session still answers 409 ALREADY_CHECKED_IN and is left alone", async () => {
    const ada = await h.createUser();
    for (const hours of [2, 15.8]) {
      await h.reset();
      const ada2 = await h.createUser();
      const open = await h.seedSession(ada2, { checkedInHoursAgo: hours });
      const res = await checkIn(ada2);
      assert.equal(res.status, 409, `open for ${hours} h`);
      assert.equal(res.body.error.code, "ALREADY_CHECKED_IN");
      assert.equal(res.body.error.details.checkInAt, open.checkInAt.toISOString());

      const [only] = await h.rows(ada2.id);
      assert.equal(only.checkOutAt, null, "not closed");
      assert.equal(only.autoClosed, false);
    }
    assert.ok(ada);
  });

  test("3-8. a forgotten session no longer blocks check-in: it is closed automatically and a new one is opened", async () => {
    const ada = await h.createUser();
    const thursday = await h.seedSession(ada, { checkedInHoursAgo: 60 }); // never checked out

    const res = await checkIn(ada);
    assert.equal(res.status, 201, "the employee can check in on Sunday");

    const [old, fresh] = await h.rows(ada.id);
    assert.equal(old.id, thursday.id, "the original record is kept, not replaced");
    assert.equal(old.checkInAt.getTime(), thursday.checkInAt.getTime(), "original check-in untouched");
    assert.equal(old.autoClosed, true, "flagged as closed by the system");
    assert.equal(old.checkOutAt.getTime() - old.checkInAt.getTime(), 8 * h.HOUR, "closed at check-in + 8 h, not stretched to 60 h");
    assert.ok(old.checkOutAt <= fresh.checkInAt, "the automatic check-out is not after the new check-in");
    assert.equal(old.correctedAt, null, "an automatic closure is not an admin correction");

    assert.equal(fresh.autoClosed, false, "the new session is a normal one");
    assert.equal(fresh.checkOutAt, null);
    assert.equal(rowsOpen([old, fresh]), 1, "exactly one open session");
    assert.equal(res.body.id, fresh.id);
  });

  test("a session open just over the threshold is forgotten, one just under is not", async () => {
    const ada = await h.createUser();
    const ben = await h.createUser();
    await h.seedSession(ada, { checkedInHoursAgo: 16.2 });
    await h.seedSession(ben, { checkedInHoursAgo: 15.8 });
    assert.equal((await checkIn(ada)).status, 201);
    assert.equal((await checkIn(ben)).status, 409);
  });

  test("after the recovery the new session is protected again (409 on a second check-in)", async () => {
    const ada = await h.createUser();
    await h.seedSession(ada, { checkedInHoursAgo: 40 });
    assert.equal((await checkIn(ada)).status, 201);
    assert.equal((await checkIn(ada)).status, 409);
  });

  test("closed sessions and other employees are never touched by a recovery", async () => {
    const ada = await h.createUser();
    const ben = await h.createUser();
    await h.seedSession(ada, { checkedInHoursAgo: 100, workedHours: 7 });
    const bensOpen = await h.seedSession(ben, { checkedInHoursAgo: 50 });
    await checkIn(ada);

    const [closed] = await h.rows(ada.id);
    assert.equal(closed.autoClosed, false);
    assert.equal(closed.checkOutAt.getTime() - closed.checkInAt.getTime(), 7 * h.HOUR);
    const [bens] = await h.rows(ben.id);
    assert.equal(bens.id, bensOpen.id);
    assert.equal(bens.checkOutAt, null, "ben's forgotten session is only closed when ben checks in or the job runs");
  });

  test("9. inconsistent timestamps are rejected by the database itself", async () => {
    const ada = await h.createUser();
    const open = await h.seedSession(ada, { checkedInHoursAgo: 3 });
    const { prisma } = h.ctx;
    await assert.rejects(
      prisma.attendance.update({ where: { id: open.id }, data: { checkOutAt: new Date(open.checkInAt.getTime() - 1000) } }),
      /check constraint|Attendance_checkout_after_checkin/i,
      "check-out before check-in",
    );
    await assert.rejects(
      prisma.attendance.update({ where: { id: open.id }, data: { autoClosed: true } }),
      /check constraint|Attendance_auto_closed_has_checkout/i,
      "an automatically closed session must have a check-out",
    );
    await assert.rejects(
      prisma.attendance.create({ data: { userId: ada.id, workDate: open.workDate, checkInAt: new Date() } }),
      (err) => err.code === "P2002",
      "a second open session for the same employee",
    );
  });

  test("check-out of a forgotten session closes it at the configured time instead of recording days of work", async () => {
    const ada = await h.createUser();
    const old = await h.seedSession(ada, { checkedInHoursAgo: 60 });
    const res = await checkOut(ada);
    assert.equal(res.status, 200);
    assert.equal(res.body.autoClosed, true);
    assert.equal(new Date(res.body.checkOutAt).getTime() - old.checkInAt.getTime(), 8 * h.HOUR, "8 h, not 60 h");
  });

  test("a normal check-out is recorded as now and is not flagged", async () => {
    const ada = await h.createUser();
    await h.seedSession(ada, { checkedInHoursAgo: 3 });
    const before = Date.now();
    const res = await checkOut(ada);
    assert.equal(res.status, 200);
    assert.equal(res.body.autoClosed, false);
    const at = new Date(res.body.checkOutAt).getTime();
    assert.ok(at >= before - 1000 && at <= Date.now() + 1000);
  });

  test("the lists show which sessions were closed by the system", async () => {
    const ada = await h.createUser();
    await h.seedSession(ada, { checkedInHoursAgo: 60 });
    await checkIn(ada);
    const mine = await h.call(ada.token, "GET", "/api/attendance/me");
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.data.map((s) => s.autoClosed).sort(), [false, true]);
  });

  describe("concurrency", () => {
    test("simultaneous check-ins over a forgotten session: one wins, nothing is duplicated or lost", async () => {
      const ada = await h.createUser();
      await h.seedSession(ada, { checkedInHoursAgo: 60 });

      const results = await Promise.all(Array.from({ length: 8 }, () => checkIn(ada)));
      const statuses = results.map((r) => r.status).sort();
      assert.deepEqual(statuses, [201, 409, 409, 409, 409, 409, 409, 409]);

      const all = await h.rows(ada.id);
      assert.equal(all.length, 2, "the old session and exactly one new one");
      assert.equal(rowsOpen(all), 1);
      assert.equal(all.filter((s) => s.autoClosed).length, 1);
    });

    test("simultaneous first check-ins (nothing open): still exactly one session", async () => {
      const ada = await h.createUser();
      const results = await Promise.all(Array.from({ length: 8 }, () => checkIn(ada)));
      assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409, 409, 409]);
      assert.equal((await h.rows(ada.id)).length, 1);
    });

    test("a failing check-in leaves the forgotten session open (the closing is rolled back with it)", async () => {
      const ada = await h.createUser();
      const old = await h.seedSession(ada, { checkedInHoursAgo: 60 });
      // make the INSERT of the new session fail inside the transaction, after the old one was closed
      await h.ctx.prisma.$executeRawUnsafe(
        `CREATE FUNCTION test_block_insert() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'insert blocked by test'; END $$ LANGUAGE plpgsql`,
      );
      await h.ctx.prisma.$executeRawUnsafe(
        `CREATE TRIGGER test_block_insert BEFORE INSERT ON "Attendance" FOR EACH ROW EXECUTE FUNCTION test_block_insert()`,
      );
      try {
        const res = await checkIn(ada);
        assert.equal(res.status, 500);
      } finally {
        await h.ctx.prisma.$executeRawUnsafe(`DROP TRIGGER test_block_insert ON "Attendance"`);
        await h.ctx.prisma.$executeRawUnsafe(`DROP FUNCTION test_block_insert()`);
      }
      const [still] = await h.rows(ada.id);
      assert.equal(still.id, old.id);
      assert.equal(still.checkOutAt, null, "not half-closed");
      assert.equal(still.autoClosed, false);
    });
  });
});

function rowsOpen(sessions) {
  return sessions.filter((s) => s.checkOutAt === null).length;
}
