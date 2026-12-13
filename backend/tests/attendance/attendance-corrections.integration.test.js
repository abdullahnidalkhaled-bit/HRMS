// ATTENDANCE CORRECTION (Phase 5): PATCH /api/attendance/:id { checkOutAt, reason }. The contract, every refusal, who may, what a correction can never change (whose session it is, its day,
// its zone, its snapshot), the compare-and-swap between concurrent corrections, and the one-session-per-work-date rule that no correction can break. The audit side is in
// attendance-audit.integration.test.js. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

describe("attendance correction", () => {
  let w;
  let o;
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
  });

  const correct = (actor, session, body) => h.req(actor, "patch", `/api/attendance/${session.id ?? session}`, body);
  const at = (session, hours) => new Date(session.checkInAt.getTime() + hours * h.HOUR).toISOString();
  const fresh = (session) => h.ctx.prisma.attendance.findUnique({ where: { id: session.id } });
  const audits = (action) => h.ctx.prisma.auditLog.findMany({ where: { action }, orderBy: { createdAt: "asc" } });
  const fingerprint = async () => JSON.stringify({ attendance: await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }), audit: await h.ctx.prisma.auditLog.count() });
  const COLUMNS = ["userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot", "createdAt", "legacyMultiSessionExempt"];

  describe("the contract", () => {
    test("200 with the corrected session: the new check-out, autoClosed false, correctedAt = the database clock; the body is exactly { checkOutAt, reason }", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 8, workedHours: 2 });
      const res = await correct(w.admin, session, { checkOutAt: at(session, 5), reason: "  Confirmed with the employee  " });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(Object.keys(res.body).sort(), ["autoClosed", "checkInAt", "checkOutAt", "correctedAt", "id", "orgUnitId", "timeZoneSnapshot", "userId", "workDate"]);
      assert.equal(res.body.checkOutAt, at(session, 5));
      assert.equal(res.body.autoClosed, false);
      assert.ok(Math.abs(Date.parse(res.body.correctedAt) - Date.now()) < 60_000, "correctedAt is now, by the database clock");
      assert.equal((await audits("ATTENDANCE_CORRECTED"))[0].reason, "Confirmed with the employee", "the reason is trimmed");
    });

    test("an administrator can CLOSE a session that is still open (it is a correction: reason and audit included), and can confirm an automatic closure", async () => {
      const open = await h.seedSession(w.employee, { checkedInHoursAgo: 3 });
      const closedByAdmin = await correct(w.admin, open, { checkOutAt: at(open, 2), reason: "The employee left at five o'clock" });
      assert.equal(closedByAdmin.status, 200);
      assert.deepEqual([closedByAdmin.body.autoClosed, closedByAdmin.body.checkOutAt === at(open, 2)], [false, true]);

      const forgotten = await h.seedSession(w.manager, { checkedInHoursAgo: 40 });
      await service.closeStaleSessions();
      const auto = await fresh(forgotten);
      assert.equal(auto.autoClosed, true);
      const confirmed = await correct(w.admin, forgotten, { checkOutAt: auto.checkOutAt.toISOString(), reason: "The automatic time is right" });
      assert.equal(confirmed.status, 200, "the same time is allowed for an automatic closure: it marks it as verified");
      assert.equal(confirmed.body.autoClosed, false);
    });

    test("every refusal is a clear 400 and changes nothing: no reason, a short or long reason, no or a malformed check-out, a time without an offset, unknown fields, a malformed id", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 8, workedHours: 2 });
      const before = await fingerprint();
      const good = at(session, 4);
      for (const [label, body] of [
        ["no reason", { checkOutAt: good }],
        ["reason too short", { checkOutAt: good, reason: "ab" }],
        ["reason blank", { checkOutAt: good, reason: "     " }],
        ["reason too long", { checkOutAt: good, reason: "x".repeat(501) }],
        ["no checkOutAt", { reason: "A good reason" }],
        ["a time without an offset", { checkOutAt: good.replace("Z", ""), reason: "A good reason" }],
        ["not a time", { checkOutAt: "yesterday", reason: "A good reason" }],
        ["a number", { checkOutAt: 1700000000000, reason: "A good reason" }],
        ["an unknown field: userId", { checkOutAt: good, reason: "A good reason", userId: w.manager.id }],
        ["an unknown field: orgUnitId", { checkOutAt: good, reason: "A good reason", orgUnitId: w.units.ops.id }],
        ["an unknown field: workDate", { checkOutAt: good, reason: "A good reason", workDate: "2020-01-01" }],
        ["an unknown field: checkInAt", { checkOutAt: good, reason: "A good reason", checkInAt: at(session, -1) }],
        ["an unknown field: autoClosed", { checkOutAt: good, reason: "A good reason", autoClosed: true }],
        ["an unknown field: timeZoneSnapshot", { checkOutAt: good, reason: "A good reason", timeZoneSnapshot: "Asia/Riyadh" }],
      ]) {
        const res = await correct(w.admin, session, body);
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], label);
      }
      assert.equal((await correct(w.admin, "not-a-uuid", { checkOutAt: good, reason: "A good reason" })).status, 400);
      assert.equal(await fingerprint(), before);
    });

    test("the dates are validated: before the check-in, in the future, overlapping the employee's NEXT session, the same time as the current check-out - 400 INVALID_ATTENDANCE_INTERVAL or 'nothing to update'", async () => {
      const first = await h.seedSession(w.employee, { checkedInHoursAgo: 60, workedHours: 2 });
      const next = await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 2 }); // another day, later
      const before = await fingerprint();
      const early = await correct(w.admin, first, { checkOutAt: at(first, -1), reason: "Before the check-in" });
      assert.deepEqual([early.status, early.body.error.code], [400, "INVALID_ATTENDANCE_INTERVAL"]);
      const future = await correct(w.admin, next, { checkOutAt: new Date(Date.now() + 3 * h.HOUR).toISOString(), reason: "In the future" });
      assert.deepEqual([future.status, future.body.error.code], [400, "INVALID_ATTENDANCE_INTERVAL"]);
      const overlap = await correct(w.admin, first, { checkOutAt: at(next, 1), reason: "Runs into the next session" });
      assert.deepEqual([overlap.status, overlap.body.error.code], [400, "INVALID_ATTENDANCE_INTERVAL"]);
      assert.ok(overlap.body.error.details.nextCheckInAt);
      const same = await correct(w.admin, first, { checkOutAt: at(first, 2), reason: "The same time as now" });
      assert.deepEqual([same.status, same.body.error.code], [400, "VALIDATION_ERROR"]);
      assert.equal(await fingerprint(), before);
      assert.equal((await correct(w.admin, first, { checkOutAt: at(next, -1), reason: "Right up to the next session is fine" })).status, 200, "at or before the next check-in");
    });

    test("an unknown record is 404, the same as another Organization's for an ADMIN", async () => {
      const foreign = await h.seedSession(o.employee, { checkedInHoursAgo: 8, workedHours: 2 });
      const unknown = await correct(w.admin, "00000000-0000-4000-8000-000000000000", { checkOutAt: at(foreign, 3), reason: "No such record" });
      const crossOrganization = await correct(w.admin, foreign, { checkOutAt: at(foreign, 3), reason: "Another Organization" });
      assert.deepEqual([unknown.status, crossOrganization.status], [404, 404]);
      assert.deepEqual([crossOrganization.body.error.code, crossOrganization.body.error.message], [unknown.body.error.code, unknown.body.error.message], "no way to tell them apart");
    });
  });

  describe("who may correct", () => {
    test("an ADMIN corrects in their own Organization only; a SUPER_ADMIN (a platform identity: Phase 10), a MANAGER and an EMPLOYEE never - not even their own session, not even a session of their own unit", async () => {
      const mine = await h.seedSession(w.employee, { checkedInHoursAgo: 8, workedHours: 2 });
      const theirs = await h.seedSession(o.employee, { checkedInHoursAgo: 8, workedHours: 2 });
      const ownManager = await h.seedSession(w.manager, { checkedInHoursAgo: 8, workedHours: 2 });
      const body = (session) => ({ checkOutAt: at(session, 4), reason: "A reasoned correction" });
      assert.equal((await correct(w.admin, mine, { ...body(mine), checkOutAt: at(mine, 5) })).status, 200, "their own Organization");
      assert.equal((await correct(o.admin, theirs, { ...body(theirs), checkOutAt: at(theirs, 5) })).status, 200, "the other Organization's ADMIN, theirs");
      const before = await fingerprint();
      for (const [actor, session] of [[w.superAdmin, mine], [w.superAdmin, theirs], [w.manager, mine], [w.manager, ownManager], [w.employee, mine], [w.employee, ownManager], [w.outsiderManager, mine], [null, mine]]) {
        assert.equal((await correct(actor, session, body(session))).status, actor ? 403 : 401, `${actor?.role ?? "anonymous"}`);
      }
      assert.equal(await fingerprint(), before, "nothing changed");
      assert.equal((await correct(o.admin, mine, body(mine))).status, 404, "an ADMIN never reaches another Organization's session");
    });
  });

  describe("the policy is the service's own rule, not only the route's", () => {
    test("THE SERVICE refuses a non-administrator - and the platform identity - who gets past the route (403 NOT_AN_ORGANIZATION_ADMIN, audited), and a cross-Organization ADMIN (404, audited): nothing changes", async () => {
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: 8, workedHours: 2 });
      const foreign = await h.seedSession(o.employee, { checkedInHoursAgo: 8, workedHours: 2 });
      const before = await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } });
      const asActor = (user) => ({ id: user.id, role: user.role, organizationId: user.organizationId ?? null, orgUnitId: user.orgUnitId ?? null });
      for (const actor of [w.manager, w.employee, w.superAdmin]) {
        await assert.rejects(service.correctAttendance(asActor(actor), session.id, { checkOutAt: new Date(session.checkInAt.getTime() + 4 * h.HOUR), reason: "Past the route" }), (err) => err.status === 403 && err.code === "FORBIDDEN");
      }
      await assert.rejects(service.correctAttendance(asActor(w.admin), foreign.id, { checkOutAt: new Date(foreign.checkInAt.getTime() + 4 * h.HOUR), reason: "Another Organization" }), (err) => err.status === 404);
      assert.deepEqual(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }), before);
      const denied = await h.ctx.prisma.auditLog.findMany({ where: { action: "ATTENDANCE_CORRECTION_DENIED" } });
      assert.deepEqual(denied.map((r) => [r.actorId, r.reason]).sort(), [[w.manager.id, "NOT_AN_ORGANIZATION_ADMIN"], [w.employee.id, "NOT_AN_ORGANIZATION_ADMIN"], [w.superAdmin.id, "NOT_AN_ORGANIZATION_ADMIN"], [w.admin.id, "CROSS_ORGANIZATION"]].sort());
    });
  });

  describe("what a correction can never change", () => {
    test("the session keeps its identity, its day, its zone and its SNAPSHOT - even after the employee moved to another unit - and only checkOutAt, autoClosed and correctedAt change", async () => {
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-in")).status, 201);
      const [session] = await h.ctx.prisma.attendance.findMany({ where: { userId: w.employee.id } });
      assert.equal((await h.req(w.admin, "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: w.units.ops.id })).status, 200);
      const res = await correct(w.admin, session, { checkOutAt: session.checkInAt.toISOString(), reason: "The employee forgot to check out" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const after = await fresh(session);
      for (const column of COLUMNS) assert.deepEqual(after[column], session[column], `${column} is exactly as recorded`);
      assert.equal(after.orgUnitId, w.units.sales.id, "the unit it was recorded in, not the one the employee is in now");
      assert.notEqual(after.checkOutAt, null);
      const [row] = await audits("ATTENDANCE_CORRECTED");
      assert.equal(row.before.orgUnitId, w.units.sales.id);
      assert.equal(row.after.orgUnitId, w.units.sales.id);
    });

    test("a correction cannot break one-session-per-work-date: it moves nothing that the index looks at, and the day still refuses a second session afterwards", async () => {
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-in")).status, 201);
      const [session] = await h.ctx.prisma.attendance.findMany({ where: { userId: w.employee.id } });
      assert.equal((await correct(w.admin, session, { checkOutAt: session.checkInAt.toISOString(), reason: "Closing it for the employee" })).status, 200);
      const again = await h.req(w.employee, "post", "/api/attendance/check-in");
      assert.deepEqual([again.status, again.body.error.code], [409, "ALREADY_RECORDED_FOR_DATE"], "corrected or not, the day has its session");
      assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: w.employee.id } }), 1);
    });

    test("corrected sessions of legacy history (no unit) stay without a unit: a correction does not invent one", async () => {
      const legacy = await h.seedSession(w.employee, { checkedInHoursAgo: 60, workedHours: 2, unit: null });
      assert.equal((await correct(w.admin, legacy, { checkOutAt: at(legacy, 5), reason: "Correcting a session of the history" })).status, 200);
      assert.equal((await fresh(legacy)).orgUnitId, null);
    });
  });

  describe("concurrency", () => {
    test("two administrators correcting the SAME session at the same moment: the record never ends up as a mixture - each answer is 200 or a clean 409 CONFLICT - and every 200 has its audit row, chained", async () => {
      const secondAdmin = await h.createUser("ADMIN"); // another ADMIN of the same Organization (the platform identity no longer corrects)
      for (let round = 0; round < 6; round += 1) {
        const session = await h.seedSession(await h.createUser("EMPLOYEE", w.units.sales.id), { checkedInHoursAgo: 10, workedHours: 2 });
        const [a, b] = await Promise.all([
          correct(w.admin, session, { checkOutAt: at(session, 5), reason: "First administrator" }),
          correct(secondAdmin, session, { checkOutAt: at(session, 6), reason: "Second administrator" }),
        ]);
        assert.ok([a.status, b.status].every((s) => [200, 409].includes(s)), JSON.stringify([a.body, b.body]));
        assert.ok([a.status, b.status].includes(200), "at least one wins");
        const final = await fresh(session);
        const winners = [a, b].filter((r) => r.status === 200).map((r) => r.body.checkOutAt);
        assert.ok(winners.includes(final.checkOutAt.toISOString()), "the stored value is one of the answered ones (the last)");
        const rows = (await audits("ATTENDANCE_CORRECTED")).filter((r) => r.entityId === session.id);
        assert.equal(rows.length, winners.length, "one audit row for each correction that happened");
        if (rows.length === 2) assert.equal(rows[1].before.checkOutAt, rows[0].after.checkOutAt, "chained: the second saw the first");
      }
    });

    test("a correction at the same moment as the cleanup job or the employee's check-out of that very session: one wins, the other is a clean refusal, nothing is half done", async () => {
      for (let round = 0; round < 4; round += 1) {
        const person = await h.createUser("EMPLOYEE", w.units.sales.id);
        const session = await h.seedSession(person, { checkedInHoursAgo: 40 });
        const [fix, , out] = await Promise.all([correct(w.admin, session, { checkOutAt: at(session, 3), reason: "Corrected while the system closes it" }), service.closeStaleSessions(), h.req(person, "post", "/api/attendance/check-out")]);
        assert.ok([200, 409].includes(fix.status), JSON.stringify(fix.body));
        assert.ok([200, 409].includes(out.status));
        const final = await fresh(session);
        assert.notEqual(final.checkOutAt, null, "closed by someone");
        assert.equal(final.autoClosed, fix.status !== 200 || final.correctedAt === null, "autoClosed unless the correction is the last word");
        for (const column of COLUMNS) assert.deepEqual(final[column], session[column]);
      }
    });
  });
});
