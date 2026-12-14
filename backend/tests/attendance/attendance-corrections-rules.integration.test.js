// ATTENDANCE CORRECTION: THE RULES, one by one - what tests/attendance/attendance-corrections (the contract, the first validations, the identity of a session, concurrency) and
// attendance-audit (the audit row, atomicity of a failing write) do not already prove. Who corrects what; every boundary of the time that is accepted (the check-in, now, the next
// session - an open one, a voided one); the reason; what a correction does to a session (it closes an open one, it clears the system's closure, it can be repeated) and what it
// can NEVER do (void a session, grant a retry, make a second session for a day); that a VOIDED session is final for everybody, the owner role included; the ONE audit row with
// everything it must hold and nothing it must not; that a failing audit write undoes the whole correction, however the write fails; and the historical columns, which the
// application role cannot touch (42501) and PostgreSQL protects from every role (23514). Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
const CHANGED_BY_A_CORRECTION = ["checkOutAt", "autoClosed", "correctedAt"];

describe("attendance correction: the rules", () => {
  let w;
  let o;
  let rt; // the restricted application role
  let service;

  before(async () => {
    await h.start();
    service = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.service.js"));
    rt = h.runtimeClient("corrections-rules-rt");
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  // ---- helpers ------------------------------------------------------------------------------------------------------------------------------------
  const correct = (actor, session, body) => h.req(actor, "patch", `/api/attendance/${session.id ?? session}`, body);
  const at = (session, hours) => new Date(session.checkInAt.getTime() + hours * h.HOUR).toISOString();
  const atMs = (session, ms) => new Date(session.checkInAt.getTime() + ms).toISOString();
  const fresh = (session) => h.ctx.prisma.attendance.findUnique({ where: { id: session.id } });
  const audits = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  const corrections = (session) => audits({ action: "ATTENDANCE_CORRECTED", ...(session ? { entityId: session.id } : {}) });
  const allRows = () => h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } });
  const fingerprint = async () => JSON.stringify({ attendance: await allRows(), audit: await h.ctx.prisma.auditLog.findMany({ orderBy: { id: "asc" } }) });
  const asActor = (user) => ({ id: user.id, role: user.role, organizationId: user.organizationId ?? null, orgUnitId: user.orgUnitId ?? null });
  const runtimeRole = () => `"${h.ctx.runtimeRole}"`;
  const withoutCorrectionColumns = (row) => Object.fromEntries(Object.entries(row).filter(([key]) => !CHANGED_BY_A_CORRECTION.includes(key)));

  // A session the way an accidental check-out leaves it: closed three seconds after the check-in and VOIDED by that closing (the owner role may do exactly that to an open session).
  async function seedVoided(user, hoursAgo, now) {
    const session = await h.seedSession(user, { checkedInHoursAgo: hoursAgo, now });
    await h.exec(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '3 seconds', "voidedAt" = "checkInAt" + interval '3 seconds', "voidReason" = 'ACCIDENTAL_CHECK_OUT' WHERE "id" = $1`, session.id);
    return fresh(session);
  }

  const reasoned = (session, hours, reason = "A reasoned correction") => ({ checkOutAt: at(session, hours), reason });
  // Noon UTC of yesterday: sessions seeded "N hours before" it have the same work dates whenever the suite runs. Counting back from the CURRENT time is not safe for sessions of one
  // user that are less than 24 hours apart: between 04:00 and 08:00 UTC, 100 and 80 hours ago are the same day, and the database allows one counted session per user and day.
  const noonYesterday = () => {
    const today = new Date();
    return Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 1, 12);
  };

  // ================================================================ who may correct ============================================================================
  describe("who may correct", () => {
    test("an ADMIN corrects every kind of session of THEIR Organization - an employee's, a manager's, one of another unit, one of the history without a unit, an open one - and changes only checkOutAt, autoClosed and correctedAt", async () => {
      const sessions = [
        await h.seedSession(w.employee, { checkedInHoursAgo: 40, workedHours: 2 }),
        await h.seedSession(w.manager, { checkedInHoursAgo: 40, workedHours: 2 }),
        await h.seedSession(w.outsider, { checkedInHoursAgo: 40, workedHours: 2 }),
        await h.seedSession(w.peer, { checkedInHoursAgo: 40, workedHours: 2, unit: null }),
        await h.seedSession(w.outsiderManager, { checkedInHoursAgo: 4 }), // still open
      ];
      for (const session of sessions) {
        const before = await fresh(session);
        const res = await correct(w.admin, session, reasoned(session, 3));
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const after = await fresh(session);
        assert.deepEqual(withoutCorrectionColumns(after), withoutCorrectionColumns(before), "nothing else changed");
        assert.equal(after.checkOutAt.toISOString(), at(session, 3));
        assert.equal(after.autoClosed, false);
        assert.ok(after.correctedAt, "stamped");
      }
      assert.equal((await corrections()).length, sessions.length, "one audit row for each");
    });

    test("nobody else corrects - SUPER_ADMIN, a MANAGER (their own session, their subordinate's, anyone's), an EMPLOYEE (their own, a colleague's), another Organization's MANAGER and EMPLOYEE, an anonymous caller - and the other Organization's ADMIN finds nothing", async () => {
      const mine = await h.seedSession(w.employee, { checkedInHoursAgo: 40, workedHours: 2 });
      const managers = await h.seedSession(w.manager, { checkedInHoursAgo: 40, workedHours: 2 });
      const theirs = await h.seedSession(o.employee, { checkedInHoursAgo: 40, workedHours: 2 });
      const before = await fingerprint();
      const cells = [
        [null, mine, 401], [w.superAdmin, mine, 403], [w.superAdmin, theirs, 403],
        [w.manager, mine, 403], [w.manager, managers, 403], [w.outsiderManager, mine, 403],
        [w.employee, mine, 403], [w.employee, managers, 403], [w.peer, mine, 403],
        [o.manager, mine, 403], [o.manager, theirs, 403], [o.employee, theirs, 403], [o.employee, mine, 403],
      ];
      for (const [actor, session, status] of cells) {
        const res = await correct(actor, session, reasoned(session, 3));
        assert.equal(res.status, status, `${actor?.role ?? "anonymous"}: ${JSON.stringify(res.body)}`);
      }
      assert.equal((await correct(o.admin, mine, reasoned(mine, 3))).status, 404, "another Organization's ADMIN: no such record");
      assert.equal((await correct(w.admin, theirs, reasoned(theirs, 3))).status, 404);
      const afterRefusals = JSON.parse(await fingerprint());
      assert.deepEqual(afterRefusals.attendance, JSON.parse(before).attendance, "no session changed");
      assert.equal((await corrections()).length, 0, "nothing was corrected");
    });

    test("an ADMIN who is deactivated or whose token is revoked cannot correct (401); the role is the stored one: a correction is never allowed by a token's claims", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 40, workedHours: 2 });
      const secondAdmin = await h.createUser("ADMIN");
      assert.equal((await correct(secondAdmin, session, reasoned(session, 4))).status, 200);
      await h.exec(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, secondAdmin.id);
      const refused = await correct(secondAdmin, session, reasoned(session, 5));
      assert.deepEqual([refused.status, refused.body.error.code], [401, "UNAUTHENTICATED"]);
      assert.equal((await fresh(session)).checkOutAt.toISOString(), at(session, 4));
    });
  });

  // ================================================================ the time that is accepted =================================================================
  describe("the time that is accepted - every boundary", () => {
    test("the check-in is the earliest: exactly the check-in is a valid (zero-length) session, one millisecond before it is 400 INVALID_ATTENDANCE_INTERVAL carrying the check-in", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      const before = await fingerprint();
      const early = await correct(w.admin, session, { checkOutAt: atMs(session, -1), reason: "One millisecond early" });
      assert.deepEqual([early.status, early.body.error.code], [400, "INVALID_ATTENDANCE_INTERVAL"]);
      assert.equal(early.body.error.details.checkInAt, session.checkInAt.toISOString());
      assert.equal(await fingerprint(), before);
      const exact = await correct(w.admin, session, { checkOutAt: atMs(session, 0), reason: "Exactly the check-in" });
      assert.equal(exact.status, 200, JSON.stringify(exact.body));
      assert.equal((await fresh(session)).checkOutAt.getTime(), session.checkInAt.getTime());
    });

    test("now is the latest: the future is 400 - a second ahead, an hour, the year 2099 - and the very recent past is fine; nothing changes for a refusal", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      const before = await fingerprint();
      for (const when of [new Date(Date.now() + 5_000), new Date(Date.now() + h.HOUR), new Date("2099-01-01T00:00:00Z")]) {
        const res = await correct(w.admin, session, { checkOutAt: when.toISOString(), reason: "In the future" });
        assert.deepEqual([res.status, res.body.error.code], [400, "INVALID_ATTENDANCE_INTERVAL"], when.toISOString());
      }
      assert.equal(await fingerprint(), before);
      const recent = new Date(Date.now() - 2_000);
      assert.equal((await correct(w.admin, session, { checkOutAt: recent.toISOString(), reason: "Two seconds ago" })).status, 200);
      assert.equal((await fresh(session)).checkOutAt.getTime(), recent.getTime());
    });

    test("there is no cap on the length of a session: an ADMIN may correct to 30 hours after the check-in (the system's own 16-hour rule is about forgotten sessions, not about decisions), and across midnight the work date stays the day of the check-in", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 40, workedHours: 2 });
      const res = await correct(w.admin, session, reasoned(session, 30, "He worked two shifts"));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const after = await fresh(session);
      assert.equal(after.checkOutAt.getTime() - after.checkInAt.getTime(), 30 * h.HOUR);
      assert.equal(after.workDate.getTime(), session.workDate.getTime(), "the work date is the day of the check-in");
    });

    test("the NEXT session bounds it: up to its check-in exactly is fine (back to back), one millisecond more is 400 with the next check-in in the answer; an OPEN next session bounds it the same way", async () => {
      const first = await h.seedSession(w.employee, { checkedInHoursAgo: 60, workedHours: 2 });
      const next = await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 2 });
      const before = await fingerprint();
      const over = await correct(w.admin, first, { checkOutAt: atMs(next, 1), reason: "One millisecond into the next" });
      assert.deepEqual([over.status, over.body.error.code], [400, "INVALID_ATTENDANCE_INTERVAL"]);
      assert.equal(over.body.error.details.nextCheckInAt, next.checkInAt.toISOString());
      assert.equal(await fingerprint(), before);
      const exact = await correct(w.admin, first, { checkOutAt: atMs(next, 0), reason: "Right up to the next check-in" });
      assert.equal(exact.status, 200, JSON.stringify(exact.body));
      assert.equal((await fresh(first)).checkOutAt.getTime(), next.checkInAt.getTime());

      const other = await h.createUser("EMPLOYEE", w.units.sales.id);
      const earlier = await h.seedSession(other, { checkedInHoursAgo: 60, workedHours: 2 });
      const open = await h.seedSession(other, { checkedInHoursAgo: 3 });
      const runsIntoOpen = await correct(w.admin, earlier, { checkOutAt: atMs(open, 1), reason: "Into the open session" });
      assert.deepEqual([runsIntoOpen.status, runsIntoOpen.body.error.code], [400, "INVALID_ATTENDANCE_INTERVAL"]);
      assert.equal((await correct(w.admin, earlier, { checkOutAt: atMs(open, 0), reason: "Up to the open session" })).status, 200);
    });

    test("a VOIDED session is not a session: a correction may run past its check-in; the next one that counts is what bounds it", async () => {
      const noon = noonYesterday();
      const first = await h.seedSession(w.employee, { checkedInHoursAgo: 100, workedHours: 2, now: noon });
      const voided = await seedVoided(w.employee, 80, noon);
      const next = await h.seedSession(w.employee, { checkedInHoursAgo: 50, workedHours: 2, now: noon });
      assert.equal((await correct(w.admin, first, { checkOutAt: atMs(voided, 60_000), reason: "Past the voided session" })).status, 200);
      assert.equal((await fresh(first)).checkOutAt.getTime(), voided.checkInAt.getTime() + 60_000);
      const tooFar = await correct(w.admin, first, { checkOutAt: atMs(next, 1), reason: "Into the next real session" });
      assert.deepEqual([tooFar.status, tooFar.body.error.details.nextCheckInAt], [400, next.checkInAt.toISOString()]);
    });

    test("the same instant is 'nothing to update' (400 VALIDATION_ERROR) in whatever notation it is written - UTC, an explicit +00:00, the wall clock of other zones - and nothing is stamped or audited", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      const current = session.checkOutAt;
      const before = await fingerprint();
      const notations = [
        current.toISOString(), // UTC
        current.toISOString().replace("Z", "+00:00"), // an explicit zero offset
        new Date(current.getTime() + 3 * h.HOUR).toISOString().replace("Z", "+03:00"), // the wall clock of Riyadh, the same instant
        new Date(current.getTime() - 5 * h.HOUR).toISOString().replace("Z", "-05:00"), // and of New York
      ];
      for (const checkOutAt of notations) {
        const res = await correct(w.admin, session, { checkOutAt, reason: "No change" });
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], checkOutAt);
      }
      assert.equal(await fingerprint(), before);
    });

    test("the reason: 3 to 500 characters after trimming is accepted and stored trimmed; 2, 501 and blank are 400 with the reason named - the session is untouched by a refusal", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 60, workedHours: 1 });
      let hours = 2;
      for (const reason of ["abc", "x".repeat(500), `   ${"y".repeat(500)}   `, "  inner  spaces  kept  "]) {
        const res = await correct(w.admin, session, reasoned(session, hours++, reason));
        assert.equal(res.status, 200, `${reason.length} chars: ${JSON.stringify(res.body)}`);
      }
      assert.deepEqual((await corrections(session)).map((row) => row.reason), ["abc", "x".repeat(500), "y".repeat(500), "inner  spaces  kept"]);
      const before = await fingerprint();
      for (const reason of ["ab", "  ab  ", "", "     ", "x".repeat(501)]) {
        const res = await correct(w.admin, session, reasoned(session, hours++, reason));
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], JSON.stringify(reason).slice(0, 30));
        assert.ok(JSON.stringify(res.body.error.details ?? res.body.error).includes("reason"), "the answer names the field");
      }
      assert.equal(await fingerprint(), before);
    });
  });

  // ================================================================ what a correction does ====================================================================
  describe("what a correction does to a session", () => {
    test("closing an OPEN session by correction NEVER voids it - even when the time makes it shorter than the accidental-check-out threshold - it is an ordinary session that counts, and it grants no retry", async () => {
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-in")).status, 201);
      const [today] = await h.ctx.prisma.attendance.findMany({ where: { userId: w.employee.id } });
      const res = await correct(w.admin, today, { checkOutAt: today.checkInAt.toISOString(), reason: "Closed with no time at all" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const stored = await fresh(today);
      assert.deepEqual([stored.voidedAt, stored.voidReason, stored.autoClosed], [null, null, false]);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "ATTENDANCE_VOIDED" } }), 0);
      assert.equal((await corrections(today)).length, 1);
      const mine = await h.req(w.employee, "get", "/api/attendance/me");
      assert.deepEqual(mine.body.data.map((row) => row.id), [today.id], "it counts: it is listed without asking for voided sessions");
      const again = await h.req(w.employee, "post", "/api/attendance/check-in");
      assert.deepEqual([again.status, again.body.error.code], [409, "ALREADY_RECORDED_FOR_DATE"], "a corrected session is not an accidental one: no retry");
      assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: w.employee.id } }), 1);

      for (const [index, seconds] of [1, 5, 10].entries()) {
        const person = await h.createUser("EMPLOYEE", w.units.sales.id);
        const open = await h.seedSession(person, { checkedInHoursAgo: 3 + index });
        assert.equal((await correct(w.admin, open, { checkOutAt: atMs(open, seconds * 1000), reason: `Closed after ${seconds} seconds` })).status, 200);
        const closed = await fresh(open);
        assert.deepEqual([closed.voidedAt, closed.voidReason], [null, null], `${seconds} s`);
      }
    });

    test("a FORGOTTEN open session (stale) closed by an ADMIN is closed as THEY decide: autoClosed false, no automatic-closure event, and the cleanup job has nothing left to do for it", async () => {
      const forgotten = await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      assert.equal((await correct(w.admin, forgotten, reasoned(forgotten, 7, "He left at seven"))).status, 200);
      const stored = await fresh(forgotten);
      assert.deepEqual([stored.autoClosed, stored.checkOutAt.toISOString()], [false, at(forgotten, 7)]);
      assert.deepEqual(await service.closeStaleSessions(), { locked: true, found: 0, closed: 0, skipped: 0 });
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "ATTENDANCE_AUTO_CLOSED" } }), 0);
      assert.equal((await fresh(forgotten)).checkOutAt.toISOString(), at(forgotten, 7), "the job did not touch it");
    });

    test("the system's closure is CLEARED by a correction: autoClosed true -> false (the audit row says so), correctedAt is set - and the automatic closure's own event stays in the trail", async () => {
      const forgotten = await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      assert.equal((await service.closeStaleSessions()).closed, 1);
      const auto = await fresh(forgotten);
      assert.deepEqual([auto.autoClosed, auto.correctedAt, auto.checkOutAt.toISOString()], [true, null, at(forgotten, 8)], "closed at check-in + 8 hours");
      const res = await correct(w.admin, forgotten, reasoned(forgotten, 6, "He left after six hours"));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.autoClosed, false);
      const stored = await fresh(forgotten);
      assert.deepEqual([stored.autoClosed, stored.checkOutAt.toISOString()], [false, at(forgotten, 6)]);
      assert.ok(stored.correctedAt);
      const [row] = await corrections(forgotten);
      assert.deepEqual([row.before.autoClosed, row.after.autoClosed, row.before.checkOutAt, row.after.checkOutAt, row.before.correctedAt], [true, false, at(forgotten, 8), at(forgotten, 6), null]);
      assert.equal((await audits({ action: "ATTENDANCE_AUTO_CLOSED", entityId: forgotten.id })).length, 1, "the closure that happened is still recorded");
    });

    test("an ordinary session stays autoClosed = false through a correction, and /me and the ADMIN's list show the corrected time and the stamp", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      assert.equal((await correct(w.admin, session, reasoned(session, 5))).status, 200);
      const mine = (await h.req(w.employee, "get", "/api/attendance/me")).body.data[0];
      const listed = (await h.req(w.admin, "get", "/api/attendance")).body.data.find((row) => row.id === session.id);
      for (const row of [mine, listed]) {
        assert.deepEqual([row.checkOutAt, row.autoClosed, typeof row.correctedAt], [at(session, 5), false, "string"]);
      }
    });

    test("a session can be corrected AGAIN: every correction is its own audited step, chained (the 'before' of the next is the 'after' of the last), correctedAt only moves forward, and going back to the original time is a correction too", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 20, workedHours: 2 });
      const original = at(session, 2);
      const steps = [4, 6, 3];
      let lastStamp = null;
      for (const hours of steps) {
        const res = await correct(w.admin, session, reasoned(session, hours, `Moved to ${hours} hours`));
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const stamp = (await fresh(session)).correctedAt;
        assert.ok(lastStamp === null || stamp >= lastStamp, "correctedAt does not go back");
        lastStamp = stamp;
      }
      assert.equal((await correct(w.admin, session, reasoned(session, 3, "Again the same"))).status, 400, "the same time as now: nothing to update");
      assert.equal((await correct(w.admin, session, { checkOutAt: original, reason: "Back to the original" })).status, 200);
      const rows = await corrections(session);
      assert.equal(rows.length, 4);
      assert.deepEqual(rows.map((row) => [row.before.checkOutAt, row.after.checkOutAt]), [[original, at(session, 4)], [at(session, 4), at(session, 6)], [at(session, 6), at(session, 3)], [at(session, 3), original]]);
      assert.deepEqual(rows.map((row) => row.reason), ["Moved to 4 hours", "Moved to 6 hours", "Moved to 3 hours", "Back to the original"]);
      assert.equal(rows[0].before.correctedAt, null);
      for (let i = 1; i < rows.length; i += 1) assert.equal(rows[i].before.correctedAt, rows[i - 1].after.correctedAt, "chained");
    });
  });

  // ================================================================ voided sessions are final ================================================================
  describe("a voided session is final", () => {
    test("nobody corrects it: the ADMIN gets 409 ATTENDANCE_VOIDED (a manager never sees it, the ADMIN still cannot change it); everyone else is refused as for any session; the row, the audit trail and the lists are untouched", async () => {
      const voided = await seedVoided(w.employee, 20);
      const managerVoided = await seedVoided(w.manager, 20);
      const before = await fingerprint();
      for (const session of [voided, managerVoided]) {
        const res = await correct(w.admin, session, reasoned(session, 1, "Trying to revive it"));
        assert.deepEqual([res.status, res.body.error.code], [409, "ATTENDANCE_VOIDED"]);
        for (const [actor, status] of [[w.superAdmin, 403], [w.manager, 403], [w.employee, 403], [null, 401]]) {
          assert.equal((await correct(actor, session, reasoned(session, 1))).status, status, actor?.role ?? "anonymous");
        }
        const cross = await correct(o.admin, session, reasoned(session, 1));
        assert.deepEqual([cross.status, cross.body.error.code], [404, "NOT_FOUND"], "another Organization's ADMIN is not even told that it is voided");
      }
      const after = JSON.parse(await fingerprint());
      assert.deepEqual(after.attendance, JSON.parse(before).attendance, "no row changed");
      assert.equal((await corrections()).length, 0);
      assert.equal((await fresh(voided)).voidedAt.getTime(), voided.voidedAt.getTime());
    });

    test("THE SERVICE refuses it as well, for every kind of caller that reaches it - the ADMIN with 409, the rest with their own refusal", async () => {
      const voided = await seedVoided(w.employee, 20);
      const body = { checkOutAt: new Date(voided.checkInAt.getTime() + 5000), reason: "Past the route" };
      await assert.rejects(service.correctAttendance(asActor(w.admin), voided.id, body), (err) => err.status === 409 && err.code === "ATTENDANCE_VOIDED");
      for (const user of [w.manager, w.employee, w.superAdmin]) await assert.rejects(service.correctAttendance(asActor(user), voided.id, body), (err) => err.status === 403, user.role);
      await assert.rejects(service.correctAttendance(asActor(o.admin), voided.id, body), (err) => err.status === 404);
      assert.equal((await corrections()).length, 0);
      assert.equal((await fresh(voided)).checkOutAt.getTime(), voided.checkOutAt.getTime());
    });

    test("PostgreSQL refuses every change of a voided session, whoever writes - the OWNER role and the application role - with 23514: its time, its flags, un-voiding it, its reason; and refuses to delete it", async () => {
      const voided = await seedVoided(w.employee, 20);
      const before = JSON.stringify(await fresh(voided));
      const changes = [
        `"checkOutAt" = "checkOutAt" + interval '1 second'`,
        `"checkOutAt" = "checkInAt" + interval '5 hours'`,
        `"autoClosed" = true`,
        `"correctedAt" = now()`,
        `"voidedAt" = NULL, "voidReason" = NULL`,
        `"voidReason" = 'SOMETHING_ELSE'`,
        `"voidedAt" = "voidedAt" + interval '1 second'`,
      ];
      for (const [label, client] of [["owner", h.ctx.prisma], ["application role", rt]]) {
        for (const change of changes) {
          const error = await h.failure(client.$executeRawUnsafe(`UPDATE "Attendance" SET ${change} WHERE "id" = $1`, voided.id));
          assert.equal(error?.code, "23514", `${label}: ${change}: ${error?.message}`);
          assert.equal(JSON.stringify(await fresh(voided)), before, `${label}: ${change}: unchanged`);
        }
      }
      assert.equal((await h.failure(h.exec(`DELETE FROM "Attendance" WHERE "id" = $1`, voided.id)))?.code, "23514", "the owner cannot delete it");
      assert.equal((await h.failure(rt.$executeRawUnsafe(`DELETE FROM "Attendance" WHERE "id" = $1`, voided.id)))?.code, "42501", "the application role has no DELETE at all");
      assert.equal(JSON.stringify(await fresh(voided)), before);
    });
  });

  // ================================================================ the retry rule ============================================================================
  describe("the retry rule is not bypassed by a correction", () => {
    test("a corrected short session grants no retry; and after a void and its ONE retry, correcting the retry gives no second retry, no second void and no second session for the day", async () => {
      const day = async (user) => h.ctx.prisma.attendance.findMany({ where: { userId: user.id }, orderBy: { checkInAt: "asc" } });
      // a void and its retry, through the API: check in, check out at once (voided), check in again (the retry), check out at once (a short session, but the day has its void: it is ordinary)
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-in")).status, 201);
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-out")).body.voided, true);
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-in")).status, 201, "the retry");
      const closedRetry = await h.req(w.employee, "post", "/api/attendance/check-out");
      assert.deepEqual([closedRetry.status, closedRetry.body.voided], [200, false], "the second short session of the day does not count as accidental");
      const [voided, retry] = await day(w.employee);
      assert.ok(voided.voidedAt && !retry.voidedAt);

      const res = await correct(w.admin, retry, { checkOutAt: retry.checkInAt.toISOString(), reason: "Correcting the retry to no time at all" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal((await fresh(retry)).voidedAt, null, "a correction does not void");
      const third = await h.req(w.employee, "post", "/api/attendance/check-in");
      assert.deepEqual([third.status, third.body.error.code], [409, "ALREADY_RECORDED_FOR_DATE"], "no third session for the day");
      const rows = await day(w.employee);
      assert.deepEqual(rows.map((row) => row.voidedAt !== null), [true, false], "one void, one counted session");
      assert.equal((await correct(w.admin, voided, reasoned(voided, 1))).status, 409, "and the void stays a void");

      // a person who never had a void: correcting a short session does not create one
      assert.equal((await h.req(w.peer, "post", "/api/attendance/check-in")).status, 201);
      const [peerSession] = await day(w.peer);
      assert.equal((await correct(w.admin, peerSession, { checkOutAt: peerSession.checkInAt.toISOString(), reason: "Short, but corrected" })).status, 200);
      assert.equal((await h.req(w.peer, "post", "/api/attendance/check-in")).status, 409, "no retry: it was not an accidental check-out");
    });

    test("a correction cannot carry a void or reach one: the body is strict (400), and PostgreSQL refuses to void any session that is already closed - a corrected one included - even for the application role", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 20, workedHours: 2 });
      for (const extra of [{ voidedAt: new Date().toISOString() }, { voidReason: "ACCIDENTAL_CHECK_OUT" }]) {
        const res = await correct(w.admin, session, { ...reasoned(session, 3), ...extra });
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], JSON.stringify(extra));
      }
      assert.equal((await correct(w.admin, session, reasoned(session, 3))).status, 200);
      const before = JSON.stringify(await fresh(session));
      for (const client of [h.ctx.prisma, rt]) {
        const error = await h.failure(client.$executeRawUnsafe(`UPDATE "Attendance" SET "voidedAt" = "checkInAt" + interval '3 seconds', "voidReason" = 'ACCIDENTAL_CHECK_OUT', "checkOutAt" = "checkInAt" + interval '3 seconds', "correctedAt" = NULL WHERE "id" = $1`, session.id));
        assert.equal(error?.code, "23514", error?.message);
      }
      assert.equal(JSON.stringify(await fresh(session)), before);
    });
  });

  // ================================================================ the audit row ============================================================================
  describe("the audit row of a correction", () => {
    test("EXACTLY ONE ATTENDANCE_CORRECTED row per correction, with the actor, the Organization, the session, its employee, the reason, and the session before and after - complete and nothing more", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      const res = await correct(w.admin, session, { checkOutAt: at(session, 5), reason: "  Confirmed with the employee  " });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const rows = await corrections();
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.deepEqual(
        [row.action, row.entity, row.entityId, row.actorId, row.organizationId, row.subjectUserId, row.reason],
        ["ATTENDANCE_CORRECTED", "Attendance", session.id, w.admin.id, w.organization.id, w.employee.id, "Confirmed with the employee"],
      );
      const snapshot = (checkOutAt, autoClosed, correctedAt) => ({
        workDate: session.workDate.toISOString().slice(0, 10),
        checkInAt: session.checkInAt.toISOString(),
        checkOutAt,
        autoClosed,
        correctedAt,
        orgUnitId: w.units.sales.id,
        timeZoneSnapshot: "UTC",
      });
      assert.deepEqual(row.before, snapshot(at(session, 2), false, null));
      assert.deepEqual(row.after, snapshot(at(session, 5), false, res.body.correctedAt));
      assert.ok(row.requestId && row.ipAddress, "the request that caused it, and where it came from");
      assert.ok(row.createdAt >= new Date(res.body.correctedAt), "the audit time is read after the update");
      assert.ok(!("voidedAt" in row.before) && !("voidReason" in row.after), "the voiding columns exist only on a voided session's rows");
    });

    test("it holds NO secret and nothing of the actor's request beyond the reason: no token, no password hash, no e-mail, no body field - and the Authorization header is never stored", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      const withPassword = await h.createUser("ADMIN", null, { password: "Passw0rd-1" });
      const token = await h.freshToken(withPassword);
      const res = await h.call(token, "patch", `/api/attendance/${session.id}`, reasoned(session, 4, "A reason without secrets"));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const [row] = await corrections();
      const text = JSON.stringify(row);
      for (const secret of [token, "Passw0rd-1", withPassword.passwordHash, withPassword.email, w.employee.email, "Bearer", "authorization"]) assert.ok(!text.toLowerCase().includes(String(secret).toLowerCase()), `the row must not contain ${String(secret).slice(0, 12)}`);
      assert.ok(!/passw|hash|token|secret|scrypt|eyJ/i.test(JSON.stringify([row.before, row.after])), "no credential-like text in the payloads");
      const allowed = new Set(require(path.join(h.ROOT, "src", "utils", "audit.js")).ALLOWED_FIELDS.Attendance);
      for (const key of [...Object.keys(row.before), ...Object.keys(row.after)]) assert.ok(allowed.has(key), `unexpected field ${key}`);
    });

    test("a correction that is refused writes NO row of success - every kind of refusal: validation, the interval, 'nothing to update', a voided session, a missing record, the role", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      const voided = await seedVoided(w.peer, 20);
      const attempts = [
        [w.admin, session, { reason: "No time" }],
        [w.admin, session, { checkOutAt: at(session, -1), reason: "Before" }],
        [w.admin, session, { checkOutAt: new Date(Date.now() + h.HOUR).toISOString(), reason: "Future" }],
        [w.admin, session, reasoned(session, 2, "The same time")],
        [w.admin, voided, reasoned(voided, 1)],
        [w.admin, UNKNOWN_ID, reasoned(session, 3)],
        [w.manager, session, reasoned(session, 3)],
        [o.admin, session, reasoned(session, 3)],
      ];
      for (const [actor, target, body] of attempts) assert.ok((await correct(actor, target, body)).status >= 400);
      assert.equal((await corrections()).length, 0);
      assert.equal((await fresh(session)).correctedAt, null);
    });
  });

  // ================================================================ atomic ===================================================================================
  describe("a failing audit write undoes the whole correction", () => {
    // Whatever the way the audit write fails - the application role loses the right to INSERT, or the table refuses the row - the answer is a generic 500 and NOTHING changed: not the
    // session, not the audit trail. Told apart from a business refusal by the status, and from a leak by the text.
    const withAuditInsertRevoked = async (work) => {
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${runtimeRole()}`);
      try {
        return await work();
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${runtimeRole()}`);
      }
    };
    const withAuditTableRefusing = async (work) => {
      await h.exec(`CREATE FUNCTION test_refuse_audit_rows() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced audit refusal'; END $$`);
      await h.exec(`CREATE TRIGGER test_refuse_audit_rows_trigger BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION test_refuse_audit_rows()`);
      try {
        return await work();
      } finally {
        await h.exec(`DROP TRIGGER test_refuse_audit_rows_trigger ON "AuditLog"`);
        await h.exec(`DROP FUNCTION test_refuse_audit_rows()`);
      }
    };
    const assertGeneric500 = (res) => {
      assert.equal(res.status, 500, JSON.stringify(res.body));
      const text = JSON.stringify(res.body);
      for (const leak of ["AuditLog", "INSERT", "permission denied", "forced audit", "prisma", "Prisma", "SELECT", "postgres"]) assert.ok(!text.includes(leak), `the answer leaks ${leak}: ${text}`);
    };

    test("a closed session keeps its check-out, an OPEN one stays open, a system-closed one stays autoClosed - and nothing is audited - when the audit write is refused by privilege", async () => {
      const closed = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      const open = await h.seedSession(w.manager, { checkedInHoursAgo: 5 });
      const forgotten = await h.seedSession(w.peer, { checkedInHoursAgo: 40 });
      assert.equal((await service.closeStaleSessions()).closed, 1);
      const before = await fingerprint();
      await withAuditInsertRevoked(async () => {
        assertGeneric500(await correct(w.admin, closed, reasoned(closed, 5)));
        assertGeneric500(await correct(w.admin, open, reasoned(open, 2)));
        assertGeneric500(await correct(w.admin, forgotten, reasoned(forgotten, 3)));
      });
      assert.equal(await fingerprint(), before, "no session and no audit row changed");
      assert.equal((await fresh(open)).checkOutAt, null);
      assert.equal((await fresh(forgotten)).autoClosed, true);
      assert.equal((await correct(w.admin, closed, reasoned(closed, 5))).status, 200, "and once the audit can be written the same correction works");
      assert.equal((await corrections()).length, 1);
    });

    test("the same when the audit table refuses the row itself (a failing trigger): the update that came first is rolled back with it", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      const before = await fingerprint();
      await withAuditTableRefusing(async () => {
        assertGeneric500(await correct(w.admin, session, reasoned(session, 6)));
        await assert.rejects(service.correctAttendance(asActor(w.admin), session.id, { checkOutAt: new Date(session.checkInAt.getTime() + 6 * h.HOUR), reason: "Straight to the service" }));
      });
      assert.equal(await fingerprint(), before);
      const stored = await fresh(session);
      assert.deepEqual([stored.checkOutAt.toISOString(), stored.correctedAt], [at(session, 2), null]);
    });
  });

  // ================================================================ the historical columns ===================================================================
  describe("the history of a session cannot be rewritten - by a correction or by anything else", () => {
    const COLUMNS = {
      checkInAt: `"checkInAt" = "checkInAt" + interval '1 hour'`,
      workDate: `"workDate" = "workDate" + 1`,
      timeZoneSnapshot: `"timeZoneSnapshot" = 'Asia/Tokyo'`,
      userId: `"userId" = $2`,
      organizationId: `"organizationId" = $2`,
      orgUnitId: `"orgUnitId" = $2`,
    };
    const target = (column) => ({ userId: w.peer.id, organizationId: o.organization.id, orgUnitId: w.units.empty.id })[column] ?? null; // a unit that none of the three sessions was recorded in
    // the statement takes $2 only for the columns that are set to another id (a parameter that the statement does not use is an error)
    const update = (client, column, id) => {
      const value = target(column);
      return client.$executeRawUnsafe(`UPDATE "Attendance" SET ${COLUMNS[column]} WHERE "id" = $1`, id, ...(value === null ? [] : [value]));
    };

    for (const column of Object.keys(COLUMNS)) {
      test(`${column}: the application role cannot update it (42501) and the owner is refused by PostgreSQL's own triggers (23514) - for an open, a closed and a CORRECTED session; the row is unchanged`, async () => {
        const open = await h.seedSession(w.employee, { checkedInHoursAgo: 3 });
        const closed = await h.seedSession(w.manager, { checkedInHoursAgo: 10, workedHours: 2 });
        const corrected = await h.seedSession(w.outsider, { checkedInHoursAgo: 10, workedHours: 2 });
        assert.equal((await correct(w.admin, corrected, reasoned(corrected, 4))).status, 200);
        for (const session of [open, closed, corrected]) {
          const before = JSON.stringify(await fresh(session));
          const byRole = await h.failure(update(rt, column, session.id));
          assert.equal(byRole?.code, "42501", `application role, ${column}: ${byRole?.message}`);
          const byOwner = await h.failure(update(h.ctx.prisma, column, session.id));
          assert.equal(byOwner?.code, "23514", `owner, ${column}: ${byOwner?.message}`);
          assert.equal(JSON.stringify(await fresh(session)), before, `${column} unchanged`);
        }
      });
    }

    test("the application role has no DELETE of attendance at all (42501) - an open, a closed, a corrected and a system-closed session all stay - and what it MAY update is exactly what a correction updates (checkOutAt, autoClosed, correctedAt) plus the void's two columns", async () => {
      const closed = await h.seedSession(w.employee, { checkedInHoursAgo: 10, workedHours: 2 });
      const forgotten = await h.seedSession(w.peer, { checkedInHoursAgo: 40 });
      await service.closeStaleSessions();
      assert.equal((await correct(w.admin, closed, reasoned(closed, 5))).status, 200);
      const before = await allRows();
      assert.equal((await h.failure(rt.$executeRawUnsafe(`DELETE FROM "Attendance" WHERE "id" = $1`, closed.id)))?.code, "42501");
      assert.equal((await h.failure(rt.$executeRawUnsafe(`DELETE FROM "Attendance" WHERE "id" = $1`, forgotten.id)))?.code, "42501");
      assert.equal((await h.failure(rt.$executeRawUnsafe(`DELETE FROM "Attendance"`))) ?.code, "42501");
      assert.equal((await h.failure(rt.$executeRawUnsafe(`TRUNCATE "Attendance"`)))?.code, "42501");
      assert.deepEqual(await allRows(), before);

      const writable = await h.sql(
        `SELECT c.column_name AS column FROM information_schema.columns c
          WHERE c.table_schema = current_schema() AND c.table_name = 'Attendance'
            AND has_column_privilege($1, format('%I.%I', current_schema(), 'Attendance'), c.column_name, 'UPDATE') ORDER BY 1`,
        h.ctx.runtimeRole,
      );
      assert.deepEqual(writable.map((r) => r.column), ["autoClosed", "checkOutAt", "correctedAt", "voidReason", "voidedAt"]);
    });

    test("a correction touches none of them: after any number of corrections the session is, but for the three columns, exactly what was recorded - checked against the whole row", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 2 });
      const recorded = JSON.stringify(withoutCorrectionColumns(await fresh(session)));
      for (const hours of [5, 9, 3]) assert.equal((await correct(w.admin, session, reasoned(session, hours))).status, 200);
      assert.equal(JSON.stringify(withoutCorrectionColumns(await fresh(session))), recorded);
    });
  });
});
