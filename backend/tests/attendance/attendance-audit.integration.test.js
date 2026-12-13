// THE AUDIT TRAIL OF ATTENDANCE (Phase 5): check-in, check-out, automatic closure (at the next check-in, at the check-out, by the cleanup job), correction and the refusals of the policy.
// What each row says; that it is written in the SAME transaction as the operation (a failing audit write undoes the operation; a failing operation leaves no row of success); that
// the address of the request is recorded and cannot be chosen by the client; that no secret is ever in it; that the trail stays append-only. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld } = require("../support/world");
const { ageOpenSession } = require("./attendance-support");

const ATTENDANCE_ACTIONS = ["ATTENDANCE_CHECKED_IN", "ATTENDANCE_CHECKED_OUT", "ATTENDANCE_VOIDED", "ATTENDANCE_AUTO_CLOSED", "ATTENDANCE_CORRECTED"];

describe("attendance: the audit trail", () => {
  let w;
  let service;

  before(async () => {
    await h.start();
    service = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.service.js"));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
  });

  const checkIn = (user) => h.req(user, "post", "/api/attendance/check-in");
  const checkOut = (user) => h.req(user, "post", "/api/attendance/check-out");
  const rows = (where = {}) => h.ctx.prisma.auditLog.findMany({ where: { action: { in: ATTENDANCE_ACTIONS }, ...where }, orderBy: { createdAt: "asc" } });
  const sessions = (user) => h.ctx.prisma.attendance.findMany({ where: { userId: user.id }, orderBy: { checkInAt: "asc" } });
  const hoursAfter = (session, n) => new Date(session.checkInAt.getTime() + n * h.HOUR).toISOString();
  const runtimeRole = () => `"${h.ctx.runtimeRole}"`;

  describe("what each event records", () => {
    test("CHECK-IN: who (the employee), which Organization, which session, the snapshot it recorded and where the request came from - and the moment is the database's", async () => {
      const res = await checkIn(w.employee);
      assert.equal(res.status, 201);
      const [row, ...others] = await rows();
      assert.equal(others.length, 0, "one event");
      assert.deepEqual([row.action, row.entity, row.entityId, row.actorId, row.subjectUserId, row.organizationId, row.reason], ["ATTENDANCE_CHECKED_IN", "Attendance", res.body.id, w.employee.id, w.employee.id, w.organization.id, null]);
      assert.equal(row.before, null);
      assert.deepEqual(row.after, {
        workDate: res.body.workDate.slice(0, 10),
        checkInAt: res.body.checkInAt,
        checkOutAt: null,
        autoClosed: false,
        correctedAt: null,
        orgUnitId: w.units.sales.id,
        timeZoneSnapshot: "UTC",
      });
      assert.ok(row.requestId && net.isIP(row.ipAddress) !== 0, `a request id and an address: ${row.ipAddress}`);
      assert.ok(Math.abs(row.createdAt.getTime() - Date.parse(res.body.checkInAt)) < 5_000, "the audit time is the database clock, next to the check-in");
    });

    test("CHECK-OUT: the session before (open) and after (closed), by the employee (an ordinary session: it lasted longer than the accidental-check-out threshold)", async () => {
      const created = (await checkIn(w.manager)).body;
      await ageOpenSession(w.manager);
      const out = await checkOut(w.manager);
      assert.equal(out.status, 200);
      const [, closed] = await rows();
      assert.deepEqual([closed.action, closed.entityId, closed.actorId, closed.organizationId], ["ATTENDANCE_CHECKED_OUT", created.id, w.manager.id, w.organization.id]);
      assert.deepEqual([closed.before.checkOutAt, closed.before.autoClosed], [null, false]);
      assert.deepEqual([closed.after.checkOutAt, closed.after.autoClosed], [out.body.checkOutAt, false]);
      assert.equal(closed.after.orgUnitId, created.orgUnitId, "the snapshot is in both sides: the operation did not change it");
    });

    test("AUTOMATIC CLOSURE at the next check-in: done by the SYSTEM (no actor) about the employee, in the same request, with the way it was found", async () => {
      const forgotten = await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      assert.equal((await checkIn(w.employee)).status, 201);
      const closure = (await rows({ action: "ATTENDANCE_AUTO_CLOSED" }))[0];
      assert.deepEqual([closure.entityId, closure.actorId, closure.subjectUserId, closure.organizationId], [forgotten.id, null, w.employee.id, w.organization.id]);
      assert.match(closure.reason, /\(found at the employee's next check-in\)/);
      assert.equal(closure.after.checkOutAt, new Date(forgotten.checkInAt.getTime() + 8 * h.HOUR).toISOString());
      const [checkInEvent] = await rows({ action: "ATTENDANCE_CHECKED_IN" });
      assert.equal(closure.requestId, checkInEvent.requestId, "the same request: they can be read together");
    });

    test("AUTOMATIC CLOSURE at the check-out (the employee asks to close a session left open for days): the closure, not a check-out", async () => {
      const forgotten = await h.seedSession(w.employee, { checkedInHoursAgo: 30 });
      assert.equal((await checkOut(w.employee)).status, 200);
      assert.deepEqual((await rows()).map((r) => [r.action, r.entityId, r.actorId]), [["ATTENDANCE_AUTO_CLOSED", forgotten.id, null]]);
      assert.match((await rows())[0].reason, /\(found at the employee's check-out\)/);
    });

    test("AUTOMATIC CLOSURE by the cleanup job: no request, so no request id match and no address", async () => {
      const forgotten = await h.seedSession(w.peer, { checkedInHoursAgo: 40 });
      await service.closeStaleSessions();
      const [closure] = await rows({ entityId: forgotten.id });
      assert.deepEqual([closure.action, closure.actorId, closure.ipAddress], ["ATTENDANCE_AUTO_CLOSED", null, null]);
      assert.match(closure.reason, /\(found by the cleanup job\)/);
    });

    test("CORRECTION: before and after, the reason, the correcting administrator and the Organization of the session (see also tests/attendance/attendance-corrections)", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 6, workedHours: 2 });
      const res = await h.req(w.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: hoursAfter(session, 4), reason: "The employee confirmed the real time" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const [row] = await rows({ action: "ATTENDANCE_CORRECTED" });
      assert.deepEqual([row.actorId, row.subjectUserId, row.organizationId, row.reason], [w.admin.id, w.employee.id, w.organization.id, "The employee confirmed the real time"]);
      assert.equal(row.before.checkOutAt, hoursAfter(session, 2));
      assert.equal(row.after.checkOutAt, hoursAfter(session, 4));
      assert.deepEqual([row.before.correctedAt, typeof row.after.correctedAt], [null, "string"]);
      for (const column of ["workDate", "checkInAt", "orgUnitId", "timeZoneSnapshot"]) assert.equal(row.before[column], row.after[column], `${column}: the correction did not change it`);
    });
  });

  describe("the policy's refusals are audited like the other privileged refusals (and the route's are not)", () => {
    test("an ADMIN correcting another Organization's session: 404, and the attempt is recorded as ATTENDANCE_CORRECTION_DENIED with the rule", async () => {
      const { seedOtherOrganization } = require("../support/world");
      const o = await seedOtherOrganization();
      const session = await h.seedSession(o.employee, { checkedInHoursAgo: 6, workedHours: 2 });
      const before = await h.ctx.prisma.attendance.findUnique({ where: { id: session.id } });
      const res = await h.req(w.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: hoursAfter(session, 3), reason: "Trying another Organization" });
      assert.equal(res.status, 404);
      const [denied] = await h.ctx.prisma.auditLog.findMany({ where: { action: "ATTENDANCE_CORRECTION_DENIED" } });
      assert.deepEqual([denied.actorId, denied.entityId, denied.subjectUserId, denied.reason, denied.organizationId], [w.admin.id, session.id, o.employee.id, "CROSS_ORGANIZATION", w.organization.id], "the Organization the attempt came FROM");
      assert.deepEqual([denied.before, denied.after], [null, null], "nothing of the request is stored");
      assert.deepEqual(await h.ctx.prisma.attendance.findUnique({ where: { id: session.id } }), before);
      assert.equal(await rows({ action: "ATTENDANCE_CORRECTED" }).then((r) => r.length), 0);
    });

    test("a refusal by the ROUTE (an employee correcting, an administrator checking in) is not audited: it carries no decision about a record, and would let anyone fill the table", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 6, workedHours: 2 });
      assert.equal((await h.req(w.employee, "patch", `/api/attendance/${session.id}`, { checkOutAt: hoursAfter(session, 3), reason: "My own session" })).status, 403);
      assert.equal((await h.req(w.manager, "patch", `/api/attendance/${session.id}`, { checkOutAt: hoursAfter(session, 3), reason: "A manager" })).status, 403);
      assert.equal((await checkIn(w.admin)).status, 403);
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: { endsWith: "_DENIED" } } }), 0);
    });
  });

  describe("atomic: the operation and its audit row are ONE transaction", () => {
    const failAuditWrites = async (work) => {
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${runtimeRole()}`);
      try {
        return await work();
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${runtimeRole()}`);
      }
    };
    // A trigger that refuses the operation on the table itself: "the attendance write fails" (what a full disk or a failed check would do).
    const failAttendanceWrites = async (event, work) => {
      await h.exec(`CREATE FUNCTION test_forced_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced attendance failure'; END $$`);
      await h.exec(`CREATE TRIGGER test_forced_failure_trigger BEFORE ${event} ON "Attendance" FOR EACH ROW EXECUTE FUNCTION test_forced_failure()`);
      try {
        return await work();
      } finally {
        await h.exec(`DROP TRIGGER test_forced_failure_trigger ON "Attendance"`);
        await h.exec(`DROP FUNCTION test_forced_failure()`);
      }
    };
    const state = async () => JSON.stringify({ attendance: await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }), audit: await h.ctx.prisma.auditLog.count() });

    test("a failing AUDIT write undoes a CHECK-IN: no session, no audit row", async () => {
      const before = await state();
      await failAuditWrites(async () => assert.equal((await checkIn(w.employee)).status, 500));
      assert.equal(await state(), before);
    });

    test("a failing AUDIT write undoes a CHECK-OUT: the session stays open", async () => {
      await h.seedSession(w.employee, { checkedInHoursAgo: 1 });
      const before = await state();
      await failAuditWrites(async () => assert.equal((await checkOut(w.employee)).status, 500));
      assert.equal(await state(), before);
      assert.equal((await sessions(w.employee))[0].checkOutAt, null);
    });

    test("a failing AUDIT write undoes a CORRECTION: the session keeps its check-out", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 6, workedHours: 2 });
      const before = await state();
      await failAuditWrites(async () => assert.equal((await h.req(w.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: hoursAfter(session, 4), reason: "Will not be kept" })).status, 500));
      assert.equal(await state(), before);
    });

    test("a failing AUDIT write undoes an AUTOMATIC CLOSURE - at the next check-in (and the check-in with it) and by the cleanup job", async () => {
      await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      await h.seedSession(w.manager, { checkedInHoursAgo: 40 });
      const before = await state();
      await failAuditWrites(async () => {
        assert.equal((await checkIn(w.employee)).status, 500);
        await assert.rejects(service.closeStaleSessions());
      });
      assert.equal(await state(), before, "nothing was closed, nothing was created, nothing was audited");
      assert.equal((await service.closeStaleSessions()).closed, 2, "and the cleanup does its work once the audit can be written");
    });

    test("a failing CHECK-IN INSERT leaves no audit row", async () => {
      const before = await state();
      await failAttendanceWrites("INSERT", async () => assert.equal((await checkIn(w.employee)).status, 500));
      assert.equal(await state(), before);
    });

    test("a failing attendance UPDATE leaves no audit row: check-out, correction and cleanup", async () => {
      const open = await h.seedSession(w.employee, { checkedInHoursAgo: 1 });
      const closed = await h.seedSession(w.manager, { checkedInHoursAgo: 6, workedHours: 2 });
      await h.seedSession(w.peer, { checkedInHoursAgo: 40 });
      const before = await state();
      await failAttendanceWrites("UPDATE", async () => {
        assert.equal((await checkOut(w.employee)).status, 500);
        assert.equal((await h.req(w.admin, "patch", `/api/attendance/${closed.id}`, { checkOutAt: hoursAfter(closed, 4), reason: "Fails in the database" })).status, 500);
        await assert.rejects(service.closeStaleSessions());
      });
      assert.equal(await state(), before, "no session changed and no row of success exists");
      assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: open.id } })).checkOutAt, null);
    });
  });

  describe("the address, the secrets and the immutability", () => {
    test("the address is the CONNECTION's: a client that sends X-Forwarded-For (or any header) cannot choose what is recorded", async () => {
      const spoof = await fetch(`${h.ctx.baseUrl}/api/attendance/check-in`, { method: "POST", headers: { authorization: `Bearer ${w.employee.token}`, "x-forwarded-for": "6.6.6.6", "x-real-ip": "7.7.7.7", forwarded: "for=8.8.8.8" } });
      assert.equal(spoof.status, 201);
      const [row] = await rows();
      assert.ok(net.isIP(row.ipAddress) !== 0, row.ipAddress);
      assert.ok(!["6.6.6.6", "7.7.7.7", "8.8.8.8"].some((ip) => row.ipAddress.includes(ip)), `recorded ${row.ipAddress}`);
      assert.match(row.ipAddress, /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/, "the loopback connection of the test");
    });

    test("every audit row written by a request has an address and the earlier phases' events too; rows that no request caused have none", async () => {
      await h.req(w.admin, "patch", `/api/users/${w.peer.id}`, { name: "Renamed by the admin" });
      await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      await service.closeStaleSessions();
      const all = await h.ctx.prisma.auditLog.findMany();
      assert.ok(all.some((r) => r.action === "USER_RENAMED" && net.isIP(r.ipAddress) !== 0), "an event of Phase 2 has the address of its request");
      assert.ok(all.filter((r) => r.action === "ATTENDANCE_AUTO_CLOSED").every((r) => r.ipAddress === null));
    });

    test("NO SECRET is in any attendance row: only allowlisted fields, no password, hash or token - whatever the operation", async () => {
      const o = await require("../support/world").seedOtherOrganization();
      await checkIn(w.employee);
      await checkOut(w.employee); // within the threshold: an ACCIDENTAL check-out, voided (ATTENDANCE_VOIDED)
      await checkIn(w.outsider);
      await ageOpenSession(w.outsider);
      await checkOut(w.outsider); // an ordinary check-out (ATTENDANCE_CHECKED_OUT)
      await h.seedSession(w.manager, { checkedInHoursAgo: 40 });
      await service.closeStaleSessions();
      const session = await h.seedSession(w.peer, { checkedInHoursAgo: 6, workedHours: 2 });
      await h.req(w.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: hoursAfter(session, 4), reason: "Correction with a note: not a password" });
      await h.req(o.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: hoursAfter(session, 5), reason: "Cross-Organization attempt" });
      const all = await h.ctx.prisma.auditLog.findMany({ where: { OR: [{ action: { in: ATTENDANCE_ACTIONS } }, { action: "ATTENDANCE_CORRECTION_DENIED" }] } });
      assert.deepEqual([...new Set(all.map((r) => r.action))].sort(), ["ATTENDANCE_AUTO_CLOSED", "ATTENDANCE_CHECKED_IN", "ATTENDANCE_CHECKED_OUT", "ATTENDANCE_CORRECTED", "ATTENDANCE_CORRECTION_DENIED", "ATTENDANCE_VOIDED"], "every kind of event was exercised");
      const allowed = new Set(require(path.join(h.ROOT, "src", "utils", "audit.js")).ALLOWED_FIELDS.Attendance);
      for (const row of all) {
        for (const side of [row.before, row.after]) for (const key of Object.keys(side ?? {})) assert.ok(allowed.has(key), `${row.action}: unexpected field ${key}`);
      }
      assert.ok(!/passw|hash|token|secret|scrypt|eyJ/i.test(JSON.stringify(all.map((r) => [r.before, r.after]))), "no credential-like text in the payloads");
    });

    test("the trail is still append-only: no UPDATE or DELETE of an attendance event - not by the application role, not by the owner - and no address can be added to an old row", async () => {
      await checkIn(w.employee);
      const [row] = await rows();
      const rt = h.runtimeClient("attendance-audit-rt");
      for (const client of [rt, h.ctx.prisma]) {
        for (const statement of [`UPDATE "AuditLog" SET "reason" = 'tampered' WHERE "id" = $1`, `UPDATE "AuditLog" SET "ipAddress" = '9.9.9.9' WHERE "id" = $1`, `DELETE FROM "AuditLog" WHERE "id" = $1`]) {
          assert.equal((await h.failure(client.$executeRawUnsafe(statement, row.id)))?.code, "42501", statement);
        }
      }
      assert.deepEqual((await rows())[0], row);
    });
  });
});
