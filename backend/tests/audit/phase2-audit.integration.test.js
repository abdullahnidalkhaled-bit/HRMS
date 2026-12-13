// THE AUDIT TRAIL, Phase 2: every security-sensitive account operation writes its row IN THE SAME TRANSACTION, with the actor, the Organization, the action, the
// entity and what changed; a refused privileged operation is recorded too (as *_DENIED, with the name of the rule); no credential ever reaches it; and the table is
// still append-only. Needs TEST_DATABASE_URL (see README, "Testing"). The Organization endpoints' own rows: tests/organizations; the bootstrap's: tests/bootstrap.
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

let counter = 0;
const email = () => `audit${++counter}@hr.test`;

describe("audit trail (Phase 2)", () => {
  let w;
  let o;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
    o = await seedOtherOrganization({ passwords: true });
  });

  const rows = (action) => h.ctx.prisma.auditLog.findMany({ where: { action }, orderBy: { createdAt: "asc" } });
  const one = async (action) => {
    const found = await rows(action);
    assert.equal(found.length, 1, `exactly one ${action} row (found ${found.length})`);
    return found[0];
  };
  const patch = (actor, id, body) => h.req(actor, "patch", `/api/users/${id}`, body);
  const create = (actor, body) => h.req(actor, "post", "/api/users", { name: "New Person", email: email(), password: "Passw0rd-1", ...body });

  describe("what is recorded for an operation that HAPPENED", () => {
    test("creating an account: who, which Organization, which account, and what it is - for an ADMIN's creation and a SUPER_ADMIN's", async () => {
      const byAdmin = await create(w.admin, { role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      const byRoot = await create(w.superAdmin, { role: "ADMIN", organizationId: o.organization.id });
      const [first, second] = await rows("USER_CREATED");
      assert.deepEqual([first.actorId, first.subjectUserId, first.entity, first.entityId, first.organizationId], [w.admin.id, byAdmin.body.id, "User", byAdmin.body.id, w.organization.id]);
      assert.deepEqual([first.after.role, first.after.orgUnitId, first.after.isActive, first.before], ["EMPLOYEE", w.units.sales.id, true, null]);
      assert.deepEqual([second.actorId, second.subjectUserId, second.organizationId], [w.superAdmin.id, byRoot.body.id, o.organization.id]);
      assert.deepEqual([second.after.role, second.after.mustChangePassword], ["ADMIN", true]);
    });

    test("every distinct sensitive change of an update gets its own row: rename, e-mail, role, unit, status, password - each with before and after", async () => {
      const target = await h.createUser("EMPLOYEE", w.units.sales.id, { password: "Passw0rd-1" });
      assert.equal((await patch(w.admin, target.id, { name: "Renamed Person", email: "renamed.person@hr.test", role: "MANAGER", orgUnitId: w.units.ops.id, password: "Reset-pass-5" })).status, 200);
      for (const action of ["USER_RENAMED", "USER_EMAIL_CHANGED", "USER_ROLE_CHANGED", "USER_ORG_UNIT_CHANGED", "USER_PASSWORD_RESET_BY_ADMIN"]) {
        const row = await one(action);
        assert.deepEqual([row.actorId, row.subjectUserId, row.entityId, row.organizationId], [w.admin.id, target.id, target.id, w.organization.id], action);
        assert.equal(row.before.role, "EMPLOYEE", `${action}: the state before`);
        assert.equal(row.after.role, "MANAGER", `${action}: the state after`);
      }
      assert.equal((await one("USER_ROLE_CHANGED")).after.sessionsRevoked, true, "a role change ends the sessions, and says so");
      const reset = await one("USER_PASSWORD_RESET_BY_ADMIN");
      assert.equal(reset.after.passwordChanged, true);
      assert.equal(reset.after.mustChangePassword, true);
      assert.equal((await one("USER_RENAMED")).before.name, target.name);
      assert.equal((await one("USER_ORG_UNIT_CHANGED")).after.orgUnitId, w.units.ops.id);
    });

    test("a change of one's OWN password is USER_PASSWORD_CHANGED, by the owner", async () => {
      assert.equal((await patch(w.employee, w.employee.id, { password: "Changed-pass-8", currentPassword: "Passw0rd-1" })).status, 200);
      const row = await one("USER_PASSWORD_CHANGED");
      assert.deepEqual([row.actorId, row.subjectUserId, row.organizationId], [w.employee.id, w.employee.id, w.organization.id]);
    });

    test("deactivating and re-activating: USER_DEACTIVATED (sessions revoked) and USER_ACTIVATED, each once", async () => {
      await h.req(w.admin, "delete", `/api/users/${w.peer.id}`);
      await patch(w.admin, w.peer.id, { isActive: true });
      const down = await one("USER_DEACTIVATED");
      const up = await one("USER_ACTIVATED");
      assert.deepEqual([down.before.isActive, down.after.isActive, down.after.sessionsRevoked], [true, false, true]);
      assert.deepEqual([up.before.isActive, up.after.isActive], [false, true]);
      assert.ok(down.createdAt <= up.createdAt);
    });

    test("an update that changes nothing audited writes no row", async () => {
      const before = await h.ctx.prisma.auditLog.count();
      assert.equal((await patch(w.admin, w.peer.id, { name: w.peer.name })).status, 200);
      assert.equal(await h.ctx.prisma.auditLog.count(), before);
    });

    test("the row is written in the SAME transaction: a change that fails leaves neither the change nor a row", async () => {
      const before = [await h.snapshot(), await h.ctx.prisma.auditLog.count()];
      const res = await patch(w.admin, w.peer.id, { name: "Valid Name", role: "ADMIN", orgUnitId: null }); // refused: an ADMIN cannot grant ADMIN
      assert.equal(res.status, 403);
      const mine = await h.ctx.prisma.auditLog.findMany({ where: { NOT: { action: { endsWith: "_DENIED" } } } });
      assert.equal(mine.length, before[1], "nothing but the refusal was written");
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.peer.id } })).name, w.peer.name);
    });
  });

  describe("ADMIN and SUPER_ADMIN accounts are recorded like any account - and identified by the role in the row", () => {
    test("a SUPER_ADMIN creating, changing, resetting, deactivating and re-activating ADMINs: actor = the SUPER_ADMIN, Organization = the ADMIN's", async () => {
      const made = (await create(w.superAdmin, { role: "ADMIN", organizationId: o.organization.id })).body;
      await patch(w.superAdmin, made.id, { name: "Renamed Admin" });
      await patch(w.superAdmin, made.id, { password: "Reset-pass-9" });
      await h.req(w.superAdmin, "delete", `/api/users/${made.id}`);
      await patch(w.superAdmin, made.id, { isActive: true });
      const trail = await h.ctx.prisma.auditLog.findMany({ where: { actorId: w.superAdmin.id }, orderBy: { createdAt: "asc" } });
      assert.deepEqual(trail.map((r) => r.action), ["USER_CREATED", "USER_RENAMED", "USER_PASSWORD_RESET_BY_ADMIN", "USER_DEACTIVATED", "USER_ACTIVATED"]);
      assert.ok(trail.every((r) => r.organizationId === o.organization.id), "every row names the ADMIN's Organization");
      assert.ok(trail.every((r) => r.subjectUserId === made.id));
      assert.equal(trail[0].after.role, "ADMIN");
      assert.equal(trail[3].before.role, "ADMIN");
    });

    test("the platform identity is no more powerful in the trail than on the routes: promoting an employee to ADMIN is refused and recorded as a refusal, never as a role change", async () => {
      const res = await patch(w.superAdmin, o.employee.id, { role: "ADMIN", orgUnitId: null });
      assert.equal(res.status, 404, "an employee does not exist for the platform identity");
      assert.equal((await rows("USER_ROLE_CHANGED")).length, 0);
      const denial = await one("USER_UPDATE_DENIED");
      assert.deepEqual([denial.actorId, denial.subjectUserId, denial.reason, denial.organizationId], [w.superAdmin.id, o.employee.id, "OPERATIONAL_ACCOUNT", null]);
    });

    test("an action on a SUPER_ADMIN belongs to no Organization (null), and is recorded all the same", async () => {
      const second = await h.createUser("SUPER_ADMIN");
      await patch(w.superAdmin, second.id, { name: "Renamed Root" });
      await h.req(w.superAdmin, "delete", `/api/users/${second.id}`);
      const row = await one("USER_DEACTIVATED");
      assert.deepEqual([row.actorId, row.subjectUserId, row.organizationId, row.before.role], [w.superAdmin.id, second.id, null, "SUPER_ADMIN"]);
      assert.equal((await one("USER_RENAMED")).organizationId, null);
    });
  });

  describe("a REFUSED privileged operation is recorded, with the rule that refused it", () => {
    // [description, request, action, reason]
    const REFUSALS = [
      ["an ADMIN creating an ADMIN", (x) => create(x.w.admin, { role: "ADMIN", organizationId: x.w.organization.id }), "USER_CREATE_DENIED", "PRIVILEGED_ACCOUNT_CREATION"],
      ["an ADMIN creating a SUPER_ADMIN", (x) => create(x.w.admin, { role: "SUPER_ADMIN" }), "USER_CREATE_DENIED", "PRIVILEGED_ACCOUNT_CREATION"],
      ["a SUPER_ADMIN creating a SUPER_ADMIN", (x) => create(x.w.superAdmin, { role: "SUPER_ADMIN" }), "USER_CREATE_DENIED", "PRIVILEGED_ACCOUNT_CREATION"],
      ["an ADMIN creating a user in a unit of another Organization", (x) => create(x.w.admin, { role: "EMPLOYEE", orgUnitId: x.o.units.team.id }), "USER_CREATE_DENIED", "CROSS_ORGANIZATION"],
      ["an ADMIN naming another Organization", (x) => create(x.w.admin, { role: "EMPLOYEE", orgUnitId: x.w.units.sales.id, organizationId: x.o.organization.id }), "USER_CREATE_DENIED", "CROSS_ORGANIZATION"],
      ["an ADMIN changing another ADMIN", (x) => patch(x.w.admin, x.sameOrganizationAdmin.id, { name: "Taken Over" }), "USER_UPDATE_DENIED", "PRIVILEGED_ACCOUNT"],
      ["an ADMIN changing a user of another Organization", (x) => patch(x.w.admin, x.o.employee.id, { name: "Taken Over" }), "USER_UPDATE_DENIED", "CROSS_ORGANIZATION"],
      ["an ADMIN granting ADMIN (elevation)", (x) => patch(x.w.admin, x.w.peer.id, { role: "ADMIN", orgUnitId: null }), "USER_UPDATE_DENIED", "ROLE_ELEVATION"],
      ["a SUPER_ADMIN granting SUPER_ADMIN", (x) => patch(x.w.superAdmin, x.sameOrganizationAdmin.id, { role: "SUPER_ADMIN" }), "USER_UPDATE_DENIED", "SUPER_ADMIN_ROLE_IMMUTABLE"],
      // Phase 10: the platform identity manages ADMIN accounts and nothing operational
      ["a SUPER_ADMIN creating an EMPLOYEE", (x) => create(x.w.superAdmin, { role: "EMPLOYEE", orgUnitId: x.w.units.sales.id, organizationId: x.w.organization.id }), "USER_CREATE_DENIED", "ROLE_NOT_CREATABLE"],
      ["a SUPER_ADMIN creating a MANAGER", (x) => create(x.w.superAdmin, { role: "MANAGER", orgUnitId: x.w.units.sales.id, organizationId: x.w.organization.id }), "USER_CREATE_DENIED", "ROLE_NOT_CREATABLE"],
      ["a SUPER_ADMIN changing an EMPLOYEE", (x) => patch(x.w.superAdmin, x.w.peer.id, { name: "Taken Over" }), "USER_UPDATE_DENIED", "OPERATIONAL_ACCOUNT"],
      ["a SUPER_ADMIN deactivating a MANAGER", (x) => h.req(x.w.superAdmin, "delete", `/api/users/${x.w.manager.id}`), "USER_DEACTIVATE_DENIED", "OPERATIONAL_ACCOUNT"],
      ["a SUPER_ADMIN re-roling an ADMIN", (x) => patch(x.w.superAdmin, x.sameOrganizationAdmin.id, { role: "MANAGER", orgUnitId: x.w.units.sales.id }), "USER_UPDATE_DENIED", "ROLE_ELEVATION"],
      // Phase 10: the one right of a MANAGER over somebody else, and everything around it
      ["a MANAGER renaming an employee of their subtree", (x) => patch(x.w.manager, x.w.peer.id, { name: "Renamed" }), "USER_UPDATE_DENIED", "PRIVILEGE_ESCALATION"],
      ["a MANAGER sending isActive together with another field", (x) => patch(x.w.manager, x.w.peer.id, { isActive: false, name: "Mixed" }), "USER_UPDATE_DENIED", "PRIVILEGE_ESCALATION"],
      ["a MANAGER deactivating an employee outside their subtree", (x) => patch(x.w.manager, x.w.outsider.id, { isActive: false }), "USER_UPDATE_DENIED", "OUTSIDE_MANAGEMENT_SCOPE"],
      ["a MANAGER deactivating another manager", (x) => patch(x.w.manager, x.w.outsiderManager.id, { isActive: false }), "USER_UPDATE_DENIED", "NOT_A_MANAGEABLE_ROLE"],
      ["a MANAGER deactivating an ADMIN", (x) => patch(x.w.manager, x.w.admin.id, { isActive: false }), "USER_UPDATE_DENIED", "NOT_A_MANAGEABLE_ROLE"],
      ["a MANAGER deactivating a user of another Organization", (x) => patch(x.w.manager, x.o.employee.id, { isActive: false }), "USER_UPDATE_DENIED", "CROSS_ORGANIZATION"],
      ["a MANAGER deactivating themselves", (x) => patch(x.w.manager, x.w.manager.id, { isActive: false }), "USER_UPDATE_DENIED", "PRIVILEGE_ESCALATION"],
      ["an EMPLOYEE changing somebody else", (x) => patch(x.w.employee, x.w.peer.id, { name: "Renamed" }), "USER_UPDATE_DENIED", "NOT_AN_ADMINISTRATOR"],
      ["an EMPLOYEE granting themselves a role", (x) => patch(x.w.employee, x.w.employee.id, { role: "ADMIN" }), "USER_UPDATE_DENIED", "PRIVILEGE_ESCALATION"],
      ["an ADMIN changing their own role", (x) => patch(x.w.admin, x.w.admin.id, { role: "EMPLOYEE" }), "USER_UPDATE_DENIED", "SELF_MODIFICATION"],
      ["an ADMIN deactivating another ADMIN", (x) => h.req(x.w.admin, "delete", `/api/users/${x.sameOrganizationAdmin.id}`), "USER_DEACTIVATE_DENIED", "PRIVILEGED_ACCOUNT"],
      ["an ADMIN deactivating a user of another Organization", (x) => h.req(x.w.admin, "delete", `/api/users/${x.o.employee.id}`), "USER_DEACTIVATE_DENIED", "CROSS_ORGANIZATION"],
    ];

    for (const [description, request, action, reason] of REFUSALS) {
      test(`${description}: ${action} / ${reason}, once, by the actor, in the actor's Organization`, async () => {
        const x = { w, o, sameOrganizationAdmin: await h.createUser("ADMIN") };
        const before = await h.snapshot({ ignoreDenials: true });
        const res = await request(x);
        assert.ok([400, 403, 404].includes(res.status), `${description} -> ${res.status}`);
        assert.equal(await h.snapshot({ ignoreDenials: true }), before, "the refused operation changed nothing");
        const row = await one(action);
        assert.equal(row.reason, reason);
        assert.equal(row.before, null);
        assert.equal(row.after, null, "no content of the request is recorded");
        assert.equal(row.requestId?.length > 0, true, "it can be matched with the application log");
        assert.ok([w.admin.id, w.superAdmin.id, w.employee.id, w.manager.id].includes(row.actorId));
        assert.equal(row.organizationId, row.actorId === w.superAdmin.id ? null : w.organization.id);
      });
    }

    test("a refusal by the ROUTE (a role that may not call the endpoint at all) is not audited: only decisions about accounts are", async () => {
      const before = await h.ctx.prisma.auditLog.count();
      assert.equal((await create(w.employee, { role: "EMPLOYEE", orgUnitId: w.units.sales.id })).status, 403);
      assert.equal((await h.req(w.manager, "delete", `/api/users/${w.peer.id}`)).status, 403);
      assert.equal(await h.ctx.prisma.auditLog.count(), before);
    });

    test("a refusal that is only invalid input (400 VALIDATION_ERROR) is not audited either", async () => {
      const before = await h.ctx.prisma.auditLog.count();
      assert.equal((await patch(w.admin, w.peer.id, { organizationId: o.organization.id })).status, 400);
      assert.equal(await h.ctx.prisma.auditLog.count(), before);
    });
  });

  describe("no credential is ever recorded", () => {
    test("passwords, hashes, tokens and temporary passwords appear in no row, whatever the operation", async () => {
      const secrets = ["Audit-secret-ONE1", "Audit-secret-TWO2", "Audit-secret-THREE3", "Audit-secret-FOUR4"];
      const admin = (await create(w.superAdmin, { role: "ADMIN", organizationId: w.organization.id, password: secrets[0] })).body;
      const person = (await create(w.admin, { role: "EMPLOYEE", orgUnitId: w.units.sales.id, password: secrets[1] })).body;
      await patch(w.admin, person.id, { password: secrets[2] });
      await patch(w.superAdmin, admin.id, { password: secrets[3] });
      await patch(w.admin, admin.id, { password: "Take-over-pass-9" }); // refused: its content must not be recorded either
      await h.req(w.admin, "post", "/api/users", { name: "Refused", email: email(), password: "Refused-pass-6", role: "ADMIN" });
      await h.req(null, "post", "/api/auth/login", { email: w.employee.email, password: "Passw0rd-1" });
      await h.req(w.employee, "post", "/api/auth/logout");
      const initech = await h.req(w.superAdmin, "post", "/api/organizations", { name: "Initech", admin: { name: "Initech Admin", email: email(), password: "Initech-pass-7" } });
      assert.equal(initech.status, 201, JSON.stringify(initech.body));

      const all = JSON.stringify(await h.ctx.prisma.auditLog.findMany());
      for (const secret of [...secrets, "Take-over-pass-9", "Refused-pass-6", "Initech-pass-7", "Passw0rd-1"]) assert.ok(!all.includes(secret), `"${secret}" is not in the audit trail`);
      assert.ok(!all.includes("scrypt$"), "no password hash");
      assert.ok(!/eyJ[A-Za-z0-9_-]{10,}\./.test(all), "no token");
      assert.ok(!/"(password|passwordHash|currentPassword|token|tokenHash|secret)"/i.test(all), "not even a field with such a name");
      for (const row of await h.ctx.prisma.auditLog.findMany()) {
        for (const side of [row.before, row.after]) {
          for (const key of Object.keys(side ?? {})) assert.ok(["name", "email", "role", "isActive", "orgUnitId", "mustChangePassword", "passwordChanged", "sessionsRevoked", "transferId", "parentId", "setupCompletedAt", "checkInAt", "checkOutAt", "autoClosed", "correctedAt"].includes(key), `unexpected field "${key}" in ${row.action}`);
        }
      }
    });
  });

  describe("the trail is still append-only", () => {
    test("no role can UPDATE, DELETE or TRUNCATE a row: the application role and the integrity role by privilege, the owner by trigger", async () => {
      await patch(w.admin, w.peer.id, { name: "Renamed Person" });
      const [row] = await rows("USER_RENAMED");
      const rt = h.runtimeClient("audit-rt");
      const integrity = await h.integrityClient("audit-integrity");
      for (const [label, client] of [["application role", rt], ["integrity role", integrity]]) {
        for (const statement of [`UPDATE "AuditLog" SET "reason" = 'tampered' WHERE "id" = $1`, `DELETE FROM "AuditLog" WHERE "id" = $1`]) {
          const denied = await h.failure(client.$executeRawUnsafe(statement, row.id));
          assert.equal(denied?.code, "42501", `${label}: ${statement}`);
        }
      }
      assert.equal((await h.failure(rt.$executeRawUnsafe(`TRUNCATE "AuditLog"`)))?.code, "42501");
      for (const statement of [`UPDATE "AuditLog" SET "reason" = 'tampered' WHERE "id" = $1`, `DELETE FROM "AuditLog" WHERE "id" = $1`]) {
        const byOwner = await h.failure(h.ctx.prisma.$executeRawUnsafe(statement, row.id));
        assert.equal(byOwner?.code, "42501", "the trigger refuses the owner too");
        assert.match(byOwner.message, /AuditLog is append-only/);
      }
      assert.deepEqual(await h.ctx.prisma.auditLog.findUnique({ where: { id: row.id } }), row, "the row is exactly as it was written");
    });

    test("what Phase 2 does never rewrites an earlier row: after a series of operations every earlier row is byte-identical", async () => {
      await patch(w.admin, w.peer.id, { name: "First Change" });
      const earlier = JSON.stringify(await h.ctx.prisma.auditLog.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] }));
      const count = JSON.parse(earlier).length;
      await h.req(w.superAdmin, "delete", `/api/users/${o.admin.id}`);
      await patch(w.admin, o.employee.id, { name: "Refused" });
      await h.req(w.superAdmin, "delete", `/api/organizations/${o.organization.id}`);
      const later = await h.ctx.prisma.auditLog.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      assert.ok(later.length > count);
      assert.equal(JSON.stringify(later.slice(0, count)), earlier);
    });

    test("rows written before organizations existed keep their NULL Organization: nothing back-fills them", async () => {
      const legacy = await h.ctx.prisma.auditLog.create({ data: { actorId: w.admin.id, action: "LEGACY_ROW", entity: "User", entityId: w.admin.id } });
      await patch(w.admin, w.peer.id, { name: "After The Legacy Row" });
      assert.equal((await h.ctx.prisma.auditLog.findUnique({ where: { id: legacy.id } })).organizationId, null);
    });
  });
});
