// ATTENDANCE PERMISSIONS (Phase 2): attendance is recorded by the people who WORK in a unit - MANAGER and EMPLOYEE - and by nobody else. A SUPER_ADMIN and an
// ADMIN are refused (403) when they check in or out, whatever they send, and nothing is recorded for anyone. The rule is in the backend: no hidden button.
// The Phase 1 attendance invariants are not part of this change (tests/attendance/*). Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

describe("attendance permissions", () => {
  let w;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
  });

  const sessions = () => h.ctx.prisma.attendance.count();

  describe("check-in", () => {
    for (const [who, expected] of [["superAdmin", 403], ["admin", 403], ["manager", 201], ["employee", 201]]) {
      test(`${who} -> ${expected}`, async () => {
        const res = await h.req(w[who], "post", "/api/attendance/check-in");
        assert.equal(res.status, expected, JSON.stringify(res.body));
        if (expected === 403) {
          assert.equal(res.body.error.code, "FORBIDDEN");
          assert.equal(await sessions(), 0, "nothing was recorded");
        } else {
          assert.equal((await h.rows(w[who].id)).length, 1);
          assert.equal(res.body.checkOutAt, null);
        }
      });
    }
  });

  describe("check-out", () => {
    for (const [who, expected] of [["superAdmin", 403], ["admin", 403], ["manager", 200], ["employee", 200]]) {
      test(`${who} -> ${expected}`, async () => {
        // every role that CAN have one gets an OPEN session, so that a refusal can only come from the role, not from "nothing to close". A SUPER_ADMIN cannot: it has no
        // Organization, and since Phase 5 the snapshot Organization of a session is mandatory - the database cannot even hold a session for them.
        if (who === "superAdmin") {
          assert.ok(await h.failure(h.seedSession(w[who], { checkedInHoursAgo: 1 })), "no session can exist for a SUPER_ADMIN");
        } else {
          await h.seedSession(w[who], { checkedInHoursAgo: 1 });
        }
        const res = await h.req(w[who], "post", "/api/attendance/check-out");
        assert.equal(res.status, expected, JSON.stringify(res.body));
        const [session] = await h.rows(w[who].id);
        if (who === "superAdmin") assert.equal(session, undefined, "and nothing was created");
        else if (expected === 403) assert.equal(session.checkOutAt, null, "the session stayed open");
        else assert.ok(session.checkOutAt);
      });
    }
  });

  describe("the refusal cannot be talked around", () => {
    test("a body that names ANOTHER user, a role or an Organization changes nothing: there is nothing to name, and an ADMIN is refused anyway", async () => {
      const o = await seedOtherOrganization();
      for (const body of [{ userId: w.employee.id }, { role: "EMPLOYEE" }, { organizationId: o.organization.id }, { orgUnitId: w.units.sales.id }]) {
        assert.equal((await h.req(w.admin, "post", "/api/attendance/check-in", body)).status, 403);
        assert.equal((await h.req(w.superAdmin, "post", "/api/attendance/check-in", body)).status, 403);
      }
      assert.equal(await sessions(), 0);
    });

    test("an unauthenticated caller is 401, not 403: the role is only judged for an identified user", async () => {
      assert.equal((await h.req(null, "post", "/api/attendance/check-in")).status, 401);
      assert.equal((await h.req(null, "post", "/api/attendance/check-out")).status, 401);
    });

    // Since Phase 10 nobody can turn a person into an ADMIN, or an ADMIN into a member, through the API (the platform identity manages ADMIN accounts, an ADMIN manages MANAGER and
    // EMPLOYEE accounts, and a role change crosses that line). What this test is about - the role is read from the DATABASE on every request, so a change of it takes effect at once, whatever
    // made it - is proved with the change made by the owner role, and, through the API, with the change an ADMIN can still make (MANAGER <-> EMPLOYEE).
    test("a role change takes effect: a promoted ADMIN stops being able to check in, a demoted one starts", async () => {
      await h.exec(`UPDATE "User" SET "role" = 'ADMIN', "orgUnitId" = NULL WHERE "id" = $1`, w.employee.id);
      assert.equal((await h.call(await h.freshToken(w.employee), "post", "/api/attendance/check-in")).status, 403, "now an ADMIN");
      const second = await h.createUser("ADMIN");
      await h.exec(`UPDATE "User" SET "role" = 'EMPLOYEE', "orgUnitId" = $2 WHERE "id" = $1`, second.id, w.units.sales.id);
      assert.equal((await h.call(await h.freshToken(second), "post", "/api/attendance/check-in")).status, 201, "now an EMPLOYEE");
    });

    test("an ADMIN changing a MANAGER into an EMPLOYEE (the role change the API still allows) takes effect at once: both keep checking in, and nobody gets to administrate", async () => {
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.manager.id}`, { role: "EMPLOYEE" })).status, 200);
      assert.equal((await h.call(await h.freshToken(w.manager), "post", "/api/attendance/check-in")).status, 201, "now an EMPLOYEE, still a member");
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { role: "ADMIN" })).status, 403, "granting the ADMIN role is not an ADMIN's to do");
      assert.equal((await h.req(w.superAdmin, "patch", `/api/users/${w.employee.id}`, { role: "ADMIN" })).status, 404, "nor the platform's: an operational account does not exist for it");
    });

    test("an administrator who works somewhere has a MANAGER or EMPLOYEE account for it: that account checks in, the administrative one never does", async () => {
      const asEmployee = await h.createUser("EMPLOYEE", w.units.sales.id);
      assert.equal((await h.req(asEmployee, "post", "/api/attendance/check-in")).status, 201);
      assert.equal((await h.req(w.admin, "post", "/api/attendance/check-in")).status, 403);
    });
  });

  describe("everything else about attendance is as before", () => {
    test("GET /api/attendance/me: a MANAGER and an EMPLOYEE read their own; an ADMIN and a SUPER_ADMIN have no attendance of their own (403). GET /api/attendance: ADMIN and MANAGER; never the SUPER_ADMIN or an EMPLOYEE", async () => {
      for (const who of ["manager", "employee"]) {
        const res = await h.req(w[who], "get", "/api/attendance/me");
        assert.equal(res.status, 200, who);
        assert.equal(res.body.data.length, 0);
      }
      for (const who of ["superAdmin", "admin"]) assert.equal((await h.req(w[who], "get", "/api/attendance/me")).status, 403, who);
      assert.equal((await h.req(w.admin, "get", "/api/attendance")).status, 200);
      assert.equal((await h.req(w.superAdmin, "get", "/api/attendance")).status, 403);
      assert.equal((await h.req(w.manager, "get", "/api/attendance")).status, 200);
      assert.equal((await h.req(w.employee, "get", "/api/attendance")).status, 403);
    });

    test("a MANAGER cannot correct attendance (403); an ADMIN can, in their own Organization; the Phase 1 rules (one session per work date) still hold", async () => {
      const session = await h.seedSession(w.peer, { checkedInHoursAgo: 3 });
      const fix = { checkOutAt: new Date(session.checkInAt.getTime() + h.HOUR).toISOString(), reason: "Forgot to check out" };
      assert.equal((await h.req(w.manager, "patch", `/api/attendance/${session.id}`, fix)).status, 403);
      assert.equal((await h.req(w.employee, "patch", `/api/attendance/${session.id}`, fix)).status, 403);
      assert.equal((await h.req(w.admin, "patch", `/api/attendance/${session.id}`, fix)).status, 200);

      assert.equal((await h.req(w.outsider, "post", "/api/attendance/check-in")).status, 201);
      const again = await h.req(w.outsider, "post", "/api/attendance/check-in");
      assert.equal(again.status, 409, "a second session of the same work date is still refused");
    });

    test("a MANAGER's own sessions and their team's are visible to them; another unit's are not", async () => {
      const team = await h.seedSession(w.employee, { checkedInHoursAgo: 5, workedHours: 4 });
      const other = await h.seedSession(w.outsider, { checkedInHoursAgo: 5, workedHours: 4 });
      const list = await h.req(w.manager, "get", "/api/attendance?limit=100");
      const sessionIds = list.body.data.map((row) => row.id);
      assert.ok(sessionIds.includes(team.id));
      assert.ok(!sessionIds.includes(other.id));
    });
  });
});
