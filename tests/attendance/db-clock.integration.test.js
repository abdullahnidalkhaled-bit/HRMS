const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const h = require("../support/db");

// The project's .env is loaded by @prisma/client whenever it is required; what these tests assume is therefore defined first.
const HERMETIC = { env: { LOG_LEVEL: "silent", COMPANY_TIMEZONE: "UTC" } };

const ROOT = path.resolve(__dirname, "..", "..");
const HOUR = 60 * 60 * 1000;
const dbNow = async () => (await h.ctx.prisma.$queryRawUnsafe("SELECT (now() AT TIME ZONE 'UTC') AS now"))[0].now;
const seconds = (a, b) => Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 1000;

// Runs `fn` while Date.now() and new Date() are `skewMs` away from the real time (the application server's clock is wrong).
async function withSkewedClock(skewMs, fn) {
  const RealDate = Date;
  globalThis.Date = class SkewedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + skewMs);
      else super(...args);
    }
    static now() {
      return RealDate.now() + skewMs;
    }
  };
  try {
    return await fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

// BIZ-3: the time of an attendance event comes from the PostgreSQL clock, never from the clock of the Node.js process.
describe("attendance times come from the database clock", () => {
  let employee;
  let admin;
  before(() => h.start(HERMETIC));
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    employee = await h.createUser("EMPLOYEE");
    admin = await h.createUser("ADMIN");
  });

  // The application clock is hours wrong in both directions, and more than a day wrong. The tokens are created INSIDE the
  // skewed clock (a token carries the time it was issued at), so authentication keeps working and the only thing under
  // test is where the attendance times come from.
  for (const [label, skewMs] of [
    ["6 hours ahead", 6 * HOUR],
    ["6 hours behind", -6 * HOUR],
    ["26 hours ahead (another calendar day)", 26 * HOUR],
    ["26 hours behind (another calendar day)", -26 * HOUR],
  ]) {
    test(`the application clock is ${label}: check-in, check-out, correction and audit still carry the DATABASE time`, async () => {
      await withSkewedClock(skewMs, async () => {
        const jsNow = new Date();
        assert.ok(Math.abs(jsNow.getTime() - Date.now()) < 1000 && Math.abs(skewMs) > 5 * HOUR, "the skew is in effect");
        const actor = { ...employee, token: await h.freshToken(employee) };
        const boss = { ...admin, token: await h.freshToken(admin) };

        const checkIn = await h.req(actor, "post", "/api/attendance/check-in");
        assert.equal(checkIn.status, 201, JSON.stringify(checkIn.body));
        const realNow = await dbNow();
        assert.ok(seconds(checkIn.body.checkInAt, realNow) < 5, `checkInAt ${checkIn.body.checkInAt} is not the database time ${realNow.toISOString()}`);
        assert.ok(seconds(checkIn.body.checkInAt, jsNow) > 4 * 3600, "...and clearly not the (wrong) time of the Node.js process");

        await new Promise((resolve) => setTimeout(resolve, 30));
        const checkOut = await h.req(actor, "post", "/api/attendance/check-out");
        assert.equal(checkOut.status, 200);
        assert.ok(seconds(checkOut.body.checkOutAt, await dbNow()) < 5);
        assert.ok(new Date(checkOut.body.checkOutAt) >= new Date(checkOut.body.checkInAt), "check-out is never before check-in");

        // the correction: "not in the future" is judged by the database clock, whatever the process thinks
        const second = await h.req(actor, "post", "/api/attendance/check-in");
        const databaseNow = await dbNow();
        const tooLate = await h.req(boss, "patch", `/api/attendance/${second.body.id}`, {
          checkOutAt: new Date(databaseNow.getTime() + 10 * 60_000).toISOString(),
          reason: "ten minutes ahead of the database",
        });
        assert.equal(tooLate.status, 400, "10 minutes ahead of the database clock is the future, even if the process disagrees");
        assert.equal(tooLate.body.error.code, "INVALID_ATTENDANCE_INTERVAL");

        await new Promise((resolve) => setTimeout(resolve, 1200)); // so that "a moment ago" is after the check-in
        const fine = await h.req(boss, "patch", `/api/attendance/${second.body.id}`, {
          checkOutAt: new Date((await dbNow()).getTime() - 200).toISOString(),
          reason: "a moment ago by the database clock",
        });
        assert.equal(fine.status, 200, JSON.stringify(fine.body));
        assert.ok(seconds(fine.body.correctedAt, await dbNow()) < 5, "correctedAt is the database time");

        const audit = await h.ctx.prisma.auditLog.findFirst({ where: { entityId: second.body.id, action: "ATTENDANCE_CORRECTED" } });
        assert.ok(seconds(audit.createdAt, await dbNow()) < 5, "so is the audit row");
      });
    });
  }

  test("the cleanup job decides what is forgotten by the database clock too", async () => {
    await h.seedSession(employee, { checkedInHoursAgo: 30 }); // seeded in the real time
    await withSkewedClock(-40 * HOUR, async () => {
      // by the (wrong) process clock this session was started in the FUTURE; by the database clock it is 30 h old
      const result = await h.ctx.service.closeStaleSessions();
      assert.equal(result.closed, 1);
    });
  });

  test("source check: the attendance code never reads the application clock (only parses dates it is given)", () => {
    for (const file of ["src/modules/attendance/attendance.service.js", "src/modules/attendance/attendance.controller.js", "src/jobs/closeStaleAttendance.js"]) {
      const code = fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\/\/.*$/gm, "");
      assert.ok(!/Date\.now\(/.test(code), `${file} calls Date.now()`);
      assert.ok(!/new Date\(\s*\)/.test(code), `${file} calls new Date()`);
    }
  });
});

describe("check-in and check-out under concurrency", () => {
  before(() => h.start(HERMETIC));
  after(h.stop);
  beforeEach(h.reset);

  test("50 simultaneous check-ins of ONE employee: exactly one succeeds, 49 are 409, one open session", async () => {
    const user = await h.createUser("EMPLOYEE");
    const results = await Promise.all(Array.from({ length: 50 }, () => h.req(user, "post", "/api/attendance/check-in")));

    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 201).length, 1, `statuses: ${statuses.join(",")}`);
    assert.equal(statuses.filter((s) => s === 409).length, 49);
    assert.ok(results.filter((r) => r.status === 409).every((r) => r.body.error.code === "ALREADY_CHECKED_IN"));
    assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: user.id } }), 1);
    assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: user.id, checkOutAt: null } }), 1);
  });

  test("50 simultaneous check-ins over a FORGOTTEN session: the old one is closed once, exactly one new session opens", async () => {
    const user = await h.createUser("EMPLOYEE");
    await h.seedSession(user, { checkedInHoursAgo: 30 });
    const results = await Promise.all(Array.from({ length: 50 }, () => h.req(user, "post", "/api/attendance/check-in")));

    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 201).length, 1, `statuses: ${statuses.join(",")}`);
    assert.ok(statuses.every((s) => s === 201 || s === 409), `no other outcome: ${statuses.join(",")}`);
    const rows = await h.rows(user.id);
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((r) => r.checkOutAt === null).length, 1, "one open session");
    assert.equal(rows.filter((r) => r.autoClosed).length, 1, "the forgotten one was closed once, by the system");
  });

  test("simultaneous check-outs: exactly one closes the session, the others get 409", async () => {
    const user = await h.createUser("EMPLOYEE");
    await h.req(user, "post", "/api/attendance/check-in");
    const results = await Promise.all(Array.from({ length: 20 }, () => h.req(user, "post", "/api/attendance/check-out")));
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal(results.filter((r) => r.status === 409).length, 19);
  });

  test("many employees at once, mixing check-in and check-out: no 500, and no row ever has a check-out before its check-in", async () => {
    const users = await Promise.all(Array.from({ length: 25 }, () => h.createUser("EMPLOYEE")));
    const outcomes = [];
    for (let round = 0; round < 3; round++) {
      const batch = await Promise.all(
        users.flatMap((user) => [
          h.req(user, "post", "/api/attendance/check-in"),
          h.req(user, "post", "/api/attendance/check-out"),
          h.req(user, "post", "/api/attendance/check-in"),
          h.req(user, "post", "/api/attendance/check-out"),
        ]),
      );
      outcomes.push(...batch.map((r) => r.status));
    }
    assert.ok(outcomes.every((s) => [200, 201, 409].includes(s)), `unexpected statuses: ${[...new Set(outcomes)].join(",")}`);

    const [{ bad }] = await h.ctx.prisma.$queryRaw`SELECT count(*)::int AS bad FROM "Attendance" WHERE "checkOutAt" IS NOT NULL AND "checkOutAt" < "checkInAt"`;
    assert.equal(bad, 0);
    const [{ open }] = await h.ctx.prisma.$queryRaw`SELECT max(c)::int AS open FROM (SELECT count(*) AS c FROM "Attendance" WHERE "checkOutAt" IS NULL GROUP BY "userId") t`;
    assert.ok((open ?? 0) <= 1, "never two open sessions for one employee");
  });

  test("a session that starts in the database's future (old data) is closed AT its check-in, never before it (no constraint violation)", async () => {
    const user = await h.createUser("EMPLOYEE");
    const session = await h.seedSession(user, { checkedInHoursAgo: -2 }); // checkInAt = 2 h from now
    const res = await h.req(user, "post", "/api/attendance/check-out");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(new Date(res.body.checkOutAt).getTime(), session.checkInAt.getTime(), "GREATEST(check-in, now)");
  });
});

describe("the stale threshold (ATTENDANCE_STALE_AFTER_HOURS = 16, AUTO_CLOSE = 8 by default)", () => {
  let user;
  before(() => h.start(HERMETIC));
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    user = await h.createUser("EMPLOYEE");
  });

  // Sessions are placed relative to the DATABASE clock; the margin is a few seconds, far more than the request takes.
  const openSession = (hoursAgo, extraSeconds = 0) =>
    h.ctx.prisma.$queryRawUnsafe(
      `INSERT INTO "Attendance" ("id","userId","workDate","checkInAt") VALUES (gen_random_uuid()::text, '${user.id}', current_date, (now() AT TIME ZONE 'UTC') - interval '${hoursAgo} hours' + interval '${extraSeconds} seconds') RETURNING "id","checkInAt"`,
    ).then((rows) => rows[0]);

  test("just BELOW the threshold the session is still in use: check-in is refused, check-out is a normal one", async () => {
    await openSession(16, 3); // 15 h 59 min 57 s old
    const refused = await h.req(user, "post", "/api/attendance/check-in");
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "ALREADY_CHECKED_IN");

    const out = await h.req(user, "post", "/api/attendance/check-out");
    assert.equal(out.status, 200);
    assert.equal(out.body.autoClosed, false);
    assert.ok(seconds(out.body.checkOutAt, await dbNow()) < 5, "closed now, with the real time worked");
  });

  test("just ABOVE the threshold the session is forgotten: check-in opens a new one and the old one is closed by the system at check-in + 8 h", async () => {
    const old = await openSession(16, -3); // 16 h 0 min 3 s old
    const res = await h.req(user, "post", "/api/attendance/check-in");
    assert.equal(res.status, 201);

    const closed = await h.ctx.prisma.attendance.findUnique({ where: { id: old.id } });
    assert.equal(closed.autoClosed, true);
    assert.equal(closed.checkOutAt.getTime(), old.checkInAt.getTime() + 8 * HOUR);
  });

  test("check-out just above the threshold is an automatic closure (check-in + 8 h), not a 16-hour day", async () => {
    const old = await openSession(16, -3);
    const out = await h.req(user, "post", "/api/attendance/check-out");
    assert.equal(out.status, 200);
    assert.equal(out.body.autoClosed, true);
    assert.equal(new Date(out.body.checkOutAt).getTime(), old.checkInAt.getTime() + 8 * HOUR);
  });

  test("the scheduled job closes only sessions above the threshold", async () => {
    const below = await openSession(16, 3);
    const other = await h.createUser("EMPLOYEE");
    await h.ctx.prisma.$executeRawUnsafe(
      `INSERT INTO "Attendance" ("id","userId","workDate","checkInAt") VALUES (gen_random_uuid()::text, '${other.id}', current_date, (now() AT TIME ZONE 'UTC') - interval '16 hours' - interval '3 seconds')`,
    );
    const result = await h.ctx.service.closeStaleSessions();
    assert.equal(result.closed, 1);
    assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: below.id } })).checkOutAt, null);
  });
});

// Two application INSTANCES: separate Node.js processes, each with its own Prisma client and its own (wrong) clock.
describe("two instances with different clocks", () => {
  let user;
  const EMPTY = fs.mkdtempSync(path.join(os.tmpdir(), "hr-clock-"));
  before(() => h.start(HERMETIC));
  after(async () => {
    fs.rmSync(EMPTY, { recursive: true, force: true });
    await h.stop();
  });
  beforeEach(async () => {
    await h.reset();
    user = await h.createUser("EMPLOYEE");
  });

  const CHILD = `
    const skew = Number(process.env.CLOCK_SKEW_MS);
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { if (args.length === 0) super(RealDate.now() + skew); else super(...args); }
      static now() { return RealDate.now() + skew; }
    };
    const service = require(process.env.ROOT + "/src/modules/attendance/attendance.service");
    const prisma = require(process.env.ROOT + "/src/config/db");
    service[process.env.ACTION](process.env.USER_ID)
      .then((r) => console.log("RESULT " + JSON.stringify(r)), (e) => console.log("RESULT " + JSON.stringify({ error: e.code, status: e.status })))
      .finally(() => prisma.$disconnect());
  `;

  function instance(action, skewMs) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", CHILD], {
        cwd: EMPTY,
        env: {
          ...process.env,
          ROOT,
          ACTION: action,
          USER_ID: user.id,
          CLOCK_SKEW_MS: String(skewMs),
          NODE_ENV: "test",
          JWT_SECRET: h.JWT_SECRET,
          DATABASE_URL: h.ctx.databaseUrl,
        },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", () => {
        const line = out.split("\n").find((l) => l.startsWith("RESULT "));
        if (!line) return reject(new Error(`instance failed: ${err}`));
        resolve(JSON.parse(line.slice(7)));
      });
    });
  }

  test("instance A (clock +2 h) checks in, instance B (clock -2 h) checks out: both times are the database's, in order", async () => {
    const checkIn = await instance("checkIn", 2 * HOUR);
    assert.ok(checkIn.id, JSON.stringify(checkIn));
    const realNow = await dbNow();
    assert.ok(seconds(checkIn.checkInAt, realNow) < 10, "A wrote the database time, not its own +2 h");

    const checkOut = await instance("checkOut", -2 * HOUR);
    assert.ok(checkOut.id, JSON.stringify(checkOut));
    assert.ok(new Date(checkOut.checkOutAt) >= new Date(checkIn.checkInAt), "B's check-out is not before A's check-in, although B's clock is 4 h behind A's");
    assert.ok(seconds(checkOut.checkOutAt, await dbNow()) < 10);
  });

  test("two instances check in the same employee at the same moment: exactly one wins", async () => {
    const results = await Promise.all([instance("checkIn", 3 * HOUR), instance("checkIn", -3 * HOUR), instance("checkIn", 0), instance("checkIn", 90 * 60_000)]);
    assert.equal(results.filter((r) => r.id).length, 1, JSON.stringify(results));
    assert.ok(results.filter((r) => !r.id).every((r) => r.error === "ALREADY_CHECKED_IN" && r.status === 409));
    assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: user.id, checkOutAt: null } }), 1);
  });
});
