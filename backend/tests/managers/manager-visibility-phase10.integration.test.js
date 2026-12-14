// WHAT A MANAGER SEES OF OTHER PEOPLE (Phase 10, interpretations I1 and I6). Reading, not changing:
//   I6  a manager sees the ACCOUNT INFORMATION of every MANAGER of the Organization - { id, name, email, role, isActive } and nothing else: not where that manager works, not when the
//       account was made. The people of the manager's own unit subtree (and the manager themselves) are shown in full. Everything else in the Organization stays hidden, and so does
//       every other Organization.
//   I1  a manager's team attendance is their OWN sessions plus the sessions of the EMPLOYEES recorded in their current subtree: the sessions of other managers are not part of it.
// An EMPLOYEE still sees only themselves. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
const FULL_KEYS = ["createdAt", "email", "id", "isActive", "mustChangePassword", "name", "orgUnitId", "role", "updatedAt"];
const LIMITED_KEYS = ["email", "id", "isActive", "name", "role"];

describe("what a manager sees of other people: every manager's account information, the subtree's people in full, nothing else", () => {
  let w; // HQ > Sales (manager, employee, peer) ; Ops (outsider, outsiderManager) ; Empty
  let o; // another Organization (manager, employee, two admins)
  let team; // Sales > Team
  let teamEmployee; // an employee of Team (in the subtree)
  let subManager; // a MANAGER of Team (a manager INSIDE the subtree: still only the account information - I6 says "other managers", wherever they work)
  let emptyManager; // a MANAGER of Empty (a manager OUTSIDE the subtree)

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
    team = await h.createOrgUnit({ organizationId: w.organization.id, name: "Team", parentId: w.units.sales.id });
    teamEmployee = await h.createUser("EMPLOYEE", team.id);
    subManager = await h.createUser("MANAGER", team.id);
    emptyManager = await h.createUser("MANAGER", w.units.empty.id);
  });

  const list = async (actor, query = "") => {
    const res = await h.req(actor, "get", `/api/users${query}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const ids = (body) => body.data.map((u) => u.id).sort();
  const sorted = (...users) => users.map((u) => u.id).sort();
  const keys = (user) => Object.keys(user).sort();
  const answer = (res) => [res.status, res.body?.error?.code, res.body?.error?.message];

  describe("GET /api/users", () => {
    test("a manager lists themselves, the people of their subtree and EVERY manager of the Organization - nobody else: no administrator, no platform identity, no employee of another branch, nothing of another Organization", async () => {
      const body = await list(w.manager);
      assert.deepEqual(ids(body), sorted(w.manager, w.employee, w.peer, teamEmployee, subManager, w.outsiderManager, emptyManager));
      assert.equal(body.meta.total, 7);
      const hidden = [w.admin, w.superAdmin, w.outsider, o.admin, o.secondAdmin, o.manager, o.employee].map((u) => u.id);
      for (const id of hidden) assert.ok(!ids(body).includes(id), `${id} must not be listed`);
    });

    test("the shape: FULL for themselves and for the other people of their subtree, and ONLY { id, name, email, role, isActive } for EVERY other manager - the manager of a deeper unit of the subtree included (I6)", async () => {
      const body = await list(w.manager);
      const byId = new Map(body.data.map((u) => [u.id, u]));
      for (const user of [w.manager, w.employee, w.peer, teamEmployee]) {
        assert.deepEqual(keys(byId.get(user.id)), FULL_KEYS, `${user.role} ${user.id} is the caller or in the subtree and no manager: shown in full`);
      }
      for (const user of [subManager, w.outsiderManager, emptyManager]) {
        const view = byId.get(user.id);
        assert.deepEqual(keys(view), LIMITED_KEYS, `${user.id} is ANOTHER manager (in the subtree or elsewhere): account information only`);
        assert.deepEqual([view.name, view.email, view.role, view.isActive], [user.name, user.email, "MANAGER", true]);
        for (const field of ["orgUnitId", "mustChangePassword", "createdAt", "updatedAt", "organizationId", "passwordHash", "tokenVersion"]) assert.ok(!(field in view), field);
      }
      assert.equal(byId.get(w.manager.id).orgUnitId, w.units.sales.id);
      assert.ok(!("orgUnitId" in byId.get(subManager.id)), "the unit of a manager of the subtree is not shown either (I6: other managers' units)");
    });

    test("an inactive manager of another branch is listed too (the status is part of the account information); the unit is still not", async () => {
      await h.exec(`UPDATE "User" SET "isActive" = false WHERE id = '${w.outsiderManager.id}'`);
      const body = await list(w.manager, "?isActive=false");
      assert.deepEqual(ids(body), [w.outsiderManager.id]);
      assert.deepEqual(keys(body.data[0]), LIMITED_KEYS);
      assert.equal(body.data[0].isActive, false);
    });

    test("filters cannot be used to find out where a manager works: a unit outside the subtree reveals NOTHING, whatever the unit is (another branch, another Organization, unknown)", async () => {
      for (const unit of [w.units.ops, w.units.empty, w.units.hq, o.units.team, { id: UNKNOWN_ID }]) {
        const body = await list(w.manager, `?orgUnitId=${unit.id}`);
        assert.deepEqual(body.data, [], `orgUnitId ${unit.id}`);
        assert.equal(body.meta.total, 0);
      }
      const combined = await list(w.manager, `?orgUnitId=${w.units.empty.id}&role=MANAGER`);
      assert.deepEqual(combined.data, [], "even narrowed to the role that is otherwise listed");
      const inside = await list(w.manager, `?orgUnitId=${w.units.sales.id}`);
      assert.deepEqual(ids(inside), sorted(w.manager, w.employee, w.peer), "a unit of the subtree lists its people");
      assert.deepEqual(ids(await list(w.manager, `?orgUnitId=${team.id}`)), sorted(teamEmployee, subManager));
    });

    test("filtering by role: MANAGER lists every manager (every OTHER one limited, in the subtree or not); EMPLOYEE only the employees of the subtree; ADMIN and SUPER_ADMIN nobody", async () => {
      const managers = await list(w.manager, "?role=MANAGER");
      assert.deepEqual(ids(managers), sorted(w.manager, subManager, w.outsiderManager, emptyManager));
      assert.deepEqual(managers.data.filter((u) => LIMITED_KEYS.length === Object.keys(u).length).map((u) => u.id).sort(), sorted(subManager, w.outsiderManager, emptyManager));
      assert.deepEqual(ids(await list(w.manager, "?role=EMPLOYEE")), sorted(w.employee, w.peer, teamEmployee), "no employee of another branch");
      assert.deepEqual((await list(w.manager, "?role=ADMIN")).data, []);
      assert.deepEqual((await list(w.manager, "?role=SUPER_ADMIN")).data, []);
    });

    test("searching cannot reach what is hidden: by the name or the e-mail of an employee of another branch, of an administrator, of another Organization's people", async () => {
      for (const hiddenUser of [w.outsider, w.admin, w.superAdmin, o.employee, o.manager, o.admin]) {
        assert.deepEqual((await list(w.manager, `?search=${encodeURIComponent(hiddenUser.email)}`)).data, [], hiddenUser.email);
        assert.deepEqual((await list(w.manager, `?search=${encodeURIComponent(hiddenUser.name)}`)).data, [], hiddenUser.name);
      }
      const found = await list(w.manager, `?search=${encodeURIComponent(w.outsiderManager.email)}`);
      assert.deepEqual(ids(found), [w.outsiderManager.id], "a manager is found by e-mail");
      assert.deepEqual(keys(found.data[0]), LIMITED_KEYS);
    });

    test("pagination counts what the manager may see: meta.total is the same on every page, the pages do not overlap and together are the whole set", async () => {
      const everyone = await list(w.manager, "?limit=100");
      const seen = [];
      for (const page of [1, 2, 3, 4]) {
        const body = await list(w.manager, `?limit=2&page=${page}`);
        assert.equal(body.meta.total, 7, `page ${page}`);
        seen.push(...ids(body));
      }
      assert.equal(new Set(seen).size, seen.length, "no user on two pages");
      assert.deepEqual([...seen].sort(), ids(everyone));
      assert.equal((await list(w.manager, "?limit=2&page=4")).data.length, 1);
      assert.deepEqual((await list(w.manager, "?limit=2&page=5")).data, []);
    });

    test("naming another Organization is refused (403): a manager's Organization is the one their account says", async () => {
      const res = await h.req(w.manager, "get", `/api/users?organizationId=${o.organization.id}`);
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, "FORBIDDEN");
      assert.equal((await h.req(w.manager, "get", `/api/users?organizationId=${w.organization.id}`)).status, 200, "their own is harmless");
    });

    test("an EMPLOYEE cannot list anybody: 403 - and a manager's view does not leak through them (no unit, no role filter changes it)", async () => {
      for (const query of ["", "?role=MANAGER", `?orgUnitId=${w.units.sales.id}`, "?limit=100"]) {
        const res = await h.req(w.employee, "get", `/api/users${query}`);
        assert.equal(res.status, 403, query);
        assert.equal(res.body.error.code, "FORBIDDEN");
      }
    });
  });

  describe("GET /api/users/:id", () => {
    test("another manager of the Organization - of the subtree or not: 200 with the account information only; an employee of the subtree and themselves: in full (I6)", async () => {
      for (const other of [subManager, w.outsiderManager, emptyManager]) {
        const res = await h.req(w.manager, "get", `/api/users/${other.id}`);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual(keys(res.body), LIMITED_KEYS);
        assert.deepEqual([res.body.id, res.body.email, res.body.role], [other.id, other.email, "MANAGER"]);
      }
      for (const full of [w.manager, w.employee, teamEmployee]) {
        const res = await h.req(w.manager, "get", `/api/users/${full.id}`);
        assert.equal(res.status, 200);
        assert.deepEqual(keys(res.body), FULL_KEYS, full.id);
      }
    });

    test("everything else in the Organization is a 403 (an employee of another branch, an administrator); the platform identity and every other Organization's people are a 404 - the answer for an id that does not exist", async () => {
      for (const user of [w.outsider, w.admin]) {
        const res = await h.req(w.manager, "get", `/api/users/${user.id}`);
        assert.equal(res.status, 403, user.role);
        assert.equal(res.body.error.code, "FORBIDDEN");
      }
      const unknown = await h.req(w.manager, "get", `/api/users/${UNKNOWN_ID}`);
      assert.equal(unknown.status, 404);
      for (const user of [w.superAdmin, o.manager, o.employee, o.admin]) {
        const res = await h.req(w.manager, "get", `/api/users/${user.id}`);
        assert.deepEqual(answer(res), answer(unknown), `${user.role} of ${user.organizationId ?? "no Organization"}`);
      }
    });

    test("an EMPLOYEE reads themselves and nobody else - not a peer, not a manager, not the manager of their own unit", async () => {
      assert.equal((await h.req(w.employee, "get", `/api/users/${w.employee.id}`)).status, 200);
      for (const other of [w.peer, w.manager, w.outsiderManager, w.admin]) {
        const res = await h.req(w.employee, "get", `/api/users/${other.id}`);
        assert.equal(res.status, 403, other.role);
        assert.equal(res.body.error.code, "FORBIDDEN");
      }
      assert.equal((await h.req(w.employee, "get", `/api/users/${o.employee.id}`)).status, 404);
    });
  });

  describe("attendance: a manager's team attendance is their own sessions and the EMPLOYEES' of their subtree - the sessions of other managers are not part of it", () => {
    test("GET /api/attendance lists the manager's own sessions and the employees' of the subtree, and no other manager's - not one in the subtree, not one of another branch - nor an employee of another branch", async () => {
      const own = await h.seedSession(w.manager, { checkedInHoursAgo: 5, workedHours: 4 });
      const employee = await h.seedSession(w.employee, { checkedInHoursAgo: 6, workedHours: 4 });
      const deep = await h.seedSession(teamEmployee, { checkedInHoursAgo: 7, workedHours: 4 });
      await h.seedSession(subManager, { checkedInHoursAgo: 8, workedHours: 4 }); // a manager INSIDE the subtree: still not "an employee in my scope"
      await h.seedSession(w.outsiderManager, { checkedInHoursAgo: 9, workedHours: 4 });
      await h.seedSession(emptyManager, { checkedInHoursAgo: 10, workedHours: 4 });
      await h.seedSession(w.outsider, { checkedInHoursAgo: 11, workedHours: 4 });

      const res = await h.req(w.manager, "get", "/api/attendance?limit=100");
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.data.map((s) => s.id).sort(), [own.id, employee.id, deep.id].sort());
      assert.equal(res.body.meta.total, 3);
      assert.deepEqual([...new Set(res.body.data.map((s) => s.userId))].sort(), sorted(w.manager, w.employee, teamEmployee));
    });

    test("asking for another manager's sessions by id, or for a user outside the scope, returns nothing - not an error that tells who is where", async () => {
      await h.seedSession(subManager, { checkedInHoursAgo: 8, workedHours: 4 });
      await h.seedSession(w.outsiderManager, { checkedInHoursAgo: 9, workedHours: 4 });
      await h.seedSession(w.outsider, { checkedInHoursAgo: 11, workedHours: 4 });
      for (const user of [subManager, w.outsiderManager, w.outsider, o.employee]) {
        const res = await h.req(w.manager, "get", `/api/attendance?userId=${user.id}`);
        assert.equal(res.status, 200, `${user.role} ${user.id}: ${JSON.stringify(res.body)}`);
        assert.deepEqual(res.body.data, [], `${user.role} ${user.id}`);
        assert.equal(res.body.meta.total, 0);
      }
    });

    test("an administrator is the contrast: the whole Organization's attendance, managers included (and nothing of another Organization)", async () => {
      const mine = [
        await h.seedSession(w.manager, { checkedInHoursAgo: 5, workedHours: 4 }),
        await h.seedSession(w.employee, { checkedInHoursAgo: 6, workedHours: 4 }),
        await h.seedSession(subManager, { checkedInHoursAgo: 8, workedHours: 4 }),
        await h.seedSession(w.outsiderManager, { checkedInHoursAgo: 9, workedHours: 4 }),
        await h.seedSession(w.outsider, { checkedInHoursAgo: 11, workedHours: 4 }),
      ];
      await h.seedSession(o.employee, { checkedInHoursAgo: 5, workedHours: 4 });
      const res = await h.req(w.admin, "get", "/api/attendance?limit=100");
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data.map((s) => s.id).sort(), mine.map((s) => s.id).sort());
    });

    test("a manager's own history is theirs: GET /api/attendance/me lists their sessions and only theirs", async () => {
      const own = await h.seedSession(w.manager, { checkedInHoursAgo: 5, workedHours: 4 });
      await h.seedSession(w.employee, { checkedInHoursAgo: 6, workedHours: 4 });
      await h.seedSession(w.outsiderManager, { checkedInHoursAgo: 9, workedHours: 4 });
      const res = await h.req(w.manager, "get", "/api/attendance/me");
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data.map((s) => s.id), [own.id]);
    });
  });
});
