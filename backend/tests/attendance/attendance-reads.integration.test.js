// WHAT THE ATTENDANCE READS SHOW, HOW THEY COUNT, WHICH DAY THEY FILE A SESSION UNDER, AND WHO NEVER SEES WHAT (Sections 4.4, 6, 7 and 8 of the Attendance task), through the real API,
// the real services and the real PostgreSQL. The existing files prove each rule on a tiny world (accidental-checkout, attendance-visibility, business-time-zone, work-date-consistency);
// this one proves them on a WORLD: two Organizations with identical-looking data, an ADMIN, five MANAGERS (the same branch, another branch, above, elsewhere) and employees in and outside
// every subtree, voided sessions of employees, of managers and of the other Organization (made by real accidental check-outs and by the database's own rule for the earlier days), open
// sessions, an automatically closed one - and then asks, for EVERY role and EVERY read endpoint, exactly what comes back.
//
//   1. VOIDED SESSIONS NEVER LEAK (4.4). An EMPLOYEE sees their own only with includeVoided=true; a MANAGER never (their own included, the parameter is ignored: the bodies are BYTE-IDENTICAL);
//      an ADMIN every one of their Organization and none of another; a SUPER_ADMIN is refused. Neither the answer of a check-out (a manager's is exactly { voided: true }) nor a 409 nor
//      the "latest session" of GET /me names a voided session to someone who may not see it.
//   2. CALCULATIONS (6). The API has NO aggregation: the only number it computes is meta.total, a count of the same set the page is cut from. Every list is therefore walked page by page,
//      for every viewer and every filter, against an ORACLE written in this file (not in the service): the walk must equal the oracle exactly (no gap, no duplicate, the order, the
//      total, totalPages), a closed session never ends before it began, an open one is listed with checkOutAt null and is never reported as completed.
//   3. MANAGER SCOPE (8). Own + the EMPLOYEES recorded in the units of the CURRENT subtree; never another manager's (same subtree, other branch, above); userId can only narrow;
//      another Organization is a 403. A transfer moves access only forward, and never hands a voided session to anybody.
//   4. TENANT ISOLATION (8) at three levels with the SAME fixtures: the route (HTTP), the SERVICE (called directly, forged actors included) and the DATABASE QUERY (every query carries the
//      caller's Organization; the page and the total are one condition).
//   5. WORK DATE AND TIME (7). workDate = the date of the CHECK-IN in the business time zone (a session that crosses midnight keeps the day it began), from/to are inclusive on that stored
//      date, invalid dates are a 400, the client chooses neither the time nor the day, and changing the zone later re-dates nothing.
//
// The clock is the database's now(): what a test cannot choose through the API (an instant of the past) is written by the owner role exactly as the service would have written it
// (seedSession, with an explicit instant and zone) or - for a voided session of an earlier day - by the database's own void rule (an open session, closed within the threshold).
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");
const { ageOpenSession, ordinarySession } = require("./attendance-support");

const ACCIDENTAL = "ACCIDENTAL_CHECK_OUT";
const HISTORY = ["2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"]; // six days across a month boundary

// A UTC instant, in milliseconds.
const instant = (day, hour = 0, minute = 0, second = 0, ms = 0) => Date.parse(`${day}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.${String(ms).padStart(3, "0")}Z`);
// The calendar date of an instant in a zone, from the JavaScript runtime's own time zone data: an oracle that is NOT the database's hr_work_date.
const dateIn = (when, zone) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(when));

const qs = (query) =>
  new URLSearchParams(
    Object.entries(query)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]),
  ).toString();
const listRoute = (path, query = {}) => `/api/attendance${path === "/" ? "" : path}${Object.keys(query).length ? `?${qs(query)}` : ""}`;
const idsOf = (res) => res.body.data.map((s) => s.id);
const bodyOf = (res) => JSON.stringify(res.body);

// The fields of a session as every list shows it - and nothing else (no duration, no hours, no "completed" flag: the API computes none of that).
const BASE_KEYS = ["autoClosed", "checkInAt", "checkOutAt", "correctedAt", "id", "orgUnitId", "timeZoneSnapshot", "userId", "workDate"];
const VOID_KEYS = ["voidReason", "voidedAt"];

// What every row of every list must be, whoever asks: exactly the fields of the contract (the voided ones only when the viewer may see voided sessions AND asked), a closed session
// that does not end before it began, an open one that is not "completed" in any way, a workDate that is the date of the check-in in the zone the row itself names (checked here with
// the JavaScript runtime's zone data, not with the database's function), a voided session that is closed within the threshold. `against` (id -> the row the database holds) also
// checks the values.
function assertWellFormed(rows, { team = false, withVoided = false, against = null, label = "" } = {}) {
  for (const row of rows) {
    const where = `${label} ${row.id}`;
    assert.deepEqual(Object.keys(row).sort(), [...BASE_KEYS, ...(team ? ["user"] : []), ...(withVoided ? VOID_KEYS : [])].sort(), `${where}: the fields of a session`);
    if (team) {
      assert.deepEqual(Object.keys(row.user).sort(), ["id", "name", "orgUnitId"], `${where}: the employee the team list names`);
      assert.equal(row.user.id, row.userId, where);
    }
    assert.equal(typeof row.autoClosed, "boolean", where);
    assert.equal(row.workDate.slice(0, 10), dateIn(row.checkInAt, row.timeZoneSnapshot), `${where}: workDate is the date of the CHECK-IN in ${row.timeZoneSnapshot}`);
    if (row.checkOutAt === null) {
      assert.equal(row.autoClosed, false, `${where}: an open session is not closed by anybody`);
      assert.equal(row.correctedAt, null, where);
    } else {
      assert.ok(Date.parse(row.checkOutAt) >= Date.parse(row.checkInAt), `${where}: a closed session does not end before it began`);
    }
    if (withVoided) {
      if (row.voidedAt === null) {
        assert.equal(row.voidReason, null, where);
      } else {
        assert.equal(row.voidReason, ACCIDENTAL, where);
        assert.notEqual(row.checkOutAt, null, `${where}: a voided session is closed, never "open"`);
        assert.ok(Date.parse(row.checkOutAt) - Date.parse(row.checkInAt) <= 10_000, `${where}: a voided session lasted at most the threshold (10 s)`);
      }
    }
    if (against) {
      const stored = against.get(row.id);
      assert.ok(stored, `${where}: the session exists`);
      assert.equal(row.userId, stored.userId, where);
      assert.equal(row.workDate.slice(0, 10), stored.workDate, where);
      assert.equal(Date.parse(row.checkInAt), stored.checkInAt.getTime(), where);
      assert.equal(row.checkOutAt === null, stored.open, `${where}: open or closed as stored`);
      assert.equal(row.orgUnitId, stored.unitId, where);
    }
  }
}

// Every page of a list, from page 1 to the last: the pages are consistent with each other (same total, full pages before the last one, the remainder on it) and the rows are returned in
// page order. Returns { rows, total, pages }. `strict: false` leaves the two checks that need a sound ORDER (no duplicate, the pages add up to the total) to the caller.
async function walk(user, path, query, pageSize, { strict = true } = {}) {
  const rows = [];
  const pages = [];
  let total;
  for (let page = 1; ; page += 1) {
    assert.ok(page <= 80, "runaway pagination");
    const res = await h.req(user, "get", listRoute(path, { ...query, page, limit: pageSize }));
    assert.equal(res.status, 200, `${path} ${JSON.stringify(query)} page ${page}: ${bodyOf(res)}`);
    assert.deepEqual(Object.keys(res.body).sort(), ["data", "meta"], "the answer is the page and its meta, nothing computed on top of it");
    const { data, meta } = res.body;
    assert.deepEqual(Object.keys(meta).sort(), ["limit", "page", "total", "totalPages"]);
    assert.equal(meta.page, page);
    assert.equal(meta.limit, pageSize);
    total ??= meta.total;
    assert.equal(meta.total, total, "the total does not move between pages");
    assert.equal(meta.totalPages, Math.ceil(total / pageSize));
    assert.ok(data.length <= pageSize);
    if (page < meta.totalPages) assert.equal(data.length, pageSize, `page ${page} of ${meta.totalPages} is full`);
    pages.push(data);
    rows.push(...data);
    if (page >= meta.totalPages) {
      assert.equal(data.length, total === 0 ? 0 : total - (meta.totalPages - 1) * pageSize, "the last page holds the remainder");
      break;
    }
  }
  if (strict) {
    assert.equal(rows.length, total, "the pages add up to the total");
    assert.equal(new Set(rows.map((s) => s.id)).size, rows.length, "no session is listed twice");
  }
  return { rows, total, pages };
}

// A session that was voided on an EARLIER day: an open session at a fixed instant, closed within the threshold by the database's own void rule (the way tests/database/attendance-void does).
// A voided session can only come into being like this - never inserted already voided.
async function seedVoided(user, when, seconds = 3) {
  const id = crypto.randomUUID();
  await h.exec(
    `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot")
     SELECT $1, u."id", u."organizationId", u."orgUnitId", "hr_work_date"($3::timestamp, c."businessTimeZone"), $3::timestamp, c."businessTimeZone"
       FROM "User" u, "SystemConfiguration" c WHERE u."id" = $2 AND c."id" = 1`,
    id,
    user.id,
    when,
  );
  await h.exec(
    `UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + make_interval(secs => $2::double precision), "voidedAt" = "checkInAt" + make_interval(secs => $2::double precision), "voidReason" = '${ACCIDENTAL}' WHERE "id" = $1`,
    id,
    seconds,
  );
  return id;
}

// ---- the shared world -------------------------------------------------------------------------------------------------------
//
//   Organization A:  A HQ (mgrHq, empHq)
//                    |-- A Sales (mgrSales, empSales, empSales2)
//                    |   `-- A Team (mgrTeam, empTeam)            the SAME subtree as mgrSales
//                    `-- A Support (mgrSupport, empSupport)       ANOTHER branch under the same HQ
//                    A Ops (mgrOps, empOps)                        a root of its own;     adminA has no unit (an ADMIN never has one)
//   Organization B:  B HQ (mgrB2, empB2)
//                    `-- B Team (mgrB, empB);  adminB
//   superAdmin: the platform identity (no Organization)
//
// Every person has sessions on some of six days (08:<slot> UTC, eight hours): the slot is unique within an Organization, and ORGANIZATION B REUSES SLOTS OF A (identical-looking data:
// the same days, the same instants, the same hours). Then, for TODAY, through the real API: voided sessions of employees (empSales, empTeam, empOps, empB) and of managers (mgrSales,
// mgrTeam, mgrB); empOps then checks in again (the retry: a voided and an OPEN session); empSupport is checked in (open); mgrSupport and empB2 have an ordinary closed session. And for earlier days
// (written through the database's void rule): more voided sessions of empSales (twice), mgrSales, empTeam and empB. empHq's first day was closed by the system (autoClosed).
const PLAN = [
  { key: "adminA", role: "ADMIN", org: "A" },
  { key: "adminB", role: "ADMIN", org: "B" },
  { key: "superAdmin", role: "SUPER_ADMIN", org: null },
  { key: "mgrSales", role: "MANAGER", org: "A", unit: "sales", slot: 0, days: [0, 1, 2, 3, 4, 5] },
  { key: "mgrTeam", role: "MANAGER", org: "A", unit: "team", slot: 1, days: [2, 3, 4] },
  { key: "mgrSupport", role: "MANAGER", org: "A", unit: "support", slot: 2, days: [1, 3, 5] },
  { key: "mgrHq", role: "MANAGER", org: "A", unit: "hq", slot: 3, days: [0, 1] },
  { key: "mgrOps", role: "MANAGER", org: "A", unit: "ops", slot: 4, days: [5] },
  { key: "empSales", role: "EMPLOYEE", org: "A", unit: "sales", slot: 5, days: [0, 1, 2, 3, 4, 5] },
  { key: "empSales2", role: "EMPLOYEE", org: "A", unit: "sales", slot: 6, days: [0, 2, 4] },
  { key: "empTeam", role: "EMPLOYEE", org: "A", unit: "team", slot: 7, days: [1, 2, 3] },
  { key: "empSupport", role: "EMPLOYEE", org: "A", unit: "support", slot: 8, days: [0, 2, 4] },
  { key: "empOps", role: "EMPLOYEE", org: "A", unit: "ops", slot: 9, days: [3, 4, 5] },
  { key: "empHq", role: "EMPLOYEE", org: "A", unit: "hq", slot: 10, days: [0, 1], autoClosedDay: 0 },
  { key: "mgrB", role: "MANAGER", org: "B", unit: "bTeam", slot: 0, days: [0, 2, 4] },
  { key: "mgrB2", role: "MANAGER", org: "B", unit: "bHq", slot: 3, days: [1, 3] },
  { key: "empB", role: "EMPLOYEE", org: "B", unit: "bTeam", slot: 5, days: [0, 1, 2, 3, 4, 5] },
  { key: "empB2", role: "EMPLOYEE", org: "B", unit: "bHq", slot: 6, days: [0, 2, 4] },
];
const UNIT_PARENT = { sales: "hq", team: "sales", support: "hq", bTeam: "bHq" }; // the tree, as the tests know it (ops and the two roots have no parent)
const TODAY_VOIDED = ["empSales", "mgrSales", "empTeam", "mgrTeam", "empOps", "empB", "mgrB"];
const PAST_VOIDED = [
  ["empSales", "2026-10-31 07:00:00"],
  ["empSales", "2026-11-01 07:00:00"],
  ["mgrSales", "2026-11-01 07:01:00"],
  ["empTeam", "2026-10-30 07:02:00"],
  ["empB", "2026-11-01 07:00:00"],
];

async function buildFixture() {
  await h.reset();
  const A = await h.createOrganization("Org A", "A HQ");
  const B = await h.createOrganization("Org B", "B HQ");
  const units = { hq: A.unit, bHq: B.unit };
  const unitIn = (organization, name, parent) => h.createOrgUnit({ organizationId: organization.organization.id, name, parentId: parent?.id ?? null });
  units.sales = await unitIn(A, "A Sales", units.hq);
  units.team = await unitIn(A, "A Team", units.sales);
  units.support = await unitIn(A, "A Support", units.hq);
  units.ops = await unitIn(A, "A Ops", null);
  units.bTeam = await unitIn(B, "B Team", units.bHq);
  const unitKeyOf = Object.fromEntries(Object.entries(units).map(([key, unit]) => [unit.id, key]));

  const people = {};
  const byUserId = {};
  for (const plan of PLAN) {
    const organization = plan.org === "A" ? A.organization : plan.org === "B" ? B.organization : null;
    let user;
    if (plan.role === "SUPER_ADMIN") user = await h.createUser("SUPER_ADMIN");
    else if (plan.role === "ADMIN") user = await h.createUser("ADMIN", null, { organizationId: organization.id });
    else user = await h.createUser(plan.role, units[plan.unit].id);
    people[plan.key] = { ...plan, user };
    byUserId[user.id] = plan.key;
  }

  // The voided sessions of the earlier days FIRST: they are born as an OPEN session (the only way a void can happen), and an open session runs to infinity as far as the non-overlap rule
  // is concerned - so it can only be opened while the person has no later session. Once voided it is left out of that rule, and the history is written around it.
  for (const [key, when] of PAST_VOIDED) await seedVoided(people[key].user, when);
  // the days of the history, one session each (08:<slot> UTC, eight hours)
  for (const plan of PLAN) {
    for (const day of plan.days ?? []) {
      await h.seedSession(people[plan.key].user, { checkedInHoursAgo: 0, workedHours: 8, now: instant(HISTORY[day], 8, plan.slot), autoClosed: plan.autoClosedDay === day });
    }
  }

  // today, through the real API
  const responses = {};
  const post = (key, what) => h.req(people[key].user, "post", `/api/attendance/${what}`);
  for (const key of TODAY_VOIDED) {
    const inn = await post(key, "check-in");
    assert.equal(inn.status, 201, `${key}: ${bodyOf(inn)}`);
    const out = await post(key, "check-out");
    assert.equal(out.status, 200, `${key}: ${bodyOf(out)}`);
    assert.equal(out.body.voided, true, `${key}: the check-out came later than the threshold after the check-in (is the machine overloaded?): ${bodyOf(out)}`);
    responses[key] = { inn: inn.body, out: out.body };
  }
  const retry = await post("empOps", "check-in");
  assert.equal(retry.status, 201, bodyOf(retry));
  const opened = await post("empSupport", "check-in");
  assert.equal(opened.status, 201, bodyOf(opened));
  for (const key of ["mgrSupport", "empB2"]) {
    const { checkedIn, checkedOut } = await ordinarySession(people[key].user);
    assert.equal(checkedOut?.status, 200, `${key}: ${checkedOut && bodyOf(checkedOut)}`);
    assert.equal(checkedOut.body.voided, false, `${key}: ${bodyOf(checkedOut)}`);
    responses[key] = { inn: checkedIn.body, out: checkedOut.body };
  }

  // what the database holds, as the model the oracle and the checks work from
  const raw = await h.sql(`SELECT "id", "userId", "orgUnitId", "workDate"::text AS "workDate", "checkInAt", "checkOutAt", "voidedAt" FROM "Attendance"`);
  const model = raw.map((r) => ({
    id: r.id,
    userId: r.userId,
    userKey: byUserId[r.userId],
    org: people[byUserId[r.userId]].org,
    unit: unitKeyOf[r.orgUnitId],
    unitId: r.orgUnitId,
    workDate: r.workDate,
    checkInAt: r.checkInAt,
    open: r.checkOutAt === null,
    voided: r.voidedAt !== null,
  }));
  const seen = new Set();
  for (const s of model) {
    const key = `${s.org}|${s.checkInAt.getTime()}`;
    assert.ok(!seen.has(key), `fixture: two sessions of Organization ${s.org} share the instant ${s.checkInAt.toISOString()}`);
    seen.add(key);
  }
  const [{ today }] = await h.sql(`SELECT ((now() AT TIME ZONE 'UTC')::date)::text AS "today"`);
  return {
    A,
    B,
    units,
    people,
    byUserId,
    responses,
    retry: retry.body,
    opened: opened.body,
    model,
    byId: new Map(model.map((s) => [s.id, s])),
    voided: new Set(model.filter((s) => s.voided).map((s) => s.id)),
    today,
  };
}

describe("attendance reads: voided sessions, calculations, work date and tenant isolation", () => {
  before(() => h.start());
  after(h.stop);

  // =================================================================================================================================
  describe("over ONE shared world (every test only reads)", () => {
    let fx;
    before(async () => {
      fx = await buildFixture();
    });

    const as = (key) => fx.people[key].user;
    const read = (key, path, query = {}) => h.req(as(key), "get", listRoute(path, { limit: 100, ...query }));
    const role = (key) => fx.people[key].role;
    const sessionsOf = (...keys) => fx.model.filter((s) => keys.includes(s.userKey));
    const voidedOf = (org) => new Set(fx.model.filter((s) => s.voided && (org === undefined || s.org === org)).map((s) => s.id));
    // does a viewer see voided sessions on this endpoint, and which ones, when they ask for them?
    const mayAskForVoided = (key, path) => (role(key) === "EMPLOYEE" && path === "/me") || (role(key) === "ADMIN" && path === "/");
    const allowedVoided = (key, path) => {
      if (!mayAskForVoided(key, path)) return new Set();
      return role(key) === "ADMIN" ? voidedOf(fx.people[key].org) : new Set(fx.model.filter((s) => s.voided && s.userKey === key).map((s) => s.id));
    };

    // ---- the ORACLE: who may see which session, written from the rules, not from the service -----------------------------------
    const subtreeOf = (rootKey) => {
      const found = new Set([rootKey]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const [child, parent] of Object.entries(UNIT_PARENT)) {
          if (found.has(parent) && !found.has(child)) {
            found.add(child);
            grew = true;
          }
        }
      }
      return found;
    };
    const expectedRows = (key, path, query = {}) => {
      const viewer = fx.people[key];
      const asksForVoided = query.includeVoided === "true";
      let rows;
      if (path === "/me") {
        rows = fx.model.filter((s) => s.userKey === key);
        if (!(asksForVoided && viewer.role === "EMPLOYEE")) rows = rows.filter((s) => !s.voided);
      } else {
        rows = fx.model.filter((s) => s.org === viewer.org);
        if (viewer.role === "MANAGER") {
          const visible = subtreeOf(viewer.unit);
          rows = rows.filter((s) => s.userKey === key || (visible.has(s.unit) && fx.people[s.userKey].role === "EMPLOYEE"));
        }
        if (!(asksForVoided && viewer.role === "ADMIN")) rows = rows.filter((s) => !s.voided);
        if (query.userId) rows = rows.filter((s) => s.userId === query.userId);
      }
      if (query.from) rows = rows.filter((s) => s.workDate >= query.from);
      if (query.to) rows = rows.filter((s) => s.workDate <= query.to);
      return [...rows].sort((a, b) => b.checkInAt - a.checkInAt);
    };

    // the walk of one list against the oracle, page by page, and the same set in one page
    async function verifyWalk(key, path, query, pageSize) {
      const want = expectedRows(key, path, query);
      const label = `${key} ${path} ${JSON.stringify(query)} (pages of ${pageSize})`;
      const got = await walk(as(key), path, query, pageSize);
      assert.deepEqual(got.rows.map((s) => s.id), want.map((s) => s.id), label);
      assert.equal(got.total, want.length, label);
      assertWellFormed(got.rows, { team: path === "/", withVoided: mayAskForVoided(key, path) && query.includeVoided === "true", against: fx.byId, label });
      const whole = await read(key, path, query);
      assert.equal(whole.status, 200, bodyOf(whole));
      assert.deepEqual(idsOf(whole), want.map((s) => s.id), `${label}: the same set in ONE page`);
      assert.equal(whole.body.meta.total, want.length, label);
      return got;
    }

    // -----------------------------------------------------------------------------------------------------------------------------
    describe("the fixture itself (so that nothing below is vacuous)", () => {
      test("voided sessions exist in both Organizations, for employees and for managers, on today and on earlier days; there are open sessions, an automatic closure and identical-looking data in the two Organizations", () => {
        const countBy = (rows) => rows.reduce((acc, s) => ({ ...acc, [s.userKey]: (acc[s.userKey] ?? 0) + 1 }), {});
        assert.deepEqual(countBy(fx.model.filter((s) => s.voided)), { empSales: 3, mgrSales: 2, empTeam: 2, mgrTeam: 1, empOps: 1, empB: 2, mgrB: 1 });
        assert.equal(voidedOf("A").size, 9);
        assert.equal(voidedOf("B").size, 3);
        assert.deepEqual(fx.model.filter((s) => s.open).map((s) => s.userKey).sort(), ["empOps", "empSupport"], "the retry of empOps and the check-in of empSupport are open");
        assert.equal(fx.model.filter((s) => !s.voided && s.org === "A").length, 38);
        assert.equal(fx.model.filter((s) => !s.voided && s.org === "B").length, 15);
        // the same days, the same instants, the same hours in both Organizations (slots 0, 3, 5 and 6 are used by both)
        const instants = (org) => new Set(fx.model.filter((s) => s.org === org && !s.open && !s.voided && s.workDate < fx.today).map((s) => `${s.workDate}|${s.checkInAt.toISOString()}`));
        const shared = [...instants("A")].filter((value) => instants("B").has(value));
        assert.ok(shared.length >= 10, `${shared.length} sessions of Organization B look exactly like sessions of Organization A`);
      });

      test("the database holds no closed session that ends before it began (so the read side never has to repair one)", async () => {
        assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "checkOutAt" < "checkInAt"`))[0].n, 0);
      });
    });

    // -----------------------------------------------------------------------------------------------------------------------------
    describe("1. VOIDED SESSIONS NEVER LEAK (4.4)", () => {
      test("an EMPLOYEE's /me: their own voided sessions only with includeVoided=true - without it (or with =false) neither the rows NOR THE TOTAL show them, and the rows do not even carry voidedAt/voidReason", async () => {
        for (const key of ["empSales", "empTeam", "empOps", "empB"]) {
          const own = sessionsOf(key);
          const ordinary = own.filter((s) => !s.voided);
          assert.ok(own.some((s) => s.voided), `${key} has a voided session`);
          const plain = await read(key, "/me");
          assert.deepEqual(idsOf(plain).sort(), ordinary.map((s) => s.id).sort(), key);
          assert.equal(plain.body.meta.total, ordinary.length, `${key}: the total does not count the voided session`);
          assertWellFormed(plain.body.data, { against: fx.byId, label: key });
          assert.equal(bodyOf(await read(key, "/me", { includeVoided: "false" })), bodyOf(plain), `${key}: includeVoided=false is the default, byte for byte`);
        }
      });

      test("an EMPLOYEE's /me?includeVoided=true: their own voided sessions are listed, counted, newest first, with voidedAt and the reason - and the ordinary ones carry both fields as null", async () => {
        for (const key of ["empSales", "empTeam", "empOps", "empB"]) {
          const own = sessionsOf(key);
          const res = await read(key, "/me", { includeVoided: "true" });
          assert.equal(res.status, 200);
          assert.deepEqual(idsOf(res), [...own].sort((a, b) => b.checkInAt - a.checkInAt).map((s) => s.id), key);
          assert.equal(res.body.meta.total, own.length, `${key}: the total counts them`);
          assertWellFormed(res.body.data, { withVoided: true, against: fx.byId, label: key });
          const voidedRows = res.body.data.filter((s) => s.voidedAt !== null);
          assert.equal(voidedRows.length, own.filter((s) => s.voided).length, key);
          for (const row of voidedRows) assert.ok(fx.voided.has(row.id) && row.userId === fx.people[key].user.id);
          assert.ok(res.body.data.every((s) => s.userId === fx.people[key].user.id), `${key}: only their own`);
        }
      });

      test("a MANAGER never sees a voided session - their own included - on /me and on the team list, with includeVoided absent, false or true: the three bodies are BYTE-IDENTICAL", async () => {
        const managers = ["mgrSales", "mgrTeam", "mgrHq", "mgrSupport", "mgrOps", "mgrB", "mgrB2"];
        for (const key of managers) {
          for (const path of ["/me", "/"]) {
            const absent = await read(key, path);
            assert.equal(absent.status, 200, `${key} ${path}: ${bodyOf(absent)}`);
            for (const value of ["false", "true"]) {
              assert.equal(bodyOf(await read(key, path, { includeVoided: value })), bodyOf(absent), `${key} ${path} includeVoided=${value}: the parameter is ignored`);
            }
            const want = expectedRows(key, path);
            assert.deepEqual(idsOf(absent), want.map((s) => s.id), `${key} ${path}`);
            assert.equal(absent.body.meta.total, want.length, `${key} ${path}: the total leaves them out as well`);
            assert.ok(idsOf(absent).every((id) => !fx.voided.has(id)), `${key} ${path}: no voided session`);
            assertWellFormed(absent.body.data, { team: path === "/", against: fx.byId, label: `${key} ${path}` });
          }
        }
        for (const key of ["mgrSales", "mgrTeam", "mgrB"]) {
          assert.ok(sessionsOf(key).some((s) => s.voided), `${key} has voided sessions of their own: they are what must stay hidden`);
        }
      });

      test("an ADMIN's GET /: every voided session of THEIR Organization with includeVoided=true - and none of another Organization's; without it (or =false) none, in neither rows nor total", async () => {
        for (const [key, org] of [["adminA", "A"], ["adminB", "B"]]) {
          const plain = await read(key, "/");
          assert.ok(idsOf(plain).every((id) => !fx.voided.has(id)), key);
          assert.equal(plain.body.meta.total, fx.model.filter((s) => s.org === org && !s.voided).length, `${key}: the total leaves them out`);
          assertWellFormed(plain.body.data, { team: true, against: fx.byId, label: key });
          assert.equal(bodyOf(await read(key, "/", { includeVoided: "false" })), bodyOf(plain), `${key}: =false is the default, byte for byte`);

          const all = await read(key, "/", { includeVoided: "true" });
          assert.equal(all.status, 200);
          assert.equal(all.body.meta.total, fx.model.filter((s) => s.org === org).length, `${key}: the total counts them`);
          assert.deepEqual(new Set(all.body.data.filter((s) => s.voidedAt !== null).map((s) => s.id)), voidedOf(org), `${key}: exactly the voided sessions of their Organization`);
          assert.ok(idsOf(all).every((id) => fx.byId.get(id).org === org), `${key}: nothing of the other Organization`);
          assertWellFormed(all.body.data, { team: true, withVoided: true, against: fx.byId, label: `${key} +voided` });
        }
        // and narrowed to one person: their voided sessions with the ordinary ones; another Organization's person is a person this ADMIN has nothing of
        const one = await read("adminA", "/", { includeVoided: "true", userId: as("empSales").id });
        assert.deepEqual(idsOf(one), sessionsOf("empSales").sort((a, b) => b.checkInAt - a.checkInAt).map((s) => s.id));
        assert.equal(one.body.data.filter((s) => s.voidedAt !== null).length, 3);
        const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1 AND "voidedAt" IS NOT NULL`, as("empB").id);
        assert.equal(n, 2, "the other Organization's employee really has voided sessions");
        for (const key of ["empB", "mgrB", "empB2"]) {
          const foreign = await read("adminA", "/", { includeVoided: "true", userId: as(key).id });
          assert.equal(foreign.status, 200);
          assert.deepEqual([foreign.body.data, foreign.body.meta.total], [[], 0], `adminA asking for ${key}`);
        }
      });

      test("a SUPER_ADMIN is refused everywhere (403, no data) whatever it asks for; an ADMIN has no /me, an EMPLOYEE has no team list, nobody anonymous reads anything - and no refusal names a voided session", async () => {
        const text = [];
        for (const variant of [{}, { includeVoided: "true" }, { includeVoided: "false" }, { organizationId: fx.A.organization.id }, { organizationId: fx.B.organization.id, includeVoided: "true" }, { userId: as("empSales").id, includeVoided: "true" }]) {
          for (const path of ["/", "/me"]) {
            const res = await read("superAdmin", path, variant);
            assert.equal(res.status, 403, `superAdmin ${path} ${JSON.stringify(variant)}: ${bodyOf(res)}`);
            assert.equal(res.body.data, undefined);
            assert.equal(res.body.error.code, "FORBIDDEN");
            text.push(bodyOf(res));
          }
        }
        for (const [key, path] of [["adminA", "/me"], ["adminB", "/me"], ["empSales", "/"], ["empB", "/"], ["empOps", "/"]]) {
          const res = await read(key, path, { includeVoided: "true" });
          assert.equal(res.status, 403, `${key} ${path}`);
          assert.equal(res.body.data, undefined);
          text.push(bodyOf(res));
        }
        for (const path of ["/", "/me"]) {
          const res = await h.req(null, "get", listRoute(path, { includeVoided: "true" }));
          assert.equal(res.status, 401, path);
          text.push(bodyOf(res));
        }
        for (const id of fx.voided) assert.ok(!text.some((t) => t.includes(id)), `a refusal names the voided session ${id}`);
      });

      test("a check-out's ANSWER: a MANAGER whose session was voided gets EXACTLY { voided: true } - no id, no time, no reason; an EMPLOYEE gets their session with voidedAt and the reason; an ordinary check-out says voided: false", () => {
        for (const key of ["mgrSales", "mgrTeam", "mgrB"]) {
          const { inn, out } = fx.responses[key];
          assert.deepEqual(out, { voided: true }, `${key}'s answer`);
          assert.ok(fx.voided.has(inn.id), `${key}: and the session of that check-in IS voided in the database`);
        }
        for (const key of ["empSales", "empTeam", "empOps", "empB"]) {
          const { inn, out } = fx.responses[key];
          assert.deepEqual(Object.keys(out).sort(), [...BASE_KEYS, "voided", ...VOID_KEYS].sort(), key);
          assert.equal(out.id, inn.id);
          assert.equal(out.userId, fx.people[key].user.id);
          assert.equal(out.voided, true);
          assert.equal(out.voidReason, ACCIDENTAL, key);
          assert.ok(typeof out.voidedAt === "string" && !Number.isNaN(Date.parse(out.voidedAt)), key);
          assert.ok(Date.parse(out.checkOutAt) - Date.parse(out.checkInAt) <= 10_000 && Date.parse(out.checkOutAt) >= Date.parse(out.checkInAt), key);
          assert.ok(fx.voided.has(out.id));
        }
        for (const key of ["mgrSupport", "empB2"]) {
          const { inn, out } = fx.responses[key];
          assert.deepEqual(Object.keys(out).sort(), [...BASE_KEYS, "voided"].sort(), `${key}: the session and voided: false - no voidedAt, no voidReason`);
          assert.equal(out.voided, false);
          assert.equal(out.id, inn.id);
          assert.ok(!fx.voided.has(out.id));
          assert.ok(Date.parse(out.checkOutAt) - Date.parse(out.checkInAt) >= 60_000, `${key}: the ordinary session lasted a minute`);
        }
      });

      test("GET /me?limit=1 never shows a voided session as the LATEST one, and never as the OPEN one - the newest ordinary session is, and the retry is", async () => {
        const newest = (key) => [...sessionsOf(key).filter((s) => !s.voided)].sort((a, b) => b.checkInAt - a.checkInAt)[0];
        // today's only session is voided: the latest is the last ordinary day, closed
        for (const key of ["empSales", "empTeam", "mgrSales", "mgrTeam", "empB", "mgrB"]) {
          const latestVoided = sessionsOf(key).filter((s) => s.voided).sort((a, b) => b.checkInAt - a.checkInAt)[0];
          const res = await read(key, "/me", { limit: 1 });
          assert.equal(res.body.data.length, 1);
          assert.equal(res.body.data[0].id, newest(key).id, `${key}: the newest ORDINARY session`);
          assert.notEqual(res.body.data[0].id, latestVoided.id, key);
          assert.notEqual(res.body.data[0].checkOutAt, null, `${key}: not an open session`);
          assert.equal(res.body.meta.total, sessionsOf(key).filter((s) => !s.voided).length, key);
        }
        // a voided session and its retry (open): the retry is the latest and the open one; the voided one is second, only for who may see it
        const retry = await read("empOps", "/me", { limit: 1 });
        assert.deepEqual([retry.body.data[0].id, retry.body.data[0].checkOutAt, retry.body.data[0].autoClosed], [fx.retry.id, null, false]);
        const both = await read("empOps", "/me", { limit: 2, includeVoided: "true" });
        assert.deepEqual(both.body.data.map((s) => [s.id, s.voidedAt === null]), [[fx.retry.id, true], [fx.responses.empOps.inn.id, false]]);
        assert.notEqual(both.body.data[1].checkOutAt, null, "the voided one is closed");
        // the employee's own voided one IS the newest of all when they ask for it
        const asked = await read("empTeam", "/me", { limit: 1, includeVoided: "true" });
        assert.equal(asked.body.data[0].id, fx.responses.empTeam.inn.id);
        assert.equal(asked.body.data[0].voidReason, ACCIDENTAL);
        // the manager's newest visible session is never the voided one, whichever list it is read from
        const asManager = await read("mgrTeam", "/", { limit: 1, includeVoided: "true" });
        assert.equal(asManager.body.data[0].id, newest("mgrTeam").id);
        // for the ADMIN the same question has two answers: ordinary only, or with the voided one - by explicit request
        const adminPlain = await read("adminA", "/", { limit: 1, userId: as("mgrTeam").id });
        const adminAll = await read("adminA", "/", { limit: 1, userId: as("mgrTeam").id, includeVoided: "true" });
        assert.equal(adminPlain.body.data[0].id, newest("mgrTeam").id);
        assert.equal(adminAll.body.data[0].id, fx.responses.mgrTeam.inn.id);
        assert.equal(adminAll.body.data[0].voidReason, ACCIDENTAL);
      });

      test("across EVERY person, endpoint and variant: no answer - not a row, not a refusal - contains the id of a voided session its viewer may not see", async () => {
        for (const key of Object.keys(fx.people)) {
          for (const path of ["/", "/me"]) {
            for (const includeVoided of [undefined, "false", "true"]) {
              const res = await read(key, path, { includeVoided });
              const allowed = allowedVoided(key, path);
              const text = bodyOf(res);
              for (const id of fx.voided) {
                if (allowed.has(id) && includeVoided === "true") continue;
                assert.ok(!text.includes(id), `${key} ${path} includeVoided=${includeVoided}: the answer names the voided session ${id} (${res.status})`);
              }
              if (includeVoided === "true" && res.status === 200) {
                const seenVoided = new Set(idsOf(res).filter((id) => fx.voided.has(id)));
                assert.deepEqual(seenVoided, allowed, `${key} ${path}: with includeVoided=true exactly the voided sessions this viewer may see`);
              }
            }
          }
        }
      });
    });

    // -----------------------------------------------------------------------------------------------------------------------------
    describe("2. CALCULATIONS (6): no aggregation - only meta.total, over the same set as the page", () => {
      // every viewer, every endpoint it has, every filter combination: walked page by page against the oracle
      const MATRIX = [
        ["adminA", "/"], ["mgrSales", "/"], ["mgrSales", "/me"], ["mgrTeam", "/"], ["mgrTeam", "/me"], ["mgrSupport", "/"], ["mgrSupport", "/me"], ["mgrHq", "/"], ["mgrOps", "/"],
        ["empSales", "/me"], ["empTeam", "/me"], ["empOps", "/me"], ["empSupport", "/me"], ["empHq", "/me"], ["adminB", "/"], ["mgrB", "/"], ["mgrB", "/me"], ["empB", "/me"],
      ];
      MATRIX.forEach(([key, path], index) => {
        test(`${key} ${path}: the walk equals the oracle - every page, every filter combination - and meta.total is the count of the full filtered set`, async () => {
          const variants = [
            {},
            { includeVoided: "true" },
            { includeVoided: "false" },
            { from: "2026-10-31", to: "2026-11-01" },
            { from: "2026-10-31", to: "2026-11-01", includeVoided: "true" },
            { from: fx.today },
            { to: "2026-10-30", includeVoided: "true" },
            { from: "2026-11-02", to: "2026-11-02" },
          ];
          if (key === "adminA") variants.push({ userId: as("empSales").id, includeVoided: "true" }, { userId: as("mgrSales").id }, { userId: as("empB").id, includeVoided: "true" });
          const pageSize = 3 + (index % 4);
          for (const variant of variants) await verifyWalk(key, path, variant, pageSize);
        });
      });

      test("paging past the end is an empty page with the same total; an empty set is total 0 and totalPages 0; the defaults are page 1 of 20", async () => {
        const total = expectedRows("adminA", "/").length;
        const beyond = await read("adminA", "/", { page: 999, limit: 4 });
        assert.deepEqual(beyond.body.data, []);
        assert.deepEqual(beyond.body.meta, { page: 999, limit: 4, total, totalPages: Math.ceil(total / 4) });
        const none = await read("empSales", "/me", { to: "2000-01-01" });
        assert.deepEqual([none.body.data, none.body.meta], [[], { page: 1, limit: 100, total: 0, totalPages: 0 }]);
        const defaults = await h.req(as("adminA"), "get", "/api/attendance");
        assert.deepEqual(defaults.body.meta, { page: 1, limit: 20, total, totalPages: Math.ceil(total / 20) });
        assert.equal(defaults.body.data.length, 20);
      });

      test("page and limit are validated: 0, negative, fractional, over 100 and not-a-number are a 400 - on both endpoints - and nothing is computed from them", async () => {
        for (const path of ["/", "/me"]) {
          const key = path === "/" ? "adminA" : "empSales";
          for (const bad of [{ page: 0 }, { page: -1 }, { page: "abc" }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: "all" }, { includeVoided: "yes" }, { includeVoided: "1" }]) {
            const res = await h.req(as(key), "get", listRoute(path, bad));
            assert.equal(res.status, 400, `${path} ${JSON.stringify(bad)}: ${bodyOf(res)}`);
            assert.equal(res.body.error.code, "VALIDATION_ERROR");
            assert.equal(res.body.data, undefined);
          }
          assert.equal((await h.req(as(key), "get", listRoute(path, { limit: 100 }))).status, 200, "100 is the largest page");
        }
        assert.equal((await h.req(as("adminA"), "get", listRoute("/", { userId: "not-a-uuid" }))).status, 400);
        assert.equal((await h.req(as("adminA"), "get", listRoute("/", { organizationId: "not-a-uuid" }))).status, 400);
      });

      test("the API computes NOTHING besides the count: the answer is { data, meta }, a row has no duration, hours, status or total, and the numbers of two lists of the same set agree", async () => {
        const banned = ["duration", "durationMinutes", "hours", "workedHours", "totalHours", "total", "status", "completed", "isOpen", "isClosed", "overtime", "late"];
        for (const [key, path] of [["adminA", "/"], ["mgrSales", "/"], ["empSales", "/me"]]) {
          const res = await read(key, path, { includeVoided: "true" });
          assert.deepEqual(Object.keys(res.body).sort(), ["data", "meta"], `${key}: nothing next to the page`);
          for (const row of res.body.data) for (const name of banned) assert.ok(!(name in row), `${key}: a row has "${name}"`);
        }
        // the sum of the pages is the total, whatever the page size: 1, 2, 5, 7, 100
        const reference = expectedRows("adminA", "/", { includeVoided: "true" });
        for (const size of [1, 2, 5, 7, 100]) {
          const got = await walk(as("adminA"), "/", { includeVoided: "true" }, size);
          assert.equal(got.total, reference.length, `pages of ${size}`);
          assert.deepEqual(got.rows.map((s) => s.id), reference.map((s) => s.id), `pages of ${size}`);
        }
      });

      test("OPEN sessions are listed with checkOutAt null and are never reported as completed - for the employee, for the managers above, for the ADMIN - and they are counted like any session; an automatic closure says so", async () => {
        const open = fx.model.filter((s) => s.open);
        assert.equal(open.length, 2);
        const views = [["empSupport", "/me"], ["mgrSupport", "/"], ["mgrHq", "/"], ["adminA", "/"], ["empOps", "/me"], ["adminA", "/"]];
        for (const [key, path] of views) {
          const res = await read(key, path, { includeVoided: "true" });
          const rows = res.body.data.filter((s) => s.checkOutAt === null);
          const mine = open.filter((s) => expectedRows(key, path, { includeVoided: "true" }).some((e) => e.id === s.id));
          assert.deepEqual(rows.map((s) => s.id).sort(), mine.map((s) => s.id).sort(), `${key} ${path}`);
          for (const row of rows) assert.deepEqual([row.autoClosed, row.correctedAt], [false, null], `${key}: an open session is no closure`);
        }
        // an open session is a session: counted in the total of the list that shows it
        assert.equal((await read("empSupport", "/me")).body.meta.total, sessionsOf("empSupport").length);
        // the session the SYSTEM closed: autoClosed, exactly eight hours after the check-in, listed with the rest
        const auto = (await read("empHq", "/me")).body.data.find((s) => s.autoClosed);
        assert.ok(auto);
        assert.equal(Date.parse(auto.checkOutAt) - Date.parse(auto.checkInAt), 8 * 3_600_000);
        assert.ok((await read("mgrHq", "/")).body.data.some((s) => s.id === auto.id), "the manager above sees the closure too");
      });

      test("one session is the same session in every list that shows it: /me and the team list for the same MANAGER, the team list of an ADMIN and of the MANAGER for the same employee", async () => {
        const mine = await read("mgrSales", "/me");
        const team = await read("mgrSales", "/", { userId: as("mgrSales").id });
        const strip = ({ user: _user, ...session }) => session;
        assert.deepEqual(mine.body.data, team.body.data.map(strip), "a manager's own sessions: /me and the team list agree, field for field");
        assert.deepEqual(mine.body.meta, team.body.meta);
        const everything = await read("mgrSales", "/");
        for (const row of mine.body.data) assert.deepEqual(strip(everything.body.data.find((s) => s.id === row.id)), row);
        for (const key of ["empSales", "empTeam"]) {
          const byManager = await read("mgrSales", "/", { userId: as(key).id });
          const byAdmin = await read("adminA", "/", { userId: as(key).id });
          assert.equal(bodyOf(byManager), bodyOf(byAdmin), `${key}: the manager and the ADMIN see the same ordinary sessions of this employee`);
          const own = await read(key, "/me");
          assert.deepEqual(byAdmin.body.data.map(strip), own.body.data, `${key}: and so does the employee`);
        }
      });
    });

    // -----------------------------------------------------------------------------------------------------------------------------
    describe("3. MANAGER SCOPE (8): their own sessions and the EMPLOYEES of their CURRENT subtree - never another manager's", () => {
      const SCOPE = {
        mgrSales: ["mgrSales", "empSales", "empSales2", "empTeam"],
        mgrTeam: ["mgrTeam", "empTeam"],
        mgrSupport: ["mgrSupport", "empSupport"],
        mgrHq: ["mgrHq", "empHq", "empSales", "empSales2", "empTeam", "empSupport"],
        mgrOps: ["mgrOps", "empOps"],
        mgrB: ["mgrB", "empB"],
        mgrB2: ["mgrB2", "empB2", "empB"],
      };
      const MANAGERS = ["mgrSales", "mgrTeam", "mgrSupport", "mgrHq", "mgrOps", "mgrB", "mgrB2"];

      test("each manager's list is exactly their own sessions plus the employees recorded in the units of their subtree - the same subtree manager, the other branch's manager and the manager above are NEVER in it", async () => {
        for (const key of MANAGERS) {
          const res = await read(key, "/");
          const people = new Set(res.body.data.map((s) => fx.byUserId[s.userId]));
          assert.deepEqual([...people].sort(), [...SCOPE[key]].sort(), `${key}: whose sessions they see`);
          const others = MANAGERS.filter((other) => other !== key);
          for (const other of others) assert.ok(!people.has(other), `${key} must not see the sessions of the manager ${other}`);
        }
        // the three named cases, explicitly: same subtree, other branch, above
        const sales = new Set((await read("mgrSales", "/")).body.data.map((s) => s.userId));
        for (const key of ["mgrTeam", "mgrSupport", "mgrHq"]) assert.ok(!sales.has(as(key).id), `mgrSales sees nothing of ${key}`);
        assert.ok(sales.has(as("mgrSales").id) && sales.has(as("empTeam").id));
      });

      test("userId can only NARROW: a manager asking for another manager or for an employee outside the subtree gets nothing; for themselves or an employee of the subtree, exactly their sessions; for a stranger, nothing", async () => {
        const nothing = (res, label) => assert.deepEqual([res.status, res.body.data, res.body.meta.total], [200, [], 0], label);
        for (const target of ["mgrTeam", "mgrHq", "mgrSupport", "mgrOps", "empSupport", "empOps", "empHq", "empB", "mgrB"]) {
          for (const includeVoided of [undefined, "true"]) {
            nothing(await read("mgrSales", "/", { userId: as(target).id, includeVoided }), `mgrSales asking for ${target} (includeVoided=${includeVoided})`);
          }
        }
        nothing(await read("mgrSales", "/", { userId: crypto.randomUUID() }), "a user that does not exist");
        for (const target of ["mgrSales", "empSales", "empSales2", "empTeam"]) {
          const res = await read("mgrSales", "/", { userId: as(target).id });
          assert.deepEqual(idsOf(res), expectedRows("mgrSales", "/", { userId: as(target).id }).map((s) => s.id), target);
          assert.ok(res.body.meta.total > 0, target);
          assert.ok(res.body.data.every((s) => s.userId === as(target).id));
        }
        // the manager above reaches the whole subtree below them, one person at a time, and still no other manager
        for (const target of ["empSales", "empTeam", "empSupport", "empHq", "mgrHq"]) assert.ok((await read("mgrHq", "/", { userId: as(target).id })).body.meta.total > 0, target);
        for (const target of ["mgrSales", "mgrTeam", "mgrSupport"]) nothing(await read("mgrHq", "/", { userId: as(target).id }), `mgrHq asking for ${target}`);
      });

      test("ANOTHER Organization is a 403 for a manager and for an ADMIN (the caller's own is harmless and changes nothing); /me ignores the parameter and only ever returns the caller's own sessions", async () => {
        for (const key of ["mgrSales", "adminA", "mgrHq"]) {
          const foreign = await read(key, "/", { organizationId: fx.B.organization.id });
          assert.equal(foreign.status, 403, `${key}: ${bodyOf(foreign)}`);
          assert.equal(foreign.body.error.code, "FORBIDDEN");
          assert.equal(foreign.body.data, undefined);
          assert.equal(bodyOf(await read(key, "/", { organizationId: fx.A.organization.id })), bodyOf(await read(key, "/")), `${key}: their own Organization's id changes nothing`);
        }
        for (const key of ["mgrB", "adminB"]) assert.equal((await read(key, "/", { organizationId: fx.A.organization.id })).status, 403, key);
        for (const key of ["mgrSales", "empSales"]) {
          const plain = await read(key, "/me");
          for (const organizationId of [fx.A.organization.id, fx.B.organization.id]) {
            const res = await read(key, "/me", { organizationId });
            assert.equal(bodyOf(res), bodyOf(plain), `${key} /me?organizationId=${organizationId}: the parameter changes nothing`);
          }
          assert.ok(plain.body.data.every((s) => s.userId === as(key).id));
        }
      });
    });

    // -----------------------------------------------------------------------------------------------------------------------------
    describe("4. TENANT ISOLATION (8), level 1: the ROUTE", () => {
      test("an Organization never sees a session of the other - for any role, any variant - and the two totals are the two halves of the table", async () => {
        for (const key of Object.keys(fx.people)) {
          const org = fx.people[key].org;
          if (!org) continue;
          for (const path of ["/", "/me"]) {
            for (const includeVoided of [undefined, "true"]) {
              const res = await read(key, path, { includeVoided });
              if (res.status !== 200) continue;
              assert.ok(idsOf(res).every((id) => fx.byId.get(id).org === org), `${key} ${path} includeVoided=${includeVoided}: a session of the other Organization`);
            }
          }
        }
        const totalA = (await read("adminA", "/", { includeVoided: "true" })).body.meta.total;
        const totalB = (await read("adminB", "/", { includeVoided: "true" })).body.meta.total;
        const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM "Attendance"`);
        assert.equal(totalA + totalB, n, "every session belongs to exactly one of the two Organizations");
        assert.equal(totalA, fx.model.filter((s) => s.org === "A").length);
        assert.ok(totalA > 0 && totalB > 0 && n > totalA);
      });

      test("IDENTICAL-LOOKING data stays separate: sessions of the two Organizations with the same day, instant and hours are two sessions - each Organization's ADMIN lists only their own", async () => {
        const a = (await read("adminA", "/", { from: HISTORY[0], to: HISTORY[0] })).body.data;
        const b = (await read("adminB", "/", { from: HISTORY[0], to: HISTORY[0] })).body.data;
        const look = (s) => `${s.workDate}|${s.checkInAt}|${s.checkOutAt}`;
        const lookA = new Set(a.map(look));
        const twins = b.filter((s) => lookA.has(look(s)));
        assert.ok(twins.length >= 2, `there are sessions in B that are indistinguishable from sessions in A except for their ids (${twins.length})`);
        const idsA = new Set(a.map((s) => s.id));
        assert.ok(b.every((s) => !idsA.has(s.id)), "no id is in both");
        assert.ok(a.every((s) => fx.byId.get(s.id).org === "A") && b.every((s) => fx.byId.get(s.id).org === "B"));
        for (const twin of twins) {
          const sameLook = a.find((s) => look(s) === look(twin));
          assert.notEqual(sameLook.id, twin.id);
          assert.notEqual(sameLook.userId, twin.userId);
        }
      });

      test("passing the OTHER Organization's userId - or its Organization id - returns nothing and refuses what must be refused: no row, no count, no hint, with every variant", async () => {
        for (const [admin, foreigners] of [["adminA", ["empB", "mgrB", "empB2", "mgrB2"]], ["adminB", ["empSales", "mgrSales", "empOps", "empTeam"]]]) {
          for (const key of foreigners) {
            const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1`, as(key).id);
            assert.ok(n > 0, `${key} really has sessions in the database (so an empty answer is isolation, not emptiness)`);
            for (const variant of [{}, { includeVoided: "true" }, { from: "2026-10-01", to: "2026-12-31" }]) {
              const res = await read(admin, "/", { userId: as(key).id, ...variant });
              assert.deepEqual([res.status, res.body.data, res.body.meta.total], [200, [], 0], `${admin} asking for ${key} ${JSON.stringify(variant)}`);
            }
          }
          const named = await read(admin, "/", { organizationId: admin === "adminA" ? fx.B.organization.id : fx.A.organization.id });
          assert.equal(named.status, 403);
        }
      });

      test("a session id of the other Organization is indistinguishable from one that does not exist (404, the same body), the attempt changes nothing, and it never works as a probe", async () => {
        const foreignId = fx.model.find((s) => s.org === "B" && !s.voided && !s.open).id;
        const foreignVoided = [...voidedOf("B")][0];
        const before = await h.snapshot({ ignoreDenials: true });
        const change = { checkOutAt: new Date().toISOString(), reason: "a correction from another organization" };
        const unknown = await h.req(as("adminA"), "patch", `/api/attendance/${crypto.randomUUID()}`, change);
        assert.equal(unknown.status, 404);
        for (const id of [foreignId, foreignVoided]) {
          const res = await h.req(as("adminA"), "patch", `/api/attendance/${id}`, change);
          assert.equal(res.status, 404, `${id}: ${bodyOf(res)}`);
          assert.equal(res.body.error.code, unknown.body.error.code);
          assert.equal(res.body.error.message, unknown.body.error.message);
          assert.equal(res.body.error.details, unknown.body.error.details);
        }
        assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing of the other Organization changed (a refusal may be audited)");
      });
    });

    // -----------------------------------------------------------------------------------------------------------------------------
    describe("4. TENANT ISOLATION (8), level 2: the SERVICE, called directly with actors", () => {
      let service;
      before(() => {
        service = require("../../src/modules/attendance/attendance.service.js");
      });
      const actorOf = (key) => {
        const user = fx.people[key].user;
        return { id: user.id, role: fx.people[key].role, organizationId: user.organizationId, orgUnitId: user.orgUnitId, isActive: true };
      };
      const q = (extra = {}) => ({ page: 1, limit: 100, ...extra });
      const refused = (status, code) => (err) => {
        assert.equal(err.status, status);
        assert.equal(err.code, code);
        return true;
      };
      const wire = (value) => JSON.parse(JSON.stringify(value)); // what the route would send

      test("listMine and listTeam answer exactly what the routes answer, for every role that has the list, voided sessions included", async () => {
        for (const [key, path] of [["empSales", "/me"], ["empOps", "/me"], ["mgrSales", "/me"], ["mgrSales", "/"], ["mgrHq", "/"], ["adminA", "/"], ["adminB", "/"], ["empB", "/me"]]) {
          for (const includeVoided of [undefined, true, false]) {
            const viaService = path === "/me" ? await service.listMine(actorOf(key), q({ includeVoided })) : await service.listTeam(actorOf(key), q({ includeVoided }));
            const viaRoute = await read(key, path, { includeVoided: includeVoided === undefined ? undefined : String(includeVoided) });
            assert.deepEqual(wire(viaService), viaRoute.body, `${key} ${path} includeVoided=${includeVoided}`);
          }
        }
      });

      test("the services refuse by themselves: the wrong role (403), the platform identity (403), and naming another Organization (403) - and they never return a row", async () => {
        await assert.rejects(service.listMine(actorOf("adminA"), q()), refused(403, "FORBIDDEN"));
        await assert.rejects(service.listMine(actorOf("superAdmin"), q()), refused(403, "FORBIDDEN"));
        for (const key of ["empSales", "empB", "superAdmin"]) await assert.rejects(service.listTeam(actorOf(key), q()), refused(403, "FORBIDDEN"), key);
        for (const key of ["adminA", "mgrSales", "mgrHq"]) {
          await assert.rejects(service.listTeam(actorOf(key), q({ organizationId: fx.B.organization.id })), refused(403, "FORBIDDEN"), key);
          await assert.rejects(service.listTeam(actorOf(key), q({ organizationId: fx.B.organization.id, includeVoided: true })), refused(403, "FORBIDDEN"), key);
        }
        for (const key of ["adminB", "mgrB"]) await assert.rejects(service.listTeam(actorOf(key), q({ organizationId: fx.A.organization.id })), refused(403, "FORBIDDEN"), key);
      });

      test("an ADMIN's or a MANAGER's service call that NAMES the other Organization's user returns nothing - the filter narrows within the Organization, it cannot reach out of it", async () => {
        for (const [key, foreigners] of [["adminA", ["empB", "mgrB"]], ["mgrSales", ["empB", "mgrB"]], ["mgrHq", ["empB2"]], ["adminB", ["empSales", "mgrSales"]]]) {
          for (const foreigner of foreigners) {
            const res = await service.listTeam(actorOf(key), q({ userId: as(foreigner).id, includeVoided: true }));
            assert.deepEqual([res.data, res.meta.total], [[], 0], `${key} asking the service for ${foreigner}`);
          }
        }
      });

      test("a FORGED actor - the right user id with ANOTHER Organization's id - never produces a mixture: it is confined to the one Organization it claims, and a manager forged across Organizations reads nothing", async () => {
        const expectIds = (key, path, query) => expectedRows(key, path, query).map((s) => s.id);
        // an administrator of A who claims to be of B: the data returned is B's, whole and only (never A's, never a mixture)
        const adminClaimingB = { ...actorOf("adminA"), organizationId: fx.B.organization.id };
        const asB = await service.listTeam(adminClaimingB, q({ includeVoided: true }));
        assert.deepEqual(asB.data.map((s) => s.id), expectIds("adminB", "/", { includeVoided: "true" }));
        assert.ok(asB.data.every((s) => fx.byId.get(s.id).org === "B"));
        const adminClaimingA = { ...actorOf("adminB"), organizationId: fx.A.organization.id };
        assert.ok((await service.listTeam(adminClaimingA, q({ includeVoided: true }))).data.every((s) => fx.byId.get(s.id).org === "A"));
        // a manager whose Organization claim does not match the data of their id and unit: the intersection is empty - both directions, with and without a filter
        // (a claim that changed the unit as well would simply BE another manager of that Organization: the service trusts a complete actor, as the middleware builds it from the database)
        const forgedManagers = [
          { ...actorOf("mgrSales"), organizationId: fx.B.organization.id },
          { ...actorOf("mgrHq"), organizationId: fx.B.organization.id },
          { ...actorOf("mgrB"), organizationId: fx.A.organization.id },
          { ...actorOf("mgrB2"), organizationId: fx.A.organization.id },
        ];
        for (const actor of forgedManagers) {
          for (const extra of [{}, { includeVoided: true }, { userId: as("empSales").id }, { userId: as("empB").id }]) {
            const res = await service.listTeam(actor, q(extra));
            assert.deepEqual([res.data, res.meta.total], [[], 0], `${JSON.stringify(actor)} ${JSON.stringify(extra)}`);
          }
        }
        // an employee's own list is theirs whatever their actor claims: only their own sessions, never the claimed Organization's
        const forgedEmployee = { ...actorOf("empSales"), organizationId: fx.B.organization.id, orgUnitId: fx.units.bTeam.id };
        const mine = await service.listMine(forgedEmployee, q({ includeVoided: true }));
        assert.deepEqual(mine.data.map((s) => s.id), expectIds("empSales", "/me", { includeVoided: "true" }));
        assert.ok(mine.data.every((s) => s.userId === as("empSales").id));
      });

      test("the service call and the page's total are one decision for everybody: the same totals for the same viewer whichever way the list is reached", async () => {
        for (const key of ["adminA", "mgrSales", "mgrHq", "adminB"]) {
          for (const extra of [{}, { from: "2026-10-31", to: "2026-11-01" }, { includeVoided: true }]) {
            const res = await service.listTeam(actorOf(key), q(extra));
            const want = expectedRows(key, "/", { ...extra, includeVoided: extra.includeVoided ? "true" : undefined });
            assert.equal(res.meta.total, want.length, `${key} ${JSON.stringify(extra)}`);
            assert.deepEqual(res.data.map((s) => s.id), want.map((s) => s.id));
          }
        }
      });
    });

    // -----------------------------------------------------------------------------------------------------------------------------
    describe("4. TENANT ISOLATION (8), level 3: the DATABASE QUERY", () => {
      let service;
      before(() => {
        service = require("../../src/modules/attendance/attendance.service.js");
      });
      const actorOf = (key) => {
        const user = fx.people[key].user;
        return { id: user.id, role: fx.people[key].role, organizationId: user.organizationId, orgUnitId: user.orgUnitId, isActive: true };
      };
      // every query the attendance model of the application's own Prisma client gets is recorded (and passed on unchanged)
      function spy() {
        const model = h.ctx.appPrisma.attendance;
        const calls = [];
        const real = { findMany: model.findMany, count: model.count };
        model.findMany = (args) => {
          calls.push({ op: "findMany", args });
          return real.findMany.call(model, args);
        };
        model.count = (args) => {
          calls.push({ op: "count", args });
          return real.count.call(model, args);
        };
        return {
          calls,
          restore() {
            model.findMany = real.findMany;
            model.count = real.count;
          },
        };
      }
      async function recorded(run) {
        const probe = spy();
        try {
          const result = await run();
          return { result, calls: probe.calls };
        } finally {
          probe.restore();
        }
      }
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

      test("every query behind a TEAM list is confined to the caller's Organization - whatever userId, range or flag the request names - and the page and the total are counted over ONE condition", async () => {
        const hostile = (otherUser) => [{}, { userId: otherUser }, { userId: otherUser, includeVoided: true }, { from: "2026-10-01", to: "2026-12-31", userId: otherUser }, { includeVoided: true }];
        for (const [key, otherUser] of [["adminA", "empB"], ["mgrSales", "empB"], ["mgrHq", "mgrB"], ["adminB", "empSales"], ["mgrB", "empOps"]]) {
          const organizationId = as(key).organizationId;
          for (const extra of hostile(as(otherUser).id)) {
            const { result, calls } = await recorded(() => service.listTeam(actorOf(key), { page: 1, limit: 100, ...extra }));
            const find = calls.filter((c) => c.op === "findMany");
            const count = calls.filter((c) => c.op === "count");
            assert.equal(find.length, 1, `${key}: one page query`);
            assert.equal(count.length, 1, `${key}: one count query`);
            assert.ok(same(find[0].args.where, count[0].args.where), `${key} ${JSON.stringify(extra)}: the page and its total share one condition`);
            assert.ok(find[0].args.where.AND.some((condition) => same(condition, { organizationId })), `${key} ${JSON.stringify(extra)}: the condition carries the caller's Organization: ${JSON.stringify(find[0].args.where)}`);
            assert.ok(result.data.every((s) => fx.byId.get(s.id).org === fx.people[key].org), `${key}: and every row it returns belongs to it`);
            if (extra.userId) assert.equal(result.meta.total, 0, `${key}: a user of the other Organization narrows to nothing`);
          }
        }
      });

      test("a MANAGER's own list is selected by their id and by the units of their subtree only, an EMPLOYEE's by their id alone - and the same condition counts and pages", async () => {
        for (const key of ["empSales", "mgrSales", "empB"]) {
          const { calls } = await recorded(() => service.listMine(actorOf(key), { page: 1, limit: 100, includeVoided: true }));
          const [find] = calls.filter((c) => c.op === "findMany");
          const [count] = calls.filter((c) => c.op === "count");
          assert.equal(find.args.where.userId, as(key).id, key);
          assert.ok(!("OR" in find.args.where) && !("organizationId" in find.args.where), `${key}: nothing that could widen the selection`);
          assert.ok(same(find.args.where, count.args.where), key);
        }
        const { calls } = await recorded(() => service.listTeam(actorOf("mgrSales"), { page: 1, limit: 100 }));
        const where = calls.find((c) => c.op === "findMany").args.where;
        const manager = where.AND.find((condition) => condition.OR);
        assert.ok(manager, "a manager's reach is an explicit OR");
        assert.equal(manager.OR.length, 2);
        assert.ok(same(manager.OR[0], { userId: as("mgrSales").id }), "their own");
        const subtree = manager.OR[1].orgUnitId.in;
        assert.deepEqual([...subtree].sort(), [fx.units.sales.id, fx.units.team.id].sort(), "the units of the CURRENT subtree and no other");
        assert.deepEqual(manager.OR[1].user, { role: { in: ["EMPLOYEE"] } }, "and only the employees recorded there");
      });

      test("the same condition asked of the DATABASE with no tenant filter returns the other Organization's rows - so the confinement above is what keeps them out, not an accident of the data", async () => {
        const unfiltered = await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1`, as("empB").id);
        assert.ok(unfiltered[0].n >= 7);
        const asA = await service.listTeam(actorOf("adminA"), { page: 1, limit: 100, userId: as("empB").id, includeVoided: true });
        assert.equal(asA.meta.total, 0);
        const asB = await service.listTeam(actorOf("adminB"), { page: 1, limit: 100, userId: as("empB").id, includeVoided: true });
        assert.equal(asB.meta.total, unfiltered[0].n, "the same question, asked by the Organization it belongs to, finds all of it");
      });
    });
  });

  // =================================================================================================================================
  describe("scenarios that WRITE (each on a small world of its own)", () => {
    let w;
    let o;
    beforeEach(async () => {
      await h.reset();
      w = await seedWorld();
      o = await seedOtherOrganization();
    });
    afterEach(() => h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC', "accidentalCheckoutSeconds" = 10`));

    const post = (user, what, body) => h.req(user, "post", `/api/attendance/${what}`, body);
    const accidental = async (user) => {
      const inn = await post(user, "check-in");
      assert.equal(inn.status, 201, bodyOf(inn));
      const out = await post(user, "check-out");
      assert.equal(out.status, 200, bodyOf(out));
      assert.equal(out.body.voided, true, bodyOf(out));
      return { inn, out };
    };
    const stored = (user) => h.rows(user.id);
    const mine = (user, query = { limit: 100, includeVoided: "true" }) => h.req(user, "get", listRoute("/me", query));
    const team = (user, query = { limit: 100, includeVoided: "true" }) => h.req(user, "get", listRoute("/", query));
    const transfer = (employee, unit) => h.req(w.admin, "post", `/api/users/${employee.id}/transfer`, { orgUnitId: unit.id });
    const traces = (res, voided, label) => {
      const text = bodyOf(res);
      for (const [name, value] of Object.entries(voided)) assert.ok(!text.includes(String(value)), `${label}: the answer names the voided session's ${name}`);
    };

    describe("what a refusal says about a voided session", () => {
      test("an EMPLOYEE: after a void the retry is 201; a check-in while it is open is 409 ALREADY_CHECKED_IN naming ONLY the open session; after it is closed, 409 ALREADY_RECORDED_FOR_DATE naming only the day - neither ever names the voided one", async () => {
        const { inn, out } = await accidental(w.employee);
        const voided = { id: inn.body.id, checkInAt: inn.body.checkInAt, checkOutAt: out.body.checkOutAt, voidedAt: out.body.voidedAt };
        const retry = await post(w.employee, "check-in");
        assert.equal(retry.status, 201, bodyOf(retry));
        assert.notEqual(retry.body.id, voided.id);

        const open = await post(w.employee, "check-in");
        assert.deepEqual([open.status, open.body.error.code], [409, "ALREADY_CHECKED_IN"]);
        assert.deepEqual(open.body.error.details, { checkInAt: retry.body.checkInAt }, "the open session's check-in, and nothing else");
        traces(open, voided, "ALREADY_CHECKED_IN");

        const closed = await post(w.employee, "check-out");
        assert.equal(closed.status, 200, bodyOf(closed));
        assert.equal(closed.body.voided, false, "the second short session of the day is an ordinary closed one");
        assert.equal(closed.body.id, retry.body.id);

        const again = await post(w.employee, "check-in");
        assert.deepEqual([again.status, again.body.error.code], [409, "ALREADY_RECORDED_FOR_DATE"]);
        assert.deepEqual(again.body.error.details, { workDate: retry.body.workDate.slice(0, 10) }, "the day, and nothing else");
        traces(again, voided, "ALREADY_RECORDED_FOR_DATE");

        const idle = await post(w.employee, "check-out");
        assert.deepEqual([idle.status, idle.body.error.code], [409, "NOT_CHECKED_IN"]);
        traces(idle, voided, "NOT_CHECKED_IN");

        // and the lists: the employee's default shows the retry only; asking shows the retry then the voided one
        assert.deepEqual(idsOf(await mine(w.employee, { limit: 100 })), [retry.body.id]);
        assert.deepEqual(idsOf(await mine(w.employee)), [retry.body.id, voided.id]);
      });

      test("a MANAGER: the void answers { voided: true } and the retry, the 409 bodies and every list stay silent about it - while the ADMIN has both sessions", async () => {
        const inn = await post(w.manager, "check-in");
        assert.equal(inn.status, 201);
        const out = await post(w.manager, "check-out");
        assert.deepEqual([out.status, out.body], [200, { voided: true }]);
        const [stored1] = await stored(w.manager);
        assert.notEqual(stored1.voidedAt, null);
        const voided = { id: stored1.id, checkInAt: stored1.checkInAt.toISOString(), checkOutAt: stored1.checkOutAt.toISOString(), voidedAt: stored1.voidedAt.toISOString() };

        const retry = await post(w.manager, "check-in");
        assert.equal(retry.status, 201, bodyOf(retry));
        const open = await post(w.manager, "check-in");
        assert.deepEqual([open.status, open.body.error.code], [409, "ALREADY_CHECKED_IN"]);
        assert.deepEqual(open.body.error.details, { checkInAt: retry.body.checkInAt });
        traces(open, voided, "manager ALREADY_CHECKED_IN");
        const closed = await post(w.manager, "check-out");
        assert.equal(closed.body.voided, false);
        const again = await post(w.manager, "check-in");
        assert.deepEqual([again.status, again.body.error.code, again.body.error.details], [409, "ALREADY_RECORDED_FOR_DATE", { workDate: retry.body.workDate.slice(0, 10) }]);
        traces(again, voided, "manager ALREADY_RECORDED_FOR_DATE");

        for (const res of [await mine(w.manager), await team(w.manager), await mine(w.manager, { limit: 1, includeVoided: "true" })]) {
          assert.deepEqual(idsOf(res).includes(voided.id), false);
          traces(res, voided, "a manager's list");
          assert.ok(idsOf(res).includes(retry.body.id));
        }
        assert.deepEqual(idsOf(await team(w.admin)), [retry.body.id, voided.id], "the ADMIN has both, newest first");
        assert.deepEqual(idsOf(await team(w.admin, { limit: 100 })), [retry.body.id]);
      });
    });

    describe("a transfer moves access only FORWARD - and never hands a voided session to anybody", () => {
      test("an employee's VOIDED session stays invisible to the old manager and to the new one after a transfer; the employee and the ADMIN keep it, recorded in the unit it was recorded in", async () => {
        const { inn } = await accidental(w.employee);
        assert.deepEqual(idsOf(await team(w.manager)), [], "before: the manager of the unit sees nothing of it");
        assert.equal((await transfer(w.employee, w.units.ops)).status, 200);
        for (const manager of [w.manager, w.outsiderManager]) assert.deepEqual(idsOf(await team(manager)), [], "after: neither manager sees it");
        const own = await mine(w.employee);
        assert.deepEqual(idsOf(own), [inn.body.id]);
        assert.equal(own.body.data[0].orgUnitId, w.units.sales.id, "recorded where it happened");
        const admin = await team(w.admin);
        assert.deepEqual(idsOf(admin), [inn.body.id]);
        assert.equal(admin.body.data[0].orgUnitId, w.units.sales.id);
      });

      test("a session that is OPEN while its employee is transferred stays recorded in the old unit - the old manager sees it open, then closed; the new manager never - and the next check-in is recorded in the new unit", async () => {
        const opened = await post(w.employee, "check-in");
        assert.equal(opened.status, 201);
        assert.equal((await transfer(w.employee, w.units.ops)).status, 200);
        const stillOpen = (await team(w.manager, { limit: 100 })).body.data.find((s) => s.id === opened.body.id);
        assert.ok(stillOpen && stillOpen.checkOutAt === null && stillOpen.orgUnitId === w.units.sales.id, "the old manager sees it OPEN, in their unit");
        assert.deepEqual(idsOf(await team(w.outsiderManager, { limit: 100 })), [], "the new manager sees nothing of it");
        await ageOpenSession(w.employee);
        const closed = await post(w.employee, "check-out");
        assert.equal(closed.body.voided, false);
        const afterwards = (await team(w.manager, { limit: 100 })).body.data.find((s) => s.id === opened.body.id);
        assert.ok(afterwards.checkOutAt !== null && afterwards.orgUnitId === w.units.sales.id, "closed after the transfer: still the old unit's");
        assert.deepEqual(idsOf(await team(w.outsiderManager, { limit: 100 })), []);
        assert.ok(idsOf(await mine(w.employee, { limit: 100 })).includes(opened.body.id));
      });

      test("there and back again: the unit a session was recorded in decides - the first and the third (Sales) stay with Sales' manager, the second (Ops) with Ops' manager - and the ADMIN's total never moves", async () => {
        const first = await h.seedSession(w.employee, { checkedInHoursAgo: 24 * 4, workedHours: 4 });
        const adminTotal = async () => (await team(w.admin, { limit: 1 })).body.meta.total;
        const before = await adminTotal();
        assert.equal((await transfer(w.employee, w.units.ops)).status, 200);
        const second = await h.seedSession(w.employee, { checkedInHoursAgo: 24 * 3, workedHours: 4 });
        assert.equal((await transfer(w.employee, w.units.sales)).status, 200);
        const third = await h.seedSession(w.employee, { checkedInHoursAgo: 24 * 2, workedHours: 4 });
        assert.equal(await adminTotal(), before + 2, "two more sessions, and the transfers themselves changed no count");
        assert.deepEqual(idsOf(await team(w.manager, { limit: 100 })).sort(), [first.id, third.id].sort(), "Sales' manager: what was recorded in Sales");
        assert.deepEqual(idsOf(await team(w.outsiderManager, { limit: 100 })), [second.id], "Ops' manager: what was recorded in Ops");
        assert.deepEqual(idsOf(await mine(w.employee, { limit: 100 })).sort(), [first.id, second.id, third.id].sort());
      });
    });

    describe("the services never take a session from, or give one to, the Organization a FORGED actor claims", () => {
      let service;
      before(() => {
        service = require("../../src/modules/attendance/attendance.service.js");
      });
      const actorOf = (user, extra = {}) => ({ id: user.id, role: user.role, organizationId: user.organizationId, orgUnitId: user.orgUnitId, isActive: true, ...extra });
      const claimingOther = (user) => actorOf(user, { organizationId: o.organization.id, orgUnitId: o.units.team.id });

      test("checkIn and checkOut by an actor that claims the other Organization act on the account the DATABASE knows: the session is recorded in the real Organization and unit - and nothing appears in the claimed one", async () => {
        const forged = claimingOther(w.employee);
        const session = await service.checkIn(forged);
        const [row] = await stored(w.employee);
        assert.equal(row.id, session.id);
        assert.equal(row.organizationId, w.organization.id, "the Organization is the account's, not the actor's claim");
        assert.equal(row.orgUnitId, w.units.sales.id, "and so is the unit");
        const audit = await h.ctx.prisma.auditLog.findMany({ where: { entity: "Attendance", entityId: row.id } });
        assert.ok(audit.length === 1 && audit[0].organizationId === w.organization.id, "and the audit row");
        await ageOpenSession(w.employee);
        const closed = await service.checkOut(forged);
        assert.equal(closed.id, session.id);
        assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "organizationId" = $1`, o.organization.id))[0].n, 0, "the claimed Organization has no session at all");
        assert.deepEqual(idsOf(await team(o.admin, { limit: 100 })), []);
      });

      test("correctAttendance by an administrator who claims the OTHER Organization cannot touch their own Organization's session (404, unchanged); the other Organization's real ADMIN cannot either", async () => {
        const session = await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 4 });
        const before = await h.snapshot({ ignoreDenials: true });
        const change = { checkOutAt: new Date(Date.now() - 20 * 3_600_000), reason: "forged correction" };
        for (const actor of [actorOf(w.admin, { organizationId: o.organization.id }), actorOf(o.admin)]) {
          await assert.rejects(service.correctAttendance(actor, session.id, change), (err) => err.status === 404 && err.code === "NOT_FOUND");
        }
        assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing changed");
        assert.equal((await h.req(o.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: change.checkOutAt.toISOString(), reason: "from the route" })).status, 404);
      });
    });
  });

  // =================================================================================================================================
  describe("5. WORK DATE AND TIME (7)", () => {
    let w;
    let o;
    beforeEach(async () => {
      await h.reset();
      w = await seedWorld();
      o = await seedOtherOrganization();
    });
    afterEach(() => h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC'`));

    const setZone = (zone) => h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = $1`, zone);
    const stored = (user) => h.rows(user.id);
    const employee = (unit = w.units.sales) => h.createUser("EMPLOYEE", unit.id);
    const mine = (user, query = {}) => h.req(user, "get", listRoute("/me", { limit: 100, ...query }));
    const team = (user, query = {}) => h.req(user, "get", listRoute("/", { limit: 100, ...query }));
    const days = (res) => res.body.data.map((s) => s.workDate.slice(0, 10));

    test("a session that begins before midnight and ends after it keeps the day it BEGAN: it is listed under that day (from/to, /me and the team lists) and never under the day it ended", async () => {
      const crossing = await h.seedSession(w.employee, { checkedInHoursAgo: 0, workedHours: 4, now: instant("2026-11-10", 22) }); // 22:00 -> 02:00 next day
      const next = await h.seedSession(w.employee, { checkedInHoursAgo: 0, workedHours: 8, now: instant("2026-11-11", 9) });
      assert.equal(crossing.checkOutAt.toISOString(), "2026-11-11T02:00:00.000Z");
      const expect = (res, rows) => assert.deepEqual(idsOf(res), rows.map((s) => s.id));
      for (const viewer of [w.admin, w.manager]) {
        const read = (query) => team(viewer, { userId: w.employee.id, ...query });
        expect(await read({ from: "2026-11-10", to: "2026-11-10" }), [crossing]);
        expect(await read({ from: "2026-11-11", to: "2026-11-11" }), [next]);
        expect(await read({ from: "2026-11-10", to: "2026-11-11" }), [next, crossing]);
        expect(await read({ from: "2026-11-12" }), []);
        expect(await read({ to: "2026-11-09" }), []);
        expect(await read({ from: "2026-11-11" }), [next]);
        expect(await read({ to: "2026-11-10" }), [crossing]);
      }
      const own = await mine(w.employee, { from: "2026-11-10", to: "2026-11-10" });
      assert.deepEqual(idsOf(own), [crossing.id]);
      assert.deepEqual([own.body.data[0].workDate.slice(0, 10), own.body.data[0].checkOutAt.slice(0, 10)], ["2026-11-10", "2026-11-11"], "its work date is the check-in's, its check-out is on the next calendar day");
      assertWellFormed((await mine(w.employee)).body.data, { label: "crossing midnight" });
    });

    test("the day is the date of the check-in in the BUSINESS ZONE - at the exact boundary, one millisecond either side - in zones ahead of, behind, and with daylight saving", async () => {
      const CASES = [
        // [zone, the instant of the check-in, the work date it must be filed under]
        ["Asia/Riyadh", "2026-11-10T20:59:59.999Z", "2026-11-10"], // 23:59:59.999 local
        ["Asia/Riyadh", "2026-11-10T21:00:00.000Z", "2026-11-11"], // 00:00:00.000 local
        ["Asia/Riyadh", "2026-11-10T21:30:00.000Z", "2026-11-11"], // 00:30 local: the UTC date is still the 10th
        ["Pacific/Auckland", "2026-11-10T10:59:59.999Z", "2026-11-10"], // NZDT, UTC+13
        ["Pacific/Auckland", "2026-11-10T11:00:00.000Z", "2026-11-11"],
        ["America/Los_Angeles", "2026-11-10T07:59:59.999Z", "2026-11-09"], // PST, UTC-8 (daylight saving ended on 1 November)
        ["America/Los_Angeles", "2026-11-10T08:00:00.000Z", "2026-11-10"],
        ["Europe/London", "2026-10-24T22:59:59.999Z", "2026-10-24"], // BST (UTC+1) until 01:00 UTC on the 25th: 23:59:59.999 local
        ["Europe/London", "2026-10-24T23:00:00.000Z", "2026-10-25"], // 00:00 BST
        ["Europe/London", "2026-10-25T00:59:59.999Z", "2026-10-25"], // still BST
        ["Europe/London", "2026-10-25T23:30:00.000Z", "2026-10-25"], // GMT: 23:30 on the same local day, 24 hours later than an instant above
      ];
      for (const zone of [...new Set(CASES.map(([z]) => z))]) {
        await setZone(zone);
        for (const [caseZone, at, expectedDay] of CASES.filter(([z]) => z === zone)) {
          const person = await employee();
          const session = await h.seedSession(person, { checkedInHoursAgo: 0, workedHours: 1, now: Date.parse(at), zone });
          const label = `${caseZone} ${at}`;
          const row = (await mine(person)).body.data[0];
          assert.equal(row.id, session.id, label);
          assert.equal(row.workDate.slice(0, 10), expectedDay, `${label}: the work date`);
          assert.equal(row.timeZoneSnapshot, caseZone, label);
          assert.equal(row.checkInAt, at, label);
          assert.equal(dateIn(at, caseZone), expectedDay, `${label}: the JavaScript runtime agrees`);
          const day = (offset) => new Date(Date.parse(`${expectedDay}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
          assert.deepEqual(idsOf(await team(w.admin, { userId: person.id, from: expectedDay, to: expectedDay })), [session.id], `${label}: listed under its day`);
          assert.deepEqual(idsOf(await team(w.manager, { userId: person.id, from: expectedDay, to: expectedDay })), [session.id], `${label}: for the manager too`);
          assert.deepEqual(idsOf(await team(w.admin, { userId: person.id, from: day(1) })), [], `${label}: not under the next day`);
          assert.deepEqual(idsOf(await team(w.admin, { userId: person.id, to: day(-1) })), [], `${label}: not under the day before`);
        }
      }
    });

    test("with the REAL clock: a check-in in a zone far ahead or far behind UTC is filed under the date of that instant IN THAT ZONE (and at least one of the two is not the UTC date)", async () => {
      const filed = [];
      for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
        await setZone(zone);
        const person = await employee();
        const res = await h.req(person, "post", "/api/attendance/check-in");
        assert.equal(res.status, 201, bodyOf(res));
        assert.equal(res.body.timeZoneSnapshot, zone);
        const expectedDay = dateIn(res.body.checkInAt, zone);
        assert.equal(res.body.workDate.slice(0, 10), expectedDay, zone);
        const [row] = await h.sql(`SELECT "workDate"::text AS "workDate", "timeZoneSnapshot", hr_work_date("checkInAt", $2)::text AS "expected" FROM "Attendance" WHERE "userId" = $1`, person.id, zone);
        assert.deepEqual([row.workDate, row.timeZoneSnapshot, row.expected], [expectedDay, zone, expectedDay]);
        assert.deepEqual(idsOf(await mine(person, { from: expectedDay, to: expectedDay })), [res.body.id], "listed under it");
        filed.push({ zone, day: expectedDay, utcDay: res.body.checkInAt.slice(0, 10) });
      }
      assert.ok(filed.some((f) => f.day !== f.utcDay), `one of the two zones is on another date than UTC: ${JSON.stringify(filed)}`);
    });

    test("changing the business zone LATER re-dates nothing: an old session keeps its workDate and timeZoneSnapshot, from/to filter by the STORED day, new sessions carry the new zone, and the database refuses to re-date", async () => {
      const early = await employee();
      const old = await h.seedSession(early, { checkedInHoursAgo: 0, workedHours: 2, now: instant("2026-11-10", 22, 30) }); // UTC 10th; Auckland: the 11th
      const today = await employee();
      const already = await h.req(today, "post", "/api/attendance/check-in");
      assert.equal(already.status, 201);
      assert.equal(old.timeZoneSnapshot, "UTC");

      await setZone("Pacific/Auckland");
      const later = await employee();
      const fresh = await h.req(later, "post", "/api/attendance/check-in");
      assert.equal(fresh.status, 201, bodyOf(fresh));
      assert.equal(fresh.body.timeZoneSnapshot, "Pacific/Auckland", "the new session carries the new zone");
      assert.equal(fresh.body.workDate.slice(0, 10), dateIn(fresh.body.checkInAt, "Pacific/Auckland"));

      for (const viewer of [w.admin, w.manager]) {
        const rows = await team(viewer, { userId: early.id });
        assert.deepEqual([rows.body.data[0].workDate.slice(0, 10), rows.body.data[0].timeZoneSnapshot], ["2026-11-10", "UTC"], "the old session is where it was, in the zone it was recorded in");
        assert.deepEqual(idsOf(await team(viewer, { userId: early.id, from: "2026-11-10", to: "2026-11-10" })), [old.id]);
        assert.deepEqual(idsOf(await team(viewer, { userId: early.id, from: "2026-11-11", to: "2026-11-11" })), [], "the 11th is where Auckland would put it today - the STORED day is the one that counts");
      }
      const same = await team(w.admin, { userId: today.id });
      assert.equal(same.body.data[0].timeZoneSnapshot, "UTC", "a session recorded before the change keeps its zone");
      const all = await team(w.admin);
      assert.deepEqual([...new Set(all.body.data.map((s) => s.timeZoneSnapshot))].sort(), ["Pacific/Auckland", "UTC"], "both zones coexist, each row in its own");
      assertWellFormed(all.body.data, { team: true, label: "after the zone changed" });
      const error = await h.failure(h.exec(`UPDATE "Attendance" SET "workDate" = '2026-11-11', "timeZoneSnapshot" = 'Pacific/Auckland' WHERE "id" = $1`, old.id));
      assert.equal(error?.code, "23514", "even the owner cannot re-date a session");
      await setZone("UTC");
      assert.deepEqual((await mine(early)).body.data[0].workDate.slice(0, 10), "2026-11-10", "and changing it back changes nothing either");
    });

    test("the CLIENT chooses neither the time nor the day nor the person: a body or query that names checkInAt, workDate, userId, a zone, a unit, an Organization or a void is ignored, and nothing is stored from it", async () => {
      const forged = {
        checkInAt: "2020-01-01T00:00:00.000Z",
        checkOutAt: "2020-01-01T01:00:00.000Z",
        workDate: "2020-01-01",
        userId: w.outsider.id,
        organizationId: o.organization.id,
        orgUnitId: o.units.team.id,
        timeZoneSnapshot: "Pacific/Kiritimati",
        autoClosed: true,
        voidedAt: "2020-01-01T00:00:00.000Z",
        voidReason: ACCIDENTAL,
        correctedAt: "2020-01-01T00:00:00.000Z",
        voided: true,
      };
      const query = `?workDate=2020-01-01&userId=${w.outsider.id}&checkInAt=2020-01-01T00:00:00Z`;
      const bystander = await h.seedSession(w.peer, { checkedInHoursAgo: 5 }); // an OPEN session of somebody else: a forged check-out must not close it
      const started = Date.now();
      const res = await h.req(w.employee, "post", `/api/attendance/check-in${query}`, forged);
      const finished = Date.now();
      assert.equal(res.status, 201, bodyOf(res));
      const [row, ...rest] = await stored(w.employee);
      assert.equal(rest.length, 0);
      assert.equal(row.id, res.body.id);
      assert.ok(row.checkInAt.getTime() >= started - 5000 && row.checkInAt.getTime() <= finished + 5000, `the time is the database's now(), not the client's: ${row.checkInAt.toISOString()}`);
      assert.equal(row.workDate.toISOString().slice(0, 10), dateIn(row.checkInAt, "UTC"), "the day is the check-in's");
      assert.deepEqual([row.userId, row.organizationId, row.orgUnitId, row.timeZoneSnapshot], [w.employee.id, w.organization.id, w.units.sales.id, "UTC"]);
      assert.deepEqual([row.checkOutAt, row.autoClosed, row.voidedAt, row.voidReason, row.correctedAt], [null, false, null, null, null]);
      assert.equal((await stored(w.outsider)).length, 0, "nothing was recorded for the person the body named");
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "checkInAt" < '2026-01-01'`))[0].n, 0, "and nothing was dated 2020");

      await ageOpenSession(w.employee);
      const out = await h.req(w.employee, "post", `/api/attendance/check-out${query}`, forged);
      assert.equal(out.status, 200, bodyOf(out));
      assert.equal(out.body.voided, false, "the body's voided/voidedAt are not a way to void");
      const [closed] = await stored(w.employee);
      assert.ok(closed.checkOutAt.getTime() >= closed.checkInAt.getTime() && closed.checkOutAt.getTime() <= Date.now() + 5000, "closed at the database's now");
      assert.deepEqual([closed.autoClosed, closed.voidedAt, closed.correctedAt], [false, null, null]);
      const [stillOpen] = await stored(w.peer);
      assert.deepEqual([stillOpen.id, stillOpen.checkOutAt], [bystander.id, null], "the session of the person the body named is untouched");
    });

    test("from and to are inclusive on the stored work date, across a MONTH boundary, a YEAR boundary and the 29th of February of a leap year", async () => {
      const when = ["2024-02-28", "2024-02-29", "2024-03-01", "2025-12-31", "2026-01-01", "2026-10-31", "2026-11-01"];
      const sessions = {};
      for (const day of when) sessions[day] = await h.seedSession(w.employee, { checkedInHoursAgo: 0, workedHours: 8, now: instant(day, 9) });
      const RANGES = [
        [{ from: "2026-10-31", to: "2026-11-01" }, ["2026-11-01", "2026-10-31"]],
        [{ from: "2026-11-01", to: "2026-11-30" }, ["2026-11-01"]],
        [{ from: "2026-10-01", to: "2026-10-31" }, ["2026-10-31"]],
        [{ from: "2025-12-31", to: "2026-01-01" }, ["2026-01-01", "2025-12-31"]],
        [{ from: "2025-12-01", to: "2025-12-31" }, ["2025-12-31"]],
        [{ from: "2026-01-01", to: "2026-01-31" }, ["2026-01-01"]],
        [{ from: "2024-02-29", to: "2024-02-29" }, ["2024-02-29"]],
        [{ from: "2024-02-01", to: "2024-02-29" }, ["2024-02-29", "2024-02-28"]],
        [{ from: "2024-03-01", to: "2024-03-31" }, ["2024-03-01"]],
        [{ from: "2024-02-29", to: "2024-03-01" }, ["2024-03-01", "2024-02-29"]],
        [{ from: "2024-02-29" , to: "2025-12-31" }, ["2025-12-31", "2024-03-01", "2024-02-29"]],
        [{ to: "2024-02-28" }, ["2024-02-28"]],
        [{ from: "2026-11-02" }, []],
        [{}, [...when].reverse()],
      ];
      for (const [range, expectedDays] of RANGES) {
        const want = expectedDays.map((day) => sessions[day].id);
        for (const [label, res] of [
          ["/me", await mine(w.employee, range)],
          ["admin", await team(w.admin, range)],
          ["manager", await team(w.manager, range)],
        ]) {
          assert.deepEqual(idsOf(res), want, `${label} ${JSON.stringify(range)}`);
          assert.equal(res.body.meta.total, want.length, `${label} ${JSON.stringify(range)}: the total`);
        }
      }
    });

    test("an invalid date is a 400 VALIDATION_ERROR on both endpoints - a day that does not exist, a month that does not, a non-leap 29th of February, a wrong shape, a timestamp, a list, and from after to", async () => {
      const BAD = [
        "2026-02-31", "2026-02-30", "2026-04-31", "2026-13-01", "2026-00-10", "2026-01-00", "2026-01-32", "2027-02-29", "abc", "tomorrow", "2026-1-5", "20261105",
        "2026/11/05", "05-11-2026", "2026-11-05T00:00:00Z", "2026-11-05 ", "-2026-11-05", "２０２６-11-05",
      ];
      for (const [viewer, path] of [[w.admin, "/"], [w.manager, "/"], [w.employee, "/me"], [w.manager, "/me"]]) {
        for (const param of ["from", "to"]) {
          for (const value of BAD) {
            const res = await h.req(viewer, "get", listRoute(path, { [param]: value }));
            assert.equal(res.status, 400, `${path} ${param}=${JSON.stringify(value)}: ${bodyOf(res)}`);
            assert.equal(res.body.error.code, "VALIDATION_ERROR");
            assert.equal(res.body.data, undefined);
          }
          const repeated = await h.req(viewer, "get", `${listRoute(path)}?${param}=2026-11-01&${param}=2026-11-02`);
          assert.equal(repeated.status, 400, `${path} ${param} given twice`);
        }
        const inverted = await h.req(viewer, "get", listRoute(path, { from: "2026-11-02", to: "2026-11-01" }));
        assert.equal(inverted.status, 400, `${path}: from after to`);
        assert.equal(inverted.body.error.code, "VALIDATION_ERROR");
        assert.deepEqual(inverted.body.error.details.map((d) => d.field), ["from"]);
        // the same day on both ends is a valid range; so is each valid extreme
        for (const [from, to] of [["2026-11-02", "2026-11-02"], ["2028-02-29", "2028-02-29"], ["0001-01-01", "9999-12-31"], ["2026-12-31", "2027-01-01"]]) {
          assert.equal((await h.req(viewer, "get", listRoute(path, { from, to }))).status, 200, `${path} ${from}..${to}`);
        }
      }
    });

    test("every closed session in every list ends at or after it began, and every row's work date is the date of its own check-in in its own zone - checked over lists in four zones at once", async () => {
      const zones = ["UTC", "Asia/Riyadh", "America/Los_Angeles", "Pacific/Auckland"];
      for (const [zoneIndex, zone] of zones.entries()) {
        await setZone(zone);
        for (let index = 0; index < 3; index += 1) {
          const person = await employee();
          // an instant of its own for every session (the ordering of equal instants is the next test's subject)
          await h.seedSession(person, { checkedInHoursAgo: 0, workedHours: index, now: instant("2026-11-10", 8 + index * 7, 10 + zoneIndex, 59, 999), zone });
        }
      }
      const everything = await walk(w.admin, "/", {}, 5);
      assert.equal(everything.total, zones.length * 3);
      assertWellFormed(everything.rows, { team: true, label: "four zones" });
      assert.deepEqual([...new Set(everything.rows.map((s) => s.timeZoneSnapshot))].sort(), [...zones].sort());
      const zero = everything.rows.filter((s) => s.checkOutAt === s.checkInAt);
      assert.ok(zero.length >= zones.length, "a session of zero length is a valid closed session, not a broken one");
    });
  });

  // =================================================================================================================================
  describe("ORDER is total: sessions that share a check-in instant are still paged without a gap or a duplicate", () => {
    let w;
    beforeEach(async () => {
      await h.reset();
      w = await seedWorld();
    });

    test("thirteen employees check in at the SAME instant: every page size walks the same thirteen sessions, once each (the order must not depend on the page being asked for)", async () => {
      const instantOfAll = instant("2026-11-05", 8);
      const created = [];
      for (let index = 0; index < 13; index += 1) {
        const person = await h.createUser("EMPLOYEE", w.units.sales.id);
        created.push((await h.seedSession(person, { checkedInHoursAgo: 0, workedHours: 8, now: instantOfAll })).id);
      }
      const faults = [];
      for (const viewer of [w.admin, w.manager]) {
        for (const size of [2, 3, 4, 5, 6, 7, 12, 13, 100]) {
          for (let round = 0; round < 2; round += 1) {
            const got = await walk(viewer, "/", {}, size, { strict: false });
            assert.equal(got.total, 13);
            const ids = got.rows.map((s) => s.id);
            const twice = ids.filter((id, index) => ids.indexOf(id) !== index);
            const missing = created.filter((id) => !ids.includes(id));
            if (twice.length || missing.length) faults.push(`${viewer.role}, pages of ${size} (round ${round}): ${twice.length} session(s) listed twice, ${missing.length} never listed`);
          }
        }
      }
      assert.deepEqual(faults, [], "the pages of a list whose rows share the sort key must still partition it: ORDER BY needs a tie-breaker (the id)");
    });
  });
});
