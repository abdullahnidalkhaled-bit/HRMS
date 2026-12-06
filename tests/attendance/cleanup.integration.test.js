const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const h = require("../support/db");

// The scheduled job (src/jobs/closeStaleAttendance.js -> attendanceService.closeStaleSessions).
describe("scheduled cleanup of forgotten sessions", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);


  const everything = async () => JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }));
  const one = async (id) => h.ctx.prisma.attendance.findUnique({ where: { id } });

  async function seedMix() {
    const users = await Promise.all(Array.from({ length: 5 }, () => h.createUser()));
    return {
      stale: await h.seedSession(users[0], { checkedInHoursAgo: 30 }), // forgotten Thursday-style session
      older: await h.seedSession(users[1], { checkedInHoursAgo: 70 }),
      recent: await h.seedSession(users[2], { checkedInHoursAgo: 2 }), // somebody who is at work right now
      closed: await h.seedSession(users[3], { checkedInHoursAgo: 100, workedHours: 8 }),
      automatic: await h.seedSession(users[4], { checkedInHoursAgo: 60, workedHours: 8, autoClosed: true }),
    };
  }

  test("19-21. closes the forgotten sessions, leaves recent open ones and finished ones exactly as they were", async () => {
    const s = await seedMix();
    const untouchedBefore = JSON.stringify([await one(s.recent.id), await one(s.closed.id), await one(s.automatic.id)]);

    const result = await h.ctx.service.closeStaleSessions();
    assert.deepEqual(result, { locked: true, found: 2, closed: 2, skipped: 0 });

    for (const forgotten of [s.stale, s.older]) {
      const row = await one(forgotten.id);
      assert.equal(row.autoClosed, true);
      assert.equal(row.checkInAt.getTime(), forgotten.checkInAt.getTime(), "original check-in preserved");
      assert.equal(row.checkOutAt.getTime(), forgotten.checkInAt.getTime() + 8 * h.HOUR, "check-in + 8 h, like the check-in recovery");
      assert.equal(row.correctedAt, null);
    }
    assert.equal((await one(s.recent.id)).checkOutAt, null, "a recent open session stays open");
    assert.equal(JSON.stringify([await one(s.recent.id), await one(s.closed.id), await one(s.automatic.id)]), untouchedBefore);
  });

  test("22. running it again changes nothing", async () => {
    await seedMix();
    await h.ctx.service.closeStaleSessions();
    const afterFirst = await everything();

    const second = await h.ctx.service.closeStaleSessions();
    assert.deepEqual(second, { locked: true, found: 0, closed: 0, skipped: 0 });
    assert.equal(await everything(), afterFirst, "byte for byte the same records");
    assert.equal(await h.ctx.prisma.attendance.count(), 5, "no record was created or removed");
  });

  test("the cutoff is the DATABASE clock (a session becomes forgotten with time)", async () => {
    const s = await seedMix();
    const first = await h.ctx.service.closeStaleSessions();
    assert.equal(first.closed, 2, "the one open for 2 h is not forgotten yet");

    // 72 hours pass: the clock is PostgreSQL's, so time is moved by moving the check-in back
    await h.ctx.prisma.$executeRaw`UPDATE "Attendance" SET "checkInAt" = "checkInAt" - interval '72 hours' WHERE "id" = ${s.recent.id}`;
    const later = await h.ctx.service.closeStaleSessions();
    assert.equal(later.closed, 1, "the one that is now 74 h old");
    const row = await one(s.recent.id);
    assert.equal(row.autoClosed, true);
    assert.equal(row.checkOutAt.getTime(), row.checkInAt.getTime() + 8 * h.HOUR);
  });

  test("the real entry point (node src/jobs/closeStaleAttendance.js) logs a summary and is safe to run twice", async () => {
    await seedMix();
    const run = () =>
      spawnSync(process.execPath, [path.resolve(__dirname, "..", "..", "src/jobs/closeStaleAttendance.js")], {
        cwd: os.tmpdir(),
        env: process.env,
        encoding: "utf8",
      });

    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const log = JSON.parse(first.stdout.split("\n").find((l) => l.startsWith("{")));
    assert.equal(log.job, "close-stale-attendance");
    assert.equal(log.closed, 2);
    assert.equal(log.locked, true);
    const afterFirst = await everything();

    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(JSON.parse(second.stdout.split("\n").find((l) => l.startsWith("{"))).closed, 0);
    assert.equal(await everything(), afterFirst);
  });

  test("the entry point fails loudly (exit code 1 and a JSON error) when the database is unreachable", () => {
    const res = spawnSync(process.execPath, [path.resolve(__dirname, "..", "..", "src/jobs/closeStaleAttendance.js")], {
      cwd: os.tmpdir(),
      env: { ...process.env, DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none_test" },
      encoding: "utf8",
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /"failed":true/);
  });

  test("only one run works at a time: a second run that finds the lock taken does nothing", async () => {
    const s = await seedMix();
    const { prisma, service } = h.ctx;

    const concurrent = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${service.CLEANUP_LOCK_KEY})`; // pretend another run is in progress
        return service.closeStaleSessions();
      },
      { timeout: 20_000 },
    );
    assert.deepEqual(concurrent, { locked: false, found: 0, closed: 0, skipped: 0 });
    assert.equal((await one(s.stale.id)).checkOutAt, null, "nothing was closed while the lock was held");

    assert.equal((await service.closeStaleSessions()).closed, 2, "and it works again once the lock is free");
  });

  describe("23. cleanup racing with check-ins", () => {
    test("every forgotten session is closed exactly once and every employee ends with exactly one open session", async () => {
      for (let round = 1; round <= 3; round++) {
        await h.reset();
        const employees = await Promise.all(Array.from({ length: 6 }, () => h.createUser()));
        const forgotten = await Promise.all(employees.map((e) => h.seedSession(e, { checkedInHoursAgo: 40 })));

        const jobs = Array.from({ length: 3 }, () => h.ctx.service.closeStaleSessions());
        const checkIns = employees.map((e) => h.call(e.token, "POST", "/api/attendance/check-in"));
        const [jobResults, checkInResults] = [await Promise.all(jobs), await Promise.all(checkIns)];

        assert.deepEqual(checkInResults.map((r) => r.status), Array(6).fill(201), `round ${round}: every check-in succeeds`);
        assert.ok(jobResults.some((r) => r.locked), "at least one job run did the work");

        for (const [index, employee] of employees.entries()) {
          const rows = await h.rows(employee.id);
          assert.equal(rows.length, 2, "the old session and one new one, nothing duplicated");
          assert.equal(rows.filter((r) => r.checkOutAt === null).length, 1, "one open session");
          const [old, fresh] = rows;
          assert.equal(old.id, forgotten[index].id);
          assert.equal(old.autoClosed, true);
          assert.equal(old.checkOutAt.getTime(), old.checkInAt.getTime() + 8 * h.HOUR);
          assert.equal(fresh.autoClosed, false);
          assert.equal(fresh.checkOutAt, null);
        }
      }
    });
  });
});
