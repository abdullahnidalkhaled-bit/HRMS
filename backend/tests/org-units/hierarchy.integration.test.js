const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

// The organizational-unit tree: valid shapes, impossible shapes (cycles), moves, and who may change it.
describe("organizational units: hierarchy", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);

  let admin;
  beforeEach(async () => {
    admin = await h.createUser("ADMIN");
  });

  const create = (name, parent) => h.req(admin, "post", "/api/org-units", { name, ...(parent ? { parentId: parent.id } : {}) });
  const move = (unit, body) => h.req(admin, "patch", `/api/org-units/${unit.id}`, body);
  const stored = (unit) => h.ctx.prisma.orgUnit.findUnique({ where: { id: unit.id } });
  const shape = (nodes) => nodes.map((n) => [n.name, shape(n.children)]);
  // The Organization of these tests already has its first unit ("Main Unit", an Organization always has one): the tests look at the
  // structures they build, so it is left out of the tree, and counted in the totals below.
  const FIRST_UNIT = "Main Unit";
  const tree = async () => shape((await h.req(admin, "get", "/api/org-units/tree")).body.filter((n) => n.name !== FIRST_UNIT));

  // Builds   A -> B -> C   (A is a root)
  async function chain() {
    const a = (await create("A")).body;
    const b = (await create("B", a)).body;
    const c = (await create("C", b)).body;
    return { a, b, c };
  }

  describe("valid structures", () => {
    test("a unit can be created under a parent, to any depth, and the tree nests them", async () => {
      const a = await create("A");
      assert.equal(a.status, 201);
      assert.equal(a.body.parentId, null);

      const b = await create("B", a.body);
      const c = await create("C", b.body);
      assert.equal(b.status, 201);
      assert.equal(c.status, 201);
      assert.equal((await stored(c.body)).parentId, b.body.id);
      assert.deepEqual(await tree(), [["A", [["B", [["C", []]]]]]]);
    });

    test("the same name is fine under different parents", async () => {
      const a = (await create("A")).body;
      const b = (await create("B")).body;
      assert.equal((await create("Team", a)).status, 201);
      assert.equal((await create("Team", b)).status, 201);
    });

    test("sibling names are unique, ignoring case, also among root units", async () => {
      const a = (await create("A")).body;
      await create("Team", a);
      for (const [name, parent] of [["Team", a], ["TEAM", a], ["a", null]]) {
        const res = await create(name, parent);
        assert.equal(res.status, 409, name);
        assert.equal(res.body.error.code, "DUPLICATE_NAME");
      }
      assert.equal(await h.ctx.prisma.orgUnit.count(), 3, "nothing was added (the first unit and the two created)");
    });
  });

  describe("impossible structures are rejected and change nothing", () => {
    test("a unit cannot be its own parent", async () => {
      const { a } = await chain();
      const res = await move(a, { parentId: a.id });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_HIERARCHY");
      assert.equal((await stored(a)).parentId, null);
    });

    test("indirect cycles are rejected: a unit cannot move under its own child or grandchild", async () => {
      const { a, b, c } = await chain();
      const before = await h.snapshot();

      for (const [unit, newParent] of [[a, b], [a, c], [b, c]]) {
        const res = await move(unit, { parentId: newParent.id });
        assert.equal(res.status, 400, `${unit.name} under ${newParent.name}`);
        assert.equal(res.body.error.code, "INVALID_HIERARCHY");
      }
      assert.equal(await h.snapshot(), before, "the tree is exactly as before");
      assert.deepEqual(await tree(), [["A", [["B", [["C", []]]]]]]);
    });

    test("a rejected request leaves NO partial change (the rename that came with it is not applied either)", async () => {
      const { a, c } = await chain();
      const res = await move(a, { name: "Renamed", parentId: c.id });
      assert.equal(res.status, 400);
      assert.equal((await stored(a)).name, "A");
      assert.equal((await stored(a)).parentId, null);
    });

    test("a parent that does not exist is refused when creating and when moving", async () => {
      const { b } = await chain();
      const ghost = "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b";
      const units = await h.ctx.prisma.orgUnit.count();

      const created = await h.req(admin, "post", "/api/org-units", { name: "Orphan", parentId: ghost });
      assert.equal(created.status, 400);
      assert.equal(created.body.error.code, "INVALID_PARENT");
      assert.equal(await h.ctx.prisma.orgUnit.count(), units, "no unit was created");

      const moved = await move(b, { parentId: ghost });
      assert.equal(moved.status, 400);
      assert.equal(moved.body.error.code, "INVALID_PARENT");
      assert.notEqual((await stored(b)).parentId, ghost);
    });

    test("malformed ids and names are validation errors", async () => {
      assert.equal((await h.req(admin, "post", "/api/org-units", { name: "X", parentId: "not-a-uuid" })).status, 400);
      assert.equal((await h.req(admin, "post", "/api/org-units", { name: "   " })).status, 400);
      assert.equal((await h.req(admin, "post", "/api/org-units", { name: "X", unknownField: 1 })).status, 400);
      assert.equal((await h.req(admin, "patch", "/api/org-units/not-a-uuid", { name: "X" })).status, 400);
      assert.equal((await h.req(admin, "patch", "/api/org-units/3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b", { name: "X" })).status, 404);
    });
  });

  describe("moving a subtree", () => {
    test("moving a unit takes its whole subtree along", async () => {
      const { a, b } = await chain(); // A -> B -> C
      const x = (await create("X")).body;

      const res = await move(b, { parentId: x.id });
      assert.equal(res.status, 200);
      assert.equal((await stored(b)).parentId, x.id);
      assert.deepEqual(await tree(), [["A", []], ["X", [["B", [["C", []]]]]]]);
      assert.ok(a);
    });

    test("a unit can be made a root again with parentId null, and moved back down", async () => {
      const { b } = await chain();
      assert.equal((await move(b, { parentId: null })).status, 200);
      assert.deepEqual(await tree(), [["A", []], ["B", [["C", []]]]]);

      const a = await h.ctx.prisma.orgUnit.findFirst({ where: { name: "A" } });
      assert.equal((await move(b, { parentId: a.id })).status, 200);
      assert.deepEqual(await tree(), [["A", [["B", [["C", []]]]]]]);
    });

    test("a move that would create a duplicate sibling name is refused and nothing moves", async () => {
      const a = (await create("A")).body;
      const x = (await create("X")).body;
      await create("Team", a);
      const other = (await create("Team", x)).body;

      const res = await move(other, { parentId: a.id });
      assert.equal(res.status, 409);
      assert.equal((await stored(other)).parentId, x.id);
    });

    test("employees stay in their unit when the unit moves", async () => {
      const { b } = await chain();
      const employee = await h.createUser("EMPLOYEE", b.id);
      const x = (await create("X")).body;
      assert.equal((await move(b, { parentId: x.id })).status, 200);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: employee.id } })).orgUnitId, b.id);
    });
  });

  describe("deleting", () => {
    test("a unit with children or with users cannot be deleted; an empty one can - it is deactivated: the row stays and the API no longer knows it", async () => {
      const { a, b, c } = await chain();
      const worker = await h.createUser("EMPLOYEE", c.id);

      const withChild = await h.req(admin, "delete", `/api/org-units/${a.id}`);
      assert.equal(withChild.status, 409);
      assert.equal(withChild.body.error.code, "UNIT_NOT_EMPTY");
      assert.deepEqual(withChild.body.error.details, { children: 1, users: 0 });

      const withUser = await h.req(admin, "delete", `/api/org-units/${c.id}`);
      assert.equal(withUser.status, 409);
      assert.deepEqual(withUser.body.error.details, { children: 0, users: 1 });
      assert.equal(await h.ctx.prisma.orgUnit.count(), 4, "the first unit and three created");

      // the worker leaves the unit: an active employee always has one, so they move to the Organization's first unit (Phase 1)
      await h.ctx.prisma.user.update({ where: { id: worker.id }, data: { orgUnitId: h.ctx.mainUnit.id } });
      assert.equal((await h.req(admin, "delete", `/api/org-units/${c.id}`)).status, 204);
      const row = await stored(c);
      assert.ok(row, "the row was NOT deleted");
      assert.equal(row.isActive, false);
      assert.equal(await h.ctx.prisma.orgUnit.count(), 4, "no unit row disappeared");
      assert.deepEqual(await tree(), [["A", [["B", []]]]], "to the API the unit is gone");
      assert.equal((await h.req(admin, "get", `/api/org-units/${c.id}`)).status, 404);
      // ... and its parent, which now has no unit below it, can be deactivated in turn (the children that count are the ACTIVE ones)
      assert.equal((await h.req(admin, "delete", `/api/org-units/${b.id}`)).status, 204);
    });
  });

  describe("who may change the hierarchy", () => {
    test("EMPLOYEE, MANAGER and anonymous callers cannot create, move, rename or delete units", async () => {
      const w = await seedWorld();
      const before = await h.snapshot();
      const { sales, empty } = w.units;

      for (const caller of [null, w.employee, w.manager]) {
        const label = caller?.role ?? "anonymous";
        const refused = caller ? 403 : 401;
        assert.equal((await h.req(caller, "post", "/api/org-units", { name: "Sneaky", parentId: sales.id })).status, refused, `${label} create`);
        assert.equal((await h.req(caller, "patch", `/api/org-units/${sales.id}`, { parentId: empty.id })).status, refused, `${label} move`);
        assert.equal((await h.req(caller, "patch", `/api/org-units/${sales.id}`, { name: "Renamed" })).status, refused, `${label} rename`);
        assert.equal((await h.req(caller, "delete", `/api/org-units/${empty.id}`)).status, refused, `${label} delete`);
      }
      assert.equal(await h.snapshot(), before, "the hierarchy is untouched");
    });

    test("a MANAGER and an EMPLOYEE cannot read units outside their own tree", async () => {
      const w = await seedWorld();
      for (const caller of [w.employee, w.manager]) {
        assert.equal((await h.req(caller, "get", `/api/org-units/${w.units.ops.id}`)).status, 403);
      }
      assert.equal((await h.req(w.manager, "get", `/api/org-units/${w.units.sales.id}`)).status, 200);
    });
  });

  describe("the database backs the rules up", () => {
    test("foreign keys refuse deleting a unit that still has children or users (even around the API)", async () => {
      const { a, b } = await chain();
      await h.createUser("EMPLOYEE", b.id);
      // PostgreSQL answers ON DELETE RESTRICT with 23001 (restrict_violation), which Prisma does not map to P2003,
      // so the error is only recognisable by its message.
      for (const unit of [a, b]) {
        await assert.rejects(h.ctx.prisma.orgUnit.delete({ where: { id: unit.id } }), /violates RESTRICT setting of foreign key/, unit.name);
      }
      assert.equal(await h.ctx.prisma.orgUnit.count(), 4, "nothing was deleted");
    });

    test("the unique index refuses duplicate sibling names even when the API check is bypassed", async () => {
      const a = (await create("A")).body;
      await create("Team", a);
      await assert.rejects(h.ctx.prisma.orgUnit.create({ data: { name: "Team", parentId: a.id, organizationId: h.ctx.organizationId } }), (err) => err.code === "P2002");
    });
  });
});
