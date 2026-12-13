// WHAT A TRANSFER DOES TO WHAT PEOPLE SEE (Phase 4). A manager's view follows the CURRENT hierarchy and the employee's CURRENT unit, read from the database on every request: the
// transfer takes effect at once, with the same tokens and no cache in the way - the old manager stops seeing the employee, the new one starts. Historical ATTENDANCE is a
// different thing: a session belongs to the unit recorded ON it (the snapshot), intersected with the manager's current subtree; a transfer neither alters a session nor moves it to
// the new manager. Sessions that have no snapshot yet (it is written from Phase 5 on) fall back to the employee's current unit: that interim rule is pinned here, labelled as what
// it is - NOT a historical snapshot. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

describe("employee transfer: visibility", () => {
  let w; // HQ > Sales (manager, employee, peer) > Team Alpha (teamManager);  Ops (outsider, outsiderManager);  Empty
  let o;
  let team; // "Team Alpha", a child of Sales
  let teamManager;
  let hqManager;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
    team = (await h.req(w.admin, "post", "/api/org-units", { name: "Team Alpha", parentId: w.units.sales.id })).body;
    teamManager = await h.createUser("MANAGER", team.id);
    hqManager = await h.createUser("MANAGER", w.units.hq.id);
  });

  const ids = (res) => res.body.data.map((x) => x.id);
  const usersOf = async (actor) => ids(await h.req(actor, "get", "/api/users?limit=100"));
  const sessionsOf = async (actor) => ids(await h.req(actor, "get", "/api/attendance?limit=100"));
  const transfer = (employee, unit, actor = w.admin) => h.req(actor, "post", `/api/users/${employee.id}/transfer`, { orgUnitId: unit.id });
  const canSee = async (actor, user) => (await h.req(actor, "get", `/api/users/${user.id}`)).status === 200;

  describe("the people a manager sees, at once", () => {
    test("the OLD manager loses the employee and the NEW manager gains them - same tokens, the very next request: the list, the single user and the tree", async () => {
      assert.equal(await canSee(w.manager, w.employee), true);
      assert.equal(await canSee(w.outsiderManager, w.employee), false);
      const tokens = [w.manager.token, w.outsiderManager.token];
      assert.equal((await transfer(w.employee, w.units.ops)).status, 200);

      assert.deepEqual([w.manager.token, w.outsiderManager.token], tokens, "nothing was reissued");
      assert.ok(!(await usersOf(w.manager)).includes(w.employee.id), "Sales' manager no longer lists the employee");
      assert.equal((await h.req(w.manager, "get", `/api/users/${w.employee.id}`)).status, 403);
      assert.ok((await usersOf(w.outsiderManager)).includes(w.employee.id), "Ops' manager lists them now");
      assert.equal((await h.req(w.outsiderManager, "get", `/api/users/${w.employee.id}`)).status, 200);
      const [own] = (await h.req(w.employee, "get", "/api/org-units/tree")).body;
      assert.equal(own.id, w.units.ops.id, "and the employee's own tree is their new unit");
    });

    test("the same through the ordinary user update: the first request after the change already shows the new scope", async () => {
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { orgUnitId: w.units.ops.id })).status, 200);
      assert.ok(!(await usersOf(w.manager)).includes(w.employee.id));
      assert.ok((await usersOf(w.outsiderManager)).includes(w.employee.id));
    });

    test("a transfer INSIDE a manager's subtree changes nothing for that manager, and gives the new unit's manager the employee; the manager above keeps seeing them in both", async () => {
      assert.ok((await usersOf(w.manager)).includes(w.employee.id));
      assert.ok(!(await usersOf(teamManager)).includes(w.employee.id));
      assert.equal((await transfer(w.employee, team)).status, 200);
      for (const manager of [w.manager, hqManager, teamManager]) assert.ok((await usersOf(manager)).includes(w.employee.id), manager.role);
      assert.equal((await transfer(w.employee, w.units.sales)).status, 200);
      assert.ok(!(await usersOf(teamManager)).includes(w.employee.id), "and back: the Team's manager loses them");
      assert.ok((await usersOf(w.manager)).includes(w.employee.id));
    });

    test("the OTHER branches are not touched: the colleagues stay where they are and stay visible to the same people", async () => {
      const [salesBefore, opsBefore] = [await usersOf(w.manager), await usersOf(w.outsiderManager)];
      await transfer(w.employee, w.units.ops);
      assert.deepEqual((await usersOf(w.manager)).sort(), salesBefore.filter((x) => x !== w.employee.id).sort());
      assert.deepEqual((await usersOf(w.outsiderManager)).sort(), [...opsBefore, w.employee.id].sort());
      for (const unchanged of [w.peer, w.outsider]) assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: unchanged.id } })).orgUnitId, unchanged.id === w.peer.id ? w.units.sales.id : w.units.ops.id);
    });

    test("another Organization stays blocked: its managers see none of this, and nothing can move an employee into or out of it", async () => {
      await transfer(w.employee, w.units.ops);
      assert.ok(!(await usersOf(o.manager)).includes(w.employee.id));
      assert.equal((await h.req(o.manager, "get", `/api/users/${w.employee.id}`)).status, 404);
      // the Organization's ADMIN: a unit of the other Organization does not exist for them (400), and neither does that Organization's employee (404)
      assert.equal((await transfer(w.employee, o.units.team)).status, 400);
      assert.equal((await transfer(o.employee, w.units.ops)).status, 404);
      assert.equal((await transfer(o.employee, w.units.ops, o.admin)).status, 400);
      // Phase 10: the platform identity moves nobody anywhere (403), whichever Organization it names
      assert.equal((await transfer(w.employee, o.units.team, w.superAdmin)).status, 403);
      assert.equal((await transfer(o.employee, w.units.ops, w.superAdmin)).status, 403);
      assert.equal((await h.req(o.admin, "get", `/api/users/${w.employee.id}`)).status, 404);
    });

    test("an inactive manager sees nothing at all, and a transfer by an administrator does not depend on any manager", async () => {
      await h.req(w.admin, "delete", `/api/users/${w.manager.id}`);
      assert.equal((await transfer(w.employee, w.units.ops)).status, 200);
      assert.equal((await h.req(w.manager, "get", "/api/users")).status, 401);
    });
  });

  describe("historical attendance: the unit recorded on the session, intersected with the manager's CURRENT subtree", () => {
    // A session of `user`, recorded in `unit` (the snapshot the service writes at check-in: here the fixture writes it at INSERT - the snapshot is immutable afterwards), or with NO
    // unit snapshot (unit = null: the shape of a session of the history, whose unit was never recorded).
    let day = 0;
    async function session(user, unit) {
      day += 1;
      return (await h.seedSession(user, { checkedInHoursAgo: 24 * (day + 1), workedHours: 4, unit: unit ?? null })).id;
    }
    const unitOf = (unit) => ({ id: unit.id, organizationId: w.organization.id });

    test("THE SESSION DOES NOT FOLLOW THE EMPLOYEE: after the transfer the old session is still the Sales manager's and is NOT the new manager's; the session recorded in the new unit is the new manager's alone", async () => {
      const before = await session(w.employee, unitOf(w.units.sales));
      assert.equal((await transfer(w.employee, w.units.ops)).status, 200);
      const after = await session(w.employee, unitOf(w.units.ops)); // what Phase 5 will record at check-in: the unit the employee is in then
      const [salesManager, opsManager] = [await sessionsOf(w.manager), await sessionsOf(w.outsiderManager)];
      assert.ok(salesManager.includes(before) && !salesManager.includes(after), "Sales' manager: the past of their unit, not the present of somebody else's");
      assert.ok(opsManager.includes(after) && !opsManager.includes(before), "Ops' manager: the sessions recorded in their unit, not the past of an employee who just arrived");
      assert.ok((await sessionsOf(hqManager)).includes(before), "and the manager above Sales sees what was recorded in Sales");
    });

    test("a manager keeps access to a unit's past only while the unit is in their CURRENT subtree: reassigned away, the old sessions are gone for them", async () => {
      const inSales = await session(w.employee, unitOf(w.units.sales));
      await transfer(w.employee, w.units.ops);
      assert.ok((await sessionsOf(w.manager)).includes(inSales));
      assert.equal((await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.empty.id })).status, 200);
      assert.ok(!(await sessionsOf(w.manager)).includes(inSales), "no retained access to a unit they left");
    });

    test("the employee's own attendance is theirs wherever they are, and an ADMIN sees everything of their Organization - a SUPER_ADMIN nothing (Phase 10: 403)", async () => {
      const mine = await session(w.employee, unitOf(w.units.sales));
      await transfer(w.employee, w.units.ops);
      assert.ok(ids(await h.req(w.employee, "get", "/api/attendance/me?limit=100")).includes(mine));
      assert.ok((await sessionsOf(w.admin)).includes(mine));
      assert.equal((await h.req(w.superAdmin, "get", "/api/attendance?limit=100")).status, 403);
      assert.ok(!(await sessionsOf(o.admin)).includes(mine));
    });

    test("a transfer never alters an Attendance row: every session is byte for byte what it was, snapshot or none", async () => {
      await session(w.employee, unitOf(w.units.sales));
      await session(w.employee, null);
      await session(w.peer, unitOf(w.units.sales));
      const before = JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } }));
      await transfer(w.employee, w.units.ops);
      await transfer(w.employee, team);
      await h.req(w.admin, "patch", `/api/users/${w.peer.id}`, { orgUnitId: w.units.empty.id });
      assert.equal(JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })), before);
    });

    test("PHASE 5 REMOVED THE INTERIM RULE: a session with NO unit recorded (every row of the history) is visible to NO manager - before the transfer, after it, to the old unit's manager or the new one's - and no transfer gives it a snapshot", async () => {
      const unrecorded = await session(w.employee, null);
      for (const manager of [w.manager, w.outsiderManager, hqManager]) assert.ok(!(await sessionsOf(manager)).includes(unrecorded), `before the transfer: ${manager.id}`);
      await transfer(w.employee, w.units.ops);
      for (const manager of [w.manager, w.outsiderManager, hqManager]) assert.ok(!(await sessionsOf(manager)).includes(unrecorded), `after the transfer: ${manager.id} (it no longer follows the employee)`);
      assert.ok((await sessionsOf(w.admin)).includes(unrecorded), "an ADMIN still reads it");
      assert.equal((await h.req(w.superAdmin, "get", "/api/attendance?limit=100")).status, 403, "a SUPER_ADMIN (platform identity) reads no attendance at all");
      const [row] = await h.sql(`SELECT "orgUnitId" FROM "Attendance" WHERE "id" = $1`, unrecorded);
      assert.equal(row.orgUnitId, null, "and the row itself was not given a unit by the transfer: an unknown unit stays unknown");
    });
  });
});
