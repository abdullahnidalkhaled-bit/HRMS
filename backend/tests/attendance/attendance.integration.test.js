const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld } = require("../support/world");
const { ageOpenSession } = require("./attendance-support");

// The everyday attendance flow, concurrency, and who can see whose records.
// (Forgotten check-outs: recovery.integration.test.js. Admin corrections: correction.integration.test.js.)
describe("attendance: check-in / check-out", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);

  const checkIn = (user) => h.req(user, "post", "/api/attendance/check-in");
  const checkOut = (user) => h.req(user, "post", "/api/attendance/check-out");

  describe("the normal flow", () => {
    test("check-in then check-out records one finished session", async () => {
      const ada = await h.createUser();
      const startedAt = Date.now();

      const inRes = await checkIn(ada);
      assert.equal(inRes.status, 201);
      assert.equal(inRes.body.userId, ada.id);
      assert.equal(inRes.body.checkOutAt, null);
      assert.equal(inRes.body.autoClosed, false);

      await ageOpenSession(ada, 11); // just beyond the 10-second accidental-check-out threshold: an ORDINARY session (a shorter one is voided: accidental-checkout.integration.test.js)
      const outRes = await checkOut(ada);
      assert.equal(outRes.status, 200);
      assert.equal(outRes.body.id, inRes.body.id, "the same session was closed");
      assert.equal(outRes.body.voided, false, "an ordinary session");

      const [row] = await h.rows(ada.id);
      assert.ok(row.checkOutAt >= row.checkInAt);
      assert.equal(row.voidedAt, null);
      assert.ok(row.checkInAt.getTime() >= startedAt - 12_000);
      assert.equal(row.autoClosed, false);
      assert.equal(row.correctedAt, null);
      assert.equal(row.workDate.toISOString().slice(0, 10), row.checkInAt.toISOString().slice(0, 10), "work date = UTC day of the check-in");
    });

    // Phase 1: this test used to expect 201 and TWO sessions. The approved policy is one new session per user per work date, enforced
    // by the database (unique index "Attendance_one_session_per_workdate"), also after a check-out. The unchanged service reports the
    // refusal as the 409 it uses for any unique violation; the precise answer is part of Phase 5.
    test("after checking out the employee can NOT check in again the same work date (one session per work date)", async () => {
      const ada = await h.createUser();
      await checkIn(ada);
      await ageOpenSession(ada); // an ordinary session (a check-out within 10 s is accidental: voided, and the day may be retried once)
      await checkOut(ada);
      assert.equal((await checkIn(ada)).status, 409);
      assert.equal((await h.rows(ada.id)).length, 1);
    });

    test("a second check-in while checked in is a 409 and does not add a session", async () => {
      const ada = await h.createUser();
      await checkIn(ada);
      const res = await checkIn(ada);
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "ALREADY_CHECKED_IN");
      assert.equal((await h.rows(ada.id)).length, 1);
    });
  });

  describe("check-out without a session", () => {
    test("is a 409 NOT_CHECKED_IN and creates nothing", async () => {
      const ada = await h.createUser();
      const res = await checkOut(ada);
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "NOT_CHECKED_IN");
      assert.equal((await h.rows(ada.id)).length, 0);
    });

    test("a repeated check-out is a 409 and keeps the first check-out time", async () => {
      const ada = await h.createUser();
      await checkIn(ada);
      assert.equal((await checkOut(ada)).status, 200);
      const [first] = await h.rows(ada.id);

      const again = await checkOut(ada);
      assert.equal(again.status, 409);
      assert.equal(again.body.error.code, "NOT_CHECKED_IN");
      const [after] = await h.rows(ada.id);
      assert.equal(after.checkOutAt.getTime(), first.checkOutAt.getTime(), "not overwritten");
    });

    test("checking out never touches someone else's open session", async () => {
      const ada = await h.createUser();
      const ben = await h.createUser();
      await checkIn(ben);
      assert.equal((await checkOut(ada)).status, 409);
      assert.equal((await h.rows(ben.id))[0].checkOutAt, null);
    });
  });

  describe("concurrency (real PostgreSQL: the unique index decides)", () => {
    test("two simultaneous check-ins: exactly one 201, one 409, one open session", async () => {
      const ada = await h.createUser();
      const results = await Promise.all([checkIn(ada), checkIn(ada)]);

      assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
      assert.equal(results.find((r) => r.status === 409).body.error.code, "ALREADY_CHECKED_IN");
      const sessions = await h.rows(ada.id);
      assert.equal(sessions.length, 1, "no duplicate session");
      assert.equal(sessions.filter((s) => s.checkOutAt === null).length, 1, "exactly one open session");
    });

    test("the race only the unique index can decide: both requests pass the 'already checked in?' look, one loses at the INSERT", async () => {
      const ada = await h.createUser();
      const { prisma } = h.ctx;
      // Slow every INSERT into Attendance, so the second request has certainly looked (and found nothing) before
      // the first one has written. Without this the loser may take the cheaper path (the look finds the session).
      await prisma.$executeRawUnsafe(
        `CREATE FUNCTION test_slow_insert() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END $$ LANGUAGE plpgsql`,
      );
      await prisma.$executeRawUnsafe(`CREATE TRIGGER test_slow_insert BEFORE INSERT ON "Attendance" FOR EACH ROW EXECUTE FUNCTION test_slow_insert()`);
      let first;
      let second;
      try {
        first = checkIn(ada).then((res) => res); // supertest is lazy: .then() is what actually sends the request
        await new Promise((resolve) => setTimeout(resolve, 150));
        second = await checkIn(ada);
        first = await first;
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER test_slow_insert ON "Attendance"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION test_slow_insert()`);
      }

      assert.equal(first.status, 201);
      assert.equal(second.status, 409);
      assert.equal(second.body.error.code, "ALREADY_CHECKED_IN", "the database conflict is reported as the business error, not as a generic CONFLICT");
      const sessions = await h.rows(ada.id);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].id, first.body.id);
    });

    test("fifteen simultaneous check-ins, repeated: the result is always the same", async () => {
      for (let round = 0; round < 3; round++) {
        await h.reset();
        const ada = await h.createUser();
        const results = await Promise.all(Array.from({ length: 15 }, () => checkIn(ada)));
        assert.equal(results.filter((r) => r.status === 201).length, 1, `round ${round}`);
        assert.equal(results.filter((r) => r.status === 409).length, 14, `round ${round}`);
        assert.equal((await h.rows(ada.id)).length, 1);
      }
    });

    test("simultaneous check-ins of DIFFERENT employees do not interfere", async () => {
      const staff = await Promise.all(Array.from({ length: 6 }, () => h.createUser()));
      const results = await Promise.all(staff.map(checkIn));
      assert.deepEqual(results.map((r) => r.status), Array(6).fill(201));
    });

    test("two simultaneous check-outs: one 200, one 409, the session closed once", async () => {
      const ada = await h.createUser();
      await checkIn(ada);
      const results = await Promise.all([checkOut(ada), checkOut(ada)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.equal((await h.rows(ada.id)).length, 1);
    });
  });

  describe("who can see which records", () => {
    let w;
    beforeEach(async () => {
      w = await seedWorld();
      for (const user of [w.employee, w.peer, w.outsider, w.manager, w.admin]) {
        await h.seedSession(user, { checkedInHoursAgo: 5, workedHours: 4 });
      }
    });

    const owners = (res) => res.body.data.map((s) => s.userId).sort();
    const ids = (...users) => users.map((u) => u.id).sort();

    test("an EMPLOYEE sees only their own records, and ?userId cannot widen that", async () => {
      const mine = await h.req(w.employee, "get", "/api/attendance/me");
      assert.equal(mine.status, 200);
      assert.deepEqual(owners(mine), ids(w.employee));

      const probing = await h.req(w.employee, "get", `/api/attendance/me?userId=${w.outsider.id}`);
      assert.deepEqual(owners(probing), ids(w.employee), "the parameter is ignored on /me");
    });

    test("an EMPLOYEE cannot read the team list", async () => {
      assert.equal((await h.req(w.employee, "get", "/api/attendance")).status, 403);
      assert.equal((await h.req(w.employee, "get", `/api/attendance?userId=${w.peer.id}`)).status, 403);
    });

    test("a MANAGER sees their own unit tree (and themselves), never other units", async () => {
      const team = await h.req(w.manager, "get", "/api/attendance?limit=100");
      assert.equal(team.status, 200);
      assert.deepEqual(owners(team), ids(w.manager, w.employee, w.peer));

      const spying = await h.req(w.manager, "get", `/api/attendance?userId=${w.outsider.id}`);
      assert.equal(spying.status, 200);
      assert.deepEqual(spying.body.data, [], "asking for an outsider returns nothing");
      assert.equal(spying.body.meta.total, 0);

      const admin = await h.req(w.manager, "get", `/api/attendance?userId=${w.admin.id}`);
      assert.deepEqual(admin.body.data, []);
    });

    test("an ADMIN sees everybody, and can filter by employee", async () => {
      const all = await h.req(w.admin, "get", "/api/attendance?limit=100");
      assert.deepEqual(owners(all), ids(w.admin, w.manager, w.employee, w.peer, w.outsider));

      const one = await h.req(w.admin, "get", `/api/attendance?userId=${w.outsider.id}`);
      assert.deepEqual(owners(one), ids(w.outsider));
    });

    test("nobody but an ADMIN can change a record", async () => {
      const [session] = await h.rows(w.employee.id);
      const body = { checkOutAt: new Date(session.checkInAt.getTime() + h.HOUR).toISOString(), reason: "Trying my luck" };
      const before = await h.snapshot();
      for (const caller of [w.employee, w.manager, w.outsiderManager]) {
        assert.equal((await h.req(caller, "patch", `/api/attendance/${session.id}`, body)).status, 403, caller.role);
      }
      assert.equal(await h.snapshot(), before);
    });

    test("date filters are validated", async () => {
      for (const query of ["from=2026-13-40", "from=yesterday", "from=2026-12-10&to=2026-12-01", "page=0", "limit=1000"]) {
        assert.equal((await h.req(w.admin, "get", `/api/attendance?${query}`)).status, 400, query);
      }
      assert.equal((await h.req(w.admin, "get", "/api/attendance?from=2000-01-01&to=2100-01-01")).status, 200);
    });
  });
});
