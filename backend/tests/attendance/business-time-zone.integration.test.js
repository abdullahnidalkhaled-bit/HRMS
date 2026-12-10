// The attendance SERVICE and the business time zone of the database (migration business_time_zone). The service no longer brings a
// zone of its own: it reads "SystemConfiguration" (which its role can only read) in the same INSERT that stores the session, so the
// session always carries the pair the database accepts. The environment variable COMPANY_TIMEZONE of earlier versions is not read
// any more, and the server says so when it is still set.
//
// The application runs as the RESTRICTED role (see tests/support/db.js); the zone is changed by the migration role, as in a
// deployment. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const h = require("../support/db");

describe("attendance service: the business time zone is the database's", () => {
  before(async () => {
    process.env.COMPANY_TIMEZONE = "Pacific/Kiritimati"; // the old variable: it must have no effect (the harness removes it before it loads the app)
    await h.start();
    process.env.COMPANY_TIMEZONE = "Pacific/Kiritimati";
  });
  after(async () => {
    delete process.env.COMPANY_TIMEZONE;
    await h.stop();
  });

  const checkIn = (user) => h.req(user, "POST", "/api/attendance/check-in");
  // the stored session and the date the database itself derives from its check-in in a given zone (no JavaScript Date in between)
  const sessionOf = async (user, zone) =>
    (await h.sql(`SELECT "workDate"::text AS "workDate", "timeZoneSnapshot", hr_work_date("checkInAt", $2)::text AS expected FROM "Attendance" WHERE "userId" = $1`, user.id, zone ?? "UTC"))[0];

  test("with the default configuration (UTC) a check-in is stored with that zone and its date, whatever COMPANY_TIMEZONE says", async () => {
    const employee = await h.createUser("EMPLOYEE");
    const res = await checkIn(employee);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const session = await sessionOf(employee, "UTC");
    assert.equal(session.timeZoneSnapshot, "UTC");
    assert.equal(session.workDate, session.expected);
  });

  test("after the owner changes the zone, the next check-in follows it: snapshot and workDate of the NEW zone, read from the database", async () => {
    await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Pacific/Pago_Pago'`);
    try {
      const employee = await h.createUser("EMPLOYEE");
      const res = await checkIn(employee);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const session = await sessionOf(employee, "Pacific/Pago_Pago");
      assert.equal(session.timeZoneSnapshot, "Pacific/Pago_Pago");
      assert.equal(session.workDate, session.expected);
      assert.equal(res.body.workDate.slice(0, 10), session.workDate, "the API answers with the stored date");
    } finally {
      await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC'`);
    }
  });

  test("a forgotten session of an EARLIER day is closed and a new one starts in the zone in force now (the one-session rule still decides)", async () => {
    await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Asia/Riyadh'`);
    try {
      const employee = await h.createUser("EMPLOYEE");
      await h.exec(
        `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot", "createdAt")
         SELECT gen_random_uuid()::text, u."id", u."organizationId", u."orgUnitId", '2026-01-05', '2026-01-05 08:00', 'Asia/Riyadh', '2026-01-05 08:00' FROM "User" u WHERE u."id" = $1`,
        employee.id,
      );
      const res = await checkIn(employee);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const sessions = await h.sql(`SELECT "workDate"::text AS "workDate", "autoClosed", "timeZoneSnapshot" FROM "Attendance" WHERE "userId" = $1 ORDER BY "checkInAt"`, employee.id);
      assert.equal(sessions.length, 2);
      assert.equal(sessions[0].autoClosed, true);
      assert.equal(sessions[1].timeZoneSnapshot, "Asia/Riyadh");
    } finally {
      await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC'`);
    }
  });

  test("with NO configuration row nobody can check in: a generic 500, nothing stored, no guessed zone; with the row back it works again", async () => {
    const employee = await h.createUser("EMPLOYEE");
    const [{ since }] = await h.sql(`SELECT "attendanceSnapshotsSince" AS since FROM "SystemConfiguration"`); // restored below, exactly as it was
    await h.exec(`ALTER TABLE "SystemConfiguration" DISABLE TRIGGER "SystemConfiguration_guard"`);
    await h.exec(`DELETE FROM "SystemConfiguration"`);
    try {
      const res = await checkIn(employee);
      assert.equal(res.status, 500);
      assert.equal(res.body.error.code, "INTERNAL_ERROR");
      assert.ok(!JSON.stringify(res.body).includes("SystemConfiguration"), "the cause is logged, not shown to the client");
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1`, employee.id))[0].n, 0);
    } finally {
      await h.exec(`INSERT INTO "SystemConfiguration" ("id", "businessTimeZone", "attendanceSnapshotsSince") VALUES (1, 'UTC', $1::timestamp)`, since);
      await h.exec(`ALTER TABLE "SystemConfiguration" ENABLE TRIGGER "SystemConfiguration_guard"`);
    }
    assert.equal((await checkIn(employee)).status, 201);
  });

  test("check-out, the team list and the response shape are unchanged", async () => {
    const employee = await h.createUser("EMPLOYEE");
    const created = await checkIn(employee);
    // Phase 5 ADDS the two fields of the snapshot a client may know (the unit it was recorded in, the zone of its day); nothing is removed, and no Organization or marker is shown
    assert.deepEqual(Object.keys(created.body).sort(), ["autoClosed", "checkInAt", "checkOutAt", "correctedAt", "id", "orgUnitId", "timeZoneSnapshot", "userId", "workDate"]);
    const out = await h.req(employee, "POST", "/api/attendance/check-out");
    assert.equal(out.status, 200);
    assert.notEqual(out.body.checkOutAt, null);
  });

  test("the server still starts when COMPANY_TIMEZONE is set, and WARNS that it is no longer read (the variable would otherwise silently do nothing)", async () => {
    const SERVER = path.join(h.ROOT, "src", "server.js");
    const child = spawn(process.execPath, [SERVER], {
      cwd: require("node:os").tmpdir(), // no .env is read
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_ENV: "test",
        JWT_SECRET: "a".repeat(40),
        DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none_test?connect_timeout=2", // never contacted: the server connects lazily
        PORT: String(39000 + Math.floor(Math.random() * 900)),
        COMPANY_TIMEZONE: "Asia/Riyadh",
        LOG_LEVEL: "info",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    try {
      const deadline = Date.now() + 15_000;
      while (!/no longer read/.test(output) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.match(output, /COMPANY_TIMEZONE is no longer read/);
      assert.match(output, /SystemConfiguration/);
    } finally {
      child.kill();
    }
  });
});
