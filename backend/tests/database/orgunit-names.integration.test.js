const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

// DB-1: organizational unit names are unique per parent (roots: per Organization), ignoring case, and PostgreSQL enforces it (two
// partial unique indexes), whatever the application does or fails to do. Phase 1: the root index is per Organization; the
// Organization of these tests has one extra unit, its first ("Anchor"), which the unit counts below include.
describe("OrgUnit names: case-insensitive uniqueness enforced by PostgreSQL", () => {
  before(() => h.start());
  after(h.stop);
  beforeEach(h.reset);

  const prisma = () => h.ctx.prisma;
  const unit = (name, parentId = null) => prisma().orgUnit.create({ data: { name, parentId, organizationId: h.ctx.organizationId } });
  const p2002 = (err) => err.code === "P2002";
  let admin;
  beforeEach(async () => {
    const { organization } = await h.createOrganization("Default Organization", "Anchor"); // an Organization always has a first unit
    h.ctx.organizationId = organization.id;
    admin = await h.createUser("ADMIN");
  });

  describe("the database alone (no application code in between)", () => {
    test("two ROOT units cannot have the same name, in any letter case (NULL parents used to be unprotected)", async () => {
      await unit("Finance");
      for (const name of ["Finance", "finance", "FINANCE", "fInAnCe"]) await assert.rejects(unit(name), p2002, name);
      assert.equal(await prisma().orgUnit.count(), 2, "Anchor and Finance");
    });

    test("two units under the SAME parent cannot have the same name, in any letter case", async () => {
      const parent = await unit("HQ");
      await unit("Team", parent.id);
      for (const name of ["Team", "team", "TEAM"]) await assert.rejects(unit(name, parent.id), p2002, name);
    });

    test("the same name under different parents is fine, and so is a root named like somebody's child", async () => {
      const a = await unit("A");
      const b = await unit("B");
      await unit("Team", a.id);
      await unit("team", b.id);
      await unit("Team"); // a root
      await unit("TEAM", a.id).then(
        () => assert.fail("the sibling rule still applies"),
        p2002,
      );
      assert.equal(await prisma().orgUnit.count(), 6, "Anchor and five more");
    });

    test("renaming a unit onto a sibling's name (any case) is refused", async () => {
      const parent = await unit("HQ");
      await unit("Sales", parent.id);
      const ops = await unit("Ops", parent.id);
      await assert.rejects(prisma().orgUnit.update({ where: { id: ops.id }, data: { name: "SALES" } }), p2002);
      const root = await unit("Sales"); // a root with the same name as the child: allowed
      await assert.rejects(unit("sales"), p2002, "but not a second root");
      await prisma().orgUnit.update({ where: { id: root.id }, data: { name: "Sales 2" } });
    });

    test("moving a unit under a parent that already has a child of that name (any case), or to the root level, is refused", async () => {
      const a = await unit("A");
      const b = await unit("B");
      await unit("Team", a.id);
      const other = await unit("TEAM", b.id);
      await assert.rejects(prisma().orgUnit.update({ where: { id: other.id }, data: { parentId: a.id } }), p2002, "into A");
      await unit("team"); // a root called team
      await assert.rejects(prisma().orgUnit.update({ where: { id: other.id }, data: { parentId: null } }), p2002, "to the root level");
    });

    test("a name can be reused once the unit that had it is deleted, and by a rename of the old owner", async () => {
      const parent = await unit("HQ");
      const old = await unit("Alpha", parent.id);
      await prisma().orgUnit.delete({ where: { id: old.id } });
      const again = await unit("ALPHA", parent.id);
      await prisma().orgUnit.update({ where: { id: again.id }, data: { name: "Beta" } });
      await unit("alpha", parent.id);
    });

    test("the indexes are the only guard needed: 20 simultaneous inserts of one name (mixed case) let exactly ONE through", async () => {
      const parent = await unit("HQ");
      for (const parentId of [null, parent.id]) {
        const names = Array.from({ length: 20 }, (_, i) => (i % 2 ? "Racing" : "RACING"));
        const results = await Promise.allSettled(names.map((name) => unit(name, parentId)));
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, `parent ${parentId ?? "none"}`);
        assert.ok(results.filter((r) => r.status === "rejected").every((r) => p2002(r.reason)));
      }
    });
  });

  describe("through the API (the friendly answer)", () => {
    const create = (name, parentId) => h.req(admin, "post", "/api/org-units", { name, ...(parentId ? { parentId } : {}) });

    test("creating a duplicate answers 409 DUPLICATE_NAME for roots and siblings, in any case, and creates nothing", async () => {
      const root = await create("Finance");
      const child = await create("Payroll", root.body.id);
      assert.equal(root.status, 201);
      const count = await prisma().orgUnit.count();
      for (const [name, parent] of [["finance", null], ["FINANCE", null], ["payroll", root.body.id], ["PAYROLL", root.body.id]]) {
        const res = await create(name, parent);
        assert.equal(res.status, 409, `${name} under ${parent ?? "root"}`);
        assert.equal(res.body.error.code, "DUPLICATE_NAME");
      }
      assert.equal(await prisma().orgUnit.count(), count);
      assert.equal(child.status, 201);
    });

    test("a name that differs only by surrounding spaces is the same name (the API trims)", async () => {
      await create("Legal");
      assert.equal((await create("  Legal  ")).status, 409);
    });

    test("renaming and moving onto an existing name answers 409 and changes nothing", async () => {
      const hq = (await create("HQ")).body;
      const a = (await create("Alpha", hq.id)).body;
      const b = (await create("Beta")).body;
      await create("beta", hq.id);
      const snapshot = JSON.stringify(await prisma().orgUnit.findMany({ orderBy: { id: "asc" } }));

      assert.equal((await h.req(admin, "patch", `/api/org-units/${a.id}`, { name: "BETA" })).status, 409, "rename onto a sibling");
      assert.equal((await h.req(admin, "patch", `/api/org-units/${b.id}`, { parentId: hq.id })).status, 409, "move under a parent that has 'beta'");
      assert.equal(JSON.stringify(await prisma().orgUnit.findMany({ orderBy: { id: "asc" } })), snapshot);
    });

    test("if the application-level check is bypassed (a race), the index still answers 409 DUPLICATE_NAME, never 500", async () => {
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => create(i % 2 ? "Contested" : "CONTESTED")));
      const statuses = results.map((r) => r.status).sort();
      assert.equal(statuses.filter((s) => s === 201).length, 1);
      assert.ok(statuses.filter((s) => s !== 201).every((s) => s === 409), statuses.join(","));
      assert.ok(results.filter((r) => r.status === 409).every((r) => r.body.error.code === "DUPLICATE_NAME"));
    });
  });

  describe("the old index is gone, the new ones are partial and case-insensitive", () => {
    test("pg_indexes shows exactly what the migration promises", async () => {
      const indexes = await prisma().$queryRaw`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = ${h.ctx.schema} AND tablename = 'OrgUnit' ORDER BY indexname`;
      const byName = Object.fromEntries(indexes.map((i) => [i.indexname, i.indexdef]));
      assert.ok(!("OrgUnit_parentId_name_key" in byName), "the case-sensitive index that ignored root units is gone");
      assert.ok(!("OrgUnit_root_name_ci" in byName), "so is the GLOBAL root-name index of the original design (Phase 1: per Organization)");
      assert.match(byName.OrgUnit_org_root_name_ci, /UNIQUE.*\("organizationId", lower\(name\)\) WHERE \("parentId" IS NULL\)/);
      assert.match(byName.OrgUnit_sibling_name_ci, /UNIQUE.*\("parentId", lower\(name\)\) WHERE \("parentId" IS NOT NULL\)/);
      assert.ok("OrgUnit_parentId_idx" in byName, "the plain parentId index (children lookups) is still there");
    });
  });
});
