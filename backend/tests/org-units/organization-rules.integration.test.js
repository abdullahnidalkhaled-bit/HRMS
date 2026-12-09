// Organizational units through the HTTP API with the Phase 1 database model: every unit belongs to an Organization (its parent's, or
// the installation's for a root), root names are checked per Organization, and an Organization keeps at least one unit. The API
// responses did not change shape. Needs TEST_DATABASE_URL (see README, "Testing").
//
// An ADMIN acts in their own Organization (utils/permissions.js); a SUPER_ADMIN in any, and names the Organization of a root unit. The cross-
// Organization cases come last, after a second Organization has been added with SQL; they are made by a SUPER_ADMIN, and the ADMIN's view of
// the same request is asserted next to each (the full isolation matrix is tests/authorization/organization-isolation.integration.test.js).
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

describe("org units and Organizations (Phase 1)", () => {
  let organization;
  let admin;
  let superAdmin;

  const create = (body) => h.req(admin, "POST", "/api/org-units", body);
  const createAsSuper = (body) => h.req(superAdmin, "POST", "/api/org-units", body);
  const removeAsSuper = (id) => h.req(superAdmin, "DELETE", `/api/org-units/${id}`);
  const row = (id) => h.ctx.prisma.orgUnit.findUnique({ where: { id } });

  before(async () => {
    await h.start();
    organization = await h.useDefaultOrganization(); // the installation's Organization, with its first unit "Main Unit"
    admin = await h.createUser("ADMIN", null, { password: "Passw0rd-1" });
    superAdmin = await h.createUser("SUPER_ADMIN", null, { password: "Passw0rd-1" });
  });
  after(h.stop);

  describe("creating", () => {
    test("a root unit belongs to the ADMIN's Organization; the response shape has no organization field", async () => {
      const res = await create({ name: "HQ" });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.deepEqual(Object.keys(res.body).sort(), ["createdAt", "id", "name", "parentId", "updatedAt"]);
      assert.equal(res.body.parentId, null);
      assert.equal((await row(res.body.id)).organizationId, organization.id);
      assert.equal((await row(res.body.id)).isActive, true, "a new unit is active");
    });

    test("a child unit belongs to its parent's Organization", async () => {
      const root = (await create({ name: "Division" })).body;
      const child = await create({ name: "Team", parentId: root.id });
      assert.equal(child.status, 201);
      assert.equal((await row(child.body.id)).organizationId, organization.id);
    });

    test("root names are unique per Organization, ignoring case: DUPLICATE_NAME as before", async () => {
      assert.equal((await create({ name: "Operations" })).status, 201);
      for (const name of ["Operations", "OPERATIONS", "operations"]) {
        const res = await create({ name });
        assert.equal(res.status, 409, name);
        assert.equal(res.body.error.code, "DUPLICATE_NAME");
      }
    });

    test("sibling names under one parent are unique ignoring case, the same name under another parent is fine", async () => {
      const a = (await create({ name: "Parent A" })).body;
      const b = (await create({ name: "Parent B" })).body;
      assert.equal((await create({ name: "Support", parentId: a.id })).status, 201);
      assert.equal((await create({ name: "SUPPORT", parentId: a.id })).status, 409);
      assert.equal((await create({ name: "Support", parentId: b.id })).status, 201);
    });
  });

  describe("moving", () => {
    test("moving a unit under another unit of the same Organization works, and a unit can become a root again", async () => {
      const x = (await create({ name: "Mover X" })).body;
      const y = (await create({ name: "Mover Y" })).body;
      const moved = await h.req(admin, "PATCH", `/api/org-units/${x.id}`, { parentId: y.id });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      assert.equal(moved.body.parentId, y.id);
      const back = await h.req(admin, "PATCH", `/api/org-units/${x.id}`, { parentId: null });
      assert.equal(back.status, 200);
      assert.equal(back.body.parentId, null);
    });

    test("the cycle and self-parent protections are unchanged", async () => {
      const top = (await create({ name: "Cycle top" })).body;
      const below = (await create({ name: "Cycle below", parentId: top.id })).body;
      const self = await h.req(admin, "PATCH", `/api/org-units/${top.id}`, { parentId: top.id });
      assert.equal(self.status, 400);
      assert.equal(self.body.error.code, "INVALID_HIERARCHY");
      const cycle = await h.req(admin, "PATCH", `/api/org-units/${top.id}`, { parentId: below.id });
      assert.equal(cycle.status, 400);
      assert.equal(cycle.body.error.code, "INVALID_HIERARCHY");
    });
  });

  describe("deleting", () => {
    test("an empty unit is DEACTIVATED (204) while its Organization keeps other units: the row stays, and the API no longer knows it", async () => {
      const unit = (await create({ name: "Deletable" })).body;
      const rowsBefore = await h.ctx.prisma.orgUnit.count();
      const res = await h.req(admin, "DELETE", `/api/org-units/${unit.id}`);
      assert.equal(res.status, 204);
      const stored = await row(unit.id);
      assert.ok(stored, "the row was NOT deleted");
      assert.equal(stored.isActive, false);
      assert.equal(await h.ctx.prisma.orgUnit.count(), rowsBefore, "no row disappeared");
      assert.equal((await h.req(admin, "GET", `/api/org-units/${unit.id}`)).status, 404);
      assert.equal((await h.req(admin, "DELETE", `/api/org-units/${unit.id}`)).status, 404, "deactivating it again: it is gone, as a deleted unit was");
    });

    test("a unit with children or users is still refused first (UNIT_NOT_EMPTY, with the counts)", async () => {
      const parent = (await create({ name: "Has a child" })).body;
      await create({ name: "The child", parentId: parent.id });
      const res = await h.req(admin, "DELETE", `/api/org-units/${parent.id}`);
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "UNIT_NOT_EMPTY");
      assert.deepEqual(res.body.error.details, { children: 1, users: 0 });
    });

    test("the LAST (active) unit of the Organization cannot be deleted: LAST_ORG_UNIT, and the unit stays active", async () => {
      // deactivate every unit but one (the active ones below a unit first: a unit with active children is refused), then try the last
      const active = () => h.ctx.prisma.orgUnit.findMany({ where: { organizationId: organization.id, isActive: true }, select: { id: true, parentId: true } });
      const rowsBefore = await h.ctx.prisma.orgUnit.count({ where: { organizationId: organization.id } });
      for (let pass = 0; pass < 6; pass += 1) {
        const left = await active();
        if (left.length === 1) break;
        const parents = new Set(left.map((u) => u.parentId).filter(Boolean));
        for (const leaf of left.filter((u) => !parents.has(u.id)).slice(0, left.length - 1)) await h.req(admin, "DELETE", `/api/org-units/${leaf.id}`);
      }
      const [last, ...rest] = await active();
      assert.equal(rest.length, 0, "exactly one ACTIVE unit is left");
      assert.equal(await h.ctx.prisma.orgUnit.count({ where: { organizationId: organization.id } }), rowsBefore, "and no row was deleted on the way");

      const res = await h.req(admin, "DELETE", `/api/org-units/${last.id}`);
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "LAST_ORG_UNIT");
      assert.match(res.body.error.message, /active organization must keep at least one active organizational unit/, "the others are deactivated rows: the active-unit rule answers");
      assert.equal((await row(last.id)).isActive, true);
    });

    test("the tree and a unit keep their shape", async () => {
      const tree = await h.req(admin, "GET", "/api/org-units/tree");
      assert.equal(tree.status, 200);
      assert.ok(Array.isArray(tree.body));
      assert.deepEqual(Object.keys(tree.body[0]).sort(), ["children", "id", "name", "parentId"]);

      const [unit] = await h.ctx.prisma.orgUnit.findMany({ where: { organizationId: organization.id, isActive: true } }); // an ACTIVE one: the others are gone for the API
      const one = await h.req(admin, "GET", `/api/org-units/${unit.id}`);
      assert.equal(one.status, 200);
      assert.deepEqual(Object.keys(one.body).sort(), ["_count", "createdAt", "id", "name", "parent", "parentId", "updatedAt"]);
    });
  });

  describe("with a SECOND Organization (added with SQL here: POST /api/organizations is tested in tests/organizations)", () => {
    let other;
    before(async () => {
      other = await h.createOrganization("Foreign organization", "Foreign first unit");
    });

    test("a child unit belongs to its PARENT's Organization, not to the caller's: a SUPER_ADMIN creates it; for the first Organization's ADMIN the parent does not exist", async () => {
      const inOther = await createAsSuper({ name: "Team in the foreign organization", parentId: other.unit.id });
      assert.equal(inOther.status, 201, JSON.stringify(inOther.body));
      assert.equal((await row(inOther.body.id)).organizationId, other.organization.id);
      const byAdmin = await create({ name: "Intruder", parentId: other.unit.id });
      assert.equal(byAdmin.status, 400);
      assert.equal(byAdmin.body.error.code, "INVALID_PARENT");
      assert.equal(await h.ctx.prisma.orgUnit.count({ where: { name: "Intruder" } }), 0);
    });

    test("moving a unit under a unit of ANOTHER Organization is refused with INVALID_HIERARCHY, and nothing changes", async () => {
      const mine = await h.ctx.prisma.orgUnit.findFirst({ where: { organizationId: organization.id, isActive: true } });
      const res = await h.req(superAdmin, "PATCH", `/api/org-units/${mine.id}`, { parentId: other.unit.id });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_HIERARCHY");
      assert.match(res.body.error.message, /another organization/);
      assert.equal((await row(mine.id)).parentId, mine.parentId);
      // for the ADMIN of the first Organization the other one's unit simply does not exist
      const byAdmin = await h.req(admin, "PATCH", `/api/org-units/${mine.id}`, { parentId: other.unit.id });
      assert.equal(byAdmin.status, 400);
      assert.equal(byAdmin.body.error.code, "INVALID_PARENT");
      assert.equal((await row(mine.id)).parentId, mine.parentId);
    });

    test("another Organization's last unit is protected too; once it has a second unit, one can go - never both", async () => {
      const fresh = await h.createOrganization("Organization for the last-unit rule", "Its first unit");
      const second = (await createAsSuper({ name: "Second unit", parentId: fresh.unit.id })).body;
      assert.equal((await removeAsSuper(second.id)).status, 204);
      const res = await removeAsSuper(fresh.unit.id);
      assert.equal(res.status, 409, "the remaining unit is the last one");
      assert.equal(res.body.error.code, "LAST_ORG_UNIT");
    });

    test("an Organization whose ONLY unit row is this unit answers with the original message of the API", async () => {
      const solo = await h.createOrganization("Organization with one unit row", "Only unit");
      assert.equal((await h.req(admin, "DELETE", `/api/org-units/${solo.unit.id}`)).status, 404, "for the first Organization's ADMIN this unit does not exist");
      const res = await removeAsSuper(solo.unit.id);
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "LAST_ORG_UNIT");
      assert.match(res.body.error.message, /must keep at least one organizational unit/);
      assert.equal((await row(solo.unit.id)).isActive, true);
    });

    test("deleting the last ACTIVE unit of an active Organization is a clean 409 LAST_ORG_UNIT (inactive units remain): the database would refuse it too", async () => {
      const fresh = await h.createOrganization("Organization for the active-unit rule", "Its only active unit");
      await h.ctx.prisma.orgUnit.create({ data: { name: "Dormant unit", organizationId: fresh.organization.id, isActive: false } });
      const res = await removeAsSuper(fresh.unit.id);
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "LAST_ORG_UNIT");
      assert.match(res.body.error.message, /active organization must keep at least one active organizational unit/);
      assert.ok(await row(fresh.unit.id), "the unit stays");
    });

    test("... but an INACTIVE Organization may deactivate its last active unit through the API (it keeps another unit row)", async () => {
      const dormant = await h.createOrganization("Dormant organization", "Its active unit");
      await h.ctx.prisma.orgUnit.create({ data: { name: "Dormant unit", organizationId: dormant.organization.id, isActive: false } });
      await h.ctx.prisma.organization.update({ where: { id: dormant.organization.id }, data: { isActive: false } });
      const res = await removeAsSuper(dormant.unit.id);
      assert.equal(res.status, 204, JSON.stringify(res.body));
      assert.equal((await row(dormant.unit.id)).isActive, false, "deactivated, not deleted");
    });

    // Phase 1 answered "a clean 500" here, because nothing said which Organization a root unit was for (the transitional rule of
    // utils/organization.js). Phase 2 says: the caller's. An ADMIN's root unit goes to THEIR Organization; a SUPER_ADMIN must name one.
    test("root creation with several Organizations: an ADMIN's root goes to their own Organization; a SUPER_ADMIN must name the Organization (400 otherwise) and can name any", async () => {
      const mine = await create({ name: "Ambiguous root" });
      assert.equal(mine.status, 201, JSON.stringify(mine.body));
      assert.equal((await row(mine.body.id)).organizationId, organization.id);

      const before = await h.ctx.prisma.orgUnit.count();
      const unnamed = await createAsSuper({ name: "Root without an Organization" });
      assert.equal(unnamed.status, 400);
      assert.equal(unnamed.body.error.code, "INVALID_ORGANIZATION");
      assert.equal(await h.ctx.prisma.orgUnit.count(), before, "nothing was created");

      const named = await createAsSuper({ name: "Root of the foreign organization", organizationId: other.organization.id });
      assert.equal(named.status, 201, JSON.stringify(named.body));
      assert.equal((await row(named.body.id)).organizationId, other.organization.id);

      const stranger = await create({ name: "Root pushed into the foreign organization", organizationId: other.organization.id });
      assert.equal(stranger.status, 403, "an ADMIN cannot name another Organization");
      assert.equal(stranger.body.error.code, "FORBIDDEN");
      const unknown = await createAsSuper({ name: "Root of nowhere", organizationId: "00000000-0000-4000-8000-000000000000" });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.body.error.code, "INVALID_ORGANIZATION");
    });
  });
});
