const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { loadConfig, runServerEntry } = require("../support/process");

// BIZ-2 end to end: with COMPANY_TIMEZONE set, the day of a session is the day in the company's zone.
//
// To make the test meaningful at every hour of the day, the zone is chosen so that its calendar date is DIFFERENT from
// the UTC date right now: UTC-11 before 11:00 UTC, UTC+14 after. A wrong implementation (UTC, or the server's own
// time zone) would then produce the other date and the assertions below would fail.
const ZONE = new Date().getUTCHours() < 11 ? "Pacific/Pago_Pago" : "Pacific/Kiritimati";
const localDay = (instant, zone = ZONE) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
const utcDay = (instant) => instant.toISOString().slice(0, 10);
const iso = (value) => new Date(value).toISOString().slice(0, 10);

describe(`attendance days follow COMPANY_TIMEZONE (${ZONE})`, () => {
  let employee;
  before(() => h.start({ env: { COMPANY_TIMEZONE: ZONE, LOG_LEVEL: "silent" } }));
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    employee = await h.createUser("EMPLOYEE");
  });

  test("the zone for this run really has another date than UTC (so the tests below can tell the two apart)", () => {
    assert.notEqual(localDay(new Date()), utcDay(new Date()));
  });

  test("check-in: workDate is the day in the company zone, not the UTC day, and not the server's day", async () => {
    const res = await h.req(employee, "post", "/api/attendance/check-in");
    assert.equal(res.status, 201);

    const row = await h.ctx.prisma.attendance.findUnique({ where: { id: res.body.id } });
    assert.equal(utcDay(row.workDate), localDay(row.checkInAt), "stored workDate = company day of the check-in");
    assert.notEqual(utcDay(row.workDate), utcDay(row.checkInAt), "...which is not the UTC day of the same instant");
    assert.equal(iso(res.body.workDate), localDay(row.checkInAt), "and the API shows it");
  });

  test("check-out does not move the work date (a session belongs to the day it started)", async () => {
    const created = await h.req(employee, "post", "/api/attendance/check-in");
    const out = await h.req(employee, "post", "/api/attendance/check-out");
    assert.equal(out.status, 200);
    assert.equal(iso(out.body.workDate), iso(created.body.workDate));
  });

  test("the recovery path (check-in over a forgotten session) also gives the new session the company day", async () => {
    await h.seedSession(employee, { checkedInHoursAgo: 40 });
    const res = await h.req(employee, "post", "/api/attendance/check-in");
    assert.equal(res.status, 201);
    assert.equal(iso(res.body.workDate), localDay(new Date(res.body.checkInAt)));
  });

  test("the date filters of the lists use the company day: from/to = the local date finds the session, the UTC date does not", async () => {
    const created = await h.req(employee, "post", "/api/attendance/check-in");
    const day = localDay(new Date(created.body.checkInAt));
    const other = utcDay(new Date(created.body.checkInAt));

    const found = await h.req(employee, "get", `/api/attendance/me?from=${day}&to=${day}`);
    assert.equal(found.status, 200);
    assert.equal(found.body.data.length, 1);

    const missed = await h.req(employee, "get", `/api/attendance/me?from=${other}&to=${other}`);
    assert.equal(missed.body.data.length, 0, "the other day (UTC) has no session: the day belongs to the company zone");
  });

  test("the audit correction of a session keeps its work date", async () => {
    const admin = await h.createUser("ADMIN");
    const created = await h.req(employee, "post", "/api/attendance/check-in");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const checkOutAt = new Date().toISOString();
    const res = await h.req(admin, "patch", `/api/attendance/${created.body.id}`, { checkOutAt, reason: "forgot to check out" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(iso(res.body.workDate), iso(created.body.workDate));
  });
});

describe("COMPANY_TIMEZONE configuration", () => {
  test("defaults to UTC", () => {
    assert.equal(loadConfig({}).config.companyTimezone, "UTC");
  });

  for (const zone of ["UTC", "Asia/Riyadh", "America/Argentina/Buenos_Aires", "Africa/Cairo", "Pacific/Auckland", "Etc/GMT+3", "America/Port-au-Prince"]) {
    test(`accepts the IANA name ${zone}`, () => {
      const { ok, stderr, config } = loadConfig({ COMPANY_TIMEZONE: zone });
      assert.ok(ok, stderr);
      assert.equal(config.companyTimezone, zone);
    });
  }

  for (const zone of ["Mars/Base", "UTC+3", "+03:00", "GMT+3", "EST", "Local", "Asia/Riyadh; DROP TABLE \"Attendance\"", "../etc/passwd", "Asia//Riyadh", "'Asia/Riyadh'", "3"]) {
    test(`rejects ${JSON.stringify(zone)} before the server listens`, () => {
      const { status, stdout, stderr } = runServerEntry({ COMPANY_TIMEZONE: zone });
      assert.notEqual(status, 0);
      assert.doesNotMatch(stdout, /Server running/);
      assert.match(stderr, /COMPANY_TIMEZONE must be an IANA time zone/);
    });
  }

  test("surrounding whitespace is ignored", () => {
    assert.equal(loadConfig({ COMPANY_TIMEZONE: "  Asia/Riyadh  " }).config.companyTimezone, "Asia/Riyadh");
  });
});
