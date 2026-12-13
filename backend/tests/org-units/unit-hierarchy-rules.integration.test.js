// ORGANIZATIONAL UNITS (Phase 3), through the HTTP API: what the unit endpoints leave in the audit trail, how they keep Organizations apart, how a move is judged, who
// may read a unit and its managers - and what concurrent requests do to the hierarchy. The basic rules (cycles, duplicates, subtrees, deactivation) are in hierarchy,
// deactivation, organization-rules and tree; the table-level guarantees (a cycle cannot be written by anybody) are in tests/database/unit-hierarchy-integrity.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

describe("organizational units: audit, isolation, retrieval and concurrency", () => {
  let w;
  let o;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  const UNIT_ACTIONS = ["ORG_UNIT_CREATED", "ORG_UNIT_RENAMED", "ORG_UNIT_MOVED", "ORG_UNIT_DEACTIVATED"];
  const unitAudits = (where = {}) => h.ctx.prisma.auditLog.findMany({ where: { action: { in: UNIT_ACTIONS }, ...where }, orderBy: { createdAt: "asc" } });
  const create = (actor, body) => h.req(actor, "post", "/api/org-units", body);
  const patch = (actor, unit, body) => h.req(actor, "patch", `/api/org-units/${unit.id ?? unit}`, body);
  const remove = (actor, unit) => h.req(actor, "delete", `/api/org-units/${unit.id ?? unit}`);
  const unitRow = (id) => h.ctx.prisma.orgUnit.findUnique({ where: { id } });
  const activeOrphans = () => h.sql(`SELECT c."id" FROM "OrgUnit" c JOIN "OrgUnit" p ON p."id" = c."parentId" WHERE c."isActive" AND NOT p."isActive"`);
  const cycles = () =>
    h.sql(`WITH RECURSIVE walk AS (
             SELECT "id" AS start, "parentId" AS cur, 1 AS depth FROM "OrgUnit"
             UNION ALL
             SELECT w.start, p."parentId", w.depth + 1 FROM walk w JOIN "OrgUnit" p ON p."id" = w.cur WHERE w.depth < 50
           ) SELECT DISTINCT start FROM walk WHERE cur = start`);

  describe("what the unit endpoints leave in the audit trail", () => {
    test("creating a unit: ONE ORG_UNIT_CREATED row - who, which Organization, the new unit's fields - and nothing else", async () => {
      const res = await create(w.admin, { name: "Support", parentId: w.units.sales.id });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const [row, ...others] = await unitAudits();
      assert.equal(others.length, 0);
      assert.deepEqual([row.action, row.entity, row.entityId, row.actorId, row.organizationId, row.before], ["ORG_UNIT_CREATED", "OrgUnit", res.body.id, w.admin.id, w.organization.id, null]);
      assert.deepEqual(row.after, { name: "Support", parentId: w.units.sales.id });
      assert.ok(row.requestId, "it can be matched with the application log");
    });

    test("renaming: ONE ORG_UNIT_RENAMED row with the old and the new name; moving: ONE ORG_UNIT_MOVED row with the old and the new parent", async () => {
      assert.equal((await patch(w.admin, w.units.empty, { name: "Spare" })).status, 200);
      assert.equal((await patch(w.admin, w.units.empty, { parentId: w.units.sales.id })).status, 200);
      const [renamed, moved, ...others] = await unitAudits();
      assert.equal(others.length, 0);
      assert.deepEqual([renamed.action, renamed.entityId, renamed.organizationId, renamed.actorId], ["ORG_UNIT_RENAMED", w.units.empty.id, w.organization.id, w.admin.id]);
      assert.deepEqual([renamed.before.name, renamed.after.name], ["Empty", "Spare"]);
      assert.deepEqual([moved.action, moved.before.parentId, moved.after.parentId], ["ORG_UNIT_MOVED", null, w.units.sales.id]);
    });

    test("a rename AND a move in one request are two rows, in one transaction; the same name or the same parent is no change and writes none", async () => {
      assert.equal((await patch(w.admin, w.units.empty, { name: "Spare", parentId: w.units.ops.id })).status, 200);
      assert.deepEqual((await unitAudits()).map((r) => r.action).sort(), ["ORG_UNIT_MOVED", "ORG_UNIT_RENAMED"]);
      const unit = () => h.ctx.prisma.orgUnit.findUnique({ where: { id: w.units.empty.id }, select: { name: true, parentId: true, isActive: true } });
      const before = await unit();
      assert.equal((await patch(w.admin, w.units.empty, { name: "Spare", parentId: w.units.ops.id })).status, 200);
      assert.equal((await patch(w.admin, w.units.empty, {})).status, 400, "an empty change is a validation error, not a no-op");
      assert.deepEqual(await unit(), { ...before, name: "Spare", parentId: w.units.ops.id }, "the repeated request changed nothing");
      assert.equal((await unitAudits()).length, 2, "and wrote no audit row: only the two of the first request");
    });

    test("deactivating: ONE ORG_UNIT_DEACTIVATED row with isActive true -> false; the row stays", async () => {
      assert.equal((await remove(w.admin, w.units.empty)).status, 204);
      const [row, ...others] = await unitAudits();
      assert.equal(others.length, 0);
      assert.deepEqual([row.action, row.entityId, row.actorId, row.organizationId, row.before.isActive, row.after.isActive], ["ORG_UNIT_DEACTIVATED", w.units.empty.id, w.admin.id, w.organization.id, true, false]);
      assert.equal((await unitRow(w.units.empty.id)).isActive, false);
    });

    test("another Organization's ADMIN's rows carry THEIR Organization and the actor; the platform's SUPER_ADMIN (Phase 10) cannot create, move or deactivate a unit - 403, and no unit audit row exists for it", async () => {
      const res = await create(o.admin, { name: "Created by the other Organization's ADMIN" });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal((await patch(o.admin, res.body.id, { parentId: o.units.root.id })).status, 200);
      assert.equal((await remove(o.admin, res.body.id)).status, 204);
      const rows = await unitAudits({ entityId: res.body.id });
      assert.deepEqual(rows.map((r) => [r.action, r.organizationId, r.actorId]), [["ORG_UNIT_CREATED", o.organization.id, o.admin.id], ["ORG_UNIT_MOVED", o.organization.id, o.admin.id], ["ORG_UNIT_DEACTIVATED", o.organization.id, o.admin.id]]);

      const before = await h.snapshot();
      assert.equal((await create(w.superAdmin, { name: "Created by the platform" })).status, 403);
      assert.equal((await patch(w.superAdmin, w.units.empty, { name: "Renamed by the platform" })).status, 403);
      assert.equal((await remove(w.superAdmin, w.units.empty)).status, 403);
      assert.equal(await h.snapshot(), before, "nothing changed, and nothing - not even a refusal - was written");
    });

    test("a refused request writes no unit audit row and changes nothing (a duplicate, a cycle, a missing parent, a unit that is not empty, the last unit)", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      assert.equal((await create(w.admin, { name: "sales", parentId: w.units.hq.id })).status, 409);
      assert.equal((await patch(w.admin, w.units.hq, { parentId: w.units.sales.id })).status, 400);
      assert.equal((await patch(w.admin, w.units.empty, { parentId: "00000000-0000-4000-8000-000000000000" })).status, 400);
      assert.equal((await remove(w.admin, w.units.sales)).status, 409);
      assert.equal((await remove(w.admin, o.units.root)).status, 404, "another Organization's unit");
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      assert.equal((await unitAudits()).length, 0);
    });

    test("the unit and its audit row are one transaction: when the audit write fails, the create, the rename, the move and the deactivation are all undone", async () => {
      const role = `"${h.ctx.runtimeRole}"`;
      const before = await h.snapshot();
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      try {
        assert.equal((await create(w.admin, { name: "Never" })).status, 500);
        assert.equal((await patch(w.admin, w.units.empty, { name: "Never renamed" })).status, 500);
        assert.equal((await patch(w.admin, w.units.empty, { parentId: w.units.sales.id })).status, 500);
        assert.equal((await remove(w.admin, w.units.empty)).status, 500);
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      assert.equal(await h.snapshot(), before, "exactly as before: no unit, no name, no parent, still active");
      assert.equal((await unitRow(w.units.empty.id)).isActive, true);
    });
  });

  describe("Organizations stay apart", () => {
    test("an ADMIN cannot create a unit under, move a unit under, or move a unit INTO another Organization: the parent does not exist (400 INVALID_PARENT)", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      for (const request of [
        () => create(w.admin, { name: "Intruder", parentId: o.units.root.id }),
        () => patch(w.admin, w.units.empty, { parentId: o.units.root.id }),
        () => patch(w.admin, w.units.sales, { parentId: o.units.team.id }),
      ]) {
        const res = await request();
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.error.code, "INVALID_PARENT");
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });

    test("Phase 10: the SUPER_ADMIN, who sees neither Organization's units, is refused every unit write (403) whichever Organization it names or puts a unit under - and nothing changes", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      for (const res of [
        await patch(w.superAdmin, w.units.empty, { parentId: o.units.root.id }),
        await create(w.superAdmin, { name: "Wrong place", parentId: o.units.root.id }),
        await create(w.superAdmin, { name: "Wrong place", parentId: o.units.root.id, organizationId: w.organization.id }),
        await patch(w.superAdmin, o.units.team, { name: "Renamed by the platform" }),
        await remove(w.superAdmin, o.units.team),
      ]) {
        assert.deepEqual([res.status, res.body.error.code], [403, "FORBIDDEN"], JSON.stringify(res.body));
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });

    test("nobody can change a unit's Organization: organizationId in a PATCH is an unknown field (400) for the ADMIN, and the platform identity is refused before the body is read (403); the unit stays where it is", async () => {
      const res = await patch(w.admin, w.units.empty, { organizationId: o.organization.id });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
      assert.equal((await patch(w.superAdmin, w.units.empty, { organizationId: o.organization.id })).status, 403);
      assert.equal((await unitRow(w.units.empty.id)).organizationId, w.organization.id);
    });

    test("an ADMIN cannot read, rename, move or deactivate another Organization's unit: it does not exist (404, the unknown id's answer)", async () => {
      const unknown = await h.req(w.admin, "get", "/api/org-units/00000000-0000-4000-8000-000000000000");
      const before = await h.snapshot({ ignoreDenials: true });
      for (const res of [await h.req(w.admin, "get", `/api/org-units/${o.units.team.id}`), await patch(w.admin, o.units.team, { name: "Mine now" }), await patch(w.admin, o.units.team, { parentId: null }), await remove(w.admin, o.units.team)]) {
        assert.equal(res.status, 404);
        assert.deepEqual([res.body.error.code, res.body.error.message], [unknown.body.error.code, unknown.body.error.message]);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });

    test("an ADMIN creating a root unit gets their OWN Organization; the request has no organizationId (400, the own one included) and creates nothing", async () => {
      const own = await create(w.admin, { name: "A new root" });
      assert.equal(own.status, 201);
      assert.equal((await unitRow(own.body.id)).organizationId, w.organization.id);
      const before = await h.snapshot({ ignoreDenials: true });
      for (const organizationId of [o.organization.id, w.organization.id]) {
        const res = await create(w.admin, { name: "Elsewhere", organizationId });
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"]);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });

    test("names are unique per Organization: the same name in two Organizations is fine, in one it is a duplicate (root names included)", async () => {
      assert.equal((await create(w.admin, { name: "Support" })).status, 201);
      assert.equal((await create(o.admin, { name: "Support" })).status, 201);
      assert.equal((await create(w.admin, { name: "SUPPORT" })).status, 409);
      assert.equal((await create(o.admin, { name: "support" })).status, 409);
      assert.equal((await create(w.admin, { name: "Sales" })).status, 201, "'Sales' is under HQ, this one is a root: a different parent");
    });

    test("the tree of an ADMIN is their Organization's - and only that: the SUPER_ADMIN has no tree (403, never every Organization's), and no request can name an Organization (400)", async () => {
      const names = (nodes) => nodes.flatMap((n) => [n.name, ...names(n.children)]).sort();
      assert.deepEqual(names((await h.req(w.admin, "get", "/api/org-units/tree")).body), ["Empty", "HQ", "Ops", "Sales"]);
      assert.deepEqual(names((await h.req(o.admin, "get", "/api/org-units/tree")).body), ["Other HQ", "Other Team"]);
      assert.equal((await h.req(w.superAdmin, "get", "/api/org-units/tree")).status, 403);
      assert.equal((await h.req(w.superAdmin, "get", `/api/org-units/tree?organizationId=${o.organization.id}`)).status, 403);
      const named = await h.req(w.admin, "get", `/api/org-units/tree?organizationId=${o.organization.id}`);
      assert.deepEqual([named.status, named.body.error.code], [400, "VALIDATION_ERROR"]);
    });
  });

  describe("moving a unit", () => {
    test("a unit cannot move under its own descendant at ANY depth (400), the platform's SUPER_ADMIN is refused before that (403), and nothing moves", async () => {
      const chain = [w.units.empty];
      for (const name of ["L1", "L2", "L3", "L4"]) chain.push((await create(w.admin, { name, parentId: chain.at(-1).id })).body);
      const before = await h.snapshot({ ignoreDenials: true });
      for (const descendant of chain.slice(1)) {
        const res = await patch(w.admin, w.units.empty, { parentId: descendant.id });
        assert.deepEqual([res.status, res.body.error.code], [400, "INVALID_HIERARCHY"], `ADMIN under ${descendant.name}`);
        assert.equal((await patch(w.superAdmin, w.units.empty, { parentId: descendant.id })).status, 403, `SUPER_ADMIN under ${descendant.name}`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      assert.deepEqual(await cycles(), []);
    });

    test("a unit cannot move under a DEACTIVATED unit (400 INVALID_PARENT), and a child cannot be created there either", async () => {
      assert.equal((await remove(w.admin, w.units.empty)).status, 204);
      assert.equal((await patch(w.admin, w.units.ops, { parentId: w.units.empty.id })).body.error.code, "INVALID_PARENT");
      assert.equal((await create(w.admin, { name: "Orphan", parentId: w.units.empty.id })).body.error.code, "INVALID_PARENT");
      assert.deepEqual(await activeOrphans(), []);
    });

    test("a unit whose parent was deactivated cannot exist: the parent is refused its deactivation while it has an active child", async () => {
      const res = await remove(w.admin, w.units.hq);
      assert.deepEqual([res.status, res.body.error.code], [409, "UNIT_NOT_EMPTY"]);
      assert.equal(res.body.error.details.children, 1);
      assert.deepEqual(await activeOrphans(), []);
    });

    test("a move takes the people along: employees AND managers keep their unit - and a manager's history is not touched by the move of the unit", async () => {
      const historyBefore = JSON.stringify(await h.ctx.prisma.managerAssignmentHistory.findMany({ orderBy: { id: "asc" } }));
      assert.equal((await patch(w.admin, w.units.sales, { parentId: w.units.ops.id })).status, 200);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.manager.id } })).orgUnitId, w.units.sales.id);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } })).orgUnitId, w.units.sales.id);
      assert.equal(JSON.stringify(await h.ctx.prisma.managerAssignmentHistory.findMany({ orderBy: { id: "asc" } })), historyBefore);
    });

    test("the administrators' cached tree is rebuilt at once after a create, a rename, a move and a deactivation", async () => {
      const flat = async () => {
        const walk = (nodes, parent) => nodes.flatMap((n) => [`${parent}/${n.name}`, ...walk(n.children, `${parent}/${n.name}`)]);
        return walk((await h.req(w.admin, "get", "/api/org-units/tree")).body, "").sort();
      };
      assert.ok((await flat()).includes("/Empty"));
      const unit = (await create(w.admin, { name: "Fresh", parentId: w.units.empty.id })).body;
      assert.ok((await flat()).includes("/Empty/Fresh"));
      await patch(w.admin, unit, { name: "Fresh, renamed" });
      assert.ok((await flat()).includes("/Empty/Fresh, renamed"));
      await patch(w.admin, unit, { parentId: w.units.ops.id });
      assert.ok((await flat()).includes("/Ops/Fresh, renamed") && !(await flat()).includes("/Empty/Fresh, renamed"));
      await remove(w.admin, unit);
      assert.ok(!(await flat()).some((p) => p.includes("Fresh")));
    });
  });

  describe("who may read a unit and its managers", () => {
    const unitOf = (actor, unit) => h.req(actor, "get", `/api/org-units/${unit.id}`);
    const managersOf = (actor, unit, query = "") => h.req(actor, "get", `/api/org-units/${unit.id}/managers${query}`);

    test("GET /:id: an ADMIN reads any unit of their Organization (with its parent and what it holds); a SUPER_ADMIN reads no unit anywhere (403, Phase 10) and another Organization's ADMIN reads their own", async () => {
      const res = await unitOf(w.admin, w.units.sales);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual([res.body.name, res.body.parent], ["Sales", { id: w.units.hq.id, name: "HQ" }]);
      assert.deepEqual(res.body._count, { children: 0, users: 3 });
      assert.equal((await unitOf(w.superAdmin, o.units.team)).status, 403);
      assert.equal((await unitOf(w.superAdmin, w.units.sales)).status, 403);
      assert.equal((await unitOf(o.admin, o.units.team)).status, 200);
    });

    test("GET /:id: a MANAGER reads their own unit and the units below it, nothing else (403, even of the same Organization); an EMPLOYEE only their own unit", async () => {
      assert.equal((await unitOf(w.manager, w.units.sales)).status, 200);
      assert.equal((await unitOf(w.manager, w.units.hq)).status, 403, "the parent is not part of the subtree");
      assert.equal((await unitOf(w.manager, w.units.ops)).status, 403);
      assert.equal((await unitOf(w.manager, o.units.team)).status, 404, "another Organization does not exist for them");
      assert.equal((await unitOf(w.employee, w.units.sales)).status, 200);
      assert.equal((await unitOf(w.employee, w.units.hq)).status, 403);
    });

    test("GET /:id of a deactivated unit is 404 for everybody who may read units, as a deleted one always was (the SUPER_ADMIN may not: 403)", async () => {
      await remove(w.admin, w.units.empty);
      assert.equal((await unitOf(w.admin, w.units.empty)).status, 404);
      assert.equal((await unitOf(w.superAdmin, w.units.empty)).status, 403);
    });

    test("GET /:id/managers: an ADMIN lists the managers of a unit of their Organization, with the fields of a person and no more", async () => {
      const second = await h.createUser("MANAGER", w.units.sales.id);
      const res = await managersOf(w.admin, w.units.sales);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.data.map((m) => m.id).sort(), [w.manager.id, second.id].sort());
      assert.deepEqual(Object.keys(res.body.data[0]).sort(), ["email", "id", "isActive", "name"], "no password hash, no role flags, nothing about the Organization");
      assert.deepEqual(res.body.meta, { page: 1, limit: 20, total: 2, totalPages: 1 });
      assert.deepEqual((await managersOf(w.admin, w.units.empty)).body.data, [], "a unit without a manager: an empty list, not an error");
    });

    test("GET /:id/managers: employees are never in it, inactive managers are listed unless filtered, and it is paginated", async () => {
      const gone = await h.createUser("MANAGER", w.units.sales.id, { isActive: false });
      const all = (await managersOf(w.admin, w.units.sales)).body.data.map((m) => m.id);
      assert.ok(all.includes(gone.id) && all.includes(w.manager.id) && !all.includes(w.employee.id));
      assert.deepEqual((await managersOf(w.admin, w.units.sales, "?isActive=true")).body.data.map((m) => m.id), [w.manager.id]);
      assert.deepEqual((await managersOf(w.admin, w.units.sales, "?isActive=false")).body.data.map((m) => m.id), [gone.id]);
      const page = await managersOf(w.admin, w.units.sales, "?limit=1&page=2");
      assert.deepEqual([page.body.data.length, page.body.meta.total, page.body.meta.totalPages], [1, 2, 2]);
    });

    test("GET /:id/managers: a MANAGER lists their own unit's managers and those of the units below; not a sibling's, not a parent's (403); an EMPLOYEE is refused (403)", async () => {
      const team = (await create(w.admin, { name: "Team Alpha", parentId: w.units.sales.id })).body;
      const teamManager = await h.createUser("MANAGER", team.id);
      assert.equal((await managersOf(w.manager, w.units.sales)).status, 200);
      assert.deepEqual((await managersOf(w.manager, team)).body.data.map((m) => m.id), [teamManager.id]);
      assert.equal((await managersOf(teamManager, w.units.sales)).status, 403);
      assert.equal((await managersOf(w.manager, w.units.ops)).status, 403);
      assert.equal((await managersOf(w.employee, w.units.sales)).status, 403);
      assert.equal((await managersOf(null, w.units.sales)).status, 401);
    });

    test("GET /:id/managers: another Organization's unit is 404 for an ADMIN and for a MANAGER; a SUPER_ADMIN reads none (403); the unit's own ADMIN reads it; a bad id is 400", async () => {
      const unknown = await h.req(w.admin, "get", "/api/org-units/00000000-0000-4000-8000-000000000000/managers");
      assert.equal(unknown.status, 404);
      for (const actor of [w.admin, w.manager]) {
        const res = await managersOf(actor, o.units.team);
        assert.equal(res.status, 404);
        assert.deepEqual([res.body.error.code, res.body.error.message], [unknown.body.error.code, unknown.body.error.message]);
      }
      assert.equal((await managersOf(w.superAdmin, o.units.team)).status, 403);
      assert.deepEqual((await managersOf(o.admin, o.units.team)).body.data.map((m) => m.id), [o.manager.id]);
      assert.equal((await h.req(w.admin, "get", "/api/org-units/not-a-uuid/managers")).status, 400);
    });

    test("the managers of a deactivated unit are not listed through it (404): the unit is gone for this API", async () => {
      await remove(w.admin, w.units.empty);
      assert.equal((await managersOf(w.admin, w.units.empty)).status, 404);
    });
  });

  describe("concurrent requests", () => {
    test("two moves that together would make a cycle (A under B, B under A) at the same moment: exactly one is applied, the other is a clean 400 - never a cycle", async () => {
      for (let round = 0; round < 12; round += 1) {
        const a = (await create(w.admin, { name: `A${round}`, parentId: w.units.hq.id })).body;
        const b = (await create(w.admin, { name: `B${round}`, parentId: w.units.hq.id })).body;
        const [x, y] = await Promise.all([patch(w.admin, a, { parentId: b.id }), patch(w.admin, b, { parentId: a.id })]);
        assert.deepEqual([x.status, y.status].sort(), [200, 400], `round ${round}: ${JSON.stringify([x.body, y.body])}`);
        assert.equal([x, y].find((r) => r.status === 400).body.error.code, "INVALID_HIERARCHY");
        assert.deepEqual(await cycles(), [], `round ${round}`);
      }
    });

    test("a ring of moves, all at once (A under B, B under C, C under A): at most two are applied, and the hierarchy is still a forest", async () => {
      for (let round = 0; round < 6; round += 1) {
        const [a, b, c] = await Promise.all(["A", "B", "C"].map(async (n) => (await create(w.admin, { name: `${n}${round}`, parentId: w.units.hq.id })).body));
        const results = await Promise.all([patch(w.admin, a, { parentId: b.id }), patch(w.admin, b, { parentId: c.id }), patch(w.admin, c, { parentId: a.id })]);
        assert.ok(results.every((r) => [200, 400].includes(r.status)), JSON.stringify(results.map((r) => r.body)));
        assert.ok(results.filter((r) => r.status === 200).length <= 2, `round ${round}`);
        assert.deepEqual(await cycles(), [], `round ${round}`);
      }
    });

    test("the same sibling name created six times at the same moment: exactly one 201, five 409 DUPLICATE_NAME", async () => {
      for (const parentId of [w.units.hq.id, null]) {
        const name = `Twin ${parentId ? "child" : "root"}`;
        const results = await Promise.all(Array.from({ length: 6 }, () => create(w.admin, { name, ...(parentId ? { parentId } : {}) })));
        assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409], JSON.stringify(results.map((r) => r.body)));
        assert.ok(results.filter((r) => r.status === 409).every((r) => r.body.error.code === "DUPLICATE_NAME"));
      }
    });

    test("two units renamed to the same name at the same moment: one wins, the other is a clean 409", async () => {
      const a = (await create(w.admin, { name: "First" })).body;
      const b = (await create(w.admin, { name: "Second" })).body;
      const [x, y] = await Promise.all([patch(w.admin, a, { name: "Contested" }), patch(w.admin, b, { name: "Contested" })]);
      assert.deepEqual([x.status, y.status].sort(), [200, 409]);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "name" = 'Contested'`))[0].n, 1);
    });

    test("a child created under a unit at the moment it is deactivated: one of the two wins, never an active child under a deactivated parent", async () => {
      for (let round = 0; round < 12; round += 1) {
        const parent = (await create(w.admin, { name: `Parent ${round}` })).body;
        const [made, gone] = await Promise.all([create(w.admin, { name: `Child ${round}`, parentId: parent.id }), remove(w.admin, parent)]);
        const outcome = `${made.status}/${gone.status}`;
        assert.ok(["201/409", "400/204"].includes(outcome), `round ${round}: ${outcome} ${JSON.stringify([made.body, gone.body])}`);
        assert.deepEqual(await activeOrphans(), [], `round ${round}`);
      }
    });

    test("a unit moved under another at the moment that other is deactivated: one wins, never an active child under a deactivated parent", async () => {
      for (let round = 0; round < 12; round += 1) {
        const target = (await create(w.admin, { name: `Target ${round}` })).body;
        const mover = (await create(w.admin, { name: `Mover ${round}` })).body;
        const [moved, gone] = await Promise.all([patch(w.admin, mover, { parentId: target.id }), remove(w.admin, target)]);
        const outcome = `${moved.status}/${gone.status}`;
        assert.ok(["200/409", "400/204"].includes(outcome), `round ${round}: ${outcome} ${JSON.stringify([moved.body, gone.body])}`);
        assert.deepEqual(await activeOrphans(), [], `round ${round}`);
      }
    });

    test("the LAST TWO active units of an Organization deactivated at the same moment: exactly one is, the other is 409 LAST_ORG_UNIT - the Organization keeps a unit", async () => {
      for (let round = 0; round < 8; round += 1) {
        const { organization, unit: first } = await h.createOrganization(`Race ${round}`, `First ${round}`);
        const second = await h.createOrgUnit({ organizationId: organization.id, name: `Second ${round}` });
        const owner = await h.createUser("ADMIN", null, { organizationId: organization.id });
        const results = await Promise.all([remove(owner, first), remove(owner, second)]);
        assert.deepEqual(results.map((r) => r.status).sort(), [204, 409], `round ${round}: ${JSON.stringify(results.map((r) => r.body))}`);
        assert.equal(results.find((r) => r.status === 409).body.error.code, "LAST_ORG_UNIT");
        assert.equal(await h.ctx.prisma.orgUnit.count({ where: { organizationId: organization.id, isActive: true } }), 1, `round ${round}`);
      }
    });

    test("a unit renamed while its subtree is moved elsewhere, and a burst of mixed unit changes: every request is answered, the hierarchy stays a forest, every audit row has its change", async () => {
      const units = await Promise.all(Array.from({ length: 8 }, (_, i) => create(w.admin, { name: `Mix ${i}`, parentId: w.units.hq.id }).then((r) => r.body)));
      const requests = [];
      for (let i = 0; i < 8; i += 1) {
        requests.push(patch(w.admin, units[i], { parentId: units[(i + 1) % 8].id }));
        requests.push(patch(w.admin, units[i], { name: `Mix renamed ${i}` }));
      }
      const results = await Promise.all(requests);
      assert.ok(results.every((r) => [200, 400, 409].includes(r.status)), JSON.stringify(results.filter((r) => ![200, 400, 409].includes(r.status)).map((r) => r.body)));
      assert.deepEqual(await cycles(), []);
      assert.deepEqual(await activeOrphans(), []);
      const moves = results.filter((r, i) => i % 2 === 0 && r.status === 200).length;
      assert.equal((await unitAudits({ action: "ORG_UNIT_MOVED" })).length, moves, "one audit row per applied move");
    });
  });
});
