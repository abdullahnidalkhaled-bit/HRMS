// WHAT A MANAGER SEES (Phase 3; Phase 10 made another manager of the subtree the account information only, and the managers outside it invisible - tests/managers/manager-visibility-phase10). Visibility follows
// the CURRENT hierarchy and the manager's CURRENT assignment, read from the database on every request: the people of the
// manager's unit subtree (managers included), nothing of a sibling branch's employees, nothing of another Organization; a reassignment or a unit move changes it at once, with the same
// token and no cache in the way. Historical ATTENDANCE is the manager's current subtree intersected with the unit recorded on the session: a manager keeps no access to a unit
// they left, and a session does not follow the employee who moved. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

describe("manager visibility", () => {
  let w; // HQ > Sales (manager, employee, peer) > Team Alpha (teamManager, teamEmployee);  Ops (outsider, outsiderManager);  Empty
  let o;
  let team; // the unit "Team Alpha", a child of Sales
  let teamManager;
  let teamEmployee;
  let salesManager2; // a SECOND manager of Sales
  let hqManager;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
    team = (await h.req(w.admin, "post", "/api/org-units", { name: "Team Alpha", parentId: w.units.sales.id })).body;
    teamManager = await h.createUser("MANAGER", team.id);
    teamEmployee = await h.createUser("EMPLOYEE", team.id);
    salesManager2 = await h.createUser("MANAGER", w.units.sales.id);
    hqManager = await h.createUser("MANAGER", w.units.hq.id);
  });

  const ids = (res) => res.body.data.map((x) => x.id);
  const usersOf = async (actor) => ids(await h.req(actor, "get", "/api/users?limit=100"));
  const treeNames = async (actor) => {
    const names = (nodes) => nodes.flatMap((n) => [n.name, ...names(n.children)]);
    return names((await h.req(actor, "get", "/api/org-units/tree")).body).sort();
  };
  const assign = (manager, unit) => h.req(w.admin, "put", `/api/managers/${manager.id}/assignment`, { orgUnitId: unit.id });
  const sessionsOf = async (actor) => ids(await h.req(actor, "get", "/api/attendance?limit=100"));
  const sameSet = (a, b) => assert.deepEqual([...a].sort(), [...b].sort());
  const LIMITED_KEYS = ["email", "id", "isActive", "name", "role"]; // what a manager sees of ANOTHER manager of the subtree (decision I6; see manager-visibility-phase10)

  describe("the people of the subtree", () => {
    test("a manager sees their own unit - the employees AND the other managers - and every descendant unit, and themselves", async () => {
      sameSet(await usersOf(w.manager), [w.manager.id, salesManager2.id, w.employee.id, w.peer.id, teamManager.id, teamEmployee.id]);
      for (const seen of [w.employee, salesManager2, teamManager, teamEmployee]) assert.equal((await h.req(w.manager, "get", `/api/users/${seen.id}`)).status, 200, seen.role);
      for (const unseen of [hqManager, w.outsiderManager]) assert.equal((await h.req(w.manager, "get", `/api/users/${unseen.id}`)).status, 403, "a manager of the unit above, or of another branch");
    });

    test("a manager of the LEAF unit sees that unit's people only - not their parent's employees, not the manager of the parent unit, not the sibling branch's", async () => {
      sameSet(await usersOf(teamManager), [teamManager.id, teamEmployee.id]);
      assert.equal((await h.req(teamManager, "get", `/api/users/${w.manager.id}`)).status, 403, "the manager of the parent unit is above them: outside their scope");
      assert.equal((await h.req(teamManager, "get", `/api/users/${hqManager.id}`)).status, 403, "so is the manager of the root unit");
      assert.equal((await h.req(teamManager, "get", `/api/users/${w.employee.id}`)).status, 403, "an employee of the parent unit");
      assert.equal((await h.req(teamManager, "get", `/api/users/${w.outsider.id}`)).status, 403, "an employee of the sibling branch");
    });

    test("a manager of the ROOT unit sees the whole branch below it, managers of the child units included", async () => {
      sameSet(await usersOf(hqManager), [hqManager.id, w.manager.id, salesManager2.id, w.employee.id, w.peer.id, teamManager.id, teamEmployee.id]);
      assert.equal((await h.req(hqManager, "get", `/api/users/${w.outsiderManager.id}`)).status, 403, "the manager of another root unit is outside the branch");
    });

    test("a manager sees NOTHING of another branch's people - employees and managers - nor of the manager above, nor of the administrators (403 by id, absent from the list), and nothing of another Organization (404, absent)", async () => {
      const mine = await usersOf(w.manager);
      for (const outside of [w.outsider, w.outsiderManager, hqManager, w.admin]) {
        assert.ok(!mine.includes(outside.id), `${outside.role} ${outside.id} is not listed`);
        assert.equal((await h.req(w.manager, "get", `/api/users/${outside.id}`)).status, 403, outside.role);
      }
      for (const foreign of [o.manager, o.employee, o.admin]) {
        assert.ok(!mine.includes(foreign.id));
        assert.equal((await h.req(w.manager, "get", `/api/users/${foreign.id}`)).status, 404, `${foreign.role} of another Organization`);
      }
      assert.ok(!(await treeNames(w.manager)).some((n) => n === "Ops" || n === "Other HQ"));
    });

    test("the tree of a manager is their subtree: units, in the hierarchy, active ones only", async () => {
      assert.deepEqual(await treeNames(w.manager), ["Sales", "Team Alpha"]);
      assert.deepEqual(await treeNames(teamManager), ["Team Alpha"]);
      assert.deepEqual(await treeNames(hqManager), ["HQ", "Sales", "Team Alpha"]);
    });

    test("two managers of ONE unit see the same people, and each other - as account information only", async () => {
      sameSet(await usersOf(w.manager), await usersOf(salesManager2));
      for (const [viewer, other] of [[w.manager, salesManager2], [salesManager2, w.manager]]) {
        const res = await h.req(viewer, "get", `/api/users/${other.id}`);
        assert.equal(res.status, 200);
        assert.deepEqual(Object.keys(res.body).sort(), LIMITED_KEYS);
      }
    });

    test("seeing is not managing: a manager changes, creates, assigns and deactivates nobody they can see", async () => {
      for (const [method, path, body] of [
        ["patch", `/api/users/${w.employee.id}`, { name: "Renamed By A Manager" }],
        ["patch", `/api/users/${salesManager2.id}`, { role: "EMPLOYEE" }],
        ["delete", `/api/users/${w.peer.id}`],
        ["post", "/api/users", { name: "Hire", email: "hire@hr.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id }],
        ["put", `/api/managers/${salesManager2.id}/assignment`, { orgUnitId: w.units.empty.id }],
        ["get", `/api/managers/${salesManager2.id}/assignments`],
      ]) {
        assert.equal((await h.req(w.manager, method, path, body)).status, 403, `${method} ${path}`);
      }
    });
  });

  describe("a reassignment changes visibility AT ONCE, with the same token, and leaves nothing stale", () => {
    test("moved from Sales to Ops: the next request shows Ops and not Sales - users, single user, tree", async () => {
      const token = w.manager.token;
      const before = await usersOf(w.manager);
      assert.ok(before.includes(w.employee.id));
      assert.deepEqual(await treeNames(w.manager), ["Sales", "Team Alpha"]); // the manager's tree has just been read
      assert.equal((await assign(w.manager, w.units.ops)).status, 200);

      assert.equal(w.manager.token, token, "the same token: nothing was reissued");
      sameSet(await usersOf(w.manager), [w.manager.id, w.outsider.id, w.outsiderManager.id]);
      assert.equal((await h.req(w.manager, "get", `/api/users/${w.employee.id}`)).status, 403, "the former colleague is outside now");
      assert.equal((await h.req(w.manager, "get", `/api/users/${salesManager2.id}`)).status, 403, "so is the manager who stayed in Sales");
      const newColleague = await h.req(w.manager, "get", `/api/users/${w.outsiderManager.id}`);
      assert.equal(newColleague.status, 200, "the manager of the new unit is inside");
      assert.deepEqual(Object.keys(newColleague.body).sort(), LIMITED_KEYS);
      assert.equal((await h.req(w.manager, "get", `/api/users/${w.outsider.id}`)).status, 200, "and the new ones inside");
      assert.deepEqual(await treeNames(w.manager), ["Ops"]);
      assert.equal((await h.req(w.manager, "get", `/api/org-units/${w.units.sales.id}`)).status, 403);
      assert.equal((await h.req(w.manager, "get", `/api/org-units/${w.units.ops.id}`)).status, 200);
    });

    test("the managers who stayed see no change, and the employees of the old unit are seen by the manager who is still there", async () => {
      await assign(w.manager, w.units.ops);
      sameSet(await usersOf(salesManager2), [salesManager2.id, w.employee.id, w.peer.id, teamManager.id, teamEmployee.id]);
      sameSet(await usersOf(w.outsiderManager), [w.outsiderManager.id, w.outsider.id, w.manager.id]);
    });

    test("through the ordinary user update, too, and for a promoted employee: the first request after the change already sees the new scope", async () => {
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.manager.id}`, { orgUnitId: w.units.empty.id })).status, 200);
      sameSet(await usersOf(w.manager), [w.manager.id]);
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.peer.id}`, { role: "MANAGER" })).status, 200);
      assert.equal((await h.req(w.peer, "get", "/api/users")).status, 401, "the old token ended with the role change");
      const fresh = await h.freshToken(w.peer);
      assert.ok((await h.call(fresh, "get", "/api/users?limit=100")).body.data.some((u) => u.id === w.employee.id), "a promoted employee sees the unit they manage");
    });

    test("a deactivated manager sees nothing at all (401), the people they saw are untouched, and a re-activated one sees the CURRENT scope", async () => {
      const employeeBefore = JSON.stringify(await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } }));
      await h.req(w.admin, "delete", `/api/users/${w.manager.id}`);
      assert.equal((await h.req(w.manager, "get", "/api/users")).status, 401);
      assert.equal(JSON.stringify(await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } })), employeeBefore);
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.manager.id}`, { isActive: true, orgUnitId: w.units.ops.id })).status, 200);
      sameSet(ids(await h.call(await h.freshToken(w.manager), "get", "/api/users?limit=100")), [w.manager.id, w.outsider.id, w.outsiderManager.id]);
    });

    test("the administrators' CACHED tree follows a hierarchy change at once, and a manager reassignment never needs it", async () => {
      assert.ok((await treeNames(w.admin)).includes("Team Alpha")); // cached now
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${team.id}`, { parentId: w.units.ops.id })).status, 200);
      const after = await h.req(w.admin, "get", "/api/org-units/tree");
      const names = (nodes) => nodes.map((n) => [n.name, names(n.children)]);
      assert.deepEqual(names(after.body).find(([n]) => n === "Ops"), ["Ops", [["Team Alpha", []]]], "Team Alpha is below Ops in the very next read");
      assert.equal((await assign(w.manager, w.units.empty)).status, 200);
      assert.deepEqual(names((await h.req(w.admin, "get", "/api/org-units/tree")).body).find(([n]) => n === "Ops"), ["Ops", [["Team Alpha", []]]]);
    });
  });

  describe("a change of the HIERARCHY changes what managers see, at once", () => {
    test("a unit moved under another branch leaves the old managers' subtree and joins the new one's", async () => {
      assert.ok((await usersOf(w.manager)).includes(teamEmployee.id));
      assert.equal((await h.req(w.admin, "patch", `/api/org-units/${team.id}`, { parentId: w.units.ops.id })).status, 200);
      assert.ok(!(await usersOf(w.manager)).includes(teamEmployee.id), "Sales' manager no longer sees Team Alpha");
      assert.ok(!(await usersOf(hqManager)).includes(teamEmployee.id), "nor does HQ's: Ops is a different root");
      assert.ok((await usersOf(w.outsiderManager)).includes(teamEmployee.id), "Ops' manager does");
      assert.ok((await usersOf(w.outsiderManager)).includes(teamManager.id), "with its manager");
      assert.deepEqual(await treeNames(w.manager), ["Sales"]);
    });

    test("a unit moved to the top becomes its own branch; moved back it returns to the old manager's view", async () => {
      await h.req(w.admin, "patch", `/api/org-units/${w.units.sales.id}`, { parentId: null });
      assert.ok(!(await usersOf(hqManager)).includes(w.employee.id));
      await h.req(w.admin, "patch", `/api/org-units/${w.units.sales.id}`, { parentId: w.units.hq.id });
      assert.ok((await usersOf(hqManager)).includes(w.employee.id));
    });

    test("a DEACTIVATED unit leaves the tree and takes no new assignment, while its former employees stay visible to the managers above (history, as decided in Phase 1)", async () => {
      await h.req(w.admin, "delete", `/api/users/${teamEmployee.id}`);
      await h.req(w.admin, "delete", `/api/users/${teamManager.id}`);
      assert.equal((await h.req(w.admin, "delete", `/api/org-units/${team.id}`)).status, 204);
      assert.deepEqual(await treeNames(w.manager), ["Sales"]);
      assert.equal((await assign(salesManager2, team)).status, 400, "no new assignment into it");
      assert.ok((await h.req(w.manager, "get", `/api/users?isActive=false&limit=100`)).body.data.some((u) => u.id === teamEmployee.id), "the former employee is still visible");
    });
  });

  describe("historical attendance: the manager's CURRENT subtree intersected with the unit recorded on the session", () => {
    // A session of `user`, recorded in `unit` (the snapshot the service writes at check-in: here the fixture writes it at INSERT - the snapshot is immutable afterwards), or with NO
    // unit snapshot (unit = null: the shape of a session of the history, whose unit was never recorded).
    let day = 0;
    async function session(user, unit) {
      day += 1;
      return (await h.seedSession(user, { checkedInHoursAgo: 24 * (day + 1), workedHours: 4, unit: unit ?? null })).id;
    }
    const salesUnit = () => ({ id: w.units.sales.id, organizationId: w.organization.id });
    const opsUnit = () => ({ id: w.units.ops.id, organizationId: w.organization.id });
    const teamUnit = () => ({ id: team.id, organizationId: w.organization.id });

    test("a session recorded in a unit of the manager's subtree is visible to them - a descendant unit's too - and not to the manager of another branch", async () => {
      const inSales = await session(w.employee, salesUnit());
      const inTeam = await session(teamEmployee, teamUnit());
      const inOps = await session(w.outsider, opsUnit());
      const mine = await sessionsOf(w.manager);
      assert.ok(mine.includes(inSales) && mine.includes(inTeam));
      assert.ok(!mine.includes(inOps));
      assert.ok((await sessionsOf(w.outsiderManager)).includes(inOps));
      assert.ok(!(await sessionsOf(w.outsiderManager)).includes(inSales));
    });

    test("THE SESSION DOES NOT FOLLOW THE EMPLOYEE: after the employee moves to Ops, the old session is still the Sales managers' and is NOT the Ops manager's", async () => {
      const recorded = await session(w.employee, salesUnit());
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { orgUnitId: w.units.ops.id })).status, 200);
      assert.ok((await sessionsOf(w.manager)).includes(recorded), "the unit it was recorded in is still the Sales manager's");
      assert.ok((await sessionsOf(hqManager)).includes(recorded), "and HQ's, above it");
      assert.ok(!(await sessionsOf(w.outsiderManager)).includes(recorded), "the Ops manager does not inherit the past of an employee who just arrived");
    });

    test("PHASE 5: a session with NO unit snapshot (every row of the history) is NEVER a manager's - not the unit its employee is in now, not any unit: the Phase 4 fallback is gone", async () => {
      const legacy = await session(w.employee, null);
      for (const manager of [w.manager, hqManager, w.outsiderManager, salesManager2]) assert.ok(!(await sessionsOf(manager)).includes(legacy), `${manager.id}: not visible`);
      await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { orgUnitId: w.units.ops.id });
      for (const manager of [w.manager, hqManager, w.outsiderManager, salesManager2]) assert.ok(!(await sessionsOf(manager)).includes(legacy), `${manager.id}: still not visible after the employee moved`);
      assert.ok((await sessionsOf(w.admin)).includes(legacy), "an ADMIN reads it, within their Organization");
      assert.equal((await h.req(w.superAdmin, "get", "/api/attendance?limit=100")).status, 403, "a SUPER_ADMIN (platform identity) reads no attendance at all");
    });

    test("A MANAGER KEEPS NO ACCESS TO A UNIT THEY LEFT: reassigned from Sales to Ops, they stop seeing Sales' sessions and start seeing Ops'", async () => {
      const inSales = await session(w.employee, salesUnit());
      const legacySales = await session(w.peer, null);
      const inOps = await session(w.outsider, opsUnit());
      assert.ok((await sessionsOf(w.manager)).includes(inSales));
      assert.ok(!(await sessionsOf(w.manager)).includes(legacySales), "an unrecorded session was never theirs");
      assert.equal((await assign(w.manager, w.units.ops)).status, 200);
      const now = await sessionsOf(w.manager);
      assert.ok(!now.includes(inSales) && !now.includes(legacySales), "the former unit's past is not theirs any more");
      assert.ok(now.includes(inOps), "the new unit's is");
      assert.ok((await sessionsOf(salesManager2)).includes(inSales), "and it stays with the managers who are still there");
    });

    test("a manager's OWN sessions are always theirs, whatever unit they were recorded in", async () => {
      const own = await session(w.manager, opsUnit()); // recorded under another unit: a session of the manager is still the manager's
      assert.ok((await sessionsOf(w.manager)).includes(own));
      await assign(w.manager, w.units.empty);
      assert.ok((await sessionsOf(w.manager)).includes(own));
    });

    test("nothing of this alters a snapshot: every Attendance row is byte for byte what it was after reassignments, moves and deactivations", async () => {
      await session(w.employee, salesUnit());
      await session(teamEmployee, teamUnit());
      await session(w.outsider, null);
      const before = JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }));
      await assign(w.manager, w.units.ops);
      await h.req(w.admin, "patch", `/api/org-units/${team.id}`, { parentId: w.units.ops.id });
      await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { orgUnitId: w.units.empty.id });
      await h.req(w.admin, "delete", `/api/users/${salesManager2.id}`);
      assert.equal(JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })), before);
    });

    test("an ADMIN is not subject to it: they see their whole Organization, whatever the snapshot; a SUPER_ADMIN sees none of it (403) and another Organization's ADMIN sees none of these", async () => {
      const a = await session(w.employee, salesUnit());
      const b = await session(w.outsider, opsUnit());
      const c = await session(w.peer, null);
      const seen = await sessionsOf(w.admin);
      for (const id of [a, b, c]) assert.ok(seen.includes(id));
      assert.equal((await h.req(w.superAdmin, "get", "/api/attendance?limit=100")).status, 403);
      assert.ok(!(await sessionsOf(o.admin)).includes(a), "another Organization's ADMIN sees none of them");
    });

    test("the filters narrow what a manager sees, never widen it: ?userId= of an employee outside the subtree is empty", async () => {
      await session(w.outsider, opsUnit());
      const res = await h.req(w.manager, "get", `/api/attendance?userId=${w.outsider.id}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.meta.total, 0);
    });
  });
});
