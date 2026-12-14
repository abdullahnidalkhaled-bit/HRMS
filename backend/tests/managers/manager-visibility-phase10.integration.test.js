// WHAT A MANAGER SEES OF OTHER PEOPLE (Phase 10, interpretations I1 and I6). Reading, not changing:
//   I6  a manager sees the people of their OWN UNIT and of the units BELOW it. Another MANAGER among them - in the same unit or in a descendant unit - is shown as ACCOUNT INFORMATION
//       only, { id, name, email, role, isActive }: not where that manager works, not when the account was made. The manager themselves and the non-managers of the subtree are shown in
//       full. A manager of an ancestor unit, of a sibling unit, of another branch or of another Organization is not seen at all: absent from the list and from its total, 403 by id.
//   I1  a manager's team attendance is their OWN sessions plus the sessions of the EMPLOYEES recorded in their current subtree: the sessions of other managers are not part of it.
// An EMPLOYEE still sees only themselves. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
const FULL_KEYS = ["createdAt", "email", "id", "isActive", "mustChangePassword", "name", "orgUnitId", "role", "updatedAt"];
const LIMITED_KEYS = ["email", "id", "isActive", "name", "role"];

describe("what a manager sees of other people: the people of their own unit and the units below it - other managers as account information only - and nobody else", () => {
  let w; // HQ > Sales (manager, employee, peer) ; Ops (outsider, outsiderManager) ; Empty
  let o; // another Organization (manager, employee, two admins)
  let team; // Sales > Team
  let teamEmployee; // an employee of Team (in the subtree)
  let subManager; // a MANAGER of Team: a manager of a DESCENDANT unit - visible, as account information only
  let coManager; // a second MANAGER of Sales: a manager of the caller's OWN unit - visible, as account information only
  let ancestorManager; // a MANAGER of HQ, the parent of Sales: an ANCESTOR unit - not visible
  let siblingManager; // a MANAGER of Support, a child of HQ like Sales: a SIBLING unit - not visible
  let emptyManager; // a MANAGER of Empty: another branch - not visible

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
    team = await h.createOrgUnit({ organizationId: w.organization.id, name: "Team", parentId: w.units.sales.id });
    const support = await h.createOrgUnit({ organizationId: w.organization.id, name: "Support", parentId: w.units.hq.id });
    teamEmployee = await h.createUser("EMPLOYEE", team.id);
    subManager = await h.createUser("MANAGER", team.id);
    coManager = await h.createUser("MANAGER", w.units.sales.id);
    ancestorManager = await h.createUser("MANAGER", w.units.hq.id);
    siblingManager = await h.createUser("MANAGER", support.id);
    emptyManager = await h.createUser("MANAGER", w.units.empty.id);
  });

  // the managers a manager of Sales must NOT see: ancestor, sibling, two other branches (and, below, another Organization's)
  const hiddenManagers = () => [ancestorManager, siblingManager, w.outsiderManager, emptyManager];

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
    test("a manager lists themselves and the people of their own unit and the units below it - the other managers there included - and NOBODY else: no manager of an ancestor, sibling or other branch, no administrator, no platform identity, no employee of another branch, nothing of another Organization", async () => {
      const body = await list(w.manager);
      assert.deepEqual(ids(body), sorted(w.manager, coManager, w.employee, w.peer, teamEmployee, subManager));
      assert.equal(body.meta.total, 6);
      const hidden = [...hiddenManagers(), w.admin, w.superAdmin, w.outsider, o.admin, o.secondAdmin, o.manager, o.employee].map((u) => u.id);
      for (const id of hidden) assert.ok(!ids(body).includes(id), `${id} must not be listed`);
    });

    test("the shape: FULL for themselves and for the other people of their subtree, and ONLY { id, name, email, role, isActive } for every OTHER manager of it - the one of their own unit and the one of a deeper unit", async () => {
      const body = await list(w.manager);
      const byId = new Map(body.data.map((u) => [u.id, u]));
      for (const user of [w.manager, w.employee, w.peer, teamEmployee]) {
        assert.deepEqual(keys(byId.get(user.id)), FULL_KEYS, `${user.role} ${user.id} is the caller or in the subtree and no manager: shown in full`);
      }
      for (const user of [coManager, subManager]) {
        const view = byId.get(user.id);
        assert.deepEqual(keys(view), LIMITED_KEYS, `${user.id} is ANOTHER manager of the subtree: account information only`);
        assert.deepEqual([view.name, view.email, view.role, view.isActive], [user.name, user.email, "MANAGER", true]);
        for (const field of ["orgUnitId", "mustChangePassword", "createdAt", "updatedAt", "organizationId", "passwordHash", "tokenVersion"]) assert.ok(!(field in view), field);
      }
      for (const user of hiddenManagers()) assert.ok(!byId.has(user.id), `${user.id} (outside the subtree) is not in the list at all`);
      assert.equal(byId.get(w.manager.id).orgUnitId, w.units.sales.id);
    });

    test("an inactive manager of the subtree is listed (the status is part of the account information); an inactive manager of another branch is NOT, so the status filter cannot reach them", async () => {
      await h.exec(`UPDATE "User" SET "isActive" = false WHERE id IN ('${w.outsiderManager.id}', '${ancestorManager.id}', '${subManager.id}')`);
      const body = await list(w.manager, "?isActive=false");
      assert.deepEqual(ids(body), [subManager.id]);
      assert.deepEqual(keys(body.data[0]), LIMITED_KEYS);
      assert.equal(body.data[0].isActive, false);
      assert.equal(body.meta.total, 1);
    });

    test("filters cannot be used to find out where a manager works: a unit outside the subtree reveals NOTHING, whatever the unit is (an ancestor, a sibling, another branch, another Organization, unknown)", async () => {
      for (const unit of [w.units.hq, w.units.ops, w.units.empty, o.units.team, { id: UNKNOWN_ID }]) {
        for (const role of ["", "&role=MANAGER"]) {
          const body = await list(w.manager, `?orgUnitId=${unit.id}${role}`);
          assert.deepEqual(body.data, [], `orgUnitId ${unit.id}${role}`);
          assert.equal(body.meta.total, 0);
        }
      }
      const inside = await list(w.manager, `?orgUnitId=${w.units.sales.id}`);
      assert.deepEqual(ids(inside), sorted(w.manager, coManager, w.employee, w.peer), "a unit of the subtree lists its people, the manager beside the caller included");
      assert.deepEqual(ids(await list(w.manager, `?orgUnitId=${team.id}`)), sorted(teamEmployee, subManager));
    });

    test("filtering by role: MANAGER lists the managers of the subtree only (every OTHER one limited); EMPLOYEE only the employees of the subtree; ADMIN and SUPER_ADMIN nobody", async () => {
      const managers = await list(w.manager, "?role=MANAGER");
      assert.deepEqual(ids(managers), sorted(w.manager, coManager, subManager));
      assert.equal(managers.meta.total, 3);
      assert.deepEqual(managers.data.filter((u) => LIMITED_KEYS.length === Object.keys(u).length).map((u) => u.id).sort(), sorted(coManager, subManager));
      assert.deepEqual(ids(await list(w.manager, "?role=EMPLOYEE")), sorted(w.employee, w.peer, teamEmployee), "no employee of another branch");
      assert.deepEqual((await list(w.manager, "?role=ADMIN")).data, []);
      assert.deepEqual((await list(w.manager, "?role=SUPER_ADMIN")).data, []);
    });

    test("searching cannot reach what is hidden: by the name or the e-mail of a manager outside the subtree, of an employee of another branch, of an administrator, of another Organization's people", async () => {
      for (const hiddenUser of [...hiddenManagers(), w.outsider, w.admin, w.superAdmin, o.employee, o.manager, o.admin]) {
        assert.deepEqual((await list(w.manager, `?search=${encodeURIComponent(hiddenUser.email)}`)).data, [], hiddenUser.email);
        assert.deepEqual((await list(w.manager, `?search=${encodeURIComponent(hiddenUser.name)}`)).data, [], hiddenUser.name);
      }
      for (const visibleManager of [coManager, subManager]) {
        const found = await list(w.manager, `?search=${encodeURIComponent(visibleManager.email)}`);
        assert.deepEqual(ids(found), [visibleManager.id], "a manager of the subtree is found by e-mail");
        assert.deepEqual(keys(found.data[0]), LIMITED_KEYS);
      }
    });

    test("pagination counts what the manager may see: meta.total is the same on every page, the pages do not overlap and together are exactly the visible set - nobody outside the subtree is counted", async () => {
      const everyone = await list(w.manager, "?limit=100");
      assert.equal(everyone.data.length, 6);
      const seen = [];
      for (const page of [1, 2, 3]) {
        const body = await list(w.manager, `?limit=2&page=${page}`);
        assert.equal(body.meta.total, 6, `page ${page}`);
        assert.equal(body.data.length, 2, `page ${page}`);
        seen.push(...ids(body));
      }
      assert.equal(new Set(seen).size, seen.length, "no user on two pages");
      assert.deepEqual([...seen].sort(), ids(everyone));
      for (const user of hiddenManagers()) assert.ok(!seen.includes(user.id), `${user.id} is on no page`);
      const beyond = await list(w.manager, "?limit=2&page=4");
      assert.deepEqual(beyond.data, []);
      assert.equal(beyond.meta.total, 6, "past the end the total is still the visible set, not the Organization");
      assert.equal((await list(w.manager, "?limit=4&page=2")).data.length, 2);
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
    test("another manager of the caller's own unit or of a unit below it: 200 with the account information only; an employee of the subtree and themselves: in full", async () => {
      for (const other of [coManager, subManager]) {
        const res = await h.req(w.manager, "get", `/api/users/${other.id}`);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual(keys(res.body), LIMITED_KEYS);
        assert.deepEqual([res.body.id, res.body.email, res.body.role], [other.id, other.email, "MANAGER"]);
      }
      for (const full of [w.manager, w.employee, w.peer, teamEmployee]) {
        const res = await h.req(w.manager, "get", `/api/users/${full.id}`);
        assert.equal(res.status, 200);
        assert.deepEqual(keys(res.body), FULL_KEYS, full.id);
      }
    });

    test("everything else in the Organization is a 403 - a manager of an ancestor, sibling or other branch, an employee of another branch, an administrator - with ONE answer whoever it is; the platform identity and every other Organization's people are a 404 - the answer for an id that does not exist", async () => {
      const refusal = answer(await h.req(w.manager, "get", `/api/users/${w.outsider.id}`));
      assert.deepEqual(refusal.slice(0, 2), [403, "FORBIDDEN"]);
      for (const user of [...hiddenManagers(), w.outsider, w.admin]) {
        const res = await h.req(w.manager, "get", `/api/users/${user.id}`);
        assert.equal(res.status, 403, `${user.role} ${user.id}`);
        assert.equal(res.body.error.code, "FORBIDDEN");
        assert.deepEqual(answer(res), refusal, "the refusal does not say who the person is");
        assert.ok(!JSON.stringify(res.body).includes(user.email), "and shows nothing of them");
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
