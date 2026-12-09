// The role / organization / unit rule through the HTTP API (Phase 1). PostgreSQL enforces it with a CHECK constraint and composite
// foreign keys (tests/database/*); the service answers with a clear 400 INVALID_ORG_UNIT first, so a client never sees a database
// error. The existing code is reused on purpose: the frontend already shows it on the unit field. The response shapes did not
// change: a user JSON has no organization field. Needs TEST_DATABASE_URL (see README, "Testing").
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

  const create = (body) => h.req(admin, "POST", "/api/users", { name: "Test User", email: `rule${++counter}@hr.test`, password: PASSWORD, ...body });
  const patch = (id, body) => h.req(admin, "PATCH", `/api/users/${id}`, body);
  const row = (id) => h.ctx.prisma.user.findUnique({ where: { id } });

  before(async () => {
    await h.start();
    organization = await h.useDefaultOrganization();
    sales = await h.createOrgUnit({ organizationId: organization.id, name: "Sales" });
    ops = await h.createOrgUnit({ organizationId: organization.id, name: "Ops" });
    admin = await h.createUser("ADMIN", null, { password: PASSWORD });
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

    test("an ADMIN without a unit is created in the installation's Organization", async () => {
      const res = await create({ role: "ADMIN" });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.orgUnitId, null);
      assert.equal((await row(res.body.id)).organizationId, organization.id);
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
      const res = await create({ role: "ADMIN", orgUnitId: sales.id });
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
      await create({ role: "ADMIN", orgUnitId: sales.id });
      assert.equal(await h.ctx.prisma.user.count(), before);
    });
  });

  describe("changing a user", () => {
    test("promoting an EMPLOYEE to ADMIN must clear the unit in the same request; both together work", async () => {
      const employee = (await create({ role: "EMPLOYEE", orgUnitId: sales.id })).body;
      const bad = await patch(employee.id, { role: "ADMIN" });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error.code, "INVALID_ORG_UNIT");
      assert.equal((await row(employee.id)).role, "EMPLOYEE", "nothing was changed");

      const ok = await patch(employee.id, { role: "ADMIN", orgUnitId: null });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.role, "ADMIN");
      assert.equal(ok.body.orgUnitId, null);
    });

    test("demoting an ADMIN to MANAGER or EMPLOYEE needs a unit in the same request", async () => {
      for (const role of ["MANAGER", "EMPLOYEE"]) {
        const target = (await create({ role: "ADMIN" })).body;
        const bad = await patch(target.id, { role });
        assert.equal(bad.status, 400, role);
        assert.equal(bad.body.error.code, "INVALID_ORG_UNIT");
        const ok = await patch(target.id, { role, orgUnitId: ops.id });
        assert.equal(ok.status, 200, JSON.stringify(ok.body));
        assert.equal(ok.body.orgUnitId, ops.id);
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

  describe("with a SECOND Organization (added with SQL: there is no API for it before Phase 2)", () => {
    let foreignUnit;
    before(async () => {
      foreignUnit = (await h.createOrganization("Another organization", "Foreign unit")).unit;
    });

    test("a unit of ANOTHER Organization is refused, and the user keeps their unit", async () => {
      const employee = (await create({ role: "EMPLOYEE", orgUnitId: sales.id })).body;
      const res = await patch(employee.id, { orgUnitId: foreignUnit.id });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
      assert.match(res.body.error.message, /belongs to another organization/);
      assert.equal((await row(employee.id)).orgUnitId, sales.id);
    });

    test("a legacy inactive account cannot be re-activated with a unit of another Organization", async () => {
      const legacy = await h.createUser("EMPLOYEE", null, { isActive: false });
      const res = await patch(legacy.id, { isActive: true, orgUnitId: foreignUnit.id });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
      assert.equal((await row(legacy.id)).isActive, false);
    });

    test("a new user of the foreign Organization is created through its unit (the Organization comes from the unit)", async () => {
      const res = await create({ role: "EMPLOYEE", orgUnitId: foreignUnit.id });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.notEqual((await row(res.body.id)).organizationId, organization.id);
    });
  });
});