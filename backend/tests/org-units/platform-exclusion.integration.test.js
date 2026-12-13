// THE PLATFORM IDENTITY IS NOT A MEMBER OF ANY ORGANIZATION (Phase 10), and an Organization is a wall. Two things are proven here, from the outside, over HTTP:
//   1. a SUPER_ADMIN gets 403 on EVERY route that works on an Organization's units, manager assignments or employee transfers - whatever it sends, valid ids and every body the old
//      contract allowed it included - and cannot read or change a MANAGER or an EMPLOYEE through /api/users (404: they do not exist for it); it only ever sees ADMIN accounts;
//   2. an ADMIN who GUESSES the id of a unit or an account of ANOTHER Organization gets exactly the answer for an id that never existed (404, or the 400 of "no such parent") - the same
//      status, code and message - and nothing changes; `organizationId` is not a field of any of these requests any more (400, strict schemas).
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

describe("platform exclusion and cross-organization guessing", () => {
  let w; // HQ > Sales (manager, employee, peer) ; Ops (outsider, outsiderManager) ; Empty ; admin ; superAdmin
  let o; // another Organization: Other HQ > Other Team (manager, employee) ; admin, secondAdmin

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  const answer = (res) => [res.status, res.body?.error?.code, res.body?.error?.message];
  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });

  describe("a SUPER_ADMIN reaches none of the operational routes: 403 FORBIDDEN, nothing changes", () => {
    // every route that works on units, manager assignments or employee transfers, with VALID ids of a real Organization and bodies that were valid for the platform before Phase 10
    const ROUTES = () => [
      ["units: the tree", "get", "/api/org-units/tree"],
      ["units: one unit", "get", `/api/org-units/${w.units.sales.id}`],
      ["units: the managers of a unit", "get", `/api/org-units/${w.units.sales.id}/managers`],
      ["units: create a child unit", "post", "/api/org-units", { name: "Platform Unit", parentId: w.units.hq.id }],
      ["units: create a root unit, naming the Organization (the old SUPER_ADMIN field)", "post", "/api/org-units", { name: "Platform Root", organizationId: w.organization.id }],
      ["units: rename", "patch", `/api/org-units/${w.units.sales.id}`, { name: "Renamed By Platform" }],
      ["units: move", "patch", `/api/org-units/${w.units.sales.id}`, { parentId: w.units.ops.id }],
      ["units: deactivate", "delete", `/api/org-units/${w.units.empty.id}`],
      ["assignments: assign a manager to a unit", "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.ops.id, reason: "Platform decision" }],
      ["assignments: assign a manager without a reason", "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.ops.id }],
      ["assignments: the history of a manager", "get", `/api/managers/${w.manager.id}/assignments`],
      ["transfers: transfer an employee", "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: w.units.ops.id, reason: "Platform decision" }],
      ["transfers: transfer an employee without a reason", "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: w.units.empty.id }],
      ["transfers: the history of an employee", "get", `/api/users/${w.employee.id}/transfers`],
      ["transfers: the history of an employee of another Organization", "get", `/api/users/${o.employee.id}/transfers`],
    ];
    // the table above is built per test (it needs the world); the names are listed once more here so that the tests can be declared before the world exists
    const NAMES = [
      "units: the tree",
      "units: one unit",
      "units: the managers of a unit",
      "units: create a child unit",
      "units: create a root unit, naming the Organization (the old SUPER_ADMIN field)",
      "units: rename",
      "units: move",
      "units: deactivate",
      "assignments: assign a manager to a unit",
      "assignments: assign a manager without a reason",
      "assignments: the history of a manager",
      "transfers: transfer an employee",
      "transfers: transfer an employee without a reason",
      "transfers: the history of an employee",
      "transfers: the history of an employee of another Organization",
    ];
    for (const [index, name] of NAMES.entries()) {
      test(name, async () => {
        const [, method, path, body] = ROUTES()[index];
        const snapshot = await h.snapshot({ ignoreDenials: true });
        const res = await h.req(w.superAdmin, method, path, body);
        assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.error.code, "FORBIDDEN");
        assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot, "a refused request changes nothing");
      });
    }

    test("the same routes with ids that do not exist and with garbage bodies are 403 as well: the role is refused before anything is looked at", async () => {
      for (const [method, path, body] of [
        ["get", `/api/org-units/${UNKNOWN_ID}`],
        ["patch", `/api/org-units/${UNKNOWN_ID}`, { name: "x" }],
        ["delete", `/api/org-units/${UNKNOWN_ID}`],
        ["post", "/api/org-units", { nonsense: true }],
        ["put", `/api/managers/${UNKNOWN_ID}/assignment`, {}],
        ["post", `/api/users/${UNKNOWN_ID}/transfer`, {}],
        ["get", `/api/users/${UNKNOWN_ID}/transfers`],
      ]) {
        const res = await h.req(w.superAdmin, method, path, body);
        assert.equal(res.status, 403, `${method} ${path}`);
        assert.equal(res.body.error.code, "FORBIDDEN");
      }
    });
  });

  describe("a SUPER_ADMIN sees accounts through /api/users - only the ones that administer", () => {
    test("GET /api/users lists ADMIN accounts only, of every Organization (or the one it narrows it to): whatever filter it uses, no MANAGER and no EMPLOYEE appears", async () => {
      const all = await h.req(w.superAdmin, "get", "/api/users?limit=100");
      assert.equal(all.status, 200);
      assert.deepEqual(all.body.data.map((u) => u.id).sort(), [w.admin.id, o.admin.id, o.secondAdmin.id].sort());
      assert.ok(all.body.data.every((u) => u.role === "ADMIN"));
      assert.ok(all.body.data.every((u) => typeof u.organizationId === "string"), "the platform's answers name the Organization of the account");
      assert.equal(all.body.meta.total, 3);

      const narrowed = await h.req(w.superAdmin, "get", `/api/users?organizationId=${o.organization.id}`);
      assert.deepEqual(narrowed.body.data.map((u) => u.id).sort(), [o.admin.id, o.secondAdmin.id].sort());

      for (const query of [
        "?role=MANAGER",
        "?role=EMPLOYEE",
        "?role=SUPER_ADMIN",
        `?orgUnitId=${w.units.sales.id}`,
        `?orgUnitId=${o.units.team.id}`,
        `?search=${encodeURIComponent(w.employee.name)}`,
        `?search=${encodeURIComponent(w.manager.email)}`,
        `?search=${encodeURIComponent(o.employee.email)}`,
        `?organizationId=${w.organization.id}&role=EMPLOYEE`,
        "?isActive=false",
      ]) {
        const res = await h.req(w.superAdmin, "get", `/api/users${query}`);
        assert.equal(res.status, 200, query);
        assert.deepEqual(res.body.data, [], query);
        assert.equal(res.body.meta.total, 0, query);
      }
    });

    test("GET /api/users/:id: an ADMIN account (and itself) is readable; a MANAGER or an EMPLOYEE of any Organization is a 404 - the answer for an id that never existed", async () => {
      assert.equal((await h.req(w.superAdmin, "get", `/api/users/${w.admin.id}`)).status, 200);
      assert.equal((await h.req(w.superAdmin, "get", `/api/users/${o.admin.id}`)).status, 200);
      assert.equal((await h.req(w.superAdmin, "get", `/api/users/${w.superAdmin.id}`)).status, 200);
      const unknown = await h.req(w.superAdmin, "get", `/api/users/${UNKNOWN_ID}`);
      assert.equal(unknown.status, 404);
      for (const user of [w.manager, w.employee, w.peer, w.outsider, w.outsiderManager, o.manager, o.employee]) {
        const res = await h.req(w.superAdmin, "get", `/api/users/${user.id}`);
        assert.deepEqual(answer(res), answer(unknown), `${user.role} ${user.id}`);
      }
    });

    test("it cannot change or deactivate a MANAGER or an EMPLOYEE either: 404, nothing changes", async () => {
      for (const user of [w.manager, w.employee, o.manager, o.employee]) {
        const snapshot = await h.snapshot({ ignoreDenials: true });
        for (const [method, path, body] of [
          ["patch", `/api/users/${user.id}`, { isActive: false }],
          ["patch", `/api/users/${user.id}`, { name: "Renamed By Platform" }],
          ["delete", `/api/users/${user.id}`],
        ]) {
          const res = await h.req(w.superAdmin, method, path, body);
          assert.equal(res.status, 404, `${user.role} ${method}: ${JSON.stringify(res.body)}`);
          assert.equal(res.body.error.code, "NOT_FOUND");
        }
        assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot);
      }
    });
  });

  describe("an ADMIN who guesses an id of ANOTHER Organization gets the answer for an id that never existed", () => {
    // [what, method, path of the TARGET (in the other Organization), the same with an id that does not exist, body]
    // The acting ADMIN is the one of the Organization that owns the OWN resources used in the bodies (a unit of their own to move something into).
    const probes = (actor, own, foreign) => [
      ["read a unit", "get", (id) => `/api/org-units/${id}`, foreign.unit],
      ["read the managers of a unit", "get", (id) => `/api/org-units/${id}/managers`, foreign.unit],
      ["rename a unit", "patch", (id) => `/api/org-units/${id}`, foreign.unit, { name: "Taken Over" }],
      ["move a unit", "patch", (id) => `/api/org-units/${id}`, foreign.unit, { parentId: null }],
      ["deactivate a unit", "delete", (id) => `/api/org-units/${id}`, foreign.unit],
      ["read an account", "get", (id) => `/api/users/${id}`, foreign.employee],
      ["read a manager's account", "get", (id) => `/api/users/${id}`, foreign.manager],
      ["change an account", "patch", (id) => `/api/users/${id}`, foreign.employee, { isActive: false }],
      ["rename an account", "patch", (id) => `/api/users/${id}`, foreign.employee, { name: "Taken Over" }],
      ["deactivate an account", "delete", (id) => `/api/users/${id}`, foreign.employee],
      ["transfer an employee into a unit of their own Organization", "post", (id) => `/api/users/${id}/transfer`, foreign.employee, { orgUnitId: own.unit.id, reason: "Taken" }],
      ["read a transfer history", "get", (id) => `/api/users/${id}/transfers`, foreign.employee],
      ["assign a manager to a unit of their own Organization", "put", (id) => `/api/managers/${id}/assignment`, foreign.manager, { orgUnitId: own.unit.id, reason: "Taken" }],
      ["read a manager's assignment history", "get", (id) => `/api/managers/${id}/assignments`, foreign.manager],
    ];
    // each side attacks the other
    const SIDES = [
      ["the Organization's ADMIN reaching into the other one", () => ({ actor: w.admin, own: { unit: w.units.sales }, foreign: { unit: o.units.team, employee: o.employee, manager: o.manager } })],
      ["the other Organization's ADMIN reaching into this one", () => ({ actor: o.admin, own: { unit: o.units.team }, foreign: { unit: w.units.sales, employee: w.employee, manager: w.manager } })],
    ];
    for (const [side, make] of SIDES) {
      test(`${side}: every route answers as for an id that does not exist, and nothing changes`, async () => {
        const { actor, own, foreign } = make();
        const snapshot = await h.snapshot({ ignoreDenials: true });
        for (const [what, method, path, target, body] of probes(actor, own, foreign)) {
          const guessed = await h.req(actor, method, path(target.id), body);
          const never = await h.req(actor, method, path(UNKNOWN_ID), body);
          assert.equal(guessed.status, 404, `${what}: ${JSON.stringify(guessed.body)}`);
          assert.deepEqual(answer(guessed), answer(never), `${what}: the same answer as for an id that never existed`);
          assert.ok(!JSON.stringify(guessed.body).includes(target.id), `${what}: the guessed id is not echoed back`);
        }
        assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot, "nothing was read into a change");
      });
    }

    test("a parent unit of another Organization is 'no such parent' (400 INVALID_PARENT), the same as an unknown parent - on creation and on a move - and a unit of another Organization is not a place to transfer to", async () => {
      const snapshot = await h.snapshot({ ignoreDenials: true });
      const create = await h.req(w.admin, "post", "/api/org-units", { name: "Under A Foreign Parent", parentId: o.units.team.id });
      const createUnknown = await h.req(w.admin, "post", "/api/org-units", { name: "Under A Foreign Parent", parentId: UNKNOWN_ID });
      assert.equal(create.status, 400);
      assert.equal(create.body.error.code, "INVALID_PARENT");
      assert.deepEqual(answer(create), answer(createUnknown));

      const move = await h.req(w.admin, "patch", `/api/org-units/${w.units.empty.id}`, { parentId: o.units.team.id });
      const moveUnknown = await h.req(w.admin, "patch", `/api/org-units/${w.units.empty.id}`, { parentId: UNKNOWN_ID });
      assert.equal(move.status, 400);
      assert.deepEqual(answer(move), answer(moveUnknown));

      const transfer = await h.req(w.admin, "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: o.units.team.id });
      const transferUnknown = await h.req(w.admin, "post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: UNKNOWN_ID });
      assert.equal(transfer.status, 400);
      assert.deepEqual(answer(transfer), answer(transferUnknown));
      assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot);
      assert.equal((await stored(w.employee.id)).orgUnitId, w.units.sales.id);
    });

    test("an id taken from a list is no key: the ADMIN's own list never contains the other Organization's ids, so a guessed one has to be a guess", async () => {
      const mine = await h.req(w.admin, "get", "/api/users?limit=100");
      assert.equal(mine.status, 200);
      const foreign = new Set([o.admin.id, o.secondAdmin.id, o.manager.id, o.employee.id]);
      assert.ok(mine.body.data.every((u) => !foreign.has(u.id)));
      const tree = await h.req(w.admin, "get", "/api/org-units/tree");
      assert.ok(!JSON.stringify(tree.body).includes(o.units.root.id) && !JSON.stringify(tree.body).includes(o.units.team.id));
    });
  });

  describe("`organizationId` is not a field of any of these requests: the contract has no way to name an Organization (400, strict schemas)", () => {
    test("creating a unit: organizationId is refused whatever it says - the ADMIN's own Organization, another one, nonsense - and nothing is created", async () => {
      const units = await h.ctx.prisma.orgUnit.count();
      for (const organizationId of [w.organization.id, o.organization.id, UNKNOWN_ID, "not-an-id", null]) {
        const res = await h.req(w.admin, "post", "/api/org-units", { name: `Named Org ${String(organizationId).slice(0, 4)}`, organizationId });
        assert.equal(res.status, 400, JSON.stringify(organizationId));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
        assert.ok(res.body.error.details.some((d) => /Unrecognized key/.test(d.message)), JSON.stringify(res.body.error.details));
      }
      assert.equal(await h.ctx.prisma.orgUnit.count(), units);
    });

    test("changing a unit: organizationId (a unit never changes Organization) is refused too, alone or beside a valid change", async () => {
      const before = await h.ctx.prisma.orgUnit.findUnique({ where: { id: w.units.sales.id } });
      for (const body of [{ organizationId: o.organization.id }, { name: "Renamed Too", organizationId: o.organization.id }, { parentId: null, organizationId: w.organization.id }]) {
        const res = await h.req(w.admin, "patch", `/api/org-units/${w.units.sales.id}`, body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
      assert.deepEqual(await h.ctx.prisma.orgUnit.findUnique({ where: { id: w.units.sales.id } }), before);
    });

    test("the tree takes no parameter at all: organizationId (the old SUPER_ADMIN narrowing) and any other are 400, for every role that may read it", async () => {
      for (const actor of [w.admin, w.manager, w.employee]) {
        for (const query of [`?organizationId=${w.organization.id}`, `?organizationId=${o.organization.id}`, "?anything=1"]) {
          const res = await h.req(actor, "get", `/api/org-units/tree${query}`);
          assert.equal(res.status, 400, `${actor.role} ${query}`);
          assert.equal(res.body.error.code, "VALIDATION_ERROR");
        }
        assert.equal((await h.req(actor, "get", "/api/org-units/tree")).status, 200, `${actor.role}: the tree itself is theirs`);
      }
    });
  });
});
