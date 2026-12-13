// WHO SEES WHICH SESSION (Phase 5), end to end with REAL check-ins. The approved rule: a manager sees a session when the unit it was RECORDED in (the snapshot) is in the manager's CURRENT
// subtree - their own sessions are always theirs. A transfer of the employee moves nothing: not to the new manager, not away from the old one. A session with NO snapshot (the
// history) is never judged by where its employee is now: the temporary fallback of Phase 4 is gone and these tests keep it gone. An ADMIN reads all of their Organization; the SUPER_ADMIN
// (a platform identity, Phase 10) reads none. A manager's team list is their OWN sessions plus the sessions of EMPLOYEES in their subtree - never another manager's (interpretation I1, the
// constant MANAGER_TEAM_ATTENDANCE_ROLES of utils/permissions.js). Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");
const { ageOpenSession } = require("./attendance-support");

describe("attendance visibility: the snapshot, intersected with the current subtree", () => {
  let w; // HQ > Sales (manager, employee, peer) > Team Alpha;  Ops (outsider, outsiderManager);  Empty
  let o;
  let team;
  let hqManager;
  let teamManager;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
    team = (await h.req(w.admin, "post", "/api/org-units", { name: "Team Alpha", parentId: w.units.sales.id })).body;
    hqManager = await h.createUser("MANAGER", w.units.hq.id);
    teamManager = await h.createUser("MANAGER", team.id);
  });

  const listed = async (actor, query = "") => (await h.req(actor, "get", `/api/attendance?limit=100${query}`)).body.data.map((s) => s.id);
  const checkIn = async (user) => {
    const res = await h.req(user, "post", "/api/attendance/check-in");
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id;
  };
  const transfer = (employee, unit) => h.req(w.admin, "post", `/api/users/${employee.id}/transfer`, { orgUnitId: unit.id });
  // a session of the HISTORY: no unit was ever recorded (back-dated: the database refuses a new session without one)
  let day = 0;
  const unrecorded = async (user) => {
    day += 1;
    return (await h.seedSession(user, { checkedInHoursAgo: 24 * (day + 2), workedHours: 3, unit: null })).id;
  };

  test("a manager sees the sessions RECORDED in the units of their subtree - their own unit's and its descendants' - and nobody else's", async () => {
    const inSales = await checkIn(w.employee);
    const inTeam = await checkIn(await h.createUser("EMPLOYEE", team.id));
    const inOps = await checkIn(w.outsider);
    const mine = await listed(w.manager);
    assert.ok(mine.includes(inSales) && mine.includes(inTeam), "Sales and Team Alpha");
    assert.ok(!mine.includes(inOps), "not Ops");
    assert.deepEqual((await listed(teamManager)).sort(), [inTeam], "Team Alpha's manager: Team Alpha only");
    assert.ok((await listed(hqManager)).includes(inSales) && (await listed(hqManager)).includes(inTeam) && !(await listed(hqManager)).includes(inOps), "HQ above Sales, not Ops (a root of its own)");
    assert.ok((await listed(w.outsiderManager)).includes(inOps));
  });

  test("AN EMPLOYEE'S TRANSFER MOVES NOTHING: the session stays with the unit it was recorded in - for the old manager, and not for the new one - and the next session is recorded in the new unit", async () => {
    const before = await checkIn(w.employee);
    await ageOpenSession(w.employee); // an ordinary session (a check-out within the accidental threshold would void it, and a voided session is listed nowhere)
    assert.equal((await h.req(w.employee, "post", "/api/attendance/check-out")).status, 200);
    assert.equal((await transfer(w.employee, w.units.ops)).status, 200);
    assert.ok((await listed(w.manager)).includes(before), "the old manager keeps the record of what happened in their unit");
    assert.ok(!(await listed(w.outsiderManager)).includes(before), "the new manager does not inherit the employee's past");
    // a colleague who is moved BEFORE checking in is recorded in the new unit, and then only the new manager sees it
    assert.equal((await transfer(w.peer, w.units.ops)).status, 200);
    const after = await checkIn(w.peer);
    assert.ok((await listed(w.outsiderManager)).includes(after));
    assert.ok(!(await listed(w.manager)).includes(after), "the old unit's manager has no claim on a session recorded in Ops");
  });

  test("TODAY'S rule is the CURRENT subtree: if the unit itself is moved to another branch, its sessions follow the unit's NEW manager, not the old one", async () => {
    const inTeam = await checkIn(await h.createUser("EMPLOYEE", team.id));
    assert.ok((await listed(w.manager)).includes(inTeam));
    assert.equal((await h.req(w.admin, "patch", `/api/org-units/${team.id}`, { parentId: w.units.ops.id })).status, 200);
    assert.ok(!(await listed(w.manager)).includes(inTeam), "Team Alpha left Sales' subtree");
    assert.ok((await listed(w.outsiderManager)).includes(inTeam), "and joined Ops'");
    assert.ok((await listed(teamManager)).includes(inTeam), "its own manager is unaffected");
  });

  test("a manager reassigned to another unit loses the units they left and gains the new ones; their OWN sessions stay theirs", async () => {
    const inSales = await checkIn(w.employee);
    const ownSession = await checkIn(w.manager);
    const inOps = await checkIn(w.outsider);
    assert.equal((await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.ops.id })).status, 200);
    const now = await listed(w.manager);
    assert.ok(!now.includes(inSales), "no retained access to a unit they no longer manage");
    assert.ok(now.includes(inOps), "the new unit's sessions");
    assert.ok(now.includes(ownSession), "their own session, recorded in the unit they left, is still theirs");
    assert.equal((await h.req(w.manager, "get", "/api/attendance/me")).body.data.length, 1);
  });

  test("the sessions of a DEACTIVATED unit stay visible to the manager above it (the subtree is the structure), and are not given to anyone else", async () => {
    const person = await h.createUser("EMPLOYEE", team.id);
    const inTeam = await checkIn(person);
    assert.equal((await h.req(w.admin, "post", `/api/users/${person.id}/transfer`, { orgUnitId: w.units.sales.id })).status, 200);
    await h.req(w.admin, "delete", `/api/users/${teamManager.id}`);
    assert.equal((await h.req(w.admin, "delete", `/api/org-units/${team.id}`)).status, 204);
    assert.ok((await listed(w.manager)).includes(inTeam), "the history of the unit is still its manager-above's");
    assert.ok(!(await listed(w.outsiderManager)).includes(inTeam));
  });

  describe("THE PHASE 4 FALLBACK IS GONE: a session with NO snapshot is never granted by where its employee is now", () => {
    test("no manager sees it - the employee's current manager, the manager above, a manager of any other unit - and a transfer changes nothing about that", async () => {
      const history = await unrecorded(w.employee);
      const managers = [w.manager, hqManager, w.outsiderManager, teamManager];
      for (const manager of managers) assert.ok(!(await listed(manager)).includes(history), `before: ${manager.id}`);
      assert.equal((await transfer(w.employee, w.units.ops)).status, 200);
      assert.equal((await transfer(w.employee, team)).status, 200);
      for (const manager of managers) assert.ok(!(await listed(manager)).includes(history), `after the transfers: ${manager.id}`);
      assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: history } })).orgUnitId, null, "and no transfer gave it a unit");
    });

    test("the employee reads it (their own history), an ADMIN reads it within their Organization, another Organization's people - and the platform identity - do not", async () => {
      const history = await unrecorded(w.employee);
      assert.ok(ids((await h.req(w.employee, "get", "/api/attendance/me?limit=100")).body.data).includes(history));
      assert.ok((await listed(w.admin)).includes(history), "ADMIN");
      assert.ok(!(await listed(o.admin)).includes(history));
      assert.ok(!(await listed(o.manager)).includes(history));
      for (const query of ["", `&organizationId=${w.organization.id}`, `&organizationId=${o.organization.id}`]) {
        const res = await h.req(w.superAdmin, "get", `/api/attendance?limit=100${query}`);
        assert.equal(res.status, 403, `a SUPER_ADMIN reads no attendance, whatever it asks for (${query || "no filter"})`);
        assert.equal(res.body.data, undefined);
      }
    });

    test("a MANAGER'S OWN session of the history is theirs (it is their data), whatever unit - or none - it was recorded in", async () => {
      const own = await unrecorded(w.manager);
      assert.ok((await listed(w.manager)).includes(own));
      assert.ok(!(await listed(hqManager)).includes(own), "but not their colleague above");
    });

    test("an administrator's page and total agree with what a manager's is: the count is of the same set, and a filter by employee never widens it", async () => {
      const visible = await checkIn(w.employee);
      await unrecorded(w.peer);
      await checkIn(w.outsider);
      const manager = await h.req(w.manager, "get", "/api/attendance?limit=100");
      assert.deepEqual(manager.body.data.map((s) => s.id), [visible]);
      assert.equal(manager.body.meta.total, 1);
      assert.equal((await h.req(w.manager, "get", `/api/attendance?userId=${w.outsider.id}`)).body.meta.total, 0, "an employee outside the subtree");
      assert.equal((await h.req(w.manager, "get", `/api/attendance?userId=${w.peer.id}`)).body.meta.total, 0, "an employee inside it, whose only session has no snapshot");
      assert.equal((await h.req(w.admin, "get", "/api/attendance?limit=100")).body.meta.total, 3);
    });
  });

  describe("a manager's team list is their own sessions plus the EMPLOYEES' of their subtree (interpretation I1)", () => {
    test("another manager's session recorded in the subtree is not listed - not for the manager above, not for the unit's own manager beside it; the owner and the ADMIN see it", async () => {
      const ofTeamManager = await checkIn(teamManager); // a MANAGER of Team Alpha, which is under Sales (w.manager) and HQ (hqManager)
      const ofEmployee = await checkIn(await h.createUser("EMPLOYEE", team.id));
      const ofSalesManager = await checkIn(w.manager);
      assert.ok((await listed(teamManager)).includes(ofTeamManager), "their own session is always theirs");
      for (const above of [w.manager, hqManager]) {
        const seen = await listed(above);
        assert.ok(!seen.includes(ofTeamManager), `${above.id}: another manager's session is not part of their team's attendance`);
        assert.ok(seen.includes(ofEmployee), "the employee of the subtree is");
      }
      assert.ok(!(await listed(hqManager)).includes(ofSalesManager), "nor the manager of Sales, for the manager above Sales");
      assert.ok((await listed(w.manager)).includes(ofSalesManager), "their own");
      const admin = await listed(w.admin);
      assert.ok([ofTeamManager, ofEmployee, ofSalesManager].every((id) => admin.includes(id)), "an ADMIN sees every session of the Organization");
      assert.equal((await h.req(w.manager, "get", `/api/attendance?userId=${teamManager.id}`)).body.meta.total, 0, "and filtering by that manager does not widen it");
    });
  });

  describe("Organization isolation", () => {
    test("an ADMIN and a manager never see another Organization's sessions, naming its Organization is refused (403), and a SUPER_ADMIN reads none: not all, not one Organization's", async () => {
      const mine = await checkIn(w.employee);
      const theirs = await checkIn(o.employee);
      const theirsHistory = await unrecorded(o.employee);
      for (const actor of [w.admin, w.manager, hqManager]) {
        const seen = await listed(actor);
        assert.ok(!seen.includes(theirs) && !seen.includes(theirsHistory), actor.role);
      }
      assert.equal((await h.req(w.admin, "get", `/api/attendance?organizationId=${o.organization.id}`)).status, 403);
      assert.equal((await h.req(w.manager, "get", `/api/attendance?organizationId=${o.organization.id}`)).status, 403);
      assert.equal((await h.req(w.superAdmin, "get", "/api/attendance?limit=100")).status, 403, "no unrestricted read through an empty filter");
      assert.equal((await h.req(w.superAdmin, "get", `/api/attendance?limit=100&organizationId=${o.organization.id}`)).status, 403, "nor one Organization's, by naming it");
      assert.ok((await listed(o.admin)).includes(theirs) && !(await listed(o.admin)).includes(mine));
    });

    test("an EMPLOYEE has no team list at all (403): only their own sessions", async () => {
      assert.equal((await h.req(w.employee, "get", "/api/attendance")).status, 403);
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 200);
    });
  });
});

function ids(rows) {
  return rows.map((r) => r.id);
}
