const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

// The project's .env is loaded by @prisma/client whenever it is required; what these tests assume is therefore defined first.
const HERMETIC = { env: { LOG_LEVEL: "silent", COMPANY_TIMEZONE: "UTC" } };

// BIZ-3, UTC safety. "checkInAt" and the other attendance times are stored as UTC in "timestamp without time zone"
// columns. PostgreSQL converts now() to such a column in the time zone of the SESSION, so a server that is not set to
// UTC would silently store local time - hours off - unless the code converts explicitly.
//
// To prove the code does not depend on the setting, this file forces the session time zone to a zone far from UTC and
// checks the stored values against the real UTC time. The pool is limited to ONE connection so that the SET really
// applies to every statement the application sends (it is a per-connection setting).
const DATABASE_CLOCK = "SELECT (now() AT TIME ZONE 'UTC') AS now";

async function useSessionTimeZone(zone) {
  const prisma = h.ctx.prisma;
  await prisma.$disconnect();
  // Prisma reads DATABASE_URL again when it reconnects: the same schema, one connection
  process.env.DATABASE_URL = h.ctx.databaseUrl.replace("connection_limit=10", "connection_limit=1");
  await prisma.$executeRawUnsafe(`SET TIME ZONE '${zone}'`); // the only connection of the pool keeps it
}

const dbNow = async () => (await h.ctx.prisma.$queryRawUnsafe(DATABASE_CLOCK))[0].now;
const seconds = (a, b) => Math.abs(a.getTime() - b.getTime()) / 1000;

for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "America/Los_Angeles"]) {
  describe(`with the database session in ${zone}`, () => {
    let employee;
    let admin;
    before(async () => {
      await h.start(HERMETIC);
      await useSessionTimeZone(zone);
    });
    after(h.stop);
    beforeEach(async () => {
      await h.reset();
      employee = await h.createUser("EMPLOYEE");
      admin = await h.createUser("ADMIN");
    });

    test("the session really is in that zone (the test would prove nothing otherwise)", async () => {
      const [{ now }] = await h.ctx.prisma.$queryRawUnsafe("SELECT now()::timestamp AS now");
      const localNow = await h.ctx.prisma.$queryRawUnsafe(DATABASE_CLOCK);
      const hours = Math.round((now.getTime() - localNow[0].now.getTime()) / 3_600_000);
      assert.ok(Math.abs(hours) >= 7, `now()::timestamp is ${hours} h away from UTC`);
    });

    test("check-in stores UTC: checkInAt and createdAt are within seconds of the real UTC time, workDate is the UTC day", async () => {
      const res = await h.req(employee, "post", "/api/attendance/check-in");
      assert.equal(res.status, 201);
      const now = await dbNow();

      const row = await h.ctx.prisma.attendance.findUnique({ where: { id: res.body.id } });
      assert.ok(seconds(row.checkInAt, now) < 5, `checkInAt ${row.checkInAt.toISOString()} vs UTC now ${now.toISOString()}`);
      assert.ok(seconds(row.createdAt, now) < 5, `createdAt ${row.createdAt.toISOString()} vs UTC now ${now.toISOString()}`);
      assert.equal(row.workDate.toISOString().slice(0, 10), row.checkInAt.toISOString().slice(0, 10), "default company zone is UTC");
    });

    test("check-out stores UTC and is never before the check-in", async () => {
      await h.req(employee, "post", "/api/attendance/check-in");
      await new Promise((resolve) => setTimeout(resolve, 50));
      const res = await h.req(employee, "post", "/api/attendance/check-out");
      assert.equal(res.status, 200);
      const now = await dbNow();
      assert.ok(seconds(new Date(res.body.checkOutAt), now) < 5);
      assert.ok(new Date(res.body.checkOutAt) >= new Date(res.body.checkInAt));
    });

    test("the stale rule uses the same clock: a session 17 h old is forgotten, 15 h old is not (default 16 h)", async () => {
      const insertOpen = (user, hours) =>
        h.ctx.prisma.$executeRawUnsafe(
          `INSERT INTO "Attendance" ("id","userId","workDate","checkInAt") VALUES (gen_random_uuid()::text, '${user.id}', current_date, (now() AT TIME ZONE 'UTC') - interval '${hours} hours')`,
        );
      const fresh = await h.createUser("EMPLOYEE");
      await insertOpen(employee, 17);
      await insertOpen(fresh, 15);

      assert.equal((await h.req(employee, "post", "/api/attendance/check-in")).status, 201, "17 h: forgotten, a new session opens");
      assert.equal((await h.req(fresh, "post", "/api/attendance/check-in")).status, 409, "15 h: still in use");
    });

    test("an automatic closure is check-in + 8 h exactly (arithmetic on stored UTC values, not on local ones)", async () => {
      const session = await h.seedSession(employee, { checkedInHoursAgo: 30 });
      const res = await h.req(employee, "post", "/api/attendance/check-out");
      assert.equal(res.status, 200);
      assert.equal(res.body.autoClosed, true);
      assert.equal(new Date(res.body.checkOutAt).getTime(), session.checkInAt.getTime() + 8 * h.HOUR);
    });

    test("the admin correction compares with the real UTC time: now - 1 min is accepted, now + 2 min is the future", async () => {
      const session = await h.seedSession(employee, { checkedInHoursAgo: 3 });
      const now = await dbNow();

      const future = await h.req(admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: new Date(now.getTime() + 120_000).toISOString(), reason: "future" });
      assert.equal(future.status, 400);
      assert.equal(future.body.error.code, "INVALID_ATTENDANCE_INTERVAL");

      const ok = await h.req(admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: new Date(now.getTime() - 60_000).toISOString(), reason: "left at 5" });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.ok(seconds(new Date(ok.body.correctedAt), await dbNow()) < 5, "correctedAt is the UTC time of the correction");
    });
  });
}
