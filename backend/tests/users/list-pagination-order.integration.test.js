// GET /api/users: DETERMINISTIC PAGINATION. The list is ordered by createdAt DESC and, for users that share a createdAt, by id DESC. Without the tie-breaker PostgreSQL may return the
// users of one instant in any order, and it need not be the same order for page 1 and page 2: a user is then repeated on the next page, and another is never shown.
// The timestamps are CONTROLLED here (a collision is made, not hoped for): whole groups of users get exactly the same createdAt, the rows of a group are written in ASCENDING id order so
// that their physical order is the opposite of the expected one, and the ties reach across the boundary of a manager's scope and of an Organization. The expected order is computed by
// SQL of this file (ORDER BY "createdAt" DESC, "id" DESC; a recursive CTE for a manager's subtree), never by the code under test. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const EARLY = "2026-01-10 08:00:00";
const TIED = "2026-01-15 10:00:00";
const LATE = "2026-01-20 12:00:00";
const PAGE_SIZES = [1, 2, 3, 5, 7];

describe("GET /api/users: users that share a createdAt are paged in a stable order (createdAt DESC, id DESC)", () => {
  let w; // the shared small organisation: HQ > Sales (manager, employee, peer), Ops (outsider, outsiderManager), Empty
  let o; // another Organization
  let team; // Sales > Team: a unit below the manager's own
  let everybody; // every user of the schema, for the controlled timestamps

  before(() => h.start());
  after(h.stop);

  // Sets createdAt of the users to exactly `at`, one row at a time in ASCENDING id order (the physical order of the group is then the opposite of id DESC).
  const stamp = async (users, at) => {
    for (const id of users.map((user) => user.id).sort()) await h.exec(`UPDATE "User" SET "createdAt" = $1::timestamp WHERE "id" = $2`, at, id);
  };
  const several = (count, role, unit, options) => Promise.all(Array.from({ length: count }, () => h.createUser(role, unit.id, options)));

  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
    team = await h.createOrgUnit({ organizationId: w.organization.id, name: "Team", parentId: w.units.sales.id });

    // three groups of the SAME instant: the people the world was made of (EARLY), a crowd that reaches inside and outside the manager's scope and into another Organization (TIED),
    // and three newer users (LATE)
    const inScope = [...(await several(4, "EMPLOYEE", w.units.sales)), ...(await several(4, "EMPLOYEE", team)), ...(await several(2, "MANAGER", team))];
    const outOfScope = [...(await several(5, "EMPLOYEE", w.units.ops)), ...(await several(2, "MANAGER", w.units.ops)), ...(await several(2, "EMPLOYEE", w.units.empty))];
    const foreign = [...(await several(4, "EMPLOYEE", o.units.team)), o.manager, o.employee];
    const late = await several(3, "EMPLOYEE", w.units.sales);
    const world = [w.admin, w.superAdmin, w.manager, w.employee, w.peer, w.outsider, w.outsiderManager, o.admin, o.secondAdmin];

    await stamp(world, EARLY);
    await stamp([...inScope, ...outOfScope, ...foreign], TIED);
    await stamp(late, LATE);
    everybody = [...world, ...inScope, ...outOfScope, ...foreign, ...late];
    const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM "User"`);
    assert.equal(n, everybody.length, "the fixture knows every user of the schema");
  });

  // ---- the expected order, by SQL of this file ----
  const orderedIds = async (whereSql, ...params) => (await h.sql(`SELECT "id" FROM "User" WHERE ${whereSql} ORDER BY "createdAt" DESC, "id" DESC`, ...params)).map((row) => row.id);
  const ofOrganization = (organizationId, extra = "TRUE") => orderedIds(`"organizationId" = $1 AND ${extra}`, organizationId);
  // what a manager may see, from the recursive structure of the units (not from the application's helpers): themselves and every user of their unit or a unit below it
  const ofManager = async (manager, extra = "TRUE") =>
    (
      await h.sql(
        `WITH RECURSIVE tree AS (
           SELECT "id" FROM "OrgUnit" WHERE "id" = $1
           UNION
           SELECT child."id" FROM "OrgUnit" child JOIN tree ON child."parentId" = tree."id"
         )
         SELECT u."id" FROM "User" u
          WHERE u."organizationId" = $2 AND (u."id" = $3 OR u."orgUnitId" IN (SELECT "id" FROM tree)) AND ${extra}
          ORDER BY u."createdAt" DESC, u."id" DESC`,
        manager.orgUnitId,
        w.organization.id,
        manager.id,
      )
    ).map((row) => row.id);

  // ---- the walk: every page of a list, in order ----
  async function walk(actor, query, limit) {
    const pages = [];
    const totals = new Set();
    for (let page = 1; page <= 200; page++) {
      const res = await h.req(actor, "get", `/api/users?${query ? `${query}&` : ""}page=${page}&limit=${limit}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      totals.add(res.body.meta.total);
      if (res.body.data.length === 0) break;
      pages.push(res.body.data);
    }
    return { pages, ids: pages.flat().map((user) => user.id), totals: [...totals] };
  }

  // the three promises of a stable pagination, against the expected order
  function assertStablePages(result, expected, limit, label) {
    assert.deepEqual(result.ids, expected, `${label}, limit ${limit}: the pages together are exactly the expected order`);
    assert.equal(new Set(result.ids).size, result.ids.length, `${label}, limit ${limit}: no user appears twice`);
    assert.equal(result.ids.length, expected.length, `${label}, limit ${limit}: no user is skipped`);
    assert.deepEqual(result.totals, [expected.length], `${label}, limit ${limit}: meta.total is the same on every page`);
    result.pages.forEach((page, index) => assert.equal(page.length, Math.min(limit, expected.length - index * limit), `${label}, limit ${limit}: page ${index + 1} is full except the last`));
  }

  describe("an ADMIN: the whole Organization", () => {
    test("with several users on exactly one instant, every page size walks the list in createdAt DESC, id DESC order: no repeat, no skip, a constant total", async () => {
      const expected = await ofOrganization(w.organization.id);
      assert.equal(expected.length, 28, "a crowd of three groups of identical createdAt: 6 of the world + 10 in the manager's scope + 9 outside it + 3 newer");
      for (const limit of PAGE_SIZES) assertStablePages(await walk(w.admin, "", limit), expected, limit, "ADMIN");
    });

    test("the groups come out newest first, and the users of one instant by id descending", async () => {
      const { pages } = await walk(w.admin, "", 4);
      const rows = pages.flat();
      const at = (user) => new Date(user.createdAt).getTime();
      for (let i = 1; i < rows.length; i++) {
        assert.ok(at(rows[i - 1]) >= at(rows[i]), `createdAt never increases down the list (position ${i})`);
        if (at(rows[i - 1]) === at(rows[i])) {
          const [{ before }] = await h.sql(`SELECT ($1::text > $2::text) AS before`, rows[i - 1].id, rows[i].id);
          assert.equal(before, true, `within one instant ${rows[i - 1].id} comes before ${rows[i].id}: id DESC (the database's own comparison)`);
        }
      }
      assert.deepEqual([...new Set(rows.map((user) => new Date(user.createdAt).toISOString()))], [`${LATE.replace(" ", "T")}.000Z`, `${TIED.replace(" ", "T")}.000Z`, `${EARLY.replace(" ", "T")}.000Z`]);
    });

    test("the same request returns the same ordered ids every time, and the pages do not depend on the order in which they are asked for", async () => {
      const first = await h.req(w.admin, "get", "/api/users?page=2&limit=5");
      for (let again = 0; again < 4; again++) {
        const repeat = await h.req(w.admin, "get", "/api/users?page=2&limit=5");
        assert.deepEqual(repeat.body.data.map((user) => user.id), first.body.data.map((user) => user.id), `repeat ${again + 1}`);
      }
      const expected = await ofOrganization(w.organization.id);
      for (const page of [6, 1, 4, 2, 5, 3]) {
        const res = await h.req(w.admin, "get", `/api/users?page=${page}&limit=5`);
        assert.deepEqual(res.body.data.map((user) => user.id), expected.slice((page - 1) * 5, page * 5), `page ${page} asked out of order`);
      }
    });

    test("filters narrow the list and keep the order: role, status, unit and search, each walked page by page", async () => {
      const cases = [
        ["role=EMPLOYEE", `"role" = 'EMPLOYEE'`],
        ["role=MANAGER", `"role" = 'MANAGER'`],
        [`orgUnitId=${w.units.ops.id}`, `"orgUnitId" = '${w.units.ops.id}'`],
        [`orgUnitId=${team.id}&role=EMPLOYEE`, `"orgUnitId" = '${team.id}' AND "role" = 'EMPLOYEE'`],
        ["search=EMPLOYEE", `("name" ILIKE '%EMPLOYEE%' OR "email" ILIKE '%EMPLOYEE%')`],
      ];
      await h.exec(`UPDATE "User" SET "isActive" = false WHERE "id" IN (SELECT "id" FROM "User" WHERE "organizationId" = $1 AND "role" = 'EMPLOYEE' AND "createdAt" = $2::timestamp ORDER BY "id" LIMIT 6)`, w.organization.id, TIED);
      cases.push(["isActive=false", `"isActive" = false`], ["isActive=true&role=EMPLOYEE", `"isActive" = true AND "role" = 'EMPLOYEE'`]);
      for (const [query, sql] of cases) {
        const expected = await ofOrganization(w.organization.id, sql);
        assert.ok(expected.length > 0, `${query}: the case selects somebody`);
        for (const limit of [2, 3, 5]) assertStablePages(await walk(w.admin, query, limit), expected, limit, query);
      }
    });
  });

  describe("a MANAGER: ties inside the scope, across its boundary and into another Organization", () => {
    test("the manager's list is the oracle's order for every page size: nobody of the same instant outside the scope is shown, nobody inside is skipped", async () => {
      const expected = await ofManager(w.manager);
      const outside = await orderedIds(`"organizationId" = $1 AND "createdAt" = $2::timestamp AND "orgUnitId" IN ($3, $4)`, w.organization.id, TIED, w.units.ops.id, w.units.empty.id);
      assert.ok(expected.length >= 15 && outside.length > 0, "the scope is a crowd of ties, and ties of the same instant lie outside it");
      for (const limit of PAGE_SIZES) {
        const result = await walk(w.manager, "", limit);
        assertStablePages(result, expected, limit, "MANAGER");
        for (const id of result.ids) assert.ok(!outside.includes(id), `${id} of the same instant but outside the scope is not on any page`);
      }
    });

    test("the other managers of the subtree stay the limited view on every page, and the manager's own record the full one", async () => {
      const { pages } = await walk(w.manager, "", 3);
      for (const user of pages.flat()) {
        if (user.id === w.manager.id) assert.deepEqual(Object.keys(user).sort(), ["createdAt", "email", "id", "isActive", "mustChangePassword", "name", "orgUnitId", "role", "updatedAt"]);
        else if (user.role === "MANAGER") assert.deepEqual(Object.keys(user).sort(), ["email", "id", "isActive", "name", "role"], `${user.id}: another manager`);
      }
    });

    test("filters under the manager's scope keep the order and never widen it", async () => {
      for (const [query, sql] of [
        ["role=MANAGER", `u."role" = 'MANAGER'`],
        ["role=EMPLOYEE", `u."role" = 'EMPLOYEE'`],
        [`orgUnitId=${team.id}`, `u."orgUnitId" = '${team.id}'`],
      ]) {
        const expected = await ofManager(w.manager, sql);
        assert.ok(expected.length > 0, query);
        for (const limit of [2, 3, 4]) assertStablePages(await walk(w.manager, query, limit), expected, limit, `MANAGER ${query}`);
      }
      for (const query of [`orgUnitId=${w.units.ops.id}`, `orgUnitId=${w.units.empty.id}`, `orgUnitId=${o.units.team.id}`]) {
        const result = await walk(w.manager, query, 3);
        assert.deepEqual(result.ids, [], `${query}: a unit outside the scope lists nobody`);
        assert.deepEqual(result.totals, [0], `${query}: and counts nobody`);
      }
    });

    test("a manager of the deeper unit sees the same stable order for their own, smaller scope", async () => {
      const deeper = (await h.sql(`SELECT "id" FROM "User" WHERE "orgUnitId" = $1 AND "role" = 'MANAGER' ORDER BY "id" LIMIT 1`, team.id))[0].id;
      const actor = everybody.find((user) => user.id === deeper);
      const expected = await ofManager({ id: deeper, orgUnitId: team.id });
      assert.ok(expected.length >= 6 && expected.length < (await ofManager(w.manager)).length);
      for (const limit of [1, 2, 4]) assertStablePages(await walk(actor, "", limit), expected, limit, "MANAGER of Team");
    });
  });

  describe("Organization isolation and the other roles are unchanged", () => {
    test("the other Organization's users, on the same instant, are on no page of any role - and its own ADMIN sees exactly its own, in the same order", async () => {
      const foreignIds = new Set((await h.sql(`SELECT "id" FROM "User" WHERE "organizationId" = $1`, o.organization.id)).map((row) => row.id));
      for (const [label, actor, limit] of [["ADMIN", w.admin, 3], ["MANAGER", w.manager, 3], ["MANAGER of Ops", w.outsiderManager, 2]]) {
        for (const id of (await walk(actor, "", limit)).ids) assert.ok(!foreignIds.has(id), `${label}: ${id} belongs to another Organization`);
      }
      const expected = await ofOrganization(o.organization.id);
      for (const limit of [1, 3, 4]) assertStablePages(await walk(o.admin, "", limit), expected, limit, "ADMIN of the other Organization");
    });

    test("a SUPER_ADMIN lists the ADMIN accounts only, of every Organization, and their order is as stable as everybody's", async () => {
      const extraAdmins = await Promise.all([1, 2, 3, 4].map(() => h.createUser("ADMIN", null, { organizationId: w.organization.id })));
      await stamp(extraAdmins, TIED);
      const expected = await orderedIds(`"role" = 'ADMIN'`);
      assert.ok(expected.length >= 7, "ADMIN accounts of two Organizations, on two shared instants");
      for (const limit of [1, 2, 3]) assertStablePages(await walk(w.superAdmin, "", limit), expected, limit, "SUPER_ADMIN");
    });

    test("who may list is unchanged: an EMPLOYEE 403, an anonymous caller 401, a manager cannot name another Organization (403)", async () => {
      assert.equal((await h.req(w.employee, "get", "/api/users?page=1&limit=5")).status, 403);
      assert.equal((await h.req(null, "get", "/api/users?page=1&limit=5")).status, 401);
      assert.equal((await h.req(w.manager, "get", `/api/users?organizationId=${o.organization.id}&page=1&limit=5`)).status, 403);
    });
  });
});
