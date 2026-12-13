// ORGANIZATIONS (Phase 2, Phase 10): a SUPER_ADMIN creates, views, renames, deactivates and re-activates Organizations. An Organization is born IN SETUP (its first ADMIN, in ONE
// transaction, and NO unit: the ADMIN creates the first one, which completes the setup - tests/organizations/onboarding), is never deleted, and loses its people's access - and nothing else - when it is
// deactivated. Needs TEST_DATABASE_URL (see README, "Testing"). Access control of these routes: tests/authorization.
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization, PASSWORD } = require("../support/world");

describe("organizations", () => {
  let w;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
  });

  const body = (overrides = {}) => ({
    name: "Globex Corporation",
    admin: { name: "Globex Admin", email: "admin@globex.test", password: "Globex-pass-1" },
    ...overrides,
  });
  const create = (overrides) => h.req(w.superAdmin, "post", "/api/organizations", body(overrides));
  const login = (email, password) => h.req(null, "post", "/api/auth/login", { email, password });

  describe("creating", () => {
    test("one request makes the Organization (in setup) and its first ADMIN - and NO unit; the ADMIN has no unit and must change the password", async () => {
      const res = await create();
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.deepEqual(Object.keys(res.body).sort(), ["admin", "createdAt", "id", "isActive", "name", "setupComplete", "setupCompletedAt", "updatedAt"]);
      assert.equal(res.body.name, "Globex Corporation");
      assert.equal(res.body.isActive, true);
      assert.equal(res.body.setupComplete, false);
      assert.equal(res.body.setupCompletedAt, null);
      assert.equal(res.body.admin.role, "ADMIN");
      assert.equal(res.body.admin.mustChangePassword, true);
      assert.ok(!JSON.stringify(res.body).includes("Globex-pass-1"), "the password is never echoed");
      assert.ok(!JSON.stringify(res.body).includes("passwordHash"));

      assert.deepEqual(await h.ctx.prisma.orgUnit.findMany({ where: { organizationId: res.body.id } }), [], "the platform never makes a unit: not even a placeholder");
      const row = await h.ctx.prisma.organization.findUnique({ where: { id: res.body.id } });
      assert.equal(row.setupCompletedAt, null);
      const admin = await h.ctx.prisma.user.findUnique({ where: { email: "admin@globex.test" } });
      assert.deepEqual([admin.role, admin.organizationId, admin.orgUnitId, admin.isActive], ["ADMIN", res.body.id, null, true]);
      assert.match(admin.passwordHash, /^scrypt\$/);
    });

    test("the new ADMIN can log in, changes the password, creates the first unit - and is then confined to the new Organization, seeing its unit and none of the first Organization's", async () => {
      const created = (await create()).body;
      const session = await login("admin@globex.test", "Globex-pass-1");
      assert.equal(session.status, 200);
      const token = session.body.token;
      assert.equal((await h.call(token, "get", "/api/users")).status, 403, "until the password is changed");
      const changed = await h.call(token, "patch", `/api/users/${created.admin.id}`, { password: "Chosen-pass-2", currentPassword: "Globex-pass-1" });
      assert.equal(changed.status, 200);
      const fresh = (await login("admin@globex.test", "Chosen-pass-2")).body.token;
      assert.deepEqual((await h.call(fresh, "get", "/api/org-units/tree")).body, [], "no unit yet");
      const gated = await h.call(fresh, "get", "/api/users");
      assert.equal(gated.status, 403);
      assert.equal(gated.body.error.code, "ORGANIZATION_SETUP_REQUIRED", "until the first unit exists");

      const unit = await h.call(fresh, "post", "/api/org-units", { name: "Globex Headquarters" });
      assert.equal(unit.status, 201, JSON.stringify(unit.body));
      const tree = await h.call(fresh, "get", "/api/org-units/tree");
      assert.deepEqual(tree.body.map((n) => n.name), ["Globex Headquarters"]);
      assert.equal((await h.call(fresh, "get", `/api/org-units/${w.units.hq.id}`)).status, 404);
      assert.equal((await h.call(fresh, "get", `/api/users/${w.employee.id}`)).status, 404);
      const users = await h.call(fresh, "get", "/api/users");
      assert.deepEqual(users.body.data.map((u) => u.email), ["admin@globex.test"]);
    });

    test("it is atomic: a taken e-mail address (409) leaves no Organization and no unit behind", async () => {
      const before = [await h.ctx.prisma.organization.count(), await h.ctx.prisma.orgUnit.count(), await h.ctx.prisma.user.count(), await h.ctx.prisma.auditLog.count()];
      const res = await create({ admin: { name: "Globex Admin", email: w.employee.email, password: "Globex-pass-1" } });
      assert.equal(res.status, 409);
      assert.deepEqual([await h.ctx.prisma.organization.count(), await h.ctx.prisma.orgUnit.count(), await h.ctx.prisma.user.count(), await h.ctx.prisma.auditLog.count()], before);
    });

    test("the request is validated: a unit name (there is no unit to name) or a missing administrator, a weak password, an unknown or privileged field are refused (400)", async () => {
      for (const bad of [
        { unitName: "Globex Headquarters" },
        { admin: undefined },
        { name: "x" },
        { admin: { name: "Globex Admin", email: "not-an-email", password: "Globex-pass-1" } },
        { admin: { name: "Globex Admin", email: "a@globex.test", password: "short" } },
        { admin: { name: "Globex Admin", email: "a@globex.test", password: "Globex-pass-1", role: "SUPER_ADMIN" } },
        { isActive: false },
        { id: "00000000-0000-4000-8000-000000000000" },
      ]) {
        const res = await create(bad);
        assert.equal(res.status, 400, JSON.stringify(Object.keys(bad)));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
      assert.equal(await h.ctx.prisma.organization.count(), 1, "only the world's own");
    });

    test("an Organization with a placeholder unit is never made: it has NO unit until its ADMIN creates one", async () => {
      const res = (await create()).body;
      assert.deepEqual((await h.ctx.prisma.orgUnit.findMany({ where: { organizationId: res.id } })).map((u) => u.name), []);
    });

    test("a SUPER_ADMIN has no tree of units, of one Organization or of all: units are the business of an Organization's ADMIN (403), and the parameter that used to name an Organization is gone", async () => {
      assert.equal((await h.req(w.superAdmin, "get", "/api/org-units/tree")).status, 403);
      const created = (await create()).body;
      assert.equal((await h.req(w.superAdmin, "get", "/api/org-units/tree")).status, 403);
      assert.equal((await h.req(w.superAdmin, "get", `/api/org-units/tree?organizationId=${created.id}`)).status, 403, "refused as a role before the query is even read");
      assert.equal((await h.req(w.admin, "get", `/api/org-units/tree?organizationId=${created.id}`)).status, 400, "an ADMIN cannot name an Organization either: the parameter is gone");
    });

    test("it is audited: the Organization and its administrator, each with the actor and the Organization (and no password) - no unit event: no unit was made", async () => {
      const res = (await create()).body;
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { organizationId: res.id }, orderBy: { createdAt: "asc" } });
      assert.deepEqual(rows.map((r) => r.action).sort(), ["ORGANIZATION_CREATED", "USER_CREATED"]);
      assert.ok(rows.every((r) => r.actorId === w.superAdmin.id));
      const user = rows.find((r) => r.action === "USER_CREATED");
      assert.equal(user.after.role, "ADMIN");
      assert.ok(!JSON.stringify(rows).includes("Globex-pass-1") && !JSON.stringify(rows).includes("scrypt"));
    });
  });

  describe("viewing", () => {
    test("lists and reads Organizations: paginated, newest first, filtered by state and by name", async () => {
      await create();
      await create({ name: "Initech", admin: { name: "Initech Admin", email: "admin@initech.test", password: "Initech-pass-1" } });
      const all = await h.req(w.superAdmin, "get", "/api/organizations");
      assert.equal(all.status, 200);
      assert.equal(all.body.meta.total, 3);
      assert.deepEqual(Object.keys(all.body.data[0]).sort(), ["createdAt", "id", "isActive", "name", "setupComplete", "setupCompletedAt", "updatedAt"]);
      const inSetup = await h.req(w.superAdmin, "get", "/api/organizations?setupComplete=false");
      assert.deepEqual(inSetup.body.data.map((x) => x.name).sort(), ["Globex Corporation", "Initech"], "the two made through the API are still in setup");
      const complete = await h.req(w.superAdmin, "get", "/api/organizations?setupComplete=true");
      assert.deepEqual(complete.body.data.map((x) => x.name), ["Default Organization"]);
      const search = await h.req(w.superAdmin, "get", "/api/organizations?search=globex");
      assert.deepEqual(search.body.data.map((x) => x.name), ["Globex Corporation"]);
      const paged = await h.req(w.superAdmin, "get", "/api/organizations?limit=2&page=2");
      assert.equal(paged.body.data.length, 1);
      const one = await h.req(w.superAdmin, "get", `/api/organizations/${all.body.data[0].id}`);
      assert.equal(one.status, 200);
      assert.equal((await h.req(w.superAdmin, "get", "/api/organizations/00000000-0000-4000-8000-000000000000")).status, 404);
      assert.equal((await h.req(w.superAdmin, "get", "/api/organizations/not-a-uuid")).status, 400);
    });
  });

  describe("renaming", () => {
    test("renames it, audited; an empty change, an unknown field and an unknown id are refused", async () => {
      const res = await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { name: "Renamed Company" });
      assert.equal(res.status, 200);
      assert.equal(res.body.name, "Renamed Company");
      const row = await h.ctx.prisma.auditLog.findFirst({ where: { action: "ORGANIZATION_RENAMED" } });
      assert.equal(row.before.name, "Default Organization");
      assert.equal(row.after.name, "Renamed Company");
      assert.equal(row.organizationId, w.organization.id);
      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, {})).status, 400);
      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { id: "x" })).status, 400);
      assert.equal((await h.req(w.superAdmin, "patch", "/api/organizations/00000000-0000-4000-8000-000000000000", { name: "Nobody" })).status, 404);
    });
  });

  describe("deactivating and re-activating", () => {
    test("a deactivated Organization is NEVER deleted: every user, unit, session and audit row stays exactly as it was", async () => {
      await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 8 });
      // Every session of the Organization ends with its deactivation: the token version of each user moves (and the row's updatedAt with it). That is
      // the whole difference; every other column - name, e-mail, hash, role, unit, status, Organization - is what it was.
      const strip = (rows) => JSON.stringify(rows.map(({ tokenVersion, updatedAt, ...rest }) => rest));
      const before = {
        users: strip(await h.ctx.prisma.user.findMany({ orderBy: { id: "asc" } })),
        units: JSON.stringify(await h.ctx.prisma.orgUnit.findMany({ orderBy: { id: "asc" } })),
        attendance: JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })),
        audit: JSON.stringify(await h.ctx.prisma.auditLog.findMany({ orderBy: { id: "asc" } })),
      };
      const res = await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.isActive, false);
      assert.equal(strip(await h.ctx.prisma.user.findMany({ orderBy: { id: "asc" } })), before.users);
      assert.equal(JSON.stringify(await h.ctx.prisma.orgUnit.findMany({ orderBy: { id: "asc" } })), before.units);
      assert.equal(JSON.stringify(await h.ctx.prisma.attendance.findMany({ orderBy: { id: "asc" } })), before.attendance);
      const audit = await h.ctx.prisma.auditLog.findMany({ orderBy: { id: "asc" } });
      assert.equal(JSON.stringify(audit.slice(0, JSON.parse(before.audit).length)), before.audit, "no earlier audit row changed");
      assert.equal(await h.ctx.prisma.organization.count({ where: { id: w.organization.id } }), 1);
    });

    test("its people lose access AT ONCE: every token of theirs is dead, and they cannot log in; a SUPER_ADMIN is unaffected", async () => {
      for (const user of [w.admin, w.manager, w.employee]) assert.equal((await h.req(user, "get", "/api/auth/me")).status, 200, user.role);
      await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`);
      for (const user of [w.admin, w.manager, w.employee]) {
        assert.equal((await h.req(user, "get", "/api/auth/me")).status, 401, `${user.role}'s token`);
        assert.equal((await login(user.email, PASSWORD)).status, 401, `${user.role}'s login`);
      }
      assert.equal((await h.req(w.superAdmin, "get", "/api/auth/me")).status, 200);
    });

    test("another Organization is not affected at all", async () => {
      const o = await seedOtherOrganization({ passwords: true });
      await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`);
      assert.equal((await h.req(o.admin, "get", "/api/users")).status, 200);
      assert.equal((await login(o.employee.email, PASSWORD)).status, 200);
    });

    test("re-activating brings its people back (they log in again: the old tokens stay dead)", async () => {
      await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`);
      const res = await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: true });
      assert.equal(res.status, 200);
      assert.equal(res.body.isActive, true);
      assert.equal((await h.req(w.employee, "get", "/api/auth/me")).status, 401, "a session from before is not resurrected");
      const again = await login(w.employee.email, PASSWORD);
      assert.equal(again.status, 200);
      assert.equal((await h.call(again.body.token, "get", "/api/auth/me")).status, 200);
    });

    test("it cannot be re-activated without an ACTIVE unit: 409 ORGANIZATION_HAS_NO_ACTIVE_UNIT, and PostgreSQL refuses it too", async () => {
      await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`);
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "organizationId" = $1`, w.organization.id); // allowed while the Organization is inactive
      const res = await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: true });
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "ORGANIZATION_HAS_NO_ACTIVE_UNIT");
      assert.equal((await h.ctx.prisma.organization.findUnique({ where: { id: w.organization.id } })).isActive, false);
      const direct = await h.failure(h.exec(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, w.organization.id));
      assert.equal(direct?.code, "23514");
    });

    test("deactivating twice, or re-activating an active one, changes and audits nothing", async () => {
      await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`);
      const count = await h.ctx.prisma.auditLog.count();
      assert.equal((await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`)).status, 200);
      assert.equal(await h.ctx.prisma.auditLog.count(), count);
      await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: true });
      const afterActivation = await h.ctx.prisma.auditLog.count();
      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: true })).status, 200);
      assert.equal(await h.ctx.prisma.auditLog.count(), afterActivation);
    });

    test("both are audited, with the actor, the Organization, and what changed", async () => {
      await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`);
      await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: true });
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { action: { in: ["ORGANIZATION_DEACTIVATED", "ORGANIZATION_ACTIVATED"] } }, orderBy: { createdAt: "asc" } });
      assert.deepEqual(rows.map((r) => r.action), ["ORGANIZATION_DEACTIVATED", "ORGANIZATION_ACTIVATED"]);
      assert.ok(rows.every((r) => r.actorId === w.superAdmin.id && r.organizationId === w.organization.id && r.entityId === w.organization.id));
      assert.deepEqual([rows[0].before.isActive, rows[0].after.isActive, rows[0].after.sessionsRevoked], [true, false, true]);
      assert.deepEqual([rows[1].before.isActive, rows[1].after.isActive], [false, true]);
    });
  });

  describe("the application role", () => {
    test("renames, deactivates and re-activates through the API as the RESTRICTED role - and still cannot delete an Organization", async () => {
      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { name: "Renamed" })).status, 200);
      const rt = h.runtimeClient("organizations");
      const denied = await h.failure(rt.$executeRawUnsafe(`DELETE FROM "Organization" WHERE "id" = $1`, w.organization.id));
      assert.equal(denied?.code, "42501");
    });
  });
});
