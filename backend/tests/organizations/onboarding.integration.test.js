// ORGANIZATION ONBOARDING (Phase 10). A SUPER_ADMIN creates an Organization and its first ADMIN; the Organization is born IN SETUP (setupCompletedAt NULL, no unit). Until its first
// unit exists nothing of the normal application works for anybody in it - the gate is in middlewares/authenticate.js, before any route or service - except what the ADMIN needs to get
// out of that state: who am I, log out, change my own name and password, look at the (empty) tree and create the FIRST unit, which must be a root unit and completes the setup in
// the same transaction, exactly once. The database says the same (triggers: one-way setup, setup needs an active unit, no managers or employees in an Organization in setup).
// The creation request itself and the filters of the list are tested in organizations.integration.test.js; the module gate in subscriptions-modules.integration.test.js.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

const INITIAL = "Initial-pass-1"; // chosen by the SUPER_ADMIN: must be replaced at the first login
const CHOSEN = "Chosen-pass-2"; // chosen by the ADMIN
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
const SETUP_REQUIRED = "ORGANIZATION_SETUP_REQUIRED";

let sequence = 0;

describe("organization onboarding", () => {
  let w; // the installation's own (operational) Organization, with its people and a SUPER_ADMIN

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
  });

  // ---- helpers ------------------------------------------------------------------------------------------------------
  const login = async (email, password) => {
    const res = await h.req(null, "post", "/api/auth/login", { email, password });
    assert.equal(res.status, 200, `login ${email}: ${JSON.stringify(res.body)}`);
    return res.body.token;
  };
  // POST /api/organizations by the SUPER_ADMIN: an Organization IN SETUP with its first ADMIN (who still has the initial password).
  async function createOrganization() {
    const n = ++sequence;
    const email = `onboarding${n}@onboarding.test`;
    const res = await h.req(w.superAdmin, "post", "/api/organizations", { name: `Onboarding Company ${n}`, admin: { name: `Onboarding Admin ${n}`, email, password: INITIAL } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { id: res.body.id, name: res.body.name, adminId: res.body.admin.id, email };
  }
  // The ADMIN logs in with the initial password and replaces it (the only thing allowed until then), then logs in again: a session limited ONLY by the setup gate.
  async function onboardedAdmin(organization) {
    const first = await login(organization.email, INITIAL);
    const changed = await h.call(first, "patch", `/api/users/${organization.adminId}`, { password: CHOSEN, currentPassword: INITIAL });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    return { id: organization.adminId, email: organization.email, token: await login(organization.email, CHOSEN) };
  }
  const pendingOrganization = async () => {
    const organization = await createOrganization();
    return { organization, admin: await onboardedAdmin(organization) };
  };

  const setupCompletedAt = async (id) => (await h.sql(`SELECT "setupCompletedAt" FROM "Organization" WHERE "id" = $1`, id))[0].setupCompletedAt;
  const unitCount = async (id) => (await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "organizationId" = $1`, id))[0].n;
  const audit = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  const completions = (organizationId) => audit({ action: "ORGANIZATION_SETUP_COMPLETED", organizationId });
  const createUnit = (admin, name, extra = {}) => h.req(admin, "post", "/api/org-units", { name, ...extra });
  const refusedBySetupGate = (res, label) => {
    assert.equal(res.status, 403, `${label}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error.code, SETUP_REQUIRED, label);
  };

  // =====================================================================================================================
  describe("an Organization is born in setup", () => {
    test("it has no unit and no completion time; its ADMIN must change the password; the audit trail has the Organization and the ADMIN - and no unit, no completion", async () => {
      const organization = await createOrganization();
      assert.equal(await setupCompletedAt(organization.id), null);
      assert.equal(await unitCount(organization.id), 0);
      const admin = await h.ctx.prisma.user.findUnique({ where: { id: organization.adminId } });
      assert.deepEqual([admin.role, admin.organizationId, admin.orgUnitId, admin.mustChangePassword, admin.isActive], ["ADMIN", organization.id, null, true, true]);

      const rows = await audit({ organizationId: organization.id });
      assert.deepEqual(rows.map((r) => r.action).sort(), ["ORGANIZATION_CREATED", "USER_CREATED"]);
      assert.ok(rows.every((r) => r.actorId === w.superAdmin.id));
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: { in: ["ORG_UNIT_CREATED", "ORGANIZATION_SETUP_COMPLETED"] }, organizationId: organization.id } }), 0);
      assert.ok(!JSON.stringify(rows).includes(INITIAL), "the initial password is never audited");
    });

    test("a unit name in the request is refused (400) and nothing is made: there is no unit to name", async () => {
      const counts = async () => [await h.ctx.prisma.organization.count(), await h.ctx.prisma.orgUnit.count(), await h.ctx.prisma.user.count(), await h.ctx.prisma.auditLog.count()];
      const before = await counts();
      const res = await h.req(w.superAdmin, "post", "/api/organizations", {
        name: "With A Unit Name",
        unitName: "Headquarters",
        admin: { name: "Some Admin", email: "unit.name@onboarding.test", password: INITIAL },
      });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
      assert.deepEqual(await counts(), before);
    });

    test("the SUPER_ADMIN sees it as in setup, in the list and when read", async () => {
      const organization = await createOrganization();
      const one = await h.req(w.superAdmin, "get", `/api/organizations/${organization.id}`);
      assert.deepEqual([one.status, one.body.setupComplete, one.body.setupCompletedAt], [200, false, null]);
      const pending = await h.req(w.superAdmin, "get", "/api/organizations?setupComplete=false");
      assert.deepEqual(pending.body.data.map((o) => o.id), [organization.id]);
      const complete = await h.req(w.superAdmin, "get", "/api/organizations?setupComplete=true");
      assert.deepEqual(complete.body.data.map((o) => o.id), [w.organization.id]);
    });

    test("an Organization made by the test fixture - the way every writer that does not know the column makes one - is OPERATIONAL, with its unit: nothing is gated", async () => {
      assert.notEqual(await setupCompletedAt(w.organization.id), null);
      const me = await h.req(w.admin, "get", "/api/auth/me");
      assert.equal(me.body.user.organization.setupComplete, true);
      assert.equal((await h.req(w.admin, "get", "/api/users")).status, 200);
      assert.equal((await h.req(w.manager, "get", "/api/users")).status, 200);
      assert.equal((await h.req(w.employee, "get", "/api/org-units/tree")).status, 200);
    });
  });

  // =====================================================================================================================
  describe("before the password is changed, THAT gate comes first", () => {
    test("the ADMIN with the initial password gets PASSWORD_CHANGE_REQUIRED - not the setup answer - on everything but the three requests that gate allows; no unit is made", async () => {
      const organization = await createOrganization();
      const token = await login(organization.email, INITIAL);
      for (const [method, path, body] of [
        ["get", "/api/org-units/tree"],
        ["post", "/api/org-units", { name: "Too Early" }],
        ["get", "/api/users"],
        ["get", "/api/attendance/me"],
        ["get", `/api/users/${organization.adminId}`],
      ]) {
        const res = await h.call(token, method, path, body);
        assert.equal(res.status, 403, `${method} ${path}`);
        assert.equal(res.body.error.code, "PASSWORD_CHANGE_REQUIRED", `${method} ${path}`);
      }
      assert.equal(await unitCount(organization.id), 0);
      assert.equal(await setupCompletedAt(organization.id), null);
      const me = await h.call(token, "get", "/api/auth/me");
      assert.equal(me.status, 200, "who am I is allowed by both gates");
      assert.equal(me.body.user.organization.setupComplete, false);
    });
  });

  // =====================================================================================================================
  describe("while the setup is pending, the ADMIN can do exactly five things", () => {
    let pending;
    beforeEach(async () => {
      pending = await pendingOrganization();
    });

    test("GET /api/auth/me says where they stand: setup incomplete, no modules - and never an Organization id", async () => {
      const res = await h.req(pending.admin, "get", "/api/auth/me");
      assert.equal(res.status, 200);
      assert.deepEqual([res.body.user.id, res.body.user.role, res.body.user.organization, res.body.user.modules], [pending.admin.id, "ADMIN", { setupComplete: false }, []]);
      assert.ok(!("organizationId" in res.body.user));
      assert.ok(!JSON.stringify(res.body).includes(pending.organization.id));
    });

    test("they can change their own name; the unit tree is empty; log out works and ends the session", async () => {
      const renamed = await h.req(pending.admin, "patch", `/api/users/${pending.admin.id}`, { name: "Renamed Administrator" });
      assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
      assert.equal(renamed.body.name, "Renamed Administrator");
      const tree = await h.req(pending.admin, "get", "/api/org-units/tree");
      assert.deepEqual([tree.status, tree.body], [200, []]);

      const second = await login(pending.organization.email, CHOSEN); // logout revokes every token of the user, so it gets a session of its own
      assert.equal((await h.call(second, "post", "/api/auth/logout")).status, 204);
      assert.equal((await h.call(second, "get", "/api/auth/me")).status, 401);
      assert.equal(await setupCompletedAt(pending.organization.id), null, "none of this completes the setup");
    });

    test("EVERY other route of the application is refused with 403 ORGANIZATION_SETUP_REQUIRED - for a valid token, valid ids and valid bodies - and changes nothing", async () => {
      const me = pending.admin.id;
      const other = w.employee.id;
      const unit = w.units.hq.id;
      const org = pending.organization.id;
      const routes = [
        // users
        ["get", "/api/users"],
        ["post", "/api/users", { name: "New Person", email: "new.person@onboarding.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: unit }],
        ["get", `/api/users/${me}`],
        ["get", `/api/users/${other}`],
        ["patch", `/api/users/${other}`, { name: "Changed" }],
        ["delete", `/api/users/${me}`],
        ["delete", `/api/users/${other}`],
        ["post", `/api/users/${other}/transfer`, { toUnitId: unit, reason: "A reason" }],
        ["get", `/api/users/${other}/transfers`],
        // organization units
        ["get", `/api/org-units/${unit}`],
        ["get", `/api/org-units/${unit}/managers`],
        ["patch", `/api/org-units/${unit}`, { name: "Renamed Unit" }],
        ["delete", `/api/org-units/${unit}`],
        // manager assignments
        ["put", `/api/managers/${other}/assignment`, { orgUnitId: unit, reason: "A reason" }],
        ["get", `/api/managers/${other}/assignments`],
        // attendance: all five
        ["post", "/api/attendance/check-in"],
        ["post", "/api/attendance/check-out"],
        ["get", "/api/attendance/me"],
        ["get", "/api/attendance"],
        ["patch", `/api/attendance/${UNKNOWN_ID}`, { checkOutAt: new Date().toISOString(), reason: "A reason" }],
        // the platform's routes: the gate comes before the role check
        ["get", "/api/organizations"],
        ["post", "/api/organizations", { name: "Sneaky", admin: { name: "Sneaky Admin", email: "sneaky@onboarding.test", password: "Passw0rd-1" } }],
        ["get", `/api/organizations/${org}`],
        ["patch", `/api/organizations/${org}`, { name: "Renamed" }],
        ["delete", `/api/organizations/${org}`],
        ["get", "/api/subscription-plans"],
        ["post", "/api/subscription-plans", { code: "SNEAKY_PLAN", name: "Sneaky", moduleCodes: [] }],
        ["get", `/api/organizations/${org}/subscription`],
        ["put", `/api/organizations/${org}/subscription`, { planId: null }],
        ["get", `/api/organizations/${org}/modules`],
        ["put", `/api/organizations/${org}/modules/ATTENDANCE`, { isEnabled: true }],
        ["post", `/api/organizations/${org}/modules/ATTENDANCE/exception`, { reason: "A reason" }],
        ["delete", `/api/organizations/${org}/modules/ATTENDANCE/exception`, { reason: "A reason" }],
      ];
      const before = await h.snapshot();
      for (const [method, path, body] of routes) {
        refusedBySetupGate(await h.req(pending.admin, method, path, body), `${method.toUpperCase()} ${path}`);
      }
      assert.equal(await h.snapshot(), before, "a gated request changes nothing - not even the audit trail");
      assert.equal(await setupCompletedAt(pending.organization.id), null);
    });

    test("the allow-list FAILS CLOSED: a different spelling, method or id of an allowed path is not allowed", async () => {
      const me = pending.admin.id;
      const other = w.employee.id;
      const spellings = [
        ["get", "/API/ORG-UNITS/TREE"], // Express routes it; the gate compares exactly
        ["get", "/api/org-units/%74ree"], // percent-encoded
        ["get", "/api/org-units/tree/extra"],
        ["get", "/api/org-units"], // there is no such route: the gate answers first
        ["put", "/api/org-units"],
        ["patch", "/api/org-units"],
        ["delete", "/api/org-units/tree"], // wrong method on an allowed path
        ["patch", `/api/users/${other}`], // somebody else's account
        ["patch", `/api/users/${me.toUpperCase()}`], // the id must match exactly
        ["patch", `/api/users/${me}/extra`],
        ["get", `/api/users/${me}`], // the own account may be CHANGED, not read, while pending
        ["delete", `/api/users/${me}`],
      ];
      const before = await h.snapshot();
      for (const [method, path] of spellings) {
        refusedBySetupGate(await h.req(pending.admin, method, path, method === "patch" ? { name: "Whoever" } : undefined), `${method.toUpperCase()} ${path}`);
      }
      // The auth routes carry their authentication PER ROUTE (the login is public), so a path or method that matches none of them is not served at all: 404, nothing to gate.
      for (const [method, path] of [["get", "/api/auth/me/extra"], ["post", "/api/auth/me"], ["get", "/api/auth/logout"]]) {
        const res = await h.req(pending.admin, method, path);
        assert.deepEqual([res.status, res.body.error.code], [404, "NOT_FOUND"], `${method.toUpperCase()} ${path}`);
      }
      assert.equal(await h.snapshot(), before);
    });

    test("what the gate does normalise - a trailing slash and a query string - still reaches the route, which then decides for itself", async () => {
      const tree = await h.req(pending.admin, "get", "/api/org-units/tree/");
      assert.deepEqual([tree.status, tree.body], [200, []], "a trailing slash is not a different path");
      const me = await h.req(pending.admin, "get", "/api/auth/me?anything=1");
      assert.equal(me.status, 200);
      const strict = await h.req(pending.admin, "get", "/api/org-units/tree?anything=1");
      assert.equal(strict.status, 400, "the gate let it through; the strict query schema of the route refused it");
      assert.equal(strict.body.error.code, "VALIDATION_ERROR");
      const child = await createUnit(pending.admin, "Child First", { parentId: w.units.hq.id });
      assert.equal(child.body.error.code, "ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT", "POST /api/org-units reaches the service: it refuses a child unit");
      assert.equal(await setupCompletedAt(pending.organization.id), null);
    });
  });

  // =====================================================================================================================
  describe("the first unit completes the setup", () => {
    let pending;
    beforeEach(async () => {
      pending = await pendingOrganization();
    });

    test("a CHILD unit cannot be the first (409 ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT); nothing is made and the setup stays pending", async () => {
      const res = await createUnit(pending.admin, "A Child", { parentId: crypto.randomUUID() });
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT");
      assert.equal(await unitCount(pending.organization.id), 0);
      assert.equal(await setupCompletedAt(pending.organization.id), null);
      assert.equal((await completions(pending.organization.id)).length, 0);
    });

    test("a failed attempt does NOT complete the setup: an invalid body, a field that is not the ADMIN's to name, a name that is nothing", async () => {
      for (const [body, status] of [
        [{}, 400],
        [{ name: "" }, 400],
        [{ name: "   " }, 400],
        [{ name: "Fine Name", organizationId: w.organization.id }, 400], // an Organization cannot be named: it is the caller's, from the database
        [{ name: "Fine Name", parentId: "not-a-uuid" }, 400],
        [{ name: "Fine Name", isActive: false }, 400],
      ]) {
        const res = await h.req(pending.admin, "post", "/api/org-units", body);
        assert.equal(res.status, status, JSON.stringify(body));
      }
      assert.equal(await unitCount(pending.organization.id), 0);
      assert.equal(await setupCompletedAt(pending.organization.id), null);
      assert.equal((await completions(pending.organization.id)).length, 0);
      assert.equal((await h.req(pending.admin, "get", "/api/users")).body.error.code, SETUP_REQUIRED, "still gated");
    });

    test("the first root unit: 201, the setup is complete at once, audited ONCE with the ADMIN as actor - and the SAME token then works on the normal routes", async () => {
      const res = await createUnit(pending.admin, "Head Office");
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(res.body.parentId, null);

      const completedAt = await setupCompletedAt(pending.organization.id);
      assert.ok(completedAt instanceof Date, "setupCompletedAt is set");
      assert.ok(Math.abs(Date.now() - completedAt.getTime()) < 60_000, "to the moment of the completion");
      assert.deepEqual((await h.ctx.prisma.orgUnit.findMany({ where: { organizationId: pending.organization.id } })).map((u) => [u.name, u.isActive]), [["Head Office", true]]);

      const rows = await completions(pending.organization.id);
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].actorId, rows[0].organizationId, rows[0].entity, rows[0].entityId], [pending.admin.id, pending.organization.id, "Organization", pending.organization.id]);
      assert.equal(rows[0].after.setupCompletedAt, completedAt.toISOString());
      const unitRows = await audit({ action: "ORG_UNIT_CREATED", organizationId: pending.organization.id });
      assert.equal(unitRows.length, 1);
      assert.ok(unitRows[0].createdAt <= rows[0].createdAt, "the unit, then the completion: one transaction");

      // the same session, no new login
      const users = await h.req(pending.admin, "get", "/api/users");
      assert.equal(users.status, 200, JSON.stringify(users.body));
      assert.deepEqual(users.body.data.map((u) => u.id), [pending.admin.id]);
      const me = await h.req(pending.admin, "get", "/api/auth/me");
      assert.equal(me.body.user.organization.setupComplete, true);
      assert.equal((await h.req(pending.admin, "get", "/api/org-units/tree")).body.map((n) => n.name).join(), "Head Office");
      const seenBySuperAdmin = await h.req(w.superAdmin, "get", `/api/organizations/${pending.organization.id}`);
      assert.deepEqual([seenBySuperAdmin.body.setupComplete, seenBySuperAdmin.body.setupCompletedAt], [true, completedAt.toISOString()]);
    });

    test("it happens once: more units (a second root, a child) are ordinary units - no second completion, the time never moves", async () => {
      const first = await createUnit(pending.admin, "Head Office");
      const completedAt = await setupCompletedAt(pending.organization.id);
      const root = await createUnit(pending.admin, "Second Root");
      const child = await createUnit(pending.admin, "A Child", { parentId: first.body.id });
      assert.deepEqual([root.status, child.status], [201, 201]);
      assert.equal(child.body.parentId, first.body.id);
      assert.equal((await completions(pending.organization.id)).length, 1);
      assert.equal((await setupCompletedAt(pending.organization.id)).getTime(), completedAt.getTime());
      assert.equal(await unitCount(pending.organization.id), 3);
    });

    test("a completed setup is never undone: no API field for it, and PostgreSQL refuses to clear or move it for any writer", async () => {
      await createUnit(pending.admin, "Head Office");
      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${pending.organization.id}`, { setupCompletedAt: null })).status, 400);
      for (const statement of [`UPDATE "Organization" SET "setupCompletedAt" = NULL WHERE "id" = $1`, `UPDATE "Organization" SET "setupCompletedAt" = now() + interval '1 day' WHERE "id" = $1`]) {
        const refused = await h.failure(h.exec(statement, pending.organization.id));
        assert.equal(refused?.code, "23514", statement);
        assert.match(refused.message, /is complete and cannot be changed or undone/);
      }
      assert.notEqual(await setupCompletedAt(pending.organization.id), null);
    });
  });

  // =====================================================================================================================
  describe("two first-unit requests at the same moment", () => {
    const ROUNDS = 5;

    test("different names: both succeed, the setup is completed exactly once (one audit row), never a 500", async () => {
      for (let round = 1; round <= ROUNDS; round++) {
        const { organization, admin } = await pendingOrganization();
        const results = await Promise.all([createUnit(admin, `North ${round}`), createUnit(admin, `South ${round}`)]);
        assert.deepEqual(results.map((r) => r.status), [201, 201], `round ${round}: ${JSON.stringify(results.map((r) => r.body))}`);
        assert.equal(await unitCount(organization.id), 2, `round ${round}`);
        assert.equal((await completions(organization.id)).length, 1, `round ${round}: one completion`);
        assert.notEqual(await setupCompletedAt(organization.id), null);
      }
    });

    test("the same name: one 201 and one 409 DUPLICATE_NAME; one unit, one completion", async () => {
      for (let round = 1; round <= ROUNDS; round++) {
        const { organization, admin } = await pendingOrganization();
        const results = await Promise.all([createUnit(admin, `Same Name ${round}`), createUnit(admin, `same name ${round}`)]);
        assert.deepEqual(results.map((r) => r.status).sort(), [201, 409], `round ${round}: ${JSON.stringify(results.map((r) => r.body))}`);
        assert.equal(results.find((r) => r.status === 409).body.error.code, "DUPLICATE_NAME");
        assert.equal(await unitCount(organization.id), 1, `round ${round}`);
        assert.equal((await completions(organization.id)).length, 1, `round ${round}`);
      }
    });

    test("a burst of six: all succeed, one completion, six units; and every other Organization stays exactly as it was", async () => {
      const bystander = await pendingOrganization();
      const { organization, admin } = await pendingOrganization();
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => createUnit(admin, `Burst ${i + 1}`)));
      assert.deepEqual(results.map((r) => r.status), [201, 201, 201, 201, 201, 201], JSON.stringify(results.map((r) => r.body)));
      assert.equal(await unitCount(organization.id), 6);
      assert.equal((await completions(organization.id)).length, 1);
      assert.equal(await setupCompletedAt(bystander.organization.id), null, "another Organization in setup is untouched");
      assert.equal(await unitCount(bystander.organization.id), 0);
    });
  });

  // =====================================================================================================================
  describe("isolation", () => {
    test("another Organization's ADMIN cannot complete or even reach an Organization in setup: their unit goes into THEIR Organization, and naming the other one is refused (400)", async () => {
      const pending = await pendingOrganization();
      const hijack = await createUnit(w.admin, "Not For You", { organizationId: pending.organization.id });
      assert.equal(hijack.status, 400, "an Organization is never named by the caller");
      const own = await createUnit(w.admin, "Our Own New Unit");
      assert.equal(own.status, 201);
      assert.equal((await h.ctx.prisma.orgUnit.findUnique({ where: { id: own.body.id } })).organizationId, w.organization.id);
      assert.equal(await unitCount(pending.organization.id), 0);
      assert.equal(await setupCompletedAt(pending.organization.id), null);

      assert.equal((await h.req(w.admin, "get", `/api/users/${pending.admin.id}`)).status, 404, "an account of another Organization does not exist for them");
      assert.equal((await h.req(w.admin, "get", `/api/organizations/${pending.organization.id}`)).status, 403, "and Organizations are the platform's");
    });

    test("an Organization in setup sees nothing of any other: after the first unit, another Organization's unit and people are 404, as for an unknown id", async () => {
      const pending = await pendingOrganization();
      assert.equal((await createUnit(pending.admin, "Head Office")).status, 201);
      assert.equal((await h.req(pending.admin, "get", `/api/org-units/${w.units.hq.id}`)).status, 404);
      assert.equal((await h.req(pending.admin, "get", `/api/users/${w.employee.id}`)).status, 404);
      const unknown = await h.req(pending.admin, "get", `/api/users/${UNKNOWN_ID}`);
      const guessed = await h.req(pending.admin, "get", `/api/users/${w.employee.id}`);
      assert.deepEqual([guessed.status, guessed.body.error.code, guessed.body.error.message], [unknown.status, unknown.body.error.code, unknown.body.error.message]);
    });

    test("the SUPER_ADMIN is never gated: it works on an Organization in setup, and its own session is not about any Organization", async () => {
      const pending = await pendingOrganization();
      const platform = [
        ["get", "/api/auth/me"],
        ["get", "/api/organizations"],
        ["get", `/api/organizations/${pending.organization.id}`],
        ["get", `/api/organizations/${pending.organization.id}/subscription`],
        ["put", `/api/organizations/${pending.organization.id}/subscription`, { planId: null }],
        ["get", `/api/organizations/${pending.organization.id}/modules`],
        ["get", "/api/subscription-plans"],
        ["get", "/api/users"],
      ];
      for (const [method, path, body] of platform) {
        const res = await h.req(w.superAdmin, method, path, body);
        assert.equal(res.status, 200, `${method} ${path}: ${JSON.stringify(res.body)}`);
      }
      const me = await h.req(w.superAdmin, "get", "/api/auth/me");
      assert.deepEqual([me.body.user.organization, me.body.user.modules], [null, []]);
      assert.equal(await setupCompletedAt(pending.organization.id), null, "nothing the platform does completes a setup");
    });
  });

  // =====================================================================================================================
  describe("the database says the same", () => {
    const insertMember = (role, organizationId, id = crypto.randomUUID()) =>
      h.exec(
        `INSERT INTO "User" ("id", "name", "email", "passwordHash", "role", "isActive", "organizationId", "updatedAt") VALUES ($1, 'Member', $2, 'x', $3::"Role", false, $4, now())`,
        id,
        `${id}@db.test`,
        role,
        organizationId,
      );

    test("a MANAGER or an EMPLOYEE cannot be created in an Organization in setup - even an inactive one, whoever writes", async () => {
      const organization = await createOrganization();
      for (const role of ["MANAGER", "EMPLOYEE"]) {
        const refused = await h.failure(insertMember(role, organization.id));
        assert.equal(refused?.code, "23514", role);
        assert.match(refused.message, /has not completed its setup/, role);
      }
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "User" WHERE "organizationId" = $1`, organization.id))[0].n, 1, "only the ADMIN");
      // an ADMIN is fine (that is how an Organization starts)
      assert.equal(await h.failure(insertMember("ADMIN", organization.id)), null);
    });

    test("an Organization inserted the old way (without the column) and without a unit is refused at commit; with an explicit NULL it may exist without one", async () => {
      const refused = await h.failure(h.exec(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES (gen_random_uuid()::text, 'Legacy Writer', now())`));
      assert.equal(refused?.code, "23514");
      assert.match(refused.message, /must contain at least one organizational unit/);
      assert.equal(await h.failure(h.exec(`INSERT INTO "Organization" ("id", "name", "setupCompletedAt", "updatedAt") VALUES (gen_random_uuid()::text, 'In Setup', NULL, now())`)), null);
    });

    test("completing the setup needs an ACTIVE unit: without one, or with only a deactivated one, PostgreSQL refuses", async () => {
      const organization = await createOrganization();
      const complete = () => h.exec(`UPDATE "Organization" SET "setupCompletedAt" = now() WHERE "id" = $1`, organization.id);
      const none = await h.failure(complete());
      assert.equal(none?.code, "23514");
      assert.match(none.message, /cannot complete its setup without an active organizational unit/);
      await h.exec(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "isActive", "updatedAt") VALUES (gen_random_uuid()::text, 'Retired', $1, false, now())`, organization.id);
      assert.equal((await h.failure(complete()))?.code, "23514", "an inactive unit is not enough");
      assert.equal(await setupCompletedAt(organization.id), null);
    });

    test("an Organization that existed before the column (backfilled: setupCompletedAt = createdAt) is operational and NEVER gated", async () => {
      const id = crypto.randomUUID();
      await h.ctx.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "createdAt", "setupCompletedAt", "updatedAt") VALUES ($1, 'Legacy Company', '2026-12-10 11:01:11.305', '2026-12-10 11:01:11.305', '2026-12-10 11:01:11.305')`, id);
        await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "updatedAt") VALUES (gen_random_uuid()::text, 'Legacy HQ', $1, now())`, id);
      });
      const admin = await h.createUser("ADMIN", null, { organizationId: id });
      assert.equal((await h.req(admin, "get", "/api/users")).status, 200);
      assert.equal((await h.req(admin, "get", "/api/auth/me")).body.user.organization.setupComplete, true);
      assert.equal((await h.req(w.superAdmin, "get", `/api/organizations/${id}`)).body.setupCompletedAt, "2026-12-10T11:01:11.305Z");
    });
  });

  // =====================================================================================================================
  describe("deactivating and re-activating around the setup", () => {
    test("an Organization in setup can be deactivated and re-activated by the SUPER_ADMIN WITHOUT a unit: its people lose their sessions, then log in again - and are still gated", async () => {
      const pending = await pendingOrganization();
      const off = await h.req(w.superAdmin, "delete", `/api/organizations/${pending.organization.id}`);
      assert.deepEqual([off.status, off.body.isActive, off.body.setupComplete], [200, false, false]);
      assert.equal((await h.req(pending.admin, "get", "/api/auth/me")).status, 401, "their session ended");
      assert.equal((await h.req(null, "post", "/api/auth/login", { email: pending.organization.email, password: CHOSEN })).status, 401, "and they cannot log in");

      const on = await h.req(w.superAdmin, "patch", `/api/organizations/${pending.organization.id}`, { isActive: true });
      assert.equal(on.status, 200, "no active unit is required: there is no unit to require yet");
      assert.deepEqual([on.body.isActive, on.body.setupComplete], [true, false]);
      const again = { token: await login(pending.organization.email, CHOSEN) };
      refusedBySetupGate(await h.req(again, "get", "/api/users"), "after re-activation");
      assert.equal((await createUnit(again, "Head Office")).status, 201);
      assert.equal((await h.req(again, "get", "/api/users")).status, 200);
    });

    test("a COMPLETED Organization without an active unit cannot be re-activated (409 ORGANIZATION_HAS_NO_ACTIVE_UNIT): the rule for operational Organizations is unchanged", async () => {
      const pending = await pendingOrganization();
      await createUnit(pending.admin, "Head Office");
      assert.equal((await h.req(w.superAdmin, "delete", `/api/organizations/${pending.organization.id}`)).status, 200);
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "organizationId" = $1`, pending.organization.id); // allowed while the Organization is inactive
      const res = await h.req(w.superAdmin, "patch", `/api/organizations/${pending.organization.id}`, { isActive: true });
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "ORGANIZATION_HAS_NO_ACTIVE_UNIT");
      assert.equal((await h.ctx.prisma.organization.findUnique({ where: { id: pending.organization.id } })).isActive, false);
    });
  });
});
