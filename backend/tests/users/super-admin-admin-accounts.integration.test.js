// THE PLATFORM'S ADMIN ACCOUNTS (Phase 10). A SUPER_ADMIN is a platform identity: through /api/users it creates, lists, reads, activates and deactivates ADMIN accounts of any Organization -
// and nothing else about anybody. It never creates or touches a MANAGER or an EMPLOYEE (to the platform those accounts do not exist: 404), never changes a role, never gives an ADMIN a
// unit, never moves an account to another Organization. The last active ADMIN of an Organization stays (409 LAST_ADMIN, under concurrency too) and PostgreSQL says the same. An ADMIN
// manages MANAGER and EMPLOYEE accounts of ITS Organization and cannot touch an ADMIN or a SUPER_ADMIN at all. Every one of these actions is audited without any secret.
// (The race on the last ADMIN between SUPER_ADMINs of different shapes is also in last-admin.integration.test.js; the platform's own last-account rule in last-super-admin.integration.test.js;
// the database triggers in tests/database. Needs TEST_DATABASE_URL, see README, "Testing".)
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
const INITIAL = "Sup3r-Secret-Pass1"; // chosen by the SUPER_ADMIN for a new ADMIN
const CHOSEN = "Another-Secret-Pass9"; // chosen by that ADMIN
let sequence = 0;

describe("the SUPER_ADMIN manages ADMIN accounts - and only those", () => {
  let w; // the installation's Organization
  let o; // a second, independent Organization

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
    o = await seedOtherOrganization({ passwords: true });
  });

  // ---- helpers --------------------------------------------------------------------------------------------------------
  const sa = () => w.superAdmin;
  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const audit = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  const userCount = () => h.ctx.prisma.user.count();
  const adminBody = (organizationId, overrides = {}) => ({ name: "New Administrator", email: `new.admin${++sequence}@accounts.test`, password: INITIAL, role: "ADMIN", organizationId, ...overrides });
  const createAdmin = (actor, organizationId, overrides) => h.req(actor, "post", "/api/users", adminBody(organizationId, overrides));
  const deactivate = (actor, target) => h.req(actor, "delete", `/api/users/${target.id}`);
  const patch = (actor, target, body) => h.req(actor, "patch", `/api/users/${target.id}`, body);
  const login = (email, password) => h.req(null, "post", "/api/auth/login", { email, password });
  const activeAdmins = (organizationId) => h.ctx.prisma.user.count({ where: { organizationId, role: "ADMIN", isActive: true } });
  // the answer for an id that was never used: what "does not exist for you" must look like, byte for byte except the request id
  const shape = (res) => [res.status, res.body.error.code, res.body.error.message];
  // an Organization of its own, with its unit and N administrators (a race needs one: a survivor of an earlier round would be "another administrator")
  let organizations = 0;
  async function organizationWithAdmins(n) {
    const { organization } = await h.createOrganization(`Admin accounts company ${++organizations}`, "Its unit");
    const admins = [];
    for (let i = 0; i < n; i++) admins.push(await h.createUser("ADMIN", null, { organizationId: organization.id, password: INITIAL }));
    return { organization, admins };
  }

  // =====================================================================================================================
  describe("creating ADMIN accounts", () => {
    test("the SUPER_ADMIN creates a further ADMIN for an Organization it names: no unit, the initial password must be replaced, audited with the actor - and the new ADMIN works after that", async () => {
      const res = await createAdmin(sa(), w.organization.id, { email: "second.admin@accounts.test" });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.deepEqual(Object.keys(res.body).sort(), ["createdAt", "email", "id", "isActive", "mustChangePassword", "name", "orgUnitId", "organizationId", "role", "updatedAt"]);
      assert.deepEqual([res.body.role, res.body.organizationId, res.body.orgUnitId, res.body.mustChangePassword, res.body.isActive], ["ADMIN", w.organization.id, null, true, true]);
      assert.ok(!JSON.stringify(res.body).includes(INITIAL), "the password is never echoed");
      assert.match((await stored(res.body.id)).passwordHash, /^scrypt\$/, "and is stored only as a hash");
      assert.equal(await activeAdmins(w.organization.id), 2);

      const rows = await audit({ action: "USER_CREATED", entityId: res.body.id });
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].actorId, rows[0].organizationId, rows[0].subjectUserId], [sa().id, w.organization.id, res.body.id]);
      assert.deepEqual([rows[0].after.role, rows[0].after.mustChangePassword], ["ADMIN", true]);

      // the new ADMIN: forced to change the password, then a normal ADMIN of that Organization (it is operational)
      const session = await login("second.admin@accounts.test", INITIAL);
      assert.equal(session.status, 200);
      assert.equal((await h.call(session.body.token, "get", "/api/users")).body.error.code, "PASSWORD_CHANGE_REQUIRED");
      assert.equal((await h.call(session.body.token, "patch", `/api/users/${res.body.id}`, { password: CHOSEN, currentPassword: INITIAL })).status, 200);
      const fresh = (await login("second.admin@accounts.test", CHOSEN)).body.token;
      const users = await h.call(fresh, "get", "/api/users");
      assert.equal(users.status, 200);
      assert.ok(users.body.data.some((u) => u.id === w.manager.id), "it administers the people of its Organization");
      assert.ok(!users.body.data.some((u) => u.id === o.manager.id), "and only those");
    });

    test("it is refused - and nothing is made - without an Organization, for an unknown one, with a unit, with a taken e-mail address or a weak password", async () => {
      const before = await userCount();
      const cases = [
        [adminBody(undefined, { organizationId: undefined }), 400, "INVALID_ORGANIZATION"],
        [adminBody(UNKNOWN_ID), 400, "INVALID_ORGANIZATION"],
        [adminBody(w.organization.id, { orgUnitId: w.units.hq.id }), 400, "INVALID_ORG_UNIT"], // an ADMIN has no unit
        [adminBody(w.organization.id, { orgUnitId: o.units.root.id }), 400, "INVALID_ORG_UNIT"], // not even one of another Organization
        [adminBody(w.organization.id, { email: w.employee.email }), 409, "CONFLICT"],
        [adminBody(w.organization.id, { password: "short" }), 400, "VALIDATION_ERROR"],
        [adminBody(w.organization.id, { name: "x" }), 400, "VALIDATION_ERROR"],
      ];
      for (const [body, status, code] of cases) {
        const res = await h.req(sa(), "post", "/api/users", body);
        assert.equal(res.status, status, JSON.stringify(res.body));
        if (status !== 409) assert.equal(res.body.error.code, code, JSON.stringify(body));
      }
      assert.equal(await userCount(), before);
    });

    test("it never creates a MANAGER, an EMPLOYEE (not even by leaving the role out) or a SUPER_ADMIN: 403, audited with the rule, nothing made", async () => {
      const before = await userCount();
      const attempts = [
        [adminBody(w.organization.id, { role: "MANAGER", orgUnitId: w.units.sales.id }), "ROLE_NOT_CREATABLE"],
        [adminBody(w.organization.id, { role: "EMPLOYEE", orgUnitId: w.units.sales.id }), "ROLE_NOT_CREATABLE"],
        [{ ...adminBody(w.organization.id, { orgUnitId: w.units.sales.id }), role: undefined }, "ROLE_NOT_CREATABLE"], // the role defaults to EMPLOYEE
        [adminBody(w.organization.id, { role: "SUPER_ADMIN" }), "PRIVILEGED_ACCOUNT_CREATION"],
      ];
      for (const [body] of attempts) {
        const res = await h.req(sa(), "post", "/api/users", body);
        assert.equal(res.status, 403, JSON.stringify(body));
        assert.equal(res.body.error.code, "FORBIDDEN");
      }
      assert.equal(await userCount(), before);
      const denials = await audit({ action: "USER_CREATE_DENIED", actorId: sa().id });
      assert.deepEqual(denials.map((r) => r.reason), attempts.map(([, rule]) => rule));
      assert.ok(!JSON.stringify(denials).includes(INITIAL), "the body of a refused request is never copied into the trail");
    });
  });

  // =====================================================================================================================
  describe("listing and reading", () => {
    test("the list is the ADMIN accounts of every Organization - and no MANAGER, no EMPLOYEE, whatever the filter - each with the Organization it belongs to", async () => {
      const all = await h.req(sa(), "get", "/api/users");
      assert.equal(all.status, 200);
      assert.deepEqual(all.body.data.map((u) => u.id).sort(), [w.admin.id, o.admin.id, o.secondAdmin.id].sort());
      assert.ok(all.body.data.every((u) => u.role === "ADMIN" && typeof u.organizationId === "string"));
      assert.equal(all.body.meta.total, 3);

      const narrowed = await h.req(sa(), "get", `/api/users?organizationId=${o.organization.id}`);
      assert.deepEqual(narrowed.body.data.map((u) => u.id).sort(), [o.admin.id, o.secondAdmin.id].sort());
      assert.deepEqual((await h.req(sa(), "get", `/api/users?organizationId=${UNKNOWN_ID}`)).body.data, []);

      // the filter on the role is not the SUPER_ADMIN's to remove, and an ADMIN has no unit
      for (const query of ["role=MANAGER", "role=EMPLOYEE", "role=SUPER_ADMIN", `orgUnitId=${w.units.sales.id}`, `role=EMPLOYEE&organizationId=${w.organization.id}`]) {
        const res = await h.req(sa(), "get", `/api/users?${query}`);
        assert.deepEqual([res.status, res.body.data, res.body.meta.total], [200, [], 0], query);
      }
      const search = await h.req(sa(), "get", `/api/users?search=${encodeURIComponent(w.employee.email)}`);
      assert.deepEqual(search.body.data, [], "a search finds no employee either");
      assert.equal((await h.req(sa(), "get", `/api/users?search=${encodeURIComponent(o.secondAdmin.email)}`)).body.data.length, 1);
    });

    test("an ADMIN lists the people of ITS Organization only: no ADMIN of another one, whatever it filters by", async () => {
      const own = await h.req(w.admin, "get", "/api/users?limit=100");
      const ids = own.body.data.map((u) => u.id);
      for (const person of [w.admin, w.manager, w.employee, w.peer, w.outsider, w.outsiderManager]) assert.ok(ids.includes(person.id), person.role);
      for (const stranger of [o.admin, o.secondAdmin, o.manager, o.employee]) assert.ok(!ids.includes(stranger.id), `${stranger.role} of another Organization`);
      assert.ok(!own.body.data.some((u) => "organizationId" in u), "an ADMIN is never told an Organization id");
      assert.deepEqual((await h.req(w.admin, "get", "/api/users?role=ADMIN")).body.data.map((u) => u.id), [w.admin.id]);
      assert.equal((await h.req(w.admin, "get", `/api/users?organizationId=${o.organization.id}`)).status, 403);
    });

    test("it reads an ADMIN (200, with the Organization) - and a MANAGER or EMPLOYEE is 404, the very answer for an id that was never used", async () => {
      const admin = await h.req(sa(), "get", `/api/users/${o.admin.id}`);
      assert.equal(admin.status, 200);
      assert.deepEqual([admin.body.id, admin.body.role, admin.body.organizationId], [o.admin.id, "ADMIN", o.organization.id]);
      const unknown = await h.req(sa(), "get", `/api/users/${UNKNOWN_ID}`);
      for (const person of [w.manager, w.employee, w.peer, o.manager, o.employee]) {
        assert.deepEqual(shape(await h.req(sa(), "get", `/api/users/${person.id}`)), shape(unknown), person.role);
      }
    });
  });

  // =====================================================================================================================
  describe("activating and deactivating ADMIN accounts", () => {
    test("deactivating an ADMIN ends its sessions at once and keeps the account; re-activating brings it back (the old token stays dead); each is audited with the SUPER_ADMIN, the Organization and the target - and repeating it audits nothing", async () => {
      const { organization, admins } = await organizationWithAdmins(2);
      const [a, b] = admins;
      assert.equal((await h.req(b, "get", "/api/auth/me")).status, 200);

      const off = await patch(sa(), b, { isActive: false });
      assert.equal(off.status, 200, JSON.stringify(off.body));
      assert.equal(off.body.isActive, false);
      assert.equal((await h.req(b, "get", "/api/auth/me")).status, 401, "the token is dead");
      assert.equal((await login(b.email, INITIAL)).status, 401, "and they cannot log in");
      assert.equal((await stored(b.id)).isActive, false, "the row says so too");
      assert.equal(await h.ctx.prisma.user.count({ where: { id: b.id } }), 1, "never deleted");

      assert.equal((await patch(sa(), b, { isActive: false })).status, 200, "again: a no-op");
      const deactivated = await audit({ action: "USER_DEACTIVATED", entityId: b.id });
      assert.equal(deactivated.length, 1, "audited once, not twice");
      assert.deepEqual([deactivated[0].actorId, deactivated[0].organizationId, deactivated[0].subjectUserId], [sa().id, organization.id, b.id]);
      assert.deepEqual([deactivated[0].before.isActive, deactivated[0].after.isActive, deactivated[0].after.sessionsRevoked], [true, false, true]);

      const on = await patch(sa(), b, { isActive: true });
      assert.equal(on.status, 200, JSON.stringify(on.body));
      assert.equal(on.body.isActive, true);
      assert.equal((await h.req(b, "get", "/api/auth/me")).status, 401, "the session from before is not resurrected");
      assert.equal((await login(b.email, INITIAL)).status, 200, "they log in again");
      const activated = await audit({ action: "USER_ACTIVATED", entityId: b.id });
      assert.equal(activated.length, 1);
      assert.deepEqual([activated[0].actorId, activated[0].organizationId], [sa().id, organization.id]);
      assert.equal((await h.req(a, "get", "/api/auth/me")).status, 200, "the other administrator was never touched");
    });

    test("DELETE /api/users/:id is the same deactivation, audited as such", async () => {
      const { organization, admins } = await organizationWithAdmins(2);
      const res = await deactivate(sa(), admins[1]);
      assert.equal(res.status, 200);
      assert.equal(res.body.isActive, false);
      assert.equal((await h.req(admins[1], "get", "/api/auth/me")).status, 401);
      const rows = await audit({ action: "USER_DEACTIVATED", entityId: admins[1].id });
      assert.deepEqual([rows.length, rows[0].actorId, rows[0].organizationId], [1, sa().id, organization.id]);
    });

    test("nobody deactivates themselves - an ADMIN or a SUPER_ADMIN, by DELETE or by PATCH (400) - and nothing changes", async () => {
      assert.equal((await deactivate(w.admin, w.admin)).status, 400);
      assert.equal((await patch(w.admin, w.admin, { isActive: false })).status, 400);
      assert.equal((await deactivate(sa(), sa())).status, 400);
      assert.equal((await stored(w.admin.id)).isActive, true);
      assert.equal((await stored(sa().id)).isActive, true);
    });
  });

  // =====================================================================================================================
  describe("the last active ADMIN of an Organization", () => {
    test("with two, one can be deactivated; the other is then protected - through DELETE and through PATCH (409 LAST_ADMIN) - until another is active again", async () => {
      const { organization, admins } = await organizationWithAdmins(2);
      const [a, b] = admins;
      assert.equal((await deactivate(sa(), b)).status, 200);
      for (const refused of [await deactivate(sa(), a), await patch(sa(), a, { isActive: false })]) {
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.equal(refused.body.error.code, "LAST_ADMIN");
      }
      assert.equal(await activeAdmins(organization.id), 1);
      assert.equal((await stored(a.id)).isActive, true);

      // another one is active again: now the first may go - and the survivor is the last
      assert.equal((await patch(sa(), b, { isActive: true })).status, 200);
      assert.equal((await deactivate(sa(), a)).status, 200);
      assert.equal(await activeAdmins(organization.id), 1);
      assert.equal((await deactivate(sa(), b)).body.error.code, "LAST_ADMIN");
      assert.equal((await stored(b.id)).isActive, true);
    });

    test("the rule is per Organization: another Organization's administrators do not count for it", async () => {
      const { organization, admins } = await organizationWithAdmins(1);
      assert.ok((await activeAdmins(o.organization.id)) >= 2, "another Organization has plenty");
      assert.equal((await deactivate(sa(), admins[0])).body.error.code, "LAST_ADMIN");
      assert.equal(await activeAdmins(organization.id), 1);
    });

    test("PostgreSQL says the same for every writer: deactivating or demoting the last active ADMIN is refused by the database", async () => {
      const { organization, admins } = await organizationWithAdmins(1);
      for (const statement of [`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, `UPDATE "User" SET "role" = 'MANAGER', "orgUnitId" = (SELECT "id" FROM "OrgUnit" WHERE "organizationId" = '${organization.id}' LIMIT 1) WHERE "id" = $1`]) {
        const refused = await h.failure(h.exec(statement, admins[0].id));
        assert.equal(refused?.code, "23514", statement);
        assert.match(refused.message, /must keep at least one active administrator/);
      }
      assert.equal(await activeAdmins(organization.id), 1);
    });

    test("RACE: two SUPER_ADMIN requests deactivating the two last ADMINs of one Organization at the same moment - exactly one succeeds, one is 409 LAST_ADMIN, one ADMIN stays active (DELETE, PATCH and both mixed, repeated)", async () => {
      const [root1, root2] = [await h.createUser("SUPER_ADMIN"), await h.createUser("SUPER_ADMIN")];
      const variants = [
        (a, b) => [deactivate(root1, a), deactivate(root2, b)],
        (a, b) => [patch(root1, a, { isActive: false }), patch(root2, b, { isActive: false })],
        (a, b) => [deactivate(root1, a), patch(root2, b, { isActive: false })],
      ];
      for (let round = 1; round <= 6; round++) {
        const { organization, admins } = await organizationWithAdmins(2);
        const results = await Promise.all(variants[round % variants.length](admins[0], admins[1]));
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], `round ${round}: ${JSON.stringify(results.map((r) => r.body))}`);
        assert.equal(results.find((r) => r.status === 409).body.error.code, "LAST_ADMIN", `round ${round}`);
        assert.equal(await activeAdmins(organization.id), 1, `round ${round}: one administrator stays`);
      }
    });

    test("RACE: three at once leave one - two succeed, one is refused", async () => {
      const roots = await Promise.all([h.createUser("SUPER_ADMIN"), h.createUser("SUPER_ADMIN"), h.createUser("SUPER_ADMIN")]);
      for (let round = 1; round <= 3; round++) {
        const { organization, admins } = await organizationWithAdmins(3);
        const results = await Promise.all(admins.map((admin, i) => deactivate(roots[i], admin)));
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 409], `round ${round}: ${JSON.stringify(results.map((r) => r.body))}`);
        assert.equal(await activeAdmins(organization.id), 1, `round ${round}`);
      }
    });
  });

  // =====================================================================================================================
  describe("what the SUPER_ADMIN cannot do to an account", () => {
    test("it cannot see, change or deactivate a MANAGER or an EMPLOYEE: 404, the answer for an id never used, audited with the rule, nothing changes", async () => {
      const unknownPatch = await patch(sa(), { id: UNKNOWN_ID }, { name: "Nobody" });
      const unknownDelete = await deactivate(sa(), { id: UNKNOWN_ID });
      const before = await h.snapshot({ ignoreDenials: true });
      for (const person of [w.manager, w.employee, w.peer, w.outsiderManager, o.manager, o.employee]) {
        for (const body of [{ name: "Renamed" }, { isActive: false }, { role: "EMPLOYEE" }, { email: "changed@accounts.test" }, { orgUnitId: w.units.ops.id }]) {
          assert.deepEqual(shape(await patch(sa(), person, body)), shape(unknownPatch), `${person.role} ${JSON.stringify(body)}`);
        }
        assert.deepEqual(shape(await deactivate(sa(), person)), shape(unknownDelete), `${person.role} DELETE`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing changed");
      const updates = await audit({ action: "USER_UPDATE_DENIED", actorId: sa().id });
      const deactivations = await audit({ action: "USER_DEACTIVATE_DENIED", actorId: sa().id });
      assert.ok(updates.length >= 6 && updates.every((r) => r.reason === "OPERATIONAL_ACCOUNT"), "refused as an operational account");
      assert.ok(deactivations.length >= 6 && deactivations.every((r) => r.reason === "OPERATIONAL_ACCOUNT"));
    });

    test("it never changes a role - not to MANAGER or EMPLOYEE, never to or from SUPER_ADMIN: 403, audited, the ADMIN stays what it was", async () => {
      const { admins } = await organizationWithAdmins(2);
      const target = admins[0];
      const unit = w.units.hq.id;
      const cases = [
        [{ role: "EMPLOYEE", orgUnitId: unit }, "ROLE_ELEVATION"],
        [{ role: "MANAGER", orgUnitId: unit }, "ROLE_ELEVATION"],
        [{ role: "SUPER_ADMIN" }, "SUPER_ADMIN_ROLE_IMMUTABLE"],
      ];
      for (const [body] of cases) {
        const res = await patch(sa(), target, body);
        assert.equal(res.status, 403, JSON.stringify(body));
        assert.equal(res.body.error.code, "FORBIDDEN");
      }
      const row = await stored(target.id);
      assert.deepEqual([row.role, row.isActive, row.orgUnitId], ["ADMIN", true, null]);
      const denials = await audit({ action: "USER_UPDATE_DENIED", actorId: sa().id, subjectUserId: target.id });
      assert.deepEqual(denials.map((r) => r.reason), cases.map(([, rule]) => rule));
      assert.equal(await h.ctx.prisma.auditLog.count({ where: { action: "USER_ROLE_CHANGED" } }), 0);
    });

    test("it cannot give an ADMIN a unit (400 INVALID_ORG_UNIT - of its own Organization or of another), nor move it to another Organization (400: the field does not exist)", async () => {
      const target = w.admin;
      const before = await h.snapshot({ ignoreDenials: true });
      for (const body of [{ orgUnitId: w.units.hq.id }, { orgUnitId: o.units.root.id }]) {
        const res = await patch(sa(), target, body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
      }
      for (const body of [{ organizationId: o.organization.id }, { organizationId: null }]) {
        const res = await patch(sa(), target, body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      const row = await stored(target.id);
      assert.deepEqual([row.orgUnitId, row.organizationId], [null, w.organization.id]);
    });
  });

  // =====================================================================================================================
  describe("what an ADMIN cannot do to an account", () => {
    test("it cannot create an ADMIN or a SUPER_ADMIN (403, audited): only the platform makes administrators", async () => {
      const before = await userCount();
      for (const [role, rule] of [["ADMIN", "PRIVILEGED_ACCOUNT_CREATION"], ["SUPER_ADMIN", "PRIVILEGED_ACCOUNT_CREATION"]]) {
        const res = await h.req(w.admin, "post", "/api/users", { name: "Sneaky Person", email: `sneaky.${role}@accounts.test`, password: "Sneaky-pass-1", role });
        assert.equal(res.status, 403, role);
        assert.equal(res.body.error.code, "FORBIDDEN");
        assert.ok((await audit({ action: "USER_CREATE_DENIED", actorId: w.admin.id })).some((r) => r.reason === rule));
      }
      assert.equal(await userCount(), before);
    });

    test("it cannot change, deactivate or demote another ADMIN of its own Organization (403), and a SUPER_ADMIN does not exist for it (404)", async () => {
      const second = await h.createUser("ADMIN", null, { organizationId: w.organization.id });
      const before = await h.snapshot({ ignoreDenials: true });
      for (const body of [{ name: "Renamed" }, { isActive: false }, { role: "EMPLOYEE", orgUnitId: w.units.sales.id }, { password: "Changed-pass-1" }]) {
        assert.equal((await patch(w.admin, second, body)).status, 403, JSON.stringify(body));
      }
      assert.equal((await deactivate(w.admin, second)).status, 403);
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      const unknown = await patch(w.admin, { id: UNKNOWN_ID }, { name: "Nobody" });
      assert.deepEqual(shape(await patch(w.admin, sa(), { name: "Renamed" })), shape(unknown));
      assert.deepEqual(shape(await deactivate(w.admin, sa())), shape(await deactivate(w.admin, { id: UNKNOWN_ID })));
      assert.equal((await stored(sa().id)).isActive, true);
      assert.ok((await audit({ action: "USER_UPDATE_DENIED", actorId: w.admin.id })).every((r) => ["PRIVILEGED_ACCOUNT", "CROSS_ORGANIZATION"].includes(r.reason)));
    });

    test("it cannot send another Organization's id to create an account there (403); its own is harmless; another Organization's accounts - ADMIN included - are 404, as for an unknown id", async () => {
      const before = await userCount();
      const elsewhere = await h.req(w.admin, "post", "/api/users", { name: "Elsewhere Person", email: "elsewhere@accounts.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id, organizationId: o.organization.id });
      assert.equal(elsewhere.status, 403);
      assert.equal(await userCount(), before);
      const own = await h.req(w.admin, "post", "/api/users", { name: "Home Person", email: "home@accounts.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id, organizationId: w.organization.id });
      assert.equal(own.status, 201, JSON.stringify(own.body));
      assert.ok(!("organizationId" in own.body), "an ADMIN is never told an Organization id");

      const unknownGet = await h.req(w.admin, "get", `/api/users/${UNKNOWN_ID}`);
      const unknownPatch = await patch(w.admin, { id: UNKNOWN_ID }, { name: "Nobody" });
      const unknownDelete = await deactivate(w.admin, { id: UNKNOWN_ID });
      for (const stranger of [o.admin, o.secondAdmin, o.manager, o.employee]) {
        assert.deepEqual(shape(await h.req(w.admin, "get", `/api/users/${stranger.id}`)), shape(unknownGet), `GET ${stranger.role}`);
        assert.deepEqual(shape(await patch(w.admin, stranger, { name: "Renamed" })), shape(unknownPatch), `PATCH ${stranger.role}`);
        assert.deepEqual(shape(await deactivate(w.admin, stranger)), shape(unknownDelete), `DELETE ${stranger.role}`);
        const row = await stored(stranger.id);
        assert.deepEqual([row.isActive, row.name], [true, stranger.name]);
      }
    });
  });

  // =====================================================================================================================
  describe("the last SUPER_ADMIN", () => {
    test("one SUPER_ADMIN can deactivate another; the survivor can then be removed by nobody - not by itself (400), not by the dead account (401), not by an ADMIN (404) or a MANAGER (403)", async () => {
      const second = await h.createUser("SUPER_ADMIN");
      assert.equal((await deactivate(sa(), second)).status, 200);
      assert.equal((await h.req(second, "get", "/api/auth/me")).status, 401);
      assert.equal((await deactivate(sa(), sa())).status, 400);
      assert.equal((await patch(sa(), sa(), { isActive: false })).status, 400);
      assert.equal((await deactivate(second, sa())).status, 401, "the deactivated SUPER_ADMIN cannot remove the last one");
      assert.equal((await deactivate(w.admin, sa())).status, 404);
      assert.equal((await deactivate(w.manager, sa())).status, 403);
      assert.equal((await stored(sa().id)).isActive, true);
    });

    test("a SUPER_ADMIN's role never changes (403 SUPER_ADMIN_ROLE_IMMUTABLE), and PostgreSQL refuses to leave the system without an active SUPER_ADMIN for any writer", async () => {
      const second = await h.createUser("SUPER_ADMIN");
      const res = await patch(sa(), second, { role: "ADMIN" });
      assert.deepEqual([res.status, res.body.error.code], [403, "FORBIDDEN"]);
      assert.equal((await stored(second.id)).role, "SUPER_ADMIN");
      assert.equal((await deactivate(sa(), second)).status, 200);
      const refused = await h.failure(h.exec(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, sa().id));
      assert.equal(refused?.code, "23514");
      assert.match(refused.message, /must keep at least one active SUPER_ADMIN/);
      assert.equal((await stored(sa().id)).isActive, true);
    });
  });

  // =====================================================================================================================
  describe("the audit trail of all of it", () => {
    test("every administrator-management action is audited with its actor, and NO password, hash, token or credential is ever written - not even by a refused request", async () => {
      // a session's worth of everything above, with passwords that can be searched for
      const created = (await createAdmin(sa(), w.organization.id, { email: "audited.admin@accounts.test" })).body;
      const session = await login("audited.admin@accounts.test", INITIAL);
      await h.call(session.body.token, "patch", `/api/users/${created.id}`, { password: CHOSEN, currentPassword: INITIAL });
      const fresh = (await login("audited.admin@accounts.test", CHOSEN)).body.token;
      await h.call(fresh, "post", "/api/users", { name: "Audited Person", email: "audited.person@accounts.test", password: "Passw0rd-Employee1", role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      await h.call(fresh, "post", "/api/users", { name: "Sneaky", email: "audited.sneaky@accounts.test", password: "Sneaky-Password-1", role: "ADMIN" });
      await h.req(sa(), "post", "/api/users", adminBody(w.organization.id, { role: "MANAGER", orgUnitId: w.units.sales.id, password: "Manager-Password-1" }));
      await patch(sa(), w.manager, { name: "Renamed", password: "Never-Written-Pass-1" });
      assert.equal((await patch(sa(), created, { isActive: false })).status, 200);
      assert.equal((await patch(sa(), created, { isActive: true })).status, 200);

      const rows = await h.ctx.prisma.auditLog.findMany();
      const actions = new Set(rows.map((r) => r.action));
      for (const action of ["USER_CREATED", "USER_PASSWORD_CHANGED", "USER_CREATE_DENIED", "USER_UPDATE_DENIED", "USER_DEACTIVATED", "USER_ACTIVATED"]) assert.ok(actions.has(action), `${action} is on the trail`);
      const dump = JSON.stringify(rows);
      for (const secret of [INITIAL, CHOSEN, "Passw0rd-Employee1", "Sneaky-Password-1", "Manager-Password-1", "Never-Written-Pass-1", session.body.token, fresh]) {
        assert.ok(!dump.includes(secret), `a secret is in the trail: ${secret.slice(0, 12)}...`);
      }
      assert.ok(!/scrypt\$/.test(dump), "no password hash");
      assert.ok(!/passwordHash|currentPassword|tokenVersion|authorization/i.test(dump), "no credential field");
      assert.ok(!/eyJ[\w-]{10,}\.[\w-]{10,}/.test(dump), "no token");

      // every row about these accounts carries its actor and (but for the platform itself) its Organization
      const about = rows.filter((r) => ["USER_CREATED", "USER_DEACTIVATED", "USER_ACTIVATED"].includes(r.action) && r.entityId === created.id);
      assert.equal(about.length, 3);
      assert.ok(about.every((r) => r.actorId === sa().id && r.organizationId === w.organization.id && r.subjectUserId === created.id));
    });
  });
});
