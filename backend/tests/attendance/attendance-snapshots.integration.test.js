// ATTENDANCE (Phase 5), through the API and the service: the snapshot written at check-in, who may record attendance (at the route AND in the service), what is refused in an inactive
// unit / Organization / account, one session per employee per work date (sequential, after check-out, after a forgotten check-out, concurrent, next to legacy duplicates) and the
// guarantee that nothing that happens to an employee afterwards rewrites a session. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");
const { ageOpenSession } = require("./attendance-support");

describe("attendance: the snapshot and the rules of a new session", () => {
  let w;
  let service; // the attendance service itself: the same code the routes call, for the cases the routes never let through

  before(async () => {
    await h.start();
    service = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.service.js"));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
  });

  const checkIn = (user, body) => h.req(user, "post", "/api/attendance/check-in", body);
  const checkOut = (user) => h.req(user, "post", "/api/attendance/check-out");
  const sessions = (user) => h.ctx.prisma.attendance.findMany({ where: { userId: user.id }, orderBy: { checkInAt: "asc" } });
  const audits = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  const asActor = (user) => ({ id: user.id, role: user.role, organizationId: user.organizationId ?? null, orgUnitId: user.orgUnitId ?? null });
  const fingerprint = async () => JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }));
  // The business zone whose "today" began more than 17 hours ago RIGHT NOW (so that a session checked in 17 hours ago has TODAY's work date there): a fixed-offset zone at 17:00 or later.
  async function zoneWhereTodayIsOld() {
    const rows = await h.sql(
      `SELECT name FROM pg_timezone_names
        WHERE name LIKE 'Etc/GMT%' AND name !~ '^Etc/GMT[0+-]?0?$'
          AND "hr_work_date"((now() AT TIME ZONE 'UTC') - interval '17 hours', name) = "hr_work_date"((now() AT TIME ZONE 'UTC'), name) ORDER BY name LIMIT 1`,
    );
    assert.ok(rows.length > 0, "some zone is at or after 17:00 local now");
    return rows[0].name;
  }

  describe("the snapshot at check-in", () => {
    test("a MANAGER and an EMPLOYEE each get a session that carries their Organization, their CURRENT unit and the zone of the day; the answer shows the unit and the zone, never the Organization", async () => {
      for (const [user, unit] of [[w.employee, w.units.sales], [w.outsiderManager, w.units.ops]]) {
        const res = await checkIn(user);
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal(res.body.orgUnitId, unit.id);
        assert.equal(res.body.timeZoneSnapshot, "UTC");
        assert.ok(!("organizationId" in res.body) && !("legacyMultiSessionExempt" in res.body));
        const [row] = await sessions(user);
        assert.deepEqual([row.organizationId, row.orgUnitId, row.timeZoneSnapshot, row.legacyMultiSessionExempt], [w.organization.id, unit.id, "UTC", false]);
        assert.equal(row.workDate.toISOString().slice(0, 10), row.checkInAt.toISOString().slice(0, 10), "in the UTC zone the day is the UTC date");
      }
    });

    test("an employee transferred BEFORE checking in is recorded in the NEW unit", async () => {
      assert.equal((await h.req(w.admin, "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: w.units.ops.id })).status, 200);
      const res = await checkIn(w.employee);
      assert.equal(res.status, 201);
      assert.equal(res.body.orgUnitId, w.units.ops.id);
    });

    test("NOTHING that happens to the employee afterwards rewrites the session: a transfer, a unit move, a deactivation of the unit's manager, a promotion, a deactivation", async () => {
      assert.equal((await checkIn(w.employee)).status, 201);
      assert.equal((await checkOut(w.employee)).status, 200);
      const before = await fingerprint();
      assert.equal((await h.req(w.admin, "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: w.units.ops.id })).status, 200);
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${w.units.sales.id}`, { parentId: w.units.ops.id })).status, 200);
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${w.units.sales.id}`, { name: "Sales, renamed" })).status, 200);
      assert.equal((await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.empty.id })).status, 200);
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { role: "MANAGER" })).status, 200);
      assert.equal((await h.req(w.admin, "delete", `/api/users/${w.employee.id}`)).status, 200);
      assert.equal(await fingerprint(), before, "every Attendance row is byte for byte what it was");
      const [row] = await sessions(w.employee);
      assert.equal(row.orgUnitId, w.units.sales.id, "still the unit it was recorded in");
    });

    test("the zone is the database's: in another business zone the day is that zone's date, and the snapshot says which zone", async () => {
      // a zone whose date is NOT the UTC date right now (UTC+14 or UTC-11: at any moment at least one of them differs)
      const [{ zone }] = await h.sql(
        `SELECT CASE WHEN "hr_work_date"(now() AT TIME ZONE 'UTC', 'Pacific/Kiritimati') <> (now() AT TIME ZONE 'UTC')::date THEN 'Pacific/Kiritimati' ELSE 'Pacific/Pago_Pago' END AS zone`,
      );
      await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = $1`, zone);
      try {
        const res = await checkIn(w.employee);
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal(res.body.timeZoneSnapshot, zone);
        const [{ expected, utcDate }] = await h.sql(`SELECT "hr_work_date"(now() AT TIME ZONE 'UTC', $1)::text AS expected, (now() AT TIME ZONE 'UTC')::date::text AS "utcDate"`, zone);
        assert.equal(res.body.workDate.slice(0, 10), expected);
        assert.notEqual(expected, utcDate, "and it is not the UTC date: the zone really mattered");
      } finally {
        await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC'`);
      }
    });
  });

  describe("who may record attendance", () => {
    test("an ADMIN and a SUPER_ADMIN are refused at the route (403) - nothing is created - and so is anonymous (401)", async () => {
      for (const actor of [w.admin, w.superAdmin]) {
        assert.equal((await checkIn(actor)).status, 403);
        assert.equal((await checkOut(actor)).status, 403);
      }
      assert.equal((await checkIn(null)).status, 401);
      assert.equal(await h.ctx.prisma.attendance.count(), 0);
    });

    test("THE SERVICE refuses them too, for a caller that gets past the route: 403 NOT_A_MEMBER, audited as a refusal, nothing created", async () => {
      for (const actor of [w.admin, w.superAdmin]) {
        await assert.rejects(service.checkIn(asActor(actor)), (err) => err.status === 403 && err.code === "FORBIDDEN");
        await assert.rejects(service.checkOut(asActor(actor)), (err) => err.status === 403);
      }
      assert.equal(await h.ctx.prisma.attendance.count(), 0);
      const denied = await audits({ action: { in: ["ATTENDANCE_CHECK_IN_DENIED", "ATTENDANCE_CHECK_OUT_DENIED"] } });
      assert.deepEqual(denied.map((r) => [r.action, r.actorId, r.reason, r.entity]).sort(), [
        ["ATTENDANCE_CHECK_IN_DENIED", w.admin.id, "NOT_A_MEMBER", "User"],
        ["ATTENDANCE_CHECK_IN_DENIED", w.superAdmin.id, "NOT_A_MEMBER", "User"],
        ["ATTENDANCE_CHECK_OUT_DENIED", w.admin.id, "NOT_A_MEMBER", "User"],
        ["ATTENDANCE_CHECK_OUT_DENIED", w.superAdmin.id, "NOT_A_MEMBER", "User"],
      ].sort());
    });

    test("nobody records attendance FOR SOMEBODY ELSE: a manager's request that names an employee creates the MANAGER's own session, and an employee cannot close another's", async () => {
      const res = await checkIn(w.manager, { userId: w.employee.id, orgUnitId: w.units.ops.id, organizationId: w.organization.id });
      assert.equal(res.status, 201);
      assert.equal(res.body.userId, w.manager.id);
      assert.equal(res.body.orgUnitId, w.units.sales.id, "the unit is the caller's, not the one in the body");
      assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: w.employee.id } }), 0);
      assert.equal((await checkOut(w.employee)).status, 409, "the employee has no open session of their own: the manager's is not reachable");
      assert.equal((await sessions(w.manager))[0].checkOutAt, null);
    });
  });

  describe("an inactive account, unit or Organization cannot start a session (403, audited) - and nothing is created", () => {
    const refusal = async (actor, expectedReason) => {
      await assert.rejects(service.checkIn(asActor(actor)), (err) => err.status === 403 && err.code === "FORBIDDEN" && /not active|cannot check in|belong to a unit/i.test(err.message));
      const [row] = await audits({ action: "ATTENDANCE_CHECK_IN_DENIED", actorId: actor.id });
      assert.equal(row?.reason, expectedReason);
      assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: actor.id } }), 0);
    };

    test("an INACTIVE unit (an operator left the employee in it): through the route 403 too", async () => {
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, w.units.sales.id);
      assert.equal((await checkIn(w.employee)).status, 403);
      await refusal(w.employee, "INACTIVE_UNIT");
    });

    test("an INACTIVE Organization (the route never lets its people in: 401; the service refuses anyway)", async () => {
      assert.equal((await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`)).status, 200);
      assert.equal((await checkIn(w.employee)).status, 401);
      await refusal(w.employee, "INACTIVE_ORGANIZATION");
    });

    test("an INACTIVE employee (the route: 401; the service refuses anyway)", async () => {
      await h.req(w.admin, "delete", `/api/users/${w.employee.id}`);
      assert.equal((await checkIn(w.employee)).status, 401);
      await refusal(w.employee, "INACTIVE_ACCOUNT");
    });

    test("the refusal is about STARTING a session: an open one can still be closed in a deactivated unit", async () => {
      assert.equal((await checkIn(w.employee)).status, 201);
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, w.units.sales.id);
      assert.equal((await checkOut(w.employee)).status, 200);
      assert.equal((await sessions(w.employee))[0].orgUnitId, w.units.sales.id);
    });
  });

  describe("one session per employee per work date", () => {
    test("a second check-in while checked in: 409 ALREADY_CHECKED_IN with the open check-in; after check-out: 409 ALREADY_RECORDED_FOR_DATE with the date; one row in all", async () => {
      assert.equal((await checkIn(w.employee)).status, 201);
      const open = await checkIn(w.employee);
      assert.deepEqual([open.status, open.body.error.code], [409, "ALREADY_CHECKED_IN"]);
      assert.ok(open.body.error.details.checkInAt);
      await ageOpenSession(w.employee); // an ORDINARY session: one that lasted longer than the accidental-check-out threshold (a shorter one is voided, and its day may be retried once)
      assert.equal((await checkOut(w.employee)).status, 200);
      const closed = await checkIn(w.employee);
      assert.deepEqual([closed.status, closed.body.error.code], [409, "ALREADY_RECORDED_FOR_DATE"]);
      assert.match(closed.body.error.details.workDate, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal((await sessions(w.employee)).length, 1);
    });

    test("a forgotten check-out does NOT permit a second session on the same work date: the forgotten session is closed by the system (and stays closed), the new check-in is refused", async () => {
      const zone = await zoneWhereTodayIsOld();
      await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = $1`, zone);
      try {
        const forgotten = await h.seedSession(w.employee, { checkedInHoursAgo: 17, zone });
        const res = await checkIn(w.employee);
        assert.deepEqual([res.status, res.body.error.code], [409, "ALREADY_RECORDED_FOR_DATE"], JSON.stringify(res.body));
        const rows = await sessions(w.employee);
        assert.equal(rows.length, 1, "no second session");
        assert.equal(rows[0].id, forgotten.id);
        assert.equal(rows[0].autoClosed, true, "the forgotten session was closed by the system");
        assert.equal(rows[0].checkOutAt.getTime(), rows[0].checkInAt.getTime() + 8 * h.HOUR, "at check-in + 8 hours");
        assert.equal((await audits({ action: "ATTENDANCE_AUTO_CLOSED", entityId: forgotten.id })).length, 1, "and that is on the record, once");
      } finally {
        await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC'`);
      }
    });

    test("a different work date is a different session: a forgotten session of an EARLIER day is closed and today's starts; a closed one of yesterday does not block today", async () => {
      const yesterday = await h.seedSession(w.employee, { checkedInHoursAgo: 40, workedHours: 4 });
      const forgotten = await h.seedSession(w.manager, { checkedInHoursAgo: 40 });
      assert.equal((await checkIn(w.employee)).status, 201);
      assert.equal((await checkIn(w.manager)).status, 201);
      assert.equal((await sessions(w.employee)).length, 2);
      const [old] = await sessions(w.manager);
      assert.equal(old.id, forgotten.id);
      assert.equal(old.autoClosed, true);
      assert.equal(yesterday.workDate.getTime() < Date.now(), true);
    });

    test("CONCURRENT check-ins of one employee (12 at once): exactly one session is created, the others are 409 ALREADY_CHECKED_IN, one check-in is audited", async () => {
      const results = await Promise.all(Array.from({ length: 12 }, () => checkIn(w.employee)));
      assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results.map((r) => r.status)));
      for (const r of results.filter((x) => x.status !== 201)) assert.deepEqual([r.status, r.body.error.code], [409, "ALREADY_CHECKED_IN"]);
      assert.equal((await sessions(w.employee)).length, 1);
      assert.equal((await audits({ action: "ATTENDANCE_CHECKED_IN", subjectUserId: w.employee.id })).length, 1);
    });

    test("CONCURRENT check-ins of different employees do not interfere: every one is created", async () => {
      const people = await Promise.all(Array.from({ length: 8 }, () => h.createUser("EMPLOYEE", w.units.sales.id)));
      const results = await Promise.all(people.map((p) => checkIn(p)));
      assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.status)));
      assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: { in: people.map((p) => p.id) } } }), 8);
    });

    test("a check-in at the same moment as a check-out of the SAME employee never leaves two open sessions or a lost audit row", async () => {
      assert.equal((await checkIn(w.employee)).status, 201);
      await ageOpenSession(w.employee); // an ordinary session: its check-out is not an accidental one (that race is in accidental-checkout.integration.test.js)
      const results = await Promise.all([checkOut(w.employee), checkIn(w.employee), checkOut(w.employee), checkIn(w.employee)]);
      assert.ok(results.every((r) => [200, 201, 409].includes(r.status)), JSON.stringify(results.map((r) => r.status)));
      const rows = await sessions(w.employee);
      assert.equal(rows.length, 1, "one session per day, whatever the order");
      assert.equal(rows.filter((r) => r.checkOutAt === null).length + rows.filter((r) => r.checkOutAt !== null).length, 1);
      assert.equal((await audits({ action: "ATTENDANCE_CHECKED_OUT", subjectUserId: w.employee.id })).length, rows.filter((r) => r.checkOutAt).length, "one audit row for each closure that happened");
    });

    test("LEGACY duplicates: a work date that already has legacy sessions (one canonical, the others exempt) refuses a new check-in, every legacy row stays, another employee and another day are unaffected", async () => {
      // today's date, a few milliseconds after its midnight: history (before the cutover). The owner switches the marker guard off for the inserts, as the Phase 1 migration did.
      const legacy = (userId, offsetMs, exempt) =>
        h.exec(
          `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "checkOutAt", "timeZoneSnapshot", "legacyMultiSessionExempt")
           SELECT gen_random_uuid()::text, $1, $2, NULL, d::date, d + ($3 * interval '1 millisecond'), d + ($3 * interval '1 millisecond') + interval '1 minute', 'UTC', $4::boolean
             FROM (SELECT date_trunc('day', now() AT TIME ZONE 'UTC') AS d) x`,
          userId,
          w.organization.id,
          offsetMs,
          exempt,
        );
      await h.exec(`ALTER TABLE "Attendance" DISABLE TRIGGER "Attendance_legacy_exemption_guard"`);
      try {
        await legacy(w.employee.id, 0, false);
        for (const offset of [1, 2, 3, 4]) await legacy(w.employee.id, offset, true);
      } finally {
        await h.exec(`ALTER TABLE "Attendance" ENABLE TRIGGER "Attendance_legacy_exemption_guard"`);
      }
      const before = JSON.stringify(await sessions(w.employee));
      const refused = await checkIn(w.employee);
      assert.deepEqual([refused.status, refused.body.error.code], [409, "ALREADY_RECORDED_FOR_DATE"]);
      assert.equal(JSON.stringify(await sessions(w.employee)), before, "all five legacy rows are exactly as they were");
      assert.equal((await checkIn(w.peer)).status, 201, "another employee, the same day");
      const rows = await sessions(w.employee);
      assert.deepEqual([rows.length, rows.filter((r) => r.orgUnitId === null).length, rows.filter((r) => r.legacyMultiSessionExempt).length], [5, 5, 4], "no unit was invented for any of them");
    });
  });

  describe("another Organization stays apart", () => {
    test("an employee of another Organization records in THEIR Organization and unit, and an ADMIN cannot list it", async () => {
      const o = await seedOtherOrganization();
      const res = await checkIn(o.employee);
      assert.equal(res.status, 201);
      assert.equal(res.body.orgUnitId, o.units.team.id);
      const [row] = await sessions(o.employee);
      assert.equal(row.organizationId, o.organization.id);
      const listed = (await h.req(w.admin, "get", "/api/attendance?limit=100")).body.data.map((s) => s.id);
      assert.ok(!listed.includes(row.id));
    });
  });
});
