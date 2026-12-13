// Attendance through the HTTP API with the database rule "one new session per user per work date" (Phase 1).
//
// DOCUMENTED BEHAVIOUR CHANGE: before Phase 1 an employee could check in again after checking out on the same day; the database
// now refuses a second session for that work date (the approved policy), even when the first one is closed or was closed
// automatically. The unchanged attendance service reports it as the same 409 ALREADY_CHECKED_IN it uses for a unique violation;
// a precise message and the final API are part of Phase 5 (DONE: a second session on a work date is now 409 ALREADY_RECORDED_FOR_DATE, a distinct code with the date; ALREADY_CHECKED_IN
// stays the answer for an open session). Everything else is unchanged: the 16 h / 8 h forgotten-check-out
// policy, the response shape, the one-open-session rule. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { ageOpenSession } = require("./attendance-support");

describe("attendance: one session per work date", () => {
  let employee;
  let outsider;

  const checkIn = (user) => h.req(user, "POST", "/api/attendance/check-in");
  const checkOut = (user) => h.req(user, "POST", "/api/attendance/check-out");
  const sessions = (user) => h.ctx.prisma.attendance.findMany({ where: { userId: user.id }, orderBy: { checkInAt: "asc" } });

  before(async () => {
    await h.start();
    const org = await h.useDefaultOrganization();
    const unit = await h.createOrgUnit({ organizationId: org.id, name: "Sales" });
    employee = await h.createUser("EMPLOYEE", unit.id);
    outsider = await h.createUser("EMPLOYEE", unit.id);
  });
  after(h.stop);

  test("the first check-in of the day works and keeps its response shape, plus the unit it was recorded in and the zone of its day (no Organization, no marker)", async () => {
    const res = await checkIn(employee);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), ["autoClosed", "checkInAt", "checkOutAt", "correctedAt", "id", "orgUnitId", "timeZoneSnapshot", "userId", "workDate"]);
    assert.equal(res.body.checkOutAt, null);
    assert.equal(res.body.autoClosed, false);
  });

  test("checking in again while checked in is still 409 ALREADY_CHECKED_IN, with the open check-in time (unchanged)", async () => {
    const res = await checkIn(employee);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "ALREADY_CHECKED_IN");
    assert.ok(res.body.error.details.checkInAt, "the details still say when the open session started");
  });

  // A session that lasted less than SystemConfiguration."accidentalCheckoutSeconds" (10 s) is an accidental one and is VOIDED (Phase 10, accidental-checkout.integration.test.js); the
  // rule of this file - one session per work date, also after a check-out - is about an ORDINARY session, so the open one is made a minute old first.
  test("check-out works as before", async () => {
    await ageOpenSession(employee);
    const res = await checkOut(employee);
    assert.equal(res.status, 200);
    assert.notEqual(res.body.checkOutAt, null);
    assert.equal(res.body.autoClosed, false);
  });

  test("BEHAVIOUR CHANGE: after checking out, a SECOND session on the same work date is refused with its OWN code, and nothing is created", async () => {
    const res = await checkIn(employee);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "ALREADY_RECORDED_FOR_DATE", "no longer the 'already checked in' of an open session: the employee is not checked in");
    assert.match(res.body.error.details.workDate, /^\d{4}-\d{2}-\d{2}$/, "the details say which work date is taken");
    assert.equal((await sessions(employee)).length, 1, "still exactly one session for the day");
  });

  test("another employee is not affected by that rule", async () => {
    assert.equal((await checkIn(outsider)).status, 201);
    assert.equal((await checkOut(outsider)).status, 200);
  });

  test("check-out without an open session is still 409 NOT_CHECKED_IN", async () => {
    const res = await checkOut(employee);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "NOT_CHECKED_IN");
  });

  describe("the forgotten-check-out policy is unchanged (16 h threshold, closure at check-in + 8 h)", () => {
    test("an open session of the PREVIOUS days is closed automatically at check-in + 8 h, and a new session for today starts", async () => {
      const user = await h.createUser("EMPLOYEE", (await h.ctx.prisma.user.findUnique({ where: { id: employee.id } })).orgUnitId);
      const forgotten = await h.seedSession(user, { checkedInHoursAgo: 40 }); // two calendar days back at the very least: never today's work date

      const res = await checkIn(user);
      assert.equal(res.status, 201, JSON.stringify(res.body));

      const [old, current] = await sessions(user);
      assert.equal(old.id, forgotten.id);
      assert.equal(old.autoClosed, true);
      assert.equal(old.checkOutAt.getTime(), old.checkInAt.getTime() + 8 * h.HOUR, "closed at exactly check-in + 8 hours");
      assert.equal(current.checkOutAt, null, "the new session is open");
    });

    test("an open session younger than 16 hours still blocks a new check-in, and is NOT auto-closed", async () => {
      const user = await h.createUser("EMPLOYEE", (await h.ctx.prisma.user.findUnique({ where: { id: employee.id } })).orgUnitId);
      const recent = await h.seedSession(user, { checkedInHoursAgo: 10 });
      const res = await checkIn(user);
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "ALREADY_CHECKED_IN");
      const [still] = await sessions(user);
      assert.equal(still.id, recent.id);
      assert.equal(still.autoClosed, false);
      assert.equal(still.checkOutAt, null);
    });

    test("checking out a session older than 16 hours closes it at check-in + 8 h, flagged autoClosed (the real time is not recorded)", async () => {
      const user = await h.createUser("EMPLOYEE", (await h.ctx.prisma.user.findUnique({ where: { id: employee.id } })).orgUnitId);
      await h.seedSession(user, { checkedInHoursAgo: 30 });
      const res = await checkOut(user);
      assert.equal(res.status, 200);
      assert.equal(res.body.autoClosed, true);
      assert.equal(new Date(res.body.checkOutAt).getTime() - new Date(res.body.checkInAt).getTime(), 8 * h.HOUR);
    });
  });

  // The service writes the time zone it computed workDate in (the database checks the pair, tests/attendance/work-date-consistency) and, since Phase 5, the Organization and the unit
  // the employee belongs to at that moment; a new session is never legacy-exempt.
  test("a new session carries its time-zone snapshot and the snapshot of its employee's Organization and unit, and is never legacy-exempt", async () => {
    const [session] = await sessions(employee);
    const account = await h.ctx.prisma.user.findUnique({ where: { id: employee.id } });
    assert.equal(session.legacyMultiSessionExempt, false);
    assert.equal(session.organizationId, account.organizationId);
    assert.equal(session.orgUnitId, account.orgUnitId);
    assert.ok(session.orgUnitId, "a unit was recorded");
    assert.equal(session.timeZoneSnapshot, "UTC", "the business time zone of the test application (COMPANY_TIMEZONE unset: UTC)");
  });
});
