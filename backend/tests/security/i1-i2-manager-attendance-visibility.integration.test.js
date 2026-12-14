// I1 and I2 - what a MANAGER can learn about attendance, verified across the WHOLE backend (not only src/modules/attendance).
//
//   I1  a MANAGER sees their own sessions and those of the EMPLOYEES recorded in their (current) unit subtree - never another MANAGER's.
//   I2  a MANAGER never sees a voided (accidentally checked-out) session, their own included - in no list, count, check-out response, error body or indirect path.
//       EMPLOYEE behaviour is unchanged (own voided only with includeVoided=true in /me; the check-out response carries the voided details); an ADMIN reads the voided
//       sessions of their own Organization with includeVoided=true.
//
// INSPECTION (grep of the whole src, 2026-12-14): every path that can return, count or hint at attendance / session / voided data, and its verdict
//   modules/attendance  POST /check-in, POST /check-out          own session only; check-out answers presentCheckOut(): a MANAGER's voided check-out is exactly { voided: true }
//                       GET /me, GET /                           ONE where-clause pages and counts (meta.total); voidedAt = null is part of it for every role that may not see voided
//                                                                (a MANAGER even with includeVoided=true: the flag is ignored); the manager scope is OR(own id, snapshot unit in the CURRENT
//                                                                subtree AND the session's user is an EMPLOYEE) AND organizationId = the caller's
//                       PATCH /:id                               ADMIN only; another Organization's session = the 404 of an unknown id; a voided one = 409 for an ADMIN of the Organization
//                       409 / 403 / 404 bodies and `details`     own open check-in time / own work date only (explainRefusal ignores voided sessions)
//                       there is NO endpoint that reads ONE session, and no server-side aggregation (the only totals are meta.total of the same where-clause)
//   modules/users, org-units, manager-assignments, employee-transfers, organizations, auth (/me)
//                       no attendance, session or voided field and no count derived from sessions: asserted by a leak scan of every response AND by an invariance test (the
//                       responses are byte-identical before and after attendance changes)
//   modules/subscriptions  the ONLY readers of "AuditLog": the SUPER_ADMIN's subscription and module HISTORY, filtered by entity (OrganizationSubscription / OrganizationModule), so the
//                       ATTENDANCE_* audit rows (which carry session ids and times) are not reachable through any endpoint: asserted against a count of the table
//   response headers    x-request-id, Retry-After (429/503) and Express' ETag of the body: nothing else (no X-Total-Count)
//   jobs/closeStaleAttendance  not HTTP; prints counts to the operator's console
// Not asserted here because other files already prove them (tests/attendance/attendance-reads, -authorization-matrix, -visibility, accidental-checkout): the basic manager list,
// transfers and reassignment of the existing visibility rules, the 10 s threshold, and the exact manager {voided:true} body in the plain flow.
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");
const { sleep } = require("../support/concurrency");
const { ageOpenSession } = require("../attendance/attendance-support");

const DAY = 24 * 60 * 60 * 1000;
const ACCIDENTAL = "ACCIDENTAL_CHECK_OUT";
const UUID_NOBODY = "00000000-0000-4000-8000-000000000001";
const jitter = (max) => sleep(Math.random() * max);

let serviceModule;
const service = () => (serviceModule ??= require("../../src/modules/attendance/attendance.service.js"));

// ---- fixture ---------------------------------------------------------------------------------------------------------------------
//   Organization A:  A HQ (mgrHq)
//                    |-- Sales (mgrSales, empSales, empSales2, empInactive)
//                    |   `-- Team Alpha (mgrTeam, empTeam)               the SAME subtree as mgrSales
//                    `-- Support (mgrSupport, empSupport)                 ANOTHER branch under the same HQ
//                    Ops (mgrOps, empOps)                                 a root of its own;    adminA has no unit;   superAdmin has no Organization
//   Organization B:  Other HQ > Other Team (mgrB, empB);  adminB
// Voided sessions exist for managers AND employees of BOTH organizations, in the past (written the way the database allows: an open session that is then closed short and
// voided) and today (real accidental check-outs through the API, each followed by the retry). Every user also has ordinary sessions, so a leak shows as a wrong id.
async function seedVoided(user, daysAgo, seconds = 3) {
  const id = crypto.randomUUID();
  const at = new Date(Date.now() - daysAgo * DAY);
  at.setUTCHours(9, 0, 0, 0);
  await h.exec(
    `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot")
     SELECT $1, u."id", u."organizationId", u."orgUnitId", "hr_work_date"($3::timestamp, c."businessTimeZone"), $3::timestamp, c."businessTimeZone"
       FROM "User" u, "SystemConfiguration" c WHERE u."id" = $2 AND c."id" = 1`,
    id,
    user.id,
    at.toISOString().slice(0, 23).replace("T", " "),
  );
  await h.exec(
    `UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + make_interval(secs => $2::double precision), "voidedAt" = "checkInAt" + make_interval(secs => $2::double precision), "voidReason" = '${ACCIDENTAL}' WHERE "id" = $1`,
    id,
    seconds,
  );
  return id;
}

async function build() {
  await h.reset();
  const w = await seedWorld();
  const o = await seedOtherOrganization();
  const team = (await h.req(w.admin, "post", "/api/org-units", { name: "Team Alpha", parentId: w.units.sales.id })).body;
  const support = (await h.req(w.admin, "post", "/api/org-units", { name: "Support", parentId: w.units.hq.id })).body;
  const make = (role, unit, opts) => h.createUser(role, unit.id, opts);
  const people = {
    adminA: w.admin,
    superAdmin: w.superAdmin,
    mgrHq: await make("MANAGER", w.units.hq),
    mgrSales: w.manager,
    empSales: w.employee,
    empSales2: w.peer,
    empInactive: await make("EMPLOYEE", w.units.sales, { isActive: false }),
    mgrTeam: await make("MANAGER", team),
    empTeam: await make("EMPLOYEE", team),
    mgrSupport: await make("MANAGER", support),
    empSupport: await make("EMPLOYEE", support),
    mgrOps: w.outsiderManager,
    empOps: w.outsider,
    adminB: o.admin,
    mgrB: o.manager,
    empB: o.employee,
  };
  const U = { hq: w.units.hq.id, sales: w.units.sales.id, team: team.id, support: support.id, ops: w.units.ops.id, empty: w.units.empty.id, bRoot: o.units.root.id, bTeam: o.units.team.id };
  const SUBTREE = {
    [U.hq]: new Set([U.hq, U.sales, U.team, U.support]),
    [U.sales]: new Set([U.sales, U.team]),
    [U.team]: new Set([U.team]),
    [U.support]: new Set([U.support]),
    [U.ops]: new Set([U.ops]),
    [U.empty]: new Set([U.empty]),
    [U.bRoot]: new Set([U.bRoot, U.bTeam]),
    [U.bTeam]: new Set([U.bTeam]),
  };

  // 1. voided sessions of the past FIRST (an open session that is closed short and voided: it must be the user's first, an open one overlaps every later session)
  for (const [key, days] of [["mgrHq", 8], ["mgrSales", 5], ["empSales", 6], ["mgrTeam", 7], ["empOps", 9], ["mgrB", 7], ["empB", 6]]) await seedVoided(people[key], days);
  // 2. ordinary closed sessions of the past, for everybody who works
  let k = 0;
  for (const key of ["mgrHq", "mgrSales", "empSales", "empSales2", "empInactive", "mgrTeam", "empTeam", "mgrSupport", "empSupport", "mgrOps", "empOps", "mgrB", "empB"]) {
    await h.seedSession(people[key], { checkedInHoursAgo: 24 * (2 + (k++ % 3)), workedHours: 4 });
  }
  // 3. today, through the API: accidental check-outs (voided) followed by the retry, and plain check-ins
  const voidedToday = {};
  const checkIn = async (key) => {
    const res = await h.req(people[key], "post", "/api/attendance/check-in");
    assert.equal(res.status, 201, `${key}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  for (const key of ["mgrSales", "empSales", "mgrTeam", "empB"]) {
    await checkIn(key);
    const out = await h.req(people[key], "post", "/api/attendance/check-out");
    assert.equal(out.status, 200, `${key}: ${JSON.stringify(out.body)}`);
    assert.equal(out.body.voided, true, `${key} was voided`);
    voidedToday[key] = out.body;
    await checkIn(key); // the retry (open)
  }
  for (const key of ["empTeam", "empOps", "mgrOps", "mgrHq", "empSupport", "mgrSupport", "mgrB", "empSales2"]) await checkIn(key);

  const fx = { w, o, people, U, SUBTREE, voidedToday, team, support };
  fx.roleOf = new Map(Object.values(people).map((u) => [u.id, u.role]));
  return fx;
}

// every session of the database, as plain rows (owner role)
async function loadModel() {
  const rows = await h.sql(
    `SELECT a."id", a."userId", a."organizationId", a."orgUnitId", to_char(a."workDate", 'YYYY-MM-DD') AS "workDate", a."checkInAt", a."checkOutAt", a."voidedAt" FROM "Attendance" a`,
  );
  return rows.map((r) => ({ ...r, checkInAt: new Date(r.checkInAt).getTime() }));
}

// THE ORACLE: who may see which session, written from the approved rules and the raw rows - not from the service. `viewer`: { id, role, org, unitId }.
function expectedIds(fx, model, viewer, endpoint, params = {}) {
  let rows = model.filter((r) => r.organizationId === viewer.org);
  if (endpoint === "me") rows = rows.filter((r) => r.userId === viewer.id);
  else if (viewer.role === "MANAGER") {
    const subtree = fx.SUBTREE[viewer.unitId] ?? new Set();
    rows = rows.filter((r) => r.userId === viewer.id || (subtree.has(r.orgUnitId) && fx.roleOf.get(r.userId) === "EMPLOYEE"));
  }
  const mayAskForVoided = (viewer.role === "ADMIN" && endpoint === "team") || (viewer.role === "EMPLOYEE" && endpoint === "me");
  if (!(params.includeVoided === true && mayAskForVoided)) rows = rows.filter((r) => !r.voidedAt);
  if (params.userId) rows = rows.filter((r) => r.userId === params.userId);
  if (params.from) rows = rows.filter((r) => r.workDate >= params.from);
  if (params.to) rows = rows.filter((r) => r.workDate <= params.to);
  rows.sort((a, b) => b.checkInAt - a.checkInAt || (a.id < b.id ? 1 : -1));
  return rows.map((r) => r.id);
}
const viewerOf = (user, unitId = user.orgUnitId) => ({ id: user.id, role: user.role, org: user.organizationId, unitId });
const queryString = (params) => new URLSearchParams(Object.entries({ limit: 100, ...params }).map(([key, value]) => [key, String(value)])).toString();
const route = (endpoint) => (endpoint === "me" ? "/api/attendance/me" : "/api/attendance");

// A response without what differs between two identical requests.
function normalized(res) {
  const strip = (value) => {
    if (Array.isArray(value)) return value.map(strip);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "requestId").map(([key, v]) => [key, strip(v)]));
    return value;
  };
  return { status: res.status, body: strip(res.body) };
}

// ---- the leak scan ---------------------------------------------------------------------------------------------------------------
const FORBIDDEN_KEYS = new Set(["voided", "voidedAt", "voidReason", "checkInAt", "checkOutAt", "workDate", "autoClosed", "correctedAt", "timeZoneSnapshot", "session", "sessions", "sessionId", "attendanceId"]);
function findLeaks(body, attendanceIds) {
  const found = [];
  const walk = (value, path) => {
    if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}[${i}]`));
    else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (FORBIDDEN_KEYS.has(key)) found.push(`${path}.${key}`);
        walk(item, `${path}.${key}`);
      }
    } else if (typeof value === "string") {
      if (attendanceIds.has(value) || /ATTENDANCE_|ACCIDENTAL|\bvoid(ed)?\b/i.test(value)) found.push(`${path} = ${value.slice(0, 60)}`);
    }
  };
  walk(body, "$");
  return found;
}

// every GET route of the backend that is not an attendance route, for the identities of the fixture
function otherRoutes(fx) {
  const { people, U, w, o } = fx;
  const everyUser = Object.values(people).map((u) => u.id);
  const everyUnit = Object.values(U);
  const managers = Object.values(people).filter((u) => u.role === "MANAGER").map((u) => u.id);
  const A = w.organization.id;
  return [
    "/api/auth/me",
    "/api/users?limit=100",
    "/api/users?limit=100&role=MANAGER",
    "/api/users?limit=100&isActive=false",
    "/api/users?limit=100&search=MANAGER",
    `/api/users?limit=100&orgUnitId=${U.sales}`,
    ...everyUser.map((id) => `/api/users/${id}`),
    "/api/org-units/tree",
    ...everyUnit.map((id) => `/api/org-units/${id}`),
    ...everyUnit.map((id) => `/api/org-units/${id}/managers`),
    ...everyUser.map((id) => `/api/users/${id}/transfers`),
    ...managers.map((id) => `/api/managers/${id}/assignments`),
    "/api/subscription",
    "/api/organizations?limit=100",
    `/api/organizations/${A}`,
    `/api/organizations/${A}/subscription`,
    `/api/organizations/${A}/modules`,
    `/api/organizations/${A}/subscription/history`,
    `/api/organizations/${A}/modules/ATTENDANCE/history`,
    `/api/organizations/${o.organization.id}/subscription/history`,
    "/api/subscription-plans",
    "/api/modules",
  ];
}

describe("I1 and I2: what a manager can learn about attendance, across the whole backend", () => {
  before(() => h.start());
  after(h.stop);

  // =================================================================================================================================
  describe("on one shared fixture (read-only)", () => {
    let fx;
    let model;
    const mgrKeys = ["mgrHq", "mgrSales", "mgrTeam", "mgrSupport", "mgrOps", "mgrB"];
    before(async () => {
      fx = await build();
      model = await loadModel();
    });

    test("the fixture itself: voided sessions of managers and employees in both Organizations, other managers' sessions in the same subtree, and a manager's own voided check-out was exactly {voided:true}", () => {
      const voided = model.filter((s) => s.voidedAt);
      const byRole = (role) => voided.filter((s) => fx.roleOf.get(s.userId) === role).length;
      assert.ok(byRole("MANAGER") >= 5 && byRole("EMPLOYEE") >= 5, `voided: ${byRole("MANAGER")} managers' / ${byRole("EMPLOYEE")} employees'`);
      assert.ok(new Set(voided.map((s) => s.organizationId)).size === 2, "voided sessions in both Organizations");
      const inSalesSubtree = model.filter((s) => fx.SUBTREE[fx.U.sales].has(s.orgUnitId) && !s.voidedAt);
      assert.ok(inSalesSubtree.some((s) => s.userId === fx.people.mgrTeam.id), "another manager's (mgrTeam) session is recorded INSIDE mgrSales' subtree");
      for (const key of ["mgrSales", "mgrTeam"]) assert.deepEqual(fx.voidedToday[key], { voided: true }, `${key}'s accidental check-out answered exactly { voided: true }`);
      assert.ok(fx.voidedToday.empSales.voidedAt && fx.voidedToday.empSales.voidReason === ACCIDENTAL, "an employee's carries the details");
    });

    // ---- (a) every non-attendance endpoint --------------------------------------------------------------------------------------
    describe("(a) no other endpoint says anything about sessions: not a field, not an id, not a count - for a manager, an employee, another Organization's ADMIN and the platform identity", () => {
      for (const key of ["mgrSales", "mgrOps", "empSales", "adminB", "superAdmin", "adminA"]) {
        test(`${key}: every GET route of the backend that is not an attendance route`, async () => {
          const ids = new Set(model.map((s) => s.id));
          let ok = 0;
          const problems = [];
          for (const path of otherRoutes(fx)) {
            const res = await h.req(fx.people[key], "get", path);
            if (res.status >= 500 || res.status === 429) problems.push(`${path} answered ${res.status}`);
            if (res.status === 200) ok += 1;
            const leaks = findLeaks(res.body, ids);
            if (leaks.length) problems.push(`${path} (${res.status}) leaks ${leaks.slice(0, 3).join(" | ")}`);
            for (const [name, value] of res.headers.entries()) {
              if ([...ids].some((id) => String(value).includes(id)) || /void/i.test(String(value))) problems.push(`${path}: header ${name} = ${String(value).slice(0, 60)}`);
              assert.ok(!/^x-(total|count)/i.test(name), `${path}: header ${name}`);
            }
          }
          assert.deepEqual(problems, []);
          // an employee may call only a handful of routes (themselves, the unit tree, their unit, their own transfers): the minimum is per role
          assert.ok(ok >= (key === "empSales" ? 4 : 10), `${key}: ${ok} routes answered 200 (the scan is not vacuous)`);
        });
      }

      test("the audit rows of the sessions are NOT readable through any endpoint: the platform's history endpoints return exactly the subscription / module rows (counted in the table), never an ATTENDANCE_* row", async () => {
        const A = fx.w.organization.id;
        const [{ attendanceRows }] = await h.sql(`SELECT count(*)::int AS "attendanceRows" FROM "AuditLog" WHERE "organizationId" = $1 AND "entity" = 'Attendance'`, A);
        assert.ok(attendanceRows > 10, `${attendanceRows} attendance audit rows exist for Organization A (a widened filter would return them)`);
        const [{ subscriptionRows }] = await h.sql(`SELECT count(*)::int AS "subscriptionRows" FROM "AuditLog" WHERE "organizationId" = $1 AND "entity" = 'OrganizationSubscription'`, A);
        const history = await h.req(fx.people.superAdmin, "get", `/api/organizations/${A}/subscription/history?limit=100`);
        assert.equal(history.status, 200);
        assert.equal(history.body.meta.total, subscriptionRows);
        const moduleHistory = await h.req(fx.people.superAdmin, "get", `/api/organizations/${A}/modules/ATTENDANCE/history?limit=100`);
        assert.equal(moduleHistory.status, 200);
        const [{ moduleRows }] = await h.sql(
          `SELECT count(*)::int AS "moduleRows" FROM "AuditLog" WHERE "organizationId" = $1 AND "entity" = 'OrganizationModule' AND ("after"->>'moduleCode' = 'ATTENDANCE' OR "before"->>'moduleCode' = 'ATTENDANCE')`,
          A,
        );
        assert.equal(moduleHistory.body.meta.total, moduleRows);
        for (const res of [history, moduleHistory]) assert.ok(res.body.data.every((row) => !/^ATTENDANCE_/.test(row.action)), "no attendance action");
      });
    });

    // ---- (b) service level + query level ----------------------------------------------------------------------------------------
    describe("(b) the same fixtures at the SERVICE level and at the DATABASE-QUERY level", () => {
      const actorOf = (user, extra = {}) => ({ id: user.id, role: user.role, organizationId: user.organizationId, orgUnitId: user.orgUnitId, isActive: true, ...extra });
      const q = (extra = {}) => ({ page: 1, limit: 100, ...extra });
      function spy() {
        const modelClient = h.ctx.appPrisma.attendance;
        const calls = [];
        const real = { findMany: modelClient.findMany, count: modelClient.count };
        modelClient.findMany = (args) => (calls.push({ op: "findMany", args }), real.findMany.call(modelClient, args));
        modelClient.count = (args) => (calls.push({ op: "count", args }), real.count.call(modelClient, args));
        return { calls, restore: () => Object.assign(modelClient, real) };
      }
      async function recorded(run) {
        const probe = spy();
        try {
          return { result: await run(), calls: probe.calls };
        } finally {
          probe.restore();
        }
      }
      const everyUserId = () => Object.values(fx.people).map((u) => u.id);

      test("every manager, every filter that targets another manager, a voided owner, an outsider or another Organization: the service, the HTTP list and the oracle return the same ids and the same total", async () => {
        const variants = [{}, { includeVoided: true }, { includeVoided: false }, ...everyUserId().flatMap((userId) => [{ userId }, { userId, includeVoided: true }]), { from: "2000-01-01", to: "2100-01-01", includeVoided: true }];
        let compared = 0;
        for (const key of mgrKeys) {
          const viewer = viewerOf(fx.people[key]);
          for (const params of variants) {
            const exp = expectedIds(fx, model, viewer, "team", params);
            const viaService = await service().listTeam(actorOf(fx.people[key]), q(params));
            assert.deepEqual(viaService.data.map((s) => s.id), exp, `${key} service ${JSON.stringify(params)}`);
            assert.equal(viaService.meta.total, exp.length, `${key} service total ${JSON.stringify(params)}`);
            assert.ok(viaService.data.every((s) => !("voidedAt" in s) && !("voidReason" in s)), `${key}: no voided column in a manager's rows`);
            const viaHttp = await h.req(fx.people[key], "get", `/api/attendance?${queryString(params)}`);
            assert.equal(viaHttp.status, 200);
            assert.deepEqual(viaHttp.body.data.map((s) => s.id), exp, `${key} http ${JSON.stringify(params)}`);
            assert.equal(viaHttp.body.meta.total, exp.length);
            compared += 1;
          }
        }
        assert.ok(compared > 100);
      });

      test("a manager's list never holds another MANAGER's session or a voided one, whatever the day window or page: sweeping every window and page size over the voided and the managers' days", async () => {
        const days = [...new Set(model.map((s) => s.workDate))].sort();
        const voidedDays = [...new Set(model.filter((s) => s.voidedAt).map((s) => s.workDate))];
        for (const key of ["mgrSales", "mgrHq"]) {
          const viewer = viewerOf(fx.people[key]);
          for (const day of voidedDays) {
            const exp = expectedIds(fx, model, viewer, "team", { from: day, to: day });
            for (const includeVoided of [false, true]) {
              const res = await h.req(fx.people[key], "get", `/api/attendance?${queryString({ from: day, to: day, includeVoided })}`);
              assert.deepEqual(res.body.data.map((s) => s.id), exp, `${key} ${day} includeVoided=${includeVoided}`);
              assert.equal(res.body.meta.total, exp.length, `${key} ${day}: the total does not count what is not shown`);
            }
          }
          const rowsOf = new Map(model.map((s) => [s.id, s]));
          for (const limit of [1, 2, 3, 7]) {
            const walked = [];
            for (let page = 1; ; page += 1) {
              const res = await h.req(fx.people[key], "get", `/api/attendance?page=${page}&limit=${limit}&includeVoided=true`);
              walked.push(...res.body.data.map((s) => s.id));
              if (page >= res.body.meta.totalPages) break;
            }
            assert.deepEqual(walked, expectedIds(fx, model, viewer, "team", {}), `${key} limit=${limit}: the pages are the visible set`);
            for (const id of walked) {
              const s = rowsOf.get(id);
              assert.ok(!s.voidedAt && (s.userId === fx.people[key].id || fx.roleOf.get(s.userId) === "EMPLOYEE"), `${key}: ${id}`);
            }
          }
          assert.ok(days.length > 3);
        }
      });

      test("listMine of a MANAGER: their own non-voided sessions only - includeVoided and a foreign userId are ignored; an EMPLOYEE's own voided only with includeVoided", async () => {
        for (const key of ["mgrSales", "mgrTeam", "mgrB"]) {
          const viewer = viewerOf(fx.people[key]);
          const exp = expectedIds(fx, model, viewer, "me", {});
          for (const params of [{}, { includeVoided: true }, { userId: fx.people.mgrOps.id }, { userId: fx.people.empB.id, includeVoided: true }]) {
            const res = await service().listMine(actorOf(fx.people[key]), q(params));
            assert.deepEqual(res.data.map((s) => s.id), exp, `${key} ${JSON.stringify(params)}`);
            assert.equal(res.meta.total, exp.length);
          }
          assert.ok(model.some((s) => s.userId === fx.people[key].id && s.voidedAt), `${key} does have a voided session of their own (non-vacuous)`);
        }
        const emp = viewerOf(fx.people.empSales);
        const plain = await service().listMine(actorOf(fx.people.empSales), q());
        const withVoided = await service().listMine(actorOf(fx.people.empSales), q({ includeVoided: true }));
        assert.deepEqual(plain.data.map((s) => s.id), expectedIds(fx, model, emp, "me", {}));
        assert.deepEqual(withVoided.data.map((s) => s.id), expectedIds(fx, model, emp, "me", { includeVoided: true }));
        assert.ok(withVoided.data.some((s) => s.voidedAt && s.voidReason === ACCIDENTAL) && withVoided.data.length > plain.data.length);
      });

      test("the QUERY itself: for a manager the condition always carries voidedAt = null (even with includeVoided), the owner-or-employees-of-the-subtree scope with the EMPLOYEE-only role filter, and the caller's Organization; page and count share one condition", async () => {
        const mgr = fx.people.mgrSales;
        const subtree = [...fx.SUBTREE[fx.U.sales]].sort();
        for (const params of [{}, { includeVoided: true }, { userId: fx.people.mgrTeam.id, includeVoided: true }]) {
          const { calls } = await recorded(() => service().listTeam(actorOf(mgr), q(params)));
          const find = calls.find((c) => c.op === "findMany").args.where;
          const count = calls.find((c) => c.op === "count").args.where;
          assert.deepEqual(find, count, "one condition for the page and the total");
          const conditions = find.AND;
          assert.ok(conditions.some((c) => JSON.stringify(c) === JSON.stringify({ voidedAt: null })), `voidedAt = null is in the condition: ${JSON.stringify(params)}`);
          assert.ok(conditions.some((c) => JSON.stringify(c) === JSON.stringify({ organizationId: mgr.organizationId })));
          const scope = conditions.find((c) => c.OR);
          assert.equal(scope.OR[0].userId, mgr.id);
          assert.deepEqual([...scope.OR[1].orgUnitId.in].sort(), subtree, "exactly the manager's subtree");
          assert.deepEqual(scope.OR[1].user, { role: { in: ["EMPLOYEE"] } }, "other managers are excluded by role");
        }
        const mine = await recorded(() => service().listMine(actorOf(mgr), q({ includeVoided: true })));
        const where = mine.calls.find((c) => c.op === "findMany").args.where;
        assert.equal(where.userId, mgr.id);
        assert.equal(where.voidedAt, null, "a manager's own list excludes voided sessions even when asked");
        const emp = await recorded(() => service().listMine(actorOf(fx.people.empSales), q({ includeVoided: true })));
        assert.ok(!("voidedAt" in emp.calls.find((c) => c.op === "findMany").args.where), "an employee may ask for their own voided sessions: no exclusion");
        const admin = await recorded(() => service().listTeam(actorOf(fx.people.adminA), q({ includeVoided: true })));
        assert.ok(!admin.calls.find((c) => c.op === "findMany").args.where.AND.some((c) => "voidedAt" in c), "an ADMIN who asks sees the voided ones of their Organization");
      });

      test("FORGED actor objects: what the service guarantees whatever it is told - the caller's Organization is always in the query, a manager-role actor never reads a voided or another manager's session, and a role that may not list is refused", async () => {
        const mgr = fx.people.mgrSales;
        const A = fx.w.organization.id;
        const B = fx.o.organization.id;
        const ids = (res) => res.data.map((s) => s.id);
        const orgOf = new Map(model.map((s) => [s.id, s.organizationId]));
        // claims another Organization: the Organization of the CLAIM scopes the query, so nothing of A (the unit's) and nothing of B (not in the unit) matches
        const claimsB = await service().listTeam(actorOf(mgr, { organizationId: B }), q({ includeVoided: true }));
        assert.deepEqual(ids(claimsB), [], "organization B + a unit of A: nothing");
        const bManager = fx.people.mgrB;
        const claimsA = await service().listTeam(actorOf(bManager, { organizationId: A }), q({ includeVoided: true }));
        assert.deepEqual(ids(claimsA), [], "organization A + a unit of B: nothing");
        // the id of an EMPLOYEE with a manager's role claim: the claim is believed by the SERVICE (the actor comes from the database in authenticate), but the I1/I2 guarantees are properties of the query
        const claimsManager = await service().listTeam(actorOf(fx.people.empSales, { role: "MANAGER" }), q({ includeVoided: true }));
        for (const id of ids(claimsManager)) {
          const s = model.find((x) => x.id === id);
          assert.ok(!s.voidedAt, "never voided");
          assert.ok(s.userId === fx.people.empSales.id || fx.roleOf.get(s.userId) === "EMPLOYEE", "never another manager's");
          assert.equal(orgOf.get(id), A);
        }
        // a manager without a unit sees only their own sessions
        const noUnit = await service().listTeam(actorOf(mgr, { orgUnitId: null }), q({ includeVoided: true }));
        assert.deepEqual(ids(noUnit), expectedIds(fx, model, viewerOf(mgr), "me", {}), "own non-voided sessions only");
        // roles that may not list
        for (const role of ["EMPLOYEE", "SUPER_ADMIN", undefined]) {
          await assert.rejects(service().listTeam(actorOf(mgr, { role }), q()), (err) => err.status === 403 && err.code === "FORBIDDEN", `role ${role}`);
        }
        await assert.rejects(service().listTeam(actorOf(mgr, { organizationId: null }), q()), (err) => err.status === 403);
        await assert.rejects(service().listTeam(actorOf(mgr), q({ organizationId: B })), (err) => err.status === 403, "naming another Organization");
        await assert.rejects(service().listMine(actorOf(fx.people.adminA), q()), (err) => err.status === 403, "an ADMIN has no attendance of their own");
        await assert.rejects(service().listMine(actorOf(fx.people.superAdmin), q()), (err) => err.status === 403);
      });

      test("correctAttendance at the service level: a MANAGER or EMPLOYEE is refused with the SAME answer for a voided, an ordinary and an unknown session; another Organization's ADMIN gets the 404 of an unknown id", async () => {
        const voidedA = model.find((s) => s.voidedAt && s.organizationId === fx.w.organization.id).id;
        const ordinaryA = model.find((s) => !s.voidedAt && s.checkOutAt !== null && s.organizationId === fx.w.organization.id)?.id ?? model.find((s) => !s.voidedAt && s.organizationId === fx.w.organization.id).id;
        const body = { checkOutAt: new Date(Date.now() - 1000), reason: "security verification" };
        const outcome = async (actor, id) => {
          try {
            await service().correctAttendance(actor, id, body);
            return "ACCEPTED";
          } catch (err) {
            return { status: err.status, code: err.code, message: err.message };
          }
        };
        for (const key of ["mgrSales", "mgrTeam", "empSales", "superAdmin"]) {
          const results = [await outcome(actorOf(fx.people[key]), voidedA), await outcome(actorOf(fx.people[key]), ordinaryA), await outcome(actorOf(fx.people[key]), UUID_NOBODY)];
          assert.equal(results[0].status, 403, key);
          assert.deepEqual(results[0], results[1], `${key}: a voided and an ordinary session get the SAME answer (nothing tells a non-admin which sessions are voided)`);
          // OBSERVATION (reported, not asserted as desirable): called directly, the service looks the session up BEFORE it asks the policy, so an unknown id is a 404 where an existing one is a
          // 403. The route's authorize(ADMIN) refuses these roles first (403 for every id: asserted above over HTTP), so no caller can reach the difference.
          assert.ok([403, 404].includes(results[2].status), `${key}: unknown id answered ${JSON.stringify(results[2])}`);
        }
        const other = [await outcome(actorOf(fx.people.adminB), voidedA), await outcome(actorOf(fx.people.adminB), ordinaryA), await outcome(actorOf(fx.people.adminB), UUID_NOBODY)];
        assert.equal(other[0].status, 404);
        assert.ok(other.every((r) => JSON.stringify(r) === JSON.stringify(other[0])), `another Organization's ADMIN: ${JSON.stringify(other)}`);
        const own = await outcome(actorOf(fx.people.adminA), voidedA);
        assert.deepEqual([own.status, own.code], [409, "ATTENDANCE_VOIDED"], "an ADMIN of the Organization may know it is voided");
        assert.ok(model.find((s) => s.id === voidedA).voidedAt, "and it is still voided");
      });
    });

    // ---- (c) manipulated identifiers ---------------------------------------------------------------------------------------------
    describe("(c) manipulated identifiers: 'exists but forbidden' is indistinguishable from 'does not exist'", () => {
      test("a manager's list filtered by another manager / an outsider / another Organization's user / an inactive user's id / the platform identity / an unknown uuid: one and the same answer", async () => {
        const reference = normalized(await h.req(fx.people.mgrSales, "get", `/api/attendance?${queryString({ userId: UUID_NOBODY })}`));
        assert.deepEqual(reference, { status: 200, body: { data: [], meta: { page: 1, limit: 100, total: 0, totalPages: 0 } } });
        const forbidden = ["mgrTeam", "mgrHq", "mgrSupport", "mgrOps", "empOps", "empSupport", "empB", "mgrB", "superAdmin", "adminA", "adminB"];
        for (const key of forbidden) {
          for (const extra of [{}, { includeVoided: true }, { from: "2000-01-01", to: "2100-01-01" }]) {
            const res = normalized(await h.req(fx.people.mgrSales, "get", `/api/attendance?${queryString({ userId: fx.people[key].id, ...extra })}`));
            assert.deepEqual(res, reference, `userId = ${key} ${JSON.stringify(extra)}`);
          }
        }
        // an inactive user in the subtree is a normal employee: their ordinary session IS visible, and nothing else of theirs
        const inactive = await h.req(fx.people.mgrSales, "get", `/api/attendance?${queryString({ userId: fx.people.empInactive.id, includeVoided: true })}`);
        assert.deepEqual(inactive.body.data.map((s) => s.id), expectedIds(fx, model, viewerOf(fx.people.mgrSales), "team", { userId: fx.people.empInactive.id }));
        // /me ignores userId altogether
        const mine = await h.req(fx.people.mgrSales, "get", `/api/attendance/me?${queryString({})}`);
        for (const key of forbidden) assert.deepEqual(normalized(await h.req(fx.people.mgrSales, "get", `/api/attendance/me?${queryString({ userId: fx.people[key].id })}`)), normalized(mine));
      });

      test("organizationId: another Organization that exists and one that does not get the SAME 403 (for a manager, an ADMIN and the platform identity); the caller's own is harmless", async () => {
        const other = fx.o.organization.id;
        for (const key of ["mgrSales", "adminA", "superAdmin"]) {
          const exists = normalized(await h.req(fx.people[key], "get", `/api/attendance?${queryString({ organizationId: other })}`));
          const missing = normalized(await h.req(fx.people[key], "get", `/api/attendance?${queryString({ organizationId: UUID_NOBODY })}`));
          assert.equal(exists.status, 403, key);
          assert.deepEqual(exists, missing, `${key}: an existing and an unknown Organization are indistinguishable`);
        }
        const own = await h.req(fx.people.mgrSales, "get", `/api/attendance?${queryString({ organizationId: fx.w.organization.id })}`);
        assert.equal(own.status, 200);
        assert.deepEqual(own.body.data.map((s) => s.id), expectedIds(fx, model, viewerOf(fx.people.mgrSales), "team", {}));
      });

      test("PATCH /api/attendance/:id: a voided session, an ordinary one and an unknown id give a manager, an employee and the platform identity ONE answer, and another Organization's ADMIN the 404 of an unknown id", async () => {
        const A = fx.w.organization.id;
        const voidedA = model.find((s) => s.voidedAt && s.organizationId === A).id;
        const ordinaryA = model.find((s) => !s.voidedAt && s.organizationId === A).id;
        const body = { checkOutAt: new Date(Date.now() - 1000).toISOString(), reason: "security verification" };
        const before = await h.snapshot({ ignoreDenials: true });
        for (const key of ["mgrSales", "mgrTeam", "empSales", "superAdmin"]) {
          const answers = [];
          for (const id of [voidedA, ordinaryA, UUID_NOBODY, "not-a-uuid"]) answers.push(normalized(await h.req(fx.people[key], "patch", `/api/attendance/${id}`, body)));
          assert.equal(answers[0].status, 403, key);
          assert.ok(answers.every((a) => JSON.stringify(a) === JSON.stringify(answers[0])), `${key}: ${JSON.stringify(answers)}`);
          assert.ok(!/void/i.test(JSON.stringify(answers)), `${key}: nothing about voiding`);
        }
        const foreign = [];
        for (const id of [voidedA, ordinaryA, UUID_NOBODY]) foreign.push(normalized(await h.req(fx.people.adminB, "patch", `/api/attendance/${id}`, body)));
        assert.equal(foreign[0].status, 404);
        assert.ok(foreign.every((a) => JSON.stringify(a) === JSON.stringify(foreign[0])), JSON.stringify(foreign));
        const own = await h.req(fx.people.adminA, "patch", `/api/attendance/${voidedA}`, body);
        assert.deepEqual([own.status, own.body.error.code], [409, "ATTENDANCE_VOIDED"]);
        assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing changed");
      });

      test("there is no endpoint that reads ONE session: every method on /api/attendance/<id> answers the same 404 for every role and every kind of id", async () => {
        const A = fx.w.organization.id;
        const voidedA = model.find((s) => s.voidedAt && s.organizationId === A).id;
        const ordinaryA = model.find((s) => !s.voidedAt && s.organizationId === A).id;
        const paths = (id) => [`/api/attendance/${id}`, `/api/attendance/me/${id}`, `/api/attendance/${id}/voided`, `/api/attendance/voided`];
        const reference = normalized(await h.req(fx.people.adminA, "get", `/api/attendance/${UUID_NOBODY}`));
        assert.equal(reference.status, 404);
        for (const key of ["mgrSales", "empSales", "adminA", "adminB", "superAdmin"]) {
          for (const id of [voidedA, ordinaryA, UUID_NOBODY]) {
            for (const path of paths(id)) {
              for (const method of ["get", "delete", "put", "post"]) {
                const res = await h.req(fx.people[key], method, path, method === "get" || method === "delete" ? undefined : {});
                assert.equal(res.status, 404, `${key} ${method.toUpperCase()} ${path}`);
                assert.equal(res.body.error.code, "NOT_FOUND");
              }
            }
          }
        }
      });

      test("claims in a token are never believed: a manager's token carrying role ADMIN / another Organization / SUPER_ADMIN / includeVoided still reads exactly the manager's list", async () => {
        const mgr = fx.people.mgrSales;
        const forged = (claims) => {
          const [header, payload] = mgr.token.split(".");
          const body = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), ...claims })).toString("base64url");
          const data = `${header}.${body}`;
          return { token: `${data}.${crypto.createHmac("sha256", h.JWT_SECRET).update(data).digest("base64url")}` };
        };
        const honest = await h.req(mgr, "get", `/api/attendance?${queryString({ includeVoided: true })}`);
        assert.deepEqual(honest.body.data.map((s) => s.id), expectedIds(fx, model, viewerOf(mgr), "team", { includeVoided: true }));
        for (const claims of [
          { role: "ADMIN" },
          { role: "SUPER_ADMIN", organizationId: null },
          { role: "ADMIN", organizationId: fx.o.organization.id, orgUnitId: fx.U.bRoot },
          { orgUnitId: fx.U.hq, includeVoided: true, scope: "organization" },
        ]) {
          const res = await h.req(forged(claims), "get", `/api/attendance?${queryString({ includeVoided: true })}`);
          assert.equal(res.status, 200, JSON.stringify(claims));
          assert.deepEqual(res.body.data.map((s) => s.id), honest.body.data.map((s) => s.id), JSON.stringify(claims));
          assert.equal((await h.req(forged(claims), "patch", `/api/attendance/${model[0].id}`, { checkOutAt: new Date().toISOString(), reason: "forged claims" })).status, 403, "and cannot correct");
        }
      });
    });

    // ---- (f) every role against the oracle ----------------------------------------------------------------------------------------
    describe("(f) EMPLOYEE and ADMIN behaviour is preserved: the same oracle, every viewer, both endpoints, with and without includeVoided", () => {
      test("employees: own sessions only (voided ones only with includeVoided in /me), never a team list; ADMINs: their Organization (voided only with includeVoided), never the other one", async () => {
        const viewers = ["empSales", "empTeam", "empB", "mgrSales", "mgrB", "adminA", "adminB"];
        for (const key of viewers) {
          const viewer = viewerOf(fx.people[key]);
          const role = fx.people[key].role;
          for (const endpoint of ["me", "team"]) {
            const allowed = endpoint === "me" ? ["MANAGER", "EMPLOYEE"].includes(role) : ["ADMIN", "MANAGER"].includes(role);
            for (const includeVoided of [undefined, true, false]) {
              const params = includeVoided === undefined ? {} : { includeVoided };
              const res = await h.req(fx.people[key], "get", `${route(endpoint)}?${queryString(params)}`);
              if (!allowed) {
                assert.equal(res.status, 403, `${key} ${endpoint}`);
                continue;
              }
              const exp = expectedIds(fx, model, viewer, endpoint, params);
              assert.deepEqual(res.body.data.map((s) => s.id), exp, `${key} ${endpoint} ${JSON.stringify(params)}`);
              assert.equal(res.body.meta.total, exp.length);
              const shownVoided = res.body.data.filter((s) => s.voidedAt);
              const mayAsk = (role === "ADMIN" && endpoint === "team") || (role === "EMPLOYEE" && endpoint === "me");
              const voidedInOracle = exp.filter((id) => model.find((s) => s.id === id).voidedAt).length;
              assert.equal(shownVoided.length, voidedInOracle, `${key} ${endpoint} ${JSON.stringify(params)}: voided rows shown`);
              if (!(mayAsk && includeVoided === true)) assert.equal(shownVoided.length, 0, `${key}: nothing voided unless the caller may see it AND asked`);
              assert.ok(shownVoided.every((s) => s.voidReason === ACCIDENTAL));
            }
          }
        }
        const adminA = (await h.req(fx.people.adminA, "get", `/api/attendance?${queryString({ includeVoided: true })}`)).body.data;
        assert.ok(adminA.every((s) => model.find((m) => m.id === s.id).organizationId === fx.w.organization.id), "an ADMIN never sees the other Organization");
        assert.ok(adminA.some((s) => s.voidedAt && fx.roleOf.get(s.userId) === "MANAGER"), "an ADMIN sees a MANAGER's voided session (organization-wide, as approved)");
      });
    });
  });

  // =================================================================================================================================
  describe("while the data changes (a fresh fixture per test)", () => {
    test("(a) responses of every non-attendance endpoint are BYTE-IDENTICAL before and after attendance changes: voids, a correction, closures, new sessions - nothing is derived from sessions", async () => {
      const fx = await build();
      const extra = await h.createUser("EMPLOYEE", fx.support.id); // created BEFORE the first snapshot: the users list changes with a new user, not with attendance
      const watchers = ["mgrSales", "mgrOps", "empSales", "adminB", "superAdmin", "adminA"];
      const snapshot = async () => {
        const out = {};
        for (const key of watchers) for (const path of otherRoutes(fx)) out[`${key} ${path}`] = JSON.stringify(normalized(await h.req(fx.people[key], "get", path)));
        return out;
      };
      const before = await snapshot();
      // attendance changes: a past voided + ordinary session of the new user, today's accidental check-out and the retry, two ordinary closures, an administrator's correction
      await seedVoided(extra, 15);
      await h.seedSession(extra, { checkedInHoursAgo: 24 * 12, workedHours: 5 });
      assert.equal((await h.req(extra, "post", "/api/attendance/check-in")).status, 201);
      assert.equal((await h.req(extra, "post", "/api/attendance/check-out")).body.voided, true);
      assert.equal((await h.req(extra, "post", "/api/attendance/check-in")).status, 201);
      for (const key of ["empOps", "mgrSupport"]) {
        await ageOpenSession(fx.people[key]);
        assert.equal((await h.req(fx.people[key], "post", "/api/attendance/check-out")).status, 200);
      }
      const [closed] = await h.sql(`SELECT "id", "checkInAt" FROM "Attendance" WHERE "userId" = $1 AND "checkOutAt" IS NOT NULL AND "voidedAt" IS NULL ORDER BY "checkInAt" LIMIT 1`, fx.people.empSales2.id);
      const correction = await h.req(fx.people.adminA, "patch", `/api/attendance/${closed.id}`, { checkOutAt: new Date(new Date(closed.checkInAt).getTime() + 3600_000).toISOString().replace(/\.\d+Z$/, "Z"), reason: "security verification" });
      assert.equal(correction.status, 200, JSON.stringify(correction.body));
      const after = await snapshot();
      assert.equal(Object.keys(after).length, Object.keys(before).length);
      assert.ok(Object.keys(before).length > 300, "a large surface was compared");
      for (const key of Object.keys(before)) assert.equal(after[key], before[key], `${key} changed with attendance data`);
    });

    test("(d) a MANAGER REASSIGNED while they poll: every response is exactly the old scope or exactly the new one, never a mixture; the new scope shows nothing of the old, only their own sessions stay", async () => {
      const fx = await build();
      const manager = fx.people.mgrSales;
      const oldViewer = viewerOf(manager, fx.U.sales);
      const newViewer = viewerOf(manager, fx.U.ops);
      const model = await loadModel();
      const oldIds = expectedIds(fx, model, oldViewer, "team", {});
      const newIds = expectedIds(fx, model, newViewer, "team", {});
      assert.notDeepEqual(oldIds, newIds);
      const polls = [];
      let done = false;
      const poller = (async () => {
        while (!done) {
          const started = performance.now();
          const res = await h.req(manager, "get", `/api/attendance?${queryString({ includeVoided: true })}`);
          polls.push({ started, res });
          await jitter(6);
        }
      })();
      await sleep(40);
      const moved = await h.req(fx.people.adminA, "put", `/api/managers/${manager.id}/assignment`, { orgUnitId: fx.U.ops, reason: "security verification" });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      const movedAt = performance.now();
      await sleep(40);
      // enough samples AFTER the reassignment, whatever the load of the machine (bounded): the assertions below are about what every sample shows, not about how fast they came
      for (let waited = 0; polls.filter((p) => p.started > movedAt).length < 4 && waited < 8000; waited += 20) await sleep(20);
      done = true;
      await poller;
      assert.ok(polls.length >= 6, `${polls.length} polls`);
      assert.ok(polls.some((p) => p.started > movedAt), "samples were taken after the reassignment");
      let switched = false;
      for (const { started, res } of polls) {
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const ids = res.body.data.map((s) => s.id);
        const isOld = JSON.stringify(ids) === JSON.stringify(oldIds);
        const isNew = JSON.stringify(ids) === JSON.stringify(newIds);
        assert.ok(isOld || isNew, "a poll is exactly one of the two scopes");
        if (isNew) switched = true;
        if (switched) assert.ok(isNew, "it never flaps back to the old scope");
        if (started > movedAt) assert.ok(isNew, "a poll that STARTED after the reassignment answered is the new scope");
        assert.ok(res.body.data.every((s) => !s.voidedAt));
      }
      const own = oldIds.filter((id) => model.find((s) => s.id === id).userId === manager.id);
      assert.ok(own.length > 0 && own.every((id) => newIds.includes(id)), "their own sessions stay theirs");
      const nothingOld = newIds.filter((id) => !own.includes(id)).every((id) => fx.SUBTREE[fx.U.ops].has(model.find((s) => s.id === id).orgUnitId));
      assert.ok(nothingOld, "nothing of the old scope remains but their own");
    });

    test("(d) an EMPLOYEE transferred while they check in and two managers poll: each session is seen by exactly the manager of the unit it was RECORDED in, at every moment and at the end", async () => {
      const fx = await build();
      const mover = await h.createUser("EMPLOYEE", fx.w.units.sales.id);
      const watchers = [fx.people.mgrSales, fx.people.mgrOps];
      const seen = [];
      let done = false;
      const pollers = watchers.map((manager) =>
        (async () => {
          while (!done) {
            const res = await h.req(manager, "get", `/api/attendance?${queryString({ userId: mover.id, includeVoided: true })}`);
            seen.push({ manager: manager.id, res });
            await jitter(5);
          }
        })(),
      );
      await jitter(15);
      const [transfer, checkIn] = await Promise.all([
        h.req(fx.people.adminA, "post", `/api/users/${mover.id}/transfer`, { orgUnitId: fx.U.ops, reason: "security verification" }),
        (async () => (await jitter(10), h.req(mover, "post", "/api/attendance/check-in")))(),
      ]);
      await sleep(40);
      done = true;
      await Promise.all(pollers);
      assert.equal(transfer.status, 200, JSON.stringify(transfer.body));
      assert.equal(checkIn.status, 201, JSON.stringify(checkIn.body));
      const sessionId = checkIn.body.id;
      const recordedIn = checkIn.body.orgUnitId;
      assert.ok([fx.U.sales, fx.U.ops].includes(recordedIn));
      const rightManager = recordedIn === fx.U.sales ? fx.people.mgrSales : fx.people.mgrOps;
      const wrongManager = recordedIn === fx.U.sales ? fx.people.mgrOps : fx.people.mgrSales;
      for (const { manager, res } of seen) {
        assert.equal(res.status, 200);
        if (manager === wrongManager.id) assert.ok(!res.body.data.some((s) => s.id === sessionId), "the other unit's manager never sees it, not even for a moment");
      }
      const finalRight = await h.req(rightManager, "get", `/api/attendance?${queryString({ userId: mover.id })}`);
      const finalWrong = await h.req(wrongManager, "get", `/api/attendance?${queryString({ userId: mover.id })}`);
      assert.deepEqual(finalRight.body.data.map((s) => s.id), [sessionId]);
      assert.deepEqual(finalWrong.body.data, []);
      const model = await loadModel();
      fx.roleOf.set(mover.id, "EMPLOYEE");
      for (const key of ["mgrSales", "mgrOps", "mgrHq"]) {
        const res = await h.req(fx.people[key], "get", `/api/attendance?${queryString({ includeVoided: true })}`);
        assert.deepEqual(res.body.data.map((s) => s.id), expectedIds(fx, model, viewerOf(fx.people[key]), "team", { includeVoided: true }), key);
      }
    });

    test("(d) a voided session created while managers and an administrator read: a manager's read never shows it, any read that STARTED after the check-out answered excludes it, the totals stay consistent, and the administrator who asks finds it", async () => {
      const fx = await build();
      const victim = await h.createUser("EMPLOYEE", fx.team.id); // in mgrSales' and mgrHq's and mgrTeam's subtree
      const readers = [fx.people.mgrSales, fx.people.mgrHq, fx.people.mgrTeam];
      const reads = [];
      let done = false;
      const loops = readers.map((reader) =>
        (async () => {
          while (!done) {
            const started = performance.now();
            reads.push({ who: reader.id, started, res: await h.req(reader, "get", `/api/attendance?${queryString({ includeVoided: true })}`) });
            await jitter(4);
          }
        })(),
      );
      const adminReads = [];
      const adminLoop = (async () => {
        while (!done) {
          adminReads.push({ started: performance.now(), res: await h.req(fx.people.adminA, "get", `/api/attendance?${queryString({ includeVoided: true })}`) });
          await jitter(4);
        }
      })();
      await jitter(20);
      const checkedIn = await h.req(victim, "post", "/api/attendance/check-in");
      assert.equal(checkedIn.status, 201);
      await jitter(8);
      const out = await h.req(victim, "post", "/api/attendance/check-out");
      const voidAnswered = performance.now();
      assert.equal(out.body.voided, true);
      await sleep(60);
      // enough manager reads AFTER the void, whatever the load of the machine (bounded)
      for (let waited = 0; reads.filter((r) => r.started > voidAnswered).length < 4 && waited < 8000; waited += 20) await sleep(20);
      done = true;
      await Promise.all([...loops, adminLoop]);
      const id = checkedIn.body.id;
      assert.ok(reads.length >= 9, `${reads.length} manager reads`);
      for (const { started, res } of reads) {
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.ok(res.body.meta.total >= res.body.data.length, "the total is never smaller than the rows (one snapshot)");
        assert.ok(res.body.data.every((s) => !("voidedAt" in s) && !("voidReason" in s)), "a manager's rows carry no voided column");
        if (started > voidAnswered) assert.ok(!res.body.data.some((s) => s.id === id), "a read that started after the void is the manager's list without it");
      }
      const finalManager = await h.req(fx.people.mgrSales, "get", `/api/attendance?${queryString({ userId: victim.id, includeVoided: true })}`);
      assert.deepEqual(finalManager.body, { data: [], meta: { page: 1, limit: 100, total: 0, totalPages: 0 } });
      const lateAdmin = adminReads.filter((r) => r.started > voidAnswered);
      assert.ok(lateAdmin.length > 0 && lateAdmin.every((r) => r.res.body.data.some((s) => s.id === id && s.voidedAt)), "the administrator who asks sees it, voided");
      assert.ok((await h.req(fx.people.adminA, "get", `/api/attendance?${queryString({ userId: victim.id })}`)).body.data.length === 0, "and without asking, no");
    });

    test("(d) a MANAGER voids their own session while they read their own list: {voided:true} for them, and not one read ever shows the session after it", async () => {
      const fx = await build();
      const manager = await h.createUser("MANAGER", fx.team.id);
      const reads = [];
      let done = false;
      const loop = (async () => {
        while (!done) {
          const started = performance.now();
          const mine = await h.req(manager, "get", `/api/attendance/me?${queryString({ includeVoided: true })}`);
          const team = await h.req(manager, "get", `/api/attendance?${queryString({ userId: manager.id, includeVoided: true })}`);
          reads.push({ started, mine, team });
          await jitter(4);
        }
      })();
      await jitter(15);
      const checkedIn = await h.req(manager, "post", "/api/attendance/check-in");
      assert.equal(checkedIn.status, 201);
      const out = await h.req(manager, "post", "/api/attendance/check-out");
      const answered = performance.now();
      assert.deepEqual(out.body, { voided: true });
      assert.equal(JSON.stringify(out.body), '{"voided":true}');
      await sleep(50);
      done = true;
      await loop;
      for (const { started, mine, team } of reads) {
        for (const res of [mine, team]) {
          assert.equal(res.status, 200);
          assert.ok(res.body.data.every((s) => !("voidedAt" in s)));
          if (started > answered) assert.ok(!res.body.data.some((s) => s.id === checkedIn.body.id) && res.body.meta.total === 0, "after the void: nothing");
        }
      }
      const [row] = await h.sql(`SELECT "voidedAt" IS NOT NULL AS voided FROM "Attendance" WHERE "id" = $1`, checkedIn.body.id);
      assert.equal(row.voided, true, "it WAS voided (kept, not deleted)");
    });
  });

  // =================================================================================================================================
  describe("(e) check-out responses and refusals, role by role", () => {
    let w;
    let o;
    before(async () => {
      await h.reset();
      w = await seedWorld();
      o = await seedOtherOrganization();
    });
    const BASE_KEYS = ["autoClosed", "checkInAt", "checkOutAt", "correctedAt", "id", "orgUnitId", "timeZoneSnapshot", "userId", "voided", "workDate"];
    const asJson = (value) => JSON.stringify(value);

    test("the JSON keys of a check-out answer: ordinary = session + voided:false (employee and manager alike); voided = session + voided:true + voidedAt + voidReason for an EMPLOYEE, and EXACTLY { voided: true } for a MANAGER", async () => {
      const employee = await h.createUser("EMPLOYEE", w.units.sales.id);
      const manager = await h.createUser("MANAGER", w.units.sales.id);
      const ordinaryEmployee = await h.createUser("EMPLOYEE", w.units.sales.id);
      const ordinaryManager = await h.createUser("MANAGER", w.units.ops.id);

      assert.equal((await h.req(employee, "post", "/api/attendance/check-in")).status, 201);
      const employeeOut = await h.req(employee, "post", "/api/attendance/check-out");
      assert.equal(employeeOut.status, 200);
      assert.deepEqual(Object.keys(employeeOut.body).sort(), [...BASE_KEYS, "voidReason", "voidedAt"].sort());
      assert.equal(employeeOut.body.voided, true);
      assert.equal(employeeOut.body.voidReason, ACCIDENTAL);

      assert.equal((await h.req(manager, "post", "/api/attendance/check-in")).status, 201);
      const managerOut = await h.req(manager, "post", "/api/attendance/check-out");
      assert.equal(managerOut.status, 200);
      assert.equal(asJson(managerOut.body), '{"voided":true}', "no id, no time, no reason, no unit");

      for (const user of [ordinaryEmployee, ordinaryManager]) {
        assert.equal((await h.req(user, "post", "/api/attendance/check-in")).status, 201);
        await ageOpenSession(user);
        const out = await h.req(user, "post", "/api/attendance/check-out");
        assert.equal(out.status, 200);
        assert.deepEqual(Object.keys(out.body).sort(), BASE_KEYS.sort(), `${user.role}: an ordinary check-out`);
        assert.equal(out.body.voided, false);
      }
    });

    test("the SERVICE answers the same: a manager's voided check-out is { voided: true }, a forged ADMIN / SUPER_ADMIN actor cannot check out at all, and nothing changes for the refused", async () => {
      const manager = await h.createUser("MANAGER", w.units.sales.id);
      const actor = { id: manager.id, role: "MANAGER", organizationId: manager.organizationId, orgUnitId: manager.orgUnitId, isActive: true };
      assert.equal((await h.req(manager, "post", "/api/attendance/check-in")).status, 201);
      for (const role of ["ADMIN", "SUPER_ADMIN"]) {
        await assert.rejects(service().checkOut({ ...actor, role }), (err) => err.status === 403 && err.code === "FORBIDDEN", role);
      }
      const [open] = await h.sql(`SELECT "checkOutAt" FROM "Attendance" WHERE "userId" = $1`, manager.id);
      assert.equal(open.checkOutAt, null, "the refused check-outs closed nothing");
      assert.deepEqual(await service().checkOut(actor), { voided: true });
    });

    test("after a void the refusals tell nobody about it: a manager's second check-in (409 ALREADY_CHECKED_IN, then 409 ALREADY_RECORDED_FOR_DATE) and a manager's attempt to correct (403) never carry the voided session's id, times or the word", async () => {
      const manager = await h.createUser("MANAGER", w.units.sales.id);
      const checkedIn = await h.req(manager, "post", "/api/attendance/check-in");
      const [{ id: voidedId, checkInAt }] = await h.sql(`SELECT "id", "checkInAt" FROM "Attendance" WHERE "userId" = $1`, manager.id);
      assert.equal(checkedIn.body.id, voidedId);
      assert.deepEqual((await h.req(manager, "post", "/api/attendance/check-out")).body, { voided: true });
      const voidedTimes = [new Date(checkInAt).toISOString()];

      const retry = await h.req(manager, "post", "/api/attendance/check-in");
      assert.equal(retry.status, 201);
      const whileOpen = await h.req(manager, "post", "/api/attendance/check-in");
      assert.equal(whileOpen.status, 409);
      assert.equal(whileOpen.body.error.code, "ALREADY_CHECKED_IN");
      await ageOpenSession(manager);
      assert.equal((await h.req(manager, "post", "/api/attendance/check-out")).body.voided, false, "the retry is an ordinary session");
      const third = await h.req(manager, "post", "/api/attendance/check-in");
      assert.equal(third.status, 409);
      assert.equal(third.body.error.code, "ALREADY_RECORDED_FOR_DATE");
      const patched = await h.req(manager, "patch", `/api/attendance/${voidedId}`, { checkOutAt: new Date().toISOString(), reason: "forbidden for a manager" });
      assert.equal(patched.status, 403);
      for (const res of [whileOpen, third, patched]) {
        const text = asJson(res.body);
        assert.ok(!text.includes(voidedId), "not the id");
        assert.ok(voidedTimes.every((time) => !text.includes(time)), "not its time");
        assert.ok(!/void/i.test(text) && !text.includes(ACCIDENTAL), "not the word");
      }
      const mine = await h.req(manager, "get", "/api/attendance/me?includeVoided=true");
      assert.deepEqual(mine.body.data.map((s) => s.id), [retry.body.id], "only the retry is theirs to see");
      assert.equal(mine.body.meta.total, 1);
    });

    test("EMPLOYEE behaviour is preserved end to end: own voided session only in /me with includeVoided, the details in their own check-out answer, nothing of a colleague's or another Organization's; ADMIN: own Organization only, only when asked", async () => {
      const employee = await h.createUser("EMPLOYEE", w.units.sales.id);
      const colleague = await h.createUser("EMPLOYEE", w.units.sales.id);
      const outsider = o.employee;
      for (const user of [employee, colleague, outsider]) {
        assert.equal((await h.req(user, "post", "/api/attendance/check-in")).status, 201);
        assert.equal((await h.req(user, "post", "/api/attendance/check-out")).body.voided, true);
      }
      const ownVoided = (await h.sql(`SELECT "id" FROM "Attendance" WHERE "userId" = $1`, employee.id))[0].id;
      const plain = await h.req(employee, "get", "/api/attendance/me");
      assert.deepEqual([plain.body.data.length, plain.body.meta.total], [0, 0], "voided sessions are left out of every list by default");
      const asked = await h.req(employee, "get", "/api/attendance/me?includeVoided=true");
      assert.deepEqual(asked.body.data.map((s) => s.id), [ownVoided]);
      assert.equal(asked.body.data[0].voidReason, ACCIDENTAL);
      assert.ok(asked.body.data[0].voidedAt);
      assert.equal((await h.req(employee, "get", "/api/attendance?includeVoided=true")).status, 403, "no team list for an employee");

      const adminPlain = await h.req(w.admin, "get", "/api/attendance?limit=100");
      assert.ok(!adminPlain.body.data.some((s) => s.voidedAt), "an ADMIN who does not ask sees none");
      const adminAsked = await h.req(w.admin, "get", "/api/attendance?limit=100&includeVoided=true");
      const ids = adminAsked.body.data.map((s) => s.id);
      assert.ok(ids.includes(ownVoided));
      assert.equal(adminAsked.body.data.filter((s) => s.userId === outsider.id).length, 0, "never the other Organization's");
      assert.ok((await h.req(o.admin, "get", "/api/attendance?limit=100&includeVoided=true")).body.data.every((s) => s.userId !== employee.id && s.userId !== colleague.id));
    });
  });
});
