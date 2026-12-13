// THE FORGOTTEN-CHECK-OUT RULES AND THE CLEANUP JOB (Phase 5). The approved policy: a session open for AT LEAST 16 hours is stale (inclusive) and is closed by the system at EXACTLY check-in + 8
// hours, flagged autoClosed - never stretched to "now" - keeping its work date, its zone and its snapshot, creating nothing, and written to the audit trail once. The boundaries are
// pinned with the SAME SQL fragments the service uses (attendance.rules.js), with the clock supplied by the test. Also: repeated and concurrent runs, midnight crossings, and the
// "preserve" policy of an Organization's deactivation. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { Prisma } = require("@prisma/client");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

describe("attendance: forgotten check-outs and the cleanup job", () => {
  let w;
  let o;
  let service;
  let rules;

  before(async () => {
    await h.start();
    service = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.service.js"));
    rules = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.rules.js"));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  const prisma = () => h.ctx.prisma;
  const sessions = (user) => h.ctx.prisma.attendance.findMany({ where: { userId: user.id }, orderBy: { checkInAt: "asc" } });
  const fingerprint = async () => JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }));
  const closures = (where = {}) => h.ctx.prisma.auditLog.findMany({ where: { action: "ATTENDANCE_AUTO_CLOSED", ...where }, orderBy: { createdAt: "asc" } });
  const ts = (text) => Prisma.sql`${text}::timestamp`;

  describe("the policy, exactly (16 h inclusive, check-in + 8 h)", () => {
    test("the configured numbers are the approved ones: 16 hours and 8 hours (they are never changed silently)", () => {
      assert.equal(rules.policy.staleAfterMs, 16 * h.HOUR);
      assert.equal(rules.policy.autoCloseAfterMs, 8 * h.HOUR);
    });

    test("STALE is INCLUSIVE at exactly 16 hours: one millisecond less is not stale, exactly 16 hours and one millisecond more are", async () => {
      const asOf = ts("2026-05-02 16:00:00");
      const checkIns = ["2026-05-02 00:00:00.001", "2026-05-02 00:00:00", "2026-05-01 23:59:59.999", "2026-05-02 15:59:59.999", "2026-05-01 00:00:00"];
      const rows = await prisma().$queryRaw`
        SELECT x."checkInAt"::text AS "checkIn", (${rules.isStaleAt(asOf)}) AS stale
          FROM (VALUES ${Prisma.join(checkIns.map((c) => Prisma.sql`(${ts(c)})`))}) AS x("checkInAt")`;
      assert.deepEqual(
        Object.fromEntries(rows.map((r) => [r.checkIn, r.stale])),
        { "2026-05-02 00:00:00.001": false, "2026-05-02 00:00:00": true, "2026-05-01 23:59:59.999": true, "2026-05-02 15:59:59.999": false, "2026-05-01 00:00:00": true },
        "16h exactly: stale",
      );
    });

    test("the automatic check-out is EXACTLY check-in + 8 hours - never before the check-in, never after the moment of closing", async () => {
      const checkIn = "2026-05-02 00:00:00";
      const closeAt = async (asOf) => (await prisma().$queryRaw`SELECT (${rules.autoCheckOutAt(ts(asOf))})::text AS out FROM (VALUES (${ts(checkIn)})) AS x("checkInAt")`)[0].out;
      assert.equal(await closeAt("2026-05-02 16:00:00"), "2026-05-02 08:00:00", "stale at exactly 16 h: closed at +8 h, not at 16 h");
      assert.equal(await closeAt("2026-05-09 00:00:00"), "2026-05-02 08:00:00", "a week later: still +8 h");
      assert.equal(await closeAt("2026-05-02 05:00:00"), "2026-05-02 05:00:00", "never after the moment of closing");
      assert.equal(await closeAt("2026-05-01 22:00:00"), "2026-05-02 00:00:00", "never before the check-in");
    });
  });

  describe("the cleanup job", () => {
    test("it closes exactly the stale sessions - at check-in + 8 h, autoClosed - and nothing else: a 15 h session, a closed session and a stale one of a deactivated Organization", async () => {
      const young = await h.seedSession(w.employee, { checkedInHoursAgo: 15 });
      const justStale = await h.seedSession(w.peer, { checkedInHoursAgo: 16, workedHours: null }); // 16 h at the fixture: a little more by the time it runs
      const old = await h.seedSession(w.manager, { checkedInHoursAgo: 40 });
      const closed = await h.seedSession(w.outsider, { checkedInHoursAgo: 30, workedHours: 4 });
      const foreign = await h.seedSession(o.employee, { checkedInHoursAgo: 50 });
      assert.equal((await h.req(w.superAdmin, "delete", `/api/organizations/${o.organization.id}`)).status, 200); // the preserve policy: its sessions stay as they are
      const before = Object.fromEntries((await prisma().attendance.findMany()).map((s) => [s.id, s]));
      const total = await prisma().attendance.count();

      const result = await service.closeStaleSessions();
      assert.deepEqual({ ...result }, { locked: true, found: 3, closed: 3, skipped: 0 });

      const after = Object.fromEntries((await prisma().attendance.findMany()).map((s) => [s.id, s]));
      assert.equal(await prisma().attendance.count(), total, "no session was created");
      for (const stale of [justStale, old, foreign]) {
        const s = after[stale.id];
        assert.equal(s.autoClosed, true);
        assert.equal(s.checkOutAt.getTime(), s.checkInAt.getTime() + 8 * h.HOUR, "EXACTLY check-in + 8 hours");
        for (const column of ["userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot", "createdAt", "correctedAt", "legacyMultiSessionExempt"]) {
          assert.deepEqual(s[column], before[stale.id][column], `${column} is as it was recorded`);
        }
      }
      for (const untouched of [young, closed]) assert.deepEqual(after[untouched.id], before[untouched.id], "not stale / not open: not touched");
      assert.equal(after[young.id].checkOutAt, null);
    });

    test("every closure is audited ONCE: by the SYSTEM (no actor), with the Organization of the session, the employee, the way it was found and no address (no request caused it)", async () => {
      const a = await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      const b = await h.seedSession(o.employee, { checkedInHoursAgo: 40 });
      await service.closeStaleSessions();
      const rows = await closures();
      assert.equal(rows.length, 2);
      for (const [session, organization, user] of [[a, w.organization, w.employee], [b, o.organization, o.employee]]) {
        const row = rows.find((r) => r.entityId === session.id);
        assert.deepEqual([row.entity, row.actorId, row.organizationId, row.subjectUserId, row.ipAddress], ["Attendance", null, organization.id, user.id, null]);
        assert.match(row.reason, /closed automatically at check-in \+ 8 hours \(found by the cleanup job\)/);
        assert.deepEqual([row.before.checkOutAt, row.before.autoClosed, row.after.autoClosed], [null, false, true]);
        assert.equal(row.after.orgUnitId, session.orgUnitId, "the snapshot is in the trail: the closure never changed it");
        assert.equal(row.after.workDate, session.workDate.toISOString().slice(0, 10));
      }
    });

    test("RUNNING IT AGAIN changes nothing: no session is modified a second time, no audit row is added", async () => {
      await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      await h.seedSession(w.manager, { checkedInHoursAgo: 20 });
      assert.equal((await service.closeStaleSessions()).closed, 2);
      const [sessionsBefore, auditBefore] = [await fingerprint(), await prisma().auditLog.count()];
      for (let run = 0; run < 3; run += 1) assert.deepEqual({ ...(await service.closeStaleSessions()) }, { locked: true, found: 0, closed: 0, skipped: 0 });
      assert.equal(await fingerprint(), sessionsBefore);
      assert.equal(await prisma().auditLog.count(), auditBefore);
    });

    // The lock is held by a transaction of THIS test's own connection while `work` runs: the run under test is another session of the database.
    const whileHolding = (schemaKey, work) =>
      prisma().$transaction(async (tx) => {
        await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(${service.CLEANUP_LOCK_KEY}::int, ${schemaKey})`);
        return work();
      });

    test("ONE RUN AT A TIME PER INSTALLATION: while another run of this installation holds the lock a run reports locked and closes nothing; once it is released the session is closed", async () => {
      const stale = await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      const refused = await whileHolding(Prisma.sql`hashtext(current_schema())`, () => service.closeStaleSessions());
      assert.deepEqual({ ...refused }, { locked: false, found: 0, closed: 0, skipped: 0 });
      assert.equal((await prisma().attendance.findUnique({ where: { id: stale.id } })).checkOutAt, null, "nothing was closed");
      assert.equal((await closures()).length, 0, "and nothing was audited");
      assert.deepEqual({ ...(await service.closeStaleSessions()) }, { locked: true, found: 1, closed: 1, skipped: 0 });
    });

    test("another installation in the same database does NOT block this one: a lock held for another schema changes nothing (the parallel test files rely on it, a deployment has one schema)", async () => {
      const stale = await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      const result = await whileHolding(Prisma.sql`hashtext(${"another_installation"})`, () => service.closeStaleSessions());
      assert.deepEqual({ ...result }, { locked: true, found: 1, closed: 1, skipped: 0 });
      assert.equal((await prisma().attendance.findUnique({ where: { id: stale.id } })).autoClosed, true);
    });

    test("CONCURRENT runs (four at once, thirty stale sessions): every session is closed once and audited once; the runs that lost the lock say so", async () => {
      const people = await Promise.all(Array.from({ length: 30 }, () => h.createUser("EMPLOYEE", w.units.sales.id)));
      for (const person of people) await h.seedSession(person, { checkedInHoursAgo: 30 });
      const results = await Promise.all(Array.from({ length: 4 }, () => service.closeStaleSessions()));
      assert.equal(results.reduce((sum, r) => sum + r.closed, 0), 30, JSON.stringify(results));
      assert.ok(results.some((r) => r.locked), "at least one run did the work");
      const rows = await prisma().attendance.findMany({ where: { userId: { in: people.map((p) => p.id) } } });
      assert.ok(rows.every((s) => s.autoClosed && s.checkOutAt.getTime() === s.checkInAt.getTime() + 8 * h.HOUR));
      assert.equal((await closures({ subjectUserId: { in: people.map((p) => p.id) } })).length, 30, "one audit row per closure, none twice");
    });

    test("CONCURRENT with a check-in and a check-out of the same employees: a session is closed by whoever gets there first, once, and audited once", async () => {
      const people = await Promise.all(Array.from({ length: 6 }, () => h.createUser("EMPLOYEE", w.units.sales.id)));
      for (const person of people) await h.seedSession(person, { checkedInHoursAgo: 40 });
      await Promise.all([
        service.closeStaleSessions(),
        ...people.map((p) => h.req(p, "post", "/api/attendance/check-out")),
        ...people.map((p) => h.req(p, "post", "/api/attendance/check-in")),
      ]);
      const forgotten = await prisma().attendance.findMany({ where: { userId: { in: people.map((p) => p.id) }, autoClosed: true } });
      assert.equal(forgotten.length, 6, "each forgotten session is closed (autoClosed), whoever did it");
      for (const person of people) assert.equal((await closures({ subjectUserId: person.id })).length, 1, "audited once");
    });

    test("MIDNIGHT: a session whose automatic check-out falls on ANOTHER day keeps the work date of its check-in, and no session is created for the day it was closed in", async () => {
      // checked in at 23:50 UTC two days ago: closed at 07:50 the next day; stale for sure
      const [{ at }] = await prisma().$queryRaw`SELECT ((date_trunc('day', now() AT TIME ZONE 'UTC') - interval '2 days') + interval '23 hours 50 minutes')::text AS at`;
      const checkInAt = new Date(`${at.replace(" ", "T")}Z`);
      const session = await h.seedSession(w.employee, { checkedInHoursAgo: (Date.now() - checkInAt.getTime()) / h.HOUR });
      await service.closeStaleSessions();
      const [row] = await sessions(w.employee);
      assert.equal(row.id, session.id);
      assert.equal(row.checkOutAt.getTime(), row.checkInAt.getTime() + 8 * h.HOUR);
      assert.notEqual(row.checkOutAt.toISOString().slice(0, 10), row.workDate.toISOString().slice(0, 10), "the closure is on the next day");
      assert.equal(row.workDate.toISOString().slice(0, 10), row.checkInAt.toISOString().slice(0, 10), "but the work date is the day of the check-in");
      assert.equal((await sessions(w.employee)).length, 1, "and nothing was created");
    });

    test("it works as the SCRIPT of production does (node src/jobs/closeStaleAttendance.js as the application role): the same closures, the same audit, an exit code, no address", async () => {
      const stale = await h.seedSession(w.employee, { checkedInHoursAgo: 40 });
      const run = spawnSync(process.execPath, [path.join(h.ROOT, "src", "jobs", "closeStaleAttendance.js")], { env: process.env, encoding: "utf8", cwd: h.ROOT, timeout: 60_000 });
      assert.equal(run.status, 0, run.stderr);
      const summary = JSON.parse(run.stdout.split("\n")[0]);
      assert.deepEqual([summary.job, summary.locked, summary.closed], ["close-stale-attendance", true, 1]);
      const [row] = await sessions(w.employee);
      assert.equal(row.autoClosed, true);
      assert.equal(row.checkOutAt.getTime(), stale.checkInAt.getTime() + 8 * h.HOUR);
      const [audit] = await closures({ entityId: stale.id });
      assert.deepEqual([audit.actorId, audit.ipAddress], [null, null]);
      const again = spawnSync(process.execPath, [path.join(h.ROOT, "src", "jobs", "closeStaleAttendance.js")], { env: process.env, encoding: "utf8", cwd: h.ROOT, timeout: 60_000 });
      assert.equal(JSON.parse(again.stdout.split("\n")[0]).closed, 0, "run again: nothing more");
    });

    test("a check-out of a stale session through the API is the same closure: +8 h, autoClosed, audited as the automatic closure it is (not as a check-out)", async () => {
      const stale = await h.seedSession(w.employee, { checkedInHoursAgo: 30 });
      const res = await h.req(w.employee, "post", "/api/attendance/check-out");
      assert.equal(res.status, 200);
      assert.equal(res.body.autoClosed, true);
      assert.equal(new Date(res.body.checkOutAt).getTime(), stale.checkInAt.getTime() + 8 * h.HOUR);
      assert.equal((await closures({ entityId: stale.id })).length, 1);
      assert.equal(await prisma().auditLog.count({ where: { action: "ATTENDANCE_CHECKED_OUT", entityId: stale.id } }), 0);
    });
  });

  describe("an Organization's deactivation PRESERVES its sessions", () => {
    test("deactivating an Organization does not close, delete or modify its open sessions; the cleanup job still handles the stale ones; the platform identity cannot read or correct them - the Organization's own ADMIN can, once it is active again", async () => {
      assert.equal((await h.req(o.employee, "post", "/api/attendance/check-in")).status, 201);
      const stale = await h.seedSession(o.manager, { checkedInHoursAgo: 40 });
      const before = await fingerprint();
      assert.equal((await h.req(w.superAdmin, "delete", `/api/organizations/${o.organization.id}`)).status, 200);
      assert.equal(await fingerprint(), before, "the deactivation touched no session");
      assert.equal(await prisma().auditLog.count({ where: { action: "ATTENDANCE_AUTO_CLOSED" } }), 0);

      const listed = await h.req(w.superAdmin, "get", `/api/attendance?organizationId=${o.organization.id}&limit=100`);
      assert.equal(listed.status, 403, "a SUPER_ADMIN has no access to the attendance of any Organization");
      assert.equal(await prisma().attendance.count({ where: { organizationId: o.organization.id } }), 2, "the sessions are all still there");

      await service.closeStaleSessions();
      assert.equal((await prisma().attendance.findUnique({ where: { id: stale.id } })).autoClosed, true, "the cleanup closed the stale one");
      const open = (await sessions(o.employee))[0];
      assert.equal(open.checkOutAt, null, "and left the young open one open");

      const correction = { checkOutAt: new Date(stale.checkInAt.getTime() + 6 * h.HOUR).toISOString(), reason: "Reviewed after the Organization was deactivated" };
      assert.equal((await h.req(w.superAdmin, "patch", `/api/attendance/${stale.id}`, correction)).status, 403, "nor can it correct them");
      assert.equal((await h.req(o.admin, "patch", `/api/attendance/${stale.id}`, correction)).status, 401, "the Organization's own ADMIN is locked out while it is deactivated");

      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${o.organization.id}`, { isActive: true })).status, 200);
      const admin = await h.freshToken(o.admin);
      const reviewed = await h.call(admin, "get", "/api/attendance?limit=100");
      assert.equal(reviewed.status, 200);
      assert.equal(reviewed.body.data.length, 2, "history review: the Organization's ADMIN sees its sessions again");
      assert.equal((await h.call(admin, "patch", `/api/attendance/${stale.id}`, correction)).status, 200, "and corrects them");
    });

    test("nobody of a deactivated Organization can do anything: its ADMIN, its manager and its employees are 401 - for new sessions, closing, listing and corrections", async () => {
      assert.equal((await h.req(w.superAdmin, "delete", `/api/organizations/${o.organization.id}`)).status, 200);
      for (const actor of [o.admin, o.manager, o.employee]) {
        assert.equal((await h.req(actor, "post", "/api/attendance/check-in")).status, 401);
        assert.equal((await h.req(actor, "post", "/api/attendance/check-out")).status, 401);
        assert.equal((await h.req(actor, "get", "/api/attendance")).status, 401);
      }
      const session = await h.seedSession(o.employee, { checkedInHoursAgo: 5, workedHours: 2 });
      assert.equal((await h.req(o.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: new Date(session.checkInAt.getTime() + 3 * h.HOUR).toISOString(), reason: "Should not be possible" })).status, 401);
      assert.equal(await prisma().attendance.count({ where: { userId: o.employee.id } }), 1, "no new session");
    });

    test("re-activating the Organization gives its people their attendance back, and the sessions they left are as they were", async () => {
      assert.equal((await h.req(o.employee, "post", "/api/attendance/check-in")).status, 201);
      assert.equal((await h.req(w.superAdmin, "delete", `/api/organizations/${o.organization.id}`)).status, 200);
      const before = await fingerprint();
      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${o.organization.id}`, { isActive: true })).status, 200);
      assert.equal(await fingerprint(), before);
      const fresh = await h.freshToken(o.employee);
      assert.equal((await h.call(fresh, "post", "/api/attendance/check-out")).status, 200, "the open session is still theirs to close");
    });
  });
});
