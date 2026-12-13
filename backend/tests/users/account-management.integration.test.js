// ACCOUNT MANAGEMENT (Phase 2, Phase 10): creating, validating, deactivating and re-activating accounts, by role. Since Phase 10 the platform identity (SUPER_ADMIN) handles ADMIN accounts only:
// MANAGER and EMPLOYEE accounts are made and changed by the ADMIN of their Organization, and do not exist for a SUPER_ADMIN (404 on any access, 403 on creating one). What a deactivation does and does NOT do:
// it ends the account's sessions and nothing else - above all, deactivating a MANAGER never deactivates, moves or edits the employees of their unit.
// Needs TEST_DATABASE_URL (see README, "Testing"). Who may do what to whom: tests/authorization/roles; the last administrator: tests/users/last-admin.
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization, PASSWORD } = require("../support/world");

let counter = 0;
const email = () => `acct${++counter}@hr.test`;

describe("account management", () => {
  let w;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
  });

  const row = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const create = (actor, body) => h.req(actor, "post", "/api/users", { name: "New Person", email: email(), password: "Passw0rd-1", ...body });

  describe("creation: role, Organization and unit are validated BEFORE anything is written", () => {
    test("the role / organization / unit table, through the API, for the two creators (an ADMIN makes MANAGERs and EMPLOYEEs, a SUPER_ADMIN makes ADMINs)", async () => {
      const cases = [
        // [creator, body, status, code]
        ["superAdmin", { role: "ADMIN", organizationId: w.organization.id }, 201],
        ["superAdmin", { role: "ADMIN" }, 400, "INVALID_ORGANIZATION"],
        ["superAdmin", { role: "ADMIN", organizationId: w.organization.id, orgUnitId: w.units.sales.id }, 400, "INVALID_ORG_UNIT"],
        ["superAdmin", { role: "MANAGER", orgUnitId: w.units.sales.id }, 403, "FORBIDDEN"], // Phase 10: the platform identity never makes an operational account
        ["superAdmin", { role: "MANAGER" }, 403, "FORBIDDEN"],
        ["superAdmin", { role: "EMPLOYEE", orgUnitId: null }, 403, "FORBIDDEN"],
        ["superAdmin", { role: "SUPER_ADMIN" }, 403, "FORBIDDEN"],
        ["admin", { role: "ADMIN" }, 403, "FORBIDDEN"],
        ["admin", { role: "MANAGER", orgUnitId: w.units.sales.id }, 201],
        ["admin", { role: "EMPLOYEE", orgUnitId: w.units.sales.id }, 201],
        ["admin", { role: "EMPLOYEE" }, 400, "INVALID_ORG_UNIT"],
        ["admin", { role: "MANAGER", orgUnitId: "00000000-0000-4000-8000-000000000000" }, 400, "INVALID_ORG_UNIT"],
      ];
      for (const [who, body, status, code] of cases) {
        const before = await h.ctx.prisma.user.count();
        const res = await create(w[who], body);
        assert.equal(res.status, status, `${who} ${JSON.stringify(body)}: ${JSON.stringify(res.body)}`);
        if (code) assert.equal(res.body.error.code, code);
        assert.equal(await h.ctx.prisma.user.count(), before + (status === 201 ? 1 : 0), "a refusal writes nothing");
      }
    });

    test("a MANAGER or EMPLOYEE is always in the Organization of their unit (the ADMIN's own: a unit of another Organization is refused); an ADMIN in the Organization named, and never in a unit", async () => {
      const o = await seedOtherOrganization();
      const manager = await create(o.admin, { role: "MANAGER", orgUnitId: o.units.team.id });
      assert.equal(manager.status, 201, JSON.stringify(manager.body));
      assert.equal((await row(manager.body.id)).organizationId, o.organization.id);
      const foreign = await create(w.admin, { role: "MANAGER", orgUnitId: o.units.team.id });
      assert.equal(foreign.status, 400, "a unit of another Organization does not exist for this ADMIN");
      assert.equal(foreign.body.error.code, "INVALID_ORG_UNIT");
      const admin = await create(w.superAdmin, { role: "ADMIN", organizationId: o.organization.id });
      assert.equal(admin.status, 201);
      const stored = await row(admin.body.id);
      assert.deepEqual([stored.organizationId, stored.orgUnitId, stored.mustChangePassword], [o.organization.id, null, true]);
    });

    test("an e-mail address is unique across ALL Organizations (409), case-insensitively", async () => {
      const o = await seedOtherOrganization();
      const first = await create(w.admin, { role: "EMPLOYEE", orgUnitId: w.units.sales.id, email: "same.person@hr.test" });
      assert.equal(first.status, 201);
      const clash = await create(o.admin, { role: "EMPLOYEE", orgUnitId: o.units.team.id, email: "SAME.Person@HR.test" });
      assert.equal(clash.status, 409);
      const platformClash = await create(w.superAdmin, { role: "ADMIN", organizationId: o.organization.id, email: "Same.PERSON@hr.test" });
      assert.equal(platformClash.status, 409, "the same for the platform identity creating an ADMIN");
      assert.equal(await h.ctx.prisma.user.count({ where: { email: "same.person@hr.test" } }), 1);
    });

    test("the answer never carries a password or a hash, and an ADMIN's answer has no Organization", async () => {
      const res = await create(w.admin, { role: "EMPLOYEE", orgUnitId: w.units.sales.id, password: "Secret-pass-77" });
      assert.deepEqual(Object.keys(res.body).sort(), ["createdAt", "email", "id", "isActive", "mustChangePassword", "name", "orgUnitId", "role", "updatedAt"]);
      assert.ok(!JSON.stringify(res.body).includes("Secret-pass-77"));
    });
  });

  describe("deactivation", () => {
    test("an ADMIN deactivates an employee of their Organization: the row stays, the sessions end, the history stays", async () => {
      await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 8 });
      const attendanceBefore = JSON.stringify(await h.rows(w.employee.id));
      const res = await h.req(w.admin, "delete", `/api/users/${w.employee.id}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.isActive, false);
      assert.equal(res.body.orgUnitId, w.units.sales.id, "their unit is history: it is kept");
      assert.equal(await h.ctx.prisma.user.count({ where: { id: w.employee.id } }), 1, "never physically deleted");
      assert.equal((await h.req(w.employee, "get", "/api/auth/me")).status, 401);
      assert.equal((await h.req(null, "post", "/api/auth/login", { email: w.employee.email, password: PASSWORD })).status, 401);
      assert.equal(JSON.stringify(await h.rows(w.employee.id)), attendanceBefore, "their attendance is untouched");
    });

    test("a deactivated MANAGER changes NOTHING about the employees of their unit: not their state, unit, role, tokens, or any row of theirs", async () => {
      const team = [w.employee, w.peer];
      await h.seedSession(w.employee, { checkedInHoursAgo: 30, workedHours: 8 });
      const snapshot = async () =>
        JSON.stringify({
          team: await h.ctx.prisma.user.findMany({ where: { id: { in: team.map((u) => u.id) } }, orderBy: { id: "asc" } }),
          unit: await h.ctx.prisma.orgUnit.findUnique({ where: { id: w.units.sales.id } }),
          attendance: await h.ctx.prisma.attendance.findMany({ where: { userId: { in: team.map((u) => u.id) } }, orderBy: { id: "asc" } }),
          audit: await h.ctx.prisma.auditLog.count({ where: { subjectUserId: { in: team.map((u) => u.id) } } }),
        });
      const before = await snapshot();
      const res = await h.req(w.admin, "delete", `/api/users/${w.manager.id}`);
      assert.equal(res.status, 200);
      assert.equal((await row(w.manager.id)).isActive, false);
      assert.equal(await snapshot(), before, "the employees, their unit, their attendance and their audit trail are exactly as they were");
      for (const member of team) assert.equal((await h.req(member, "get", "/api/auth/me")).status, 200, "and they can still work");
      assert.equal((await h.req(w.peer, "post", "/api/attendance/check-in")).status, 201, "(the peer: the employee's seeded session may share today's work date)");
    });

    test("a manager with sub-units is deactivated by their ADMIN: nothing below moves - and the platform identity cannot do it at all (404: an operational account does not exist for it)", async () => {
      const child = (await h.req(w.admin, "post", "/api/org-units", { name: "Team Alpha", parentId: w.units.sales.id })).body;
      const member = await h.createUser("EMPLOYEE", child.id);
      const bossOfBoth = await h.createUser("MANAGER", w.units.hq.id);
      const before = JSON.stringify(await row(member.id));
      const refused = await h.req(w.superAdmin, "delete", `/api/users/${bossOfBoth.id}`);
      assert.equal(refused.status, 404);
      assert.equal((await row(bossOfBoth.id)).isActive, true, "the refusal changed nothing");
      assert.equal((await h.req(w.admin, "delete", `/api/users/${bossOfBoth.id}`)).status, 200);
      assert.equal(JSON.stringify(await row(member.id)), before);
      assert.equal((await h.ctx.prisma.orgUnit.findUnique({ where: { id: child.id } })).isActive, true);
    });

    test("deactivating twice is harmless, and an unknown or foreign id is a 404", async () => {
      assert.equal((await h.req(w.admin, "delete", `/api/users/${w.peer.id}`)).status, 200);
      assert.equal((await h.req(w.admin, "delete", `/api/users/${w.peer.id}`)).status, 200);
      assert.equal((await h.req(w.admin, "delete", "/api/users/00000000-0000-4000-8000-000000000000")).status, 404);
    });

    test("it is audited once per account, with the actor and the Organization", async () => {
      await h.req(w.admin, "delete", `/api/users/${w.peer.id}`);
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { action: "USER_DEACTIVATED" } });
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].actorId, rows[0].subjectUserId, rows[0].organizationId], [w.admin.id, w.peer.id, w.organization.id]);
      assert.deepEqual([rows[0].before.isActive, rows[0].after.isActive, rows[0].after.sessionsRevoked], [true, false, true]);
    });
  });

  describe("re-activation", () => {
    test("an ADMIN re-activates a MANAGER or EMPLOYEE (their unit is active): they come back, and must log in again", async () => {
      for (const target of [w.manager, w.peer]) {
        await h.req(w.admin, "delete", `/api/users/${target.id}`);
        const res = await h.req(w.admin, "patch", `/api/users/${target.id}`, { isActive: true });
        assert.equal(res.status, 200, target.role);
        assert.equal(res.body.isActive, true);
        assert.equal((await h.req(target, "get", "/api/auth/me")).status, 401, "the old token stays dead");
        assert.equal((await h.call(await h.freshToken(target), "get", "/api/auth/me")).status, 200);
      }
    });

    test("an ADMIN cannot re-activate an ADMIN (403); a SUPER_ADMIN can", async () => {
      const [second] = [await h.createUser("ADMIN")];
      await h.req(w.superAdmin, "patch", `/api/users/${second.id}`, { isActive: false });
      const refused = await h.req(w.admin, "patch", `/api/users/${second.id}`, { isActive: true });
      assert.equal(refused.status, 403);
      assert.equal((await row(second.id)).isActive, false);
      assert.equal((await h.req(w.superAdmin, "patch", `/api/users/${second.id}`, { isActive: true })).status, 200);
      assert.equal((await row(second.id)).isActive, true);
    });

    test("a user whose unit was deactivated since cannot be re-activated into it: 400, until given an active unit", async () => {
      const unit = (await h.req(w.admin, "post", "/api/org-units", { name: "Closing Unit" })).body;
      const person = await h.createUser("EMPLOYEE", unit.id);
      await h.req(w.admin, "delete", `/api/users/${person.id}`);
      assert.equal((await h.req(w.admin, "delete", `/api/org-units/${unit.id}`)).status, 204);
      const refused = await h.req(w.admin, "patch", `/api/users/${person.id}`, { isActive: true });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error.code, "INVALID_ORG_UNIT");
      const ok = await h.req(w.admin, "patch", `/api/users/${person.id}`, { isActive: true, orgUnitId: w.units.ops.id });
      assert.equal(ok.status, 200);
    });

    test("re-activation is audited as USER_ACTIVATED", async () => {
      await h.req(w.admin, "delete", `/api/users/${w.peer.id}`);
      await h.req(w.admin, "patch", `/api/users/${w.peer.id}`, { isActive: true });
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { action: "USER_ACTIVATED" } });
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].actorId, rows[0].organizationId], [w.admin.id, w.organization.id]);
    });
  });

  describe("listing what was deactivated", () => {
    test("an ADMIN finds the inactive accounts of their Organization by filter; a SUPER_ADMIN finds inactive ADMIN accounts only (by Organization too), never an employee", async () => {
      const o = await seedOtherOrganization();
      await h.req(w.admin, "delete", `/api/users/${w.peer.id}`);
      await h.req(o.admin, "delete", `/api/users/${o.employee.id}`);
      assert.equal((await h.req(w.superAdmin, "delete", `/api/users/${o.secondAdmin.id}`)).status, 200);
      const mine = await h.req(w.admin, "get", "/api/users?isActive=false");
      assert.deepEqual(mine.body.data.map((u) => u.id), [w.peer.id]);
      const all = await h.req(w.superAdmin, "get", "/api/users?isActive=false&limit=100");
      assert.deepEqual(all.body.data.map((u) => u.id), [o.secondAdmin.id], "the deactivated employees are not the platform's business: only the deactivated ADMIN is listed");
      const onlyB = await h.req(w.superAdmin, "get", `/api/users?isActive=false&organizationId=${o.organization.id}`);
      assert.deepEqual(onlyB.body.data.map((u) => u.id), [o.secondAdmin.id]);
      const onlyA = await h.req(w.superAdmin, "get", `/api/users?isActive=false&organizationId=${w.organization.id}`);
      assert.deepEqual(onlyA.body.data, []);
      const asked = await h.req(w.superAdmin, "get", "/api/users?role=EMPLOYEE&limit=100");
      assert.equal(asked.status, 200);
      assert.deepEqual(asked.body.data, [], "asking a SUPER_ADMIN's list for employees finds none: the role is forced to ADMIN");
    });
  });
});
