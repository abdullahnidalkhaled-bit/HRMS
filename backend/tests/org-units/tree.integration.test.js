const path = require("node:path");
const { after, before, beforeEach, describe, mock, test } = require("node:test");
const assert = require("node:assert/strict");

// Every SQL statement the application sends is recorded (the same technique as scripts/measure-queries.js). This has to
// happen before the application loads the Prisma client.
const prismaPackage = require("@prisma/client");
const statements = [];
class CountingClient extends prismaPackage.PrismaClient {
  constructor(options = {}) {
    super({ ...options, log: [{ emit: "event", level: "query" }] });
    this.$on("query", (event) => statements.push(event.query.replace(/\s+/g, " ").trim()));
  }
}
require.cache[require.resolve("@prisma/client")].exports = { ...prismaPackage, PrismaClient: CountingClient };

const h = require("../support/db");
const { seedWorld } = require("../support/world");

const ROOT = path.resolve(__dirname, "..", "..");
const orgUnitReads = () => statements.filter((sql) => /^(SELECT|WITH)/i.test(sql) && /"OrgUnit"/.test(sql));
const flat = (nodes) => nodes.flatMap((n) => [n.name, ...flat(n.children)]).sort();

// PERF-1: each role gets the tree with its own query; the admin's full tree is cached; nobody is served from a cache that
// was built for someone else.
describe("organizational tree: role-specific queries and the admin cache", () => {
  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    require(path.join(ROOT, "src/modules/org-units/org-units.service")).invalidateTreeCache();
  });

  let w;
  beforeEach(async () => {
    w = await seedWorld(); // HQ > Sales (manager, employee, peer), Ops (outsiders), Empty
    // a deeper branch under Sales, so that "the manager's subtree" and "the employee's own unit" differ
    const sales = w.units.sales;
    const emea = await h.ctx.prisma.orgUnit.create({ data: { name: "EMEA", parentId: sales.id, organizationId: w.organization.id } });
    await h.ctx.prisma.orgUnit.create({ data: { name: "DACH", parentId: emea.id, organizationId: w.organization.id } });
  });

  const tree = (user) => h.req(user, "get", "/api/org-units/tree");
  const measured = async (user) => {
    statements.length = 0;
    const res = await tree(user);
    return { res, reads: orgUnitReads(), all: [...statements] };
  };

  describe("what each role receives", () => {
    test("ADMIN: the whole organization", async () => {
      const { res } = await measured(w.admin);
      assert.equal(res.status, 200);
      assert.deepEqual(flat(res.body), ["DACH", "EMEA", "Empty", "HQ", "Ops", "Sales"]);
      assert.deepEqual(res.body.map((n) => n.name), ["Empty", "HQ", "Ops"], "roots, sorted by name");
    });

    test("MANAGER: their own unit and everything below it, nothing above or beside", async () => {
      const { res } = await measured(w.manager);
      assert.deepEqual(res.body.map((n) => n.name), ["Sales"], "Sales is the root of what a manager sees (HQ is hidden)");
      assert.deepEqual(flat(res.body), ["DACH", "EMEA", "Sales"]);
      assert.equal(res.body[0].parentId, w.units.hq.id, "the parent id is data about the unit itself; the parent's name is not sent");
      assert.ok(!JSON.stringify(res.body).includes("HQ") && !JSON.stringify(res.body).includes("Ops"));
    });

    test("EMPLOYEE: only their own unit, without its children", async () => {
      const { res } = await measured(w.employee);
      assert.deepEqual(res.body, [{ id: w.units.sales.id, name: "Sales", parentId: w.units.hq.id, children: [] }]);
    });

    // Before Phase 1 an ACTIVE manager or employee without a unit existed and received an empty tree with no database read. The
    // approved model forbids that state (only an INACTIVE legacy account may lack a unit, and it cannot sign in), so the case can no
    // longer be reached through the API; the database refuses to create it.
    test("an ACTIVE manager or employee without a unit can no longer exist (so there is no 'empty tree' case): the database refuses it", async () => {
      for (const role of ["MANAGER", "EMPLOYEE"]) {
        await assert.rejects(
          h.ctx.prisma.user.create({
            data: { name: `No unit ${role}`, email: `nounit-${role}@hr.test`, passwordHash: "x", role, organizationId: w.organization.id, orgUnitId: null, isActive: true },
          }),
          /User_role_organization_unit_check|violates check constraint/,
          role,
        );
      }
    });
    test("each role is served by ITS query: admin = one scan, manager = one recursive CTE with UNION, employee = one primary-key read", async () => {
      const admin = await measured(w.admin);
      assert.equal(admin.reads.length, 1);
      assert.ok(!/RECURSIVE/i.test(admin.reads[0]));

      const manager = await measured(w.manager);
      assert.equal(manager.reads.length, 1);
      assert.match(manager.reads[0], /WITH RECURSIVE tree AS \(.*\bUNION\b(?! ALL).*\)/i, "UNION (not UNION ALL): terminates even on a cycle");

      const employee = await measured(w.employee);
      assert.equal(employee.reads.length, 1);
      assert.match(employee.reads[0], /WHERE .*"id" = \$1/);
      assert.ok(!/RECURSIVE/i.test(employee.reads[0]));
    });

    test("the recursive query returns the subtree in ONE statement however deep it is (chain of 150 units)", async () => {
      let parent = w.units.sales;
      for (let i = 0; i < 150; i++) parent = await h.ctx.prisma.orgUnit.create({ data: { name: `Level ${i}`, parentId: parent.id, organizationId: w.organization.id } });
      const { res, reads } = await measured(w.manager);
      assert.equal(reads.length, 1);
      assert.equal(flat(res.body).length, 3 + 150);
      const depth = (node) => 1 + Math.max(0, ...node.children.map(depth));
      assert.equal(depth(res.body[0]), 1 + 150, "Sales, then the chain of 150 levels, nested as deep as the data");
    });
  });

  describe("the admin cache", () => {
    test("the second admin request is answered without reading the OrgUnit table", async () => {
      const first = await measured(w.admin);
      const second = await measured(w.admin);
      assert.equal(first.reads.length, 1);
      assert.equal(second.reads.length, 0, "cache hit: zero OrgUnit queries");
      assert.deepEqual(second.res.body, first.res.body);
      assert.equal(second.all.filter((sql) => /^SELECT/i.test(sql)).length, 1, "only the authentication query of the request itself remains");
    });

    test("a DIFFERENT admin is served from the same cache (the tree is identical for every admin)", async () => {
      await measured(w.admin);
      const other = await h.createUser("ADMIN");
      const { res, reads } = await measured(other);
      assert.equal(reads.length, 0);
      assert.equal(flat(res.body).length, 6);
    });

    for (const [label, change] of [
      ["creating a unit", (admin) => h.req(admin, "post", "/api/org-units", { name: "Fresh" })],
      ["renaming a unit", (admin, w) => h.req(admin, "patch", `/api/org-units/${w.units.ops.id}`, { name: "Operations" })],
      ["moving a unit", (admin, w) => h.req(admin, "patch", `/api/org-units/${w.units.ops.id}`, { parentId: w.units.hq.id })],
      ["deleting a unit", (admin, w) => h.req(admin, "delete", `/api/org-units/${w.units.empty.id}`)],
    ]) {
      test(`${label} clears the cache: the next admin request sees the change at once`, async () => {
        const before = await measured(w.admin);
        const res = await change(w.admin, w);
        assert.ok(res.status === 200 || res.status === 201 || res.status === 204, `status ${res.status}`);
        const after = await measured(w.admin);
        assert.equal(after.reads.length, 1, "the cache was cleared, the table is read again");
        assert.notDeepEqual(after.res.body, before.res.body);
      });
    }

    test("a refused change (409) leaves the tree exactly as it was", async () => {
      const first = await measured(w.admin);
      assert.equal((await h.req(w.admin, "post", "/api/org-units", { name: "hq" })).status, 409);
      const after = await measured(w.admin);
      assert.deepEqual(after.res.body, first.res.body, "same tree");
    });

    test("the cache lives for ORG_TREE_CACHE_SECONDS (30 s): still cached at 29 s, read again after 30 s", async () => {
      await h.ctx.prisma.orgUnit.count(); // the pool is warm before time is mocked
      await measured(w.admin);
      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      try {
        mock.timers.tick(29_000);
        assert.equal((await measured(w.admin)).reads.length, 0, "29 s: cached");
        mock.timers.tick(2_000);
        assert.equal((await measured(w.admin)).reads.length, 1, "31 s: expired, read again");
        assert.equal((await measured(w.admin)).reads.length, 0, "and cached again");
      } finally {
        mock.timers.reset();
      }
    });

    test("a change made outside the application (SQL, another instance) is visible after the TTL at the latest, not before", async () => {
      const first = await measured(w.admin);
      await h.ctx.prisma.orgUnit.create({ data: { name: "Created elsewhere", organizationId: w.organization.id } });
      assert.deepEqual((await measured(w.admin)).res.body, first.res.body, "inside the TTL the cache answers");
      require(path.join(ROOT, "src/modules/org-units/org-units.service")).invalidateTreeCache(); // = the TTL elapsed
      assert.ok(flat((await measured(w.admin)).res.body).includes("Created elsewhere"));
    });
  });

  describe("no leakage between roles", () => {
    test("a warm admin cache is never served to a manager or an employee, in either order of requests", async () => {
      await measured(w.admin); // the cache holds the FULL tree
      assert.deepEqual(flat((await measured(w.manager)).res.body), ["DACH", "EMEA", "Sales"]);
      assert.deepEqual(flat((await measured(w.employee)).res.body), ["Sales"]);
      assert.deepEqual(flat((await measured(w.outsider)).res.body), ["Ops"]);
      assert.deepEqual(flat((await measured(w.outsiderManager)).res.body), ["Ops"]);
      assert.equal(flat((await measured(w.admin)).res.body).length, 6, "and the admin still gets everything");
    });

    test("manager and employee requests do not fill or change the admin cache", async () => {
      await measured(w.manager);
      await measured(w.employee);
      const admin = await measured(w.admin);
      assert.equal(admin.reads.length, 1, "the admin cache was still cold");
      assert.equal(flat(admin.res.body).length, 6);
    });

    test("two managers in different branches, asking at the same time, get their own branch each", async () => {
      const rival = await h.createUser("MANAGER", w.units.ops.id);
      const results = await Promise.all([w.manager, rival, w.manager, rival, w.employee, w.admin].map((user) => tree(user)));
      assert.deepEqual(flat(results[0].body), ["DACH", "EMEA", "Sales"]);
      assert.deepEqual(flat(results[1].body), ["Ops"]);
      assert.deepEqual(flat(results[2].body), ["DACH", "EMEA", "Sales"]);
      assert.deepEqual(flat(results[3].body), ["Ops"]);
      assert.deepEqual(flat(results[4].body), ["Sales"]);
      assert.equal(flat(results[5].body).length, 6);
    });

    test("a manager moved to another unit gets the new branch on the next request (their token is revoked by the move, a new one works)", async () => {
      const before = await tree(w.manager);
      assert.deepEqual(flat(before.body), ["DACH", "EMEA", "Sales"]);
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.manager.id}`, { orgUnitId: w.units.ops.id })).status, 200);
      const moved = { ...w.manager, token: await h.freshToken(w.manager) };
      assert.deepEqual(flat((await tree(moved)).body), ["Ops"]);
    });
  });

  describe("the recursive query terminates on bad data", () => {
    test("a cycle written directly into the table (bypassing the application) does not hang getSubtreeIds / getSubtreeRows / the manager's tree", async () => {
      const { getSubtreeIds, getSubtreeRows } = require(path.join(ROOT, "src/utils/orgTree"));
      const { sales } = w.units;
      const emea = await h.ctx.prisma.orgUnit.findFirst({ where: { name: "EMEA" } });
      // Sales -> EMEA -> Sales: impossible through the API (hierarchy tests) and, since Phase 3, impossible for ANY writer: the trigger
      // "OrgUnit_parent_is_acyclic" refuses it. The recursive queries must STILL terminate on a cycle that exists anyway (a restore of a damaged copy, an owner
      // who switched the trigger off): that is what this test is about, so the OWNER switches the trigger off for the length of it - and the write is first
      // shown to be refused while it is on.
      const cycle = `UPDATE "${h.ctx.schema}"."OrgUnit" SET "parentId" = '${emea.id}' WHERE "id" = '${sales.id}'`;
      const refused = await h.failure(h.ctx.prisma.$executeRawUnsafe(cycle));
      assert.equal(refused?.code, "23514", "with the trigger on, the cycle cannot be written");
      await h.ctx.prisma.$executeRawUnsafe(`ALTER TABLE "OrgUnit" DISABLE TRIGGER "OrgUnit_parent_is_acyclic"`);
      try {
        await h.ctx.prisma.$executeRawUnsafe(cycle);
      } finally {
        await h.ctx.prisma.$executeRawUnsafe(`ALTER TABLE "OrgUnit" ENABLE TRIGGER "OrgUnit_parent_is_acyclic"`);
      }

      const withTimeout = (promise) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("recursive query did not terminate")), 5000))]);
      const ids = await withTimeout(getSubtreeIds(sales.id));
      assert.equal(new Set(ids).size, ids.length, "every id once");
      assert.ok(ids.includes(sales.id) && ids.includes(emea.id));
      assert.equal((await withTimeout(getSubtreeRows(sales.id))).length, ids.length);
      assert.equal((await withTimeout(tree(w.manager))).status, 200);
    });
  });

  describe("the API contract did not change", () => {
    test("the tree is a list of { id, name, parentId, children } and requires authentication", async () => {
      const { res } = await measured(w.admin);
      const node = res.body.find((n) => n.name === "HQ");
      assert.deepEqual(Object.keys(node).sort(), ["children", "id", "name", "parentId"]);
      assert.equal(node.parentId, null);
      assert.equal((await h.req(null, "get", "/api/org-units/tree")).status, 401);
    });
  });
});
