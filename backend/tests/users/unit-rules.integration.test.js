// The role / organization / unit rule through the HTTP API (Phase 1). PostgreSQL enforces it with a CHECK constraint and composite
// foreign keys (tests/database/*); the service answers with a clear 400 INVALID_ORG_UNIT first, so a client never sees a database
// error. The existing code is reused on purpose: the frontend already shows it on the unit field. The response shapes did not
// change for an ADMIN: a user JSON has no organization field (a SUPER_ADMIN's answers carry it, Phase 2). Since Phase 2 only a SUPER_ADMIN creates
// an ADMIN ACCOUNT (and names its Organization), so the cases about ADMIN accounts are made by one; the rules they prove are the same.
// PHASE 10: nobody moves a person between roles to or from ADMIN any more (the platform identity manages ADMIN accounts but never changes a role: 403; an ADMIN
// cannot either), so "a promotion/demotion needs the unit in the same request" has no API path left: the refusals are asserted here, the CHECK that backs the
// rule is tested in tests/database. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

const PASSWORD = "Passw0rd-1";
let counter = 0;

describe("users: an ADMIN has no unit, an ACTIVE MANAGER or EMPLOYEE has one", () => {
  let organization;
  let sales;
  let ops;
  let admin;
  let superAdmin;

  const createAsSuper = (body) => h.req(superAdmin, "POST", "/api/users", { name: "Test User", email: `rule${++counter}@hr.test`, password: PASSWORD, ...body });
  const patchAsSuper = (id, body) => h.req(superAdmin, "PATCH", `/api/users/${id}`, body);
  const create = (body) => h.req(admin, "POST", "/api/users", { name: "Test User", email: `rule${++counter}@hr.test`, password: PASSWORD, ...body });
  const patch = (id, body) => h.req(admin, "PATCH", `/api/users/${id}`, body);
  const row = (id) => h.ctx.prisma.user.findUnique({ where: { id } });

  before(async () => {
    await h.start();
    organization = await h.useDefaultOrganization();
    sales = await h.createOrgUnit({ organizationId: organization.id, name: "Sales" });
    ops = await h.createOrgUnit({ organizationId: organization.id, name: "Ops" });
    admin = await h.createUser("ADMIN", null, { password: PASSWORD });
    superAdmin = await h.createUser("SUPER_ADMIN", null, { password: PASSWORD });
  });
  after(h.stop);

  describe("creating a user", () => {
    test("a MANAGER or EMPLOYEE with a unit is created in the Organization of that unit; the response has no organization field", async () => {
      for (const role of ["MANAGER", "EMPLOYEE"]) {
        const res = await create({ role, orgUnitId: sales.id });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal(res.body.orgUnitId, sales.id);
        assert.ok(!("organizationId" in res.body), "the API response shape did not change");
        assert.equal((await row(res.body.id)).organizationId, organization.id);
      }
    });

    test("the role defaults to EMPLOYEE, which also needs a unit", async () => {
      assert.equal((await create({})).status, 400);
      const ok = await create({ orgUnitId: ops.id });
      assert.equal(ok.status, 201);
      assert.equal(ok.body.role, "EMPLOYEE");
    });

    test("an ADMIN without a unit is created, by a SUPER_ADMIN, in the Organization the SUPER_ADMIN names (an ADMIN cannot create one)", async () => {
      const res = await createAsSuper({ role: "ADMIN", organizationId: organization.id });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.orgUnitId, null);
      assert.equal((await row(res.body.id)).organizationId, organization.id);
      assert.equal(res.body.organizationId, organization.id, "a SUPER_ADMIN's answer says which Organization");
      const byAdmin = await create({ role: "ADMIN" });
      assert.equal(byAdmin.status, 403);
      assert.equal(byAdmin.body.error.code, "FORBIDDEN");
    });

    test("an ADMIN account needs an Organization named: 400 INVALID_ORGANIZATION without one, and for an Organization that does not exist", async () => {
      const without = await createAsSuper({ role: "ADMIN" });
      assert.equal(without.status, 400);
      assert.equal(without.body.error.code, "INVALID_ORGANIZATION");
      const unknown = await createAsSuper({ role: "ADMIN", organizationId: "00000000-0000-4000-8000-000000000000" });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.body.error.code, "INVALID_ORGANIZATION");
    });

    test("a MANAGER or EMPLOYEE WITHOUT a unit (omitted or null) is refused with INVALID_ORG_UNIT", async () => {
      for (const body of [{ role: "MANAGER" }, { role: "EMPLOYEE" }, { role: "MANAGER", orgUnitId: null }, { role: "EMPLOYEE", orgUnitId: null }]) {
        const res = await create(body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
        assert.match(res.body.error.message, /active MANAGER or EMPLOYEE must belong to an organizational unit/);
      }
    });

    test("an ADMIN WITH a unit is refused with INVALID_ORG_UNIT", async () => {
      const res = await createAsSuper({ role: "ADMIN", orgUnitId: sales.id, organizationId: organization.id });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
      assert.match(res.body.error.message, /ADMIN does not belong to an organizational unit/);
    });

    test("a unit that does not exist is still the same 400 INVALID_ORG_UNIT as before", async () => {
      const res = await create({ role: "EMPLOYEE", orgUnitId: "00000000-0000-4000-8000-000000000000" });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
      assert.match(res.body.error.message, /does not exist/);
    });

    test("a refused request creates nothing", async () => {
      const before = await h.ctx.prisma.user.count();
      await create({ role: "MANAGER" });
      await create({ role: "ADMIN", orgUnitId: sales.id }); // refused by the policy: an ADMIN creates no ADMIN
      await createAsSuper({ role: "ADMIN", orgUnitId: sales.id, organizationId: organization.id }); // refused by the unit rule
      assert.equal(await h.ctx.prisma.user.count(), before);
    });
  });

  describe("changing a user", () => {
    test("nobody promotes an EMPLOYEE to ADMIN: a SUPER_ADMIN does not even see an employee (404), an ADMIN may not grant the role (403) - with or without the unit cleared", async () => {
      const employee = (await create({ role: "EMPLOYEE", orgUnitId: sales.id })).body;
      for (const body of [{ role: "ADMIN" }, { role: "ADMIN", orgUnitId: null }]) {
        const asSuper = await patchAsSuper(employee.id, body);
        assert.equal(asSuper.status, 404, "an operational account does not exist for the platform identity");
        const asAdmin = await patch(employee.id, body);
        assert.equal(asAdmin.status, 403, "an ADMIN cannot promote anyone to ADMIN");
      }
      const stored = await row(employee.id);
      assert.deepEqual([stored.role, stored.orgUnitId], ["EMPLOYEE", sales.id], "nothing was changed");
    });

    test("nobody demotes an ADMIN to MANAGER or EMPLOYEE (403, with or without a unit in the same request), and an ADMIN account cannot be given a unit (400 INVALID_ORG_UNIT)", async () => {
      for (const role of ["MANAGER", "EMPLOYEE"]) {
        const target = (await createAsSuper({ role: "ADMIN", organizationId: organization.id })).body;
        for (const body of [{ role }, { role, orgUnitId: ops.id }]) {
          const refused = await patchAsSuper(target.id, body);
          assert.equal(refused.status, 403, `${role} ${JSON.stringify(body)}`);
          assert.equal((await patch(target.id, body)).status, 403, "and an ADMIN cannot do it either");
        }
        const withUnit = await patchAsSuper(target.id, { orgUnitId: ops.id });
        assert.equal(withUnit.status, 400);
        assert.equal(withUnit.body.error.code, "INVALID_ORG_UNIT");
        assert.match(withUnit.body.error.message, /ADMIN does not belong to an organizational unit/);
        const stored = await row(target.id);
        assert.deepEqual([stored.role, stored.orgUnitId], ["ADMIN", null], "nothing was changed");
      }
    });

    test("an ACTIVE employee cannot lose their unit", async () => {
      const employee = (await create({ role: "EMPLOYEE", orgUnitId: sales.id })).body;
      const res = await patch(employee.id, { orgUnitId: null });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
      assert.equal((await row(employee.id)).orgUnitId, sales.id);
    });

    test("an employee can be moved to another unit of the same Organization", async () => {
      const employee = (await create({ role: "EMPLOYEE", orgUnitId: sales.id })).body;
      const res = await patch(employee.id, { orgUnitId: ops.id });
      assert.equal(res.status, 200);
      assert.equal(res.body.orgUnitId, ops.id);
    });

    test("an ACTIVE account can still be deactivated (DELETE) - its unit stays as it is", async () => {
      const employee = (await create({ role: "EMPLOYEE", orgUnitId: sales.id })).body;
      const res = await h.req(admin, "DELETE", `/api/users/${employee.id}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.isActive, false);
      assert.equal(res.body.orgUnitId, sales.id);
    });
  });

  describe("legacy inactive accounts without a unit", () => {
    let legacyEmployee;
    let legacyManager;

    before(async () => {
      legacyEmployee = await h.createUser("EMPLOYEE", null, { isActive: false });
      legacyManager = await h.createUser("MANAGER", null, { isActive: false });
    });

    test("they can still be edited while they stay inactive without a unit", async () => {
      for (const user of [legacyEmployee, legacyManager]) {
        const res = await patch(user.id, { name: "Renamed legacy account" });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.isActive, false);
        assert.equal(res.body.orgUnitId, null);
      }
    });

    test("they cannot be RE-ACTIVATED without a unit", async () => {
      for (const user of [legacyEmployee, legacyManager]) {
        const res = await patch(user.id, { isActive: true });
        assert.equal(res.status, 400, user.role);
        assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
        assert.equal((await row(user.id)).isActive, false, "still inactive");
      }
    });

    test("they can be re-activated together with a valid unit", async () => {
      const ok = await patch(legacyEmployee.id, { isActive: true, orgUnitId: sales.id });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.isActive, true);
      assert.equal(ok.body.orgUnitId, sales.id);
    });

    test("assigning a unit alone (without re-activating) is allowed: the unit is given BEFORE the account comes back", async () => {
      const res = await patch(legacyManager.id, { orgUnitId: ops.id });
      assert.equal(res.status, 200);
      assert.equal(res.body.isActive, false);
      const second = await patch(legacyManager.id, { isActive: true });
      assert.equal(second.status, 200, "now that it has a unit it can be re-activated");
    });
  });

  describe("with a SECOND Organization", () => {
    let foreignUnit;
    before(async () => {
      foreignUnit = (await h.createOrganization("Another organization", "Foreign unit")).unit;
    });

    test("a unit of ANOTHER Organization is refused, and the user keeps their unit: an ADMIN is told it does not exist (its id cannot be probed); a SUPER_ADMIN does not see the employee at all", async () => {
      const employee = (await create({ role: "EMPLOYEE", orgUnitId: sales.id })).body;
      const asSuper = await patchAsSuper(employee.id, { orgUnitId: foreignUnit.id });
      assert.equal(asSuper.status, 404, "an operational account does not exist for the platform identity");
      const asAdmin = await patch(employee.id, { orgUnitId: foreignUnit.id });
      assert.equal(asAdmin.status, 400);
      assert.equal(asAdmin.body.error.code, "INVALID_ORG_UNIT");
      assert.match(asAdmin.body.error.message, /does not exist/, "another Organization's unit does not exist for an ADMIN: its id cannot be probed");
      assert.equal((await row(employee.id)).orgUnitId, sales.id);
    });

    test("a legacy inactive account cannot be re-activated with a unit of another Organization", async () => {
      const legacy = await h.createUser("EMPLOYEE", null, { isActive: false });
      const res = await patch(legacy.id, { isActive: true, orgUnitId: foreignUnit.id });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
      assert.equal((await row(legacy.id)).isActive, false);
    });

    test("a new user cannot be created in the foreign Organization: not by an ADMIN of this one (400 INVALID_ORG_UNIT) and not by a SUPER_ADMIN (403: it makes ADMIN accounts only)", async () => {
      const byAdmin = await create({ role: "EMPLOYEE", orgUnitId: foreignUnit.id });
      assert.equal(byAdmin.status, 400);
      assert.equal(byAdmin.body.error.code, "INVALID_ORG_UNIT");
      const bySuper = await createAsSuper({ role: "EMPLOYEE", orgUnitId: foreignUnit.id });
      assert.equal(bySuper.status, 403);
      assert.equal(await h.ctx.prisma.user.count({ where: { organization: { name: "Another organization" } } }), 0, "nobody was made there");
    });

    test("naming another Organization than your own is refused (403 for an ADMIN, whichever unit they give): the Organization is the caller's, never the request's", async () => {
      const res = await create({ role: "EMPLOYEE", orgUnitId: sales.id, organizationId: foreignUnit.organizationId });
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, "FORBIDDEN");
    });
  });
});

