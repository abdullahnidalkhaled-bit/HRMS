// SECURITY VERIFICATION of the approved decisions I3, I5 and I6, through the real app, the services called directly, and the database. Needs TEST_DATABASE_URL (README, "Testing").
//   I3  an ADMIN manages MANAGER and EMPLOYEE accounts ONLY - never another ADMIN, never a SUPER_ADMIN; ADMIN accounts are the SUPER_ADMIN's.
//   I5  employee transfers and their histories are CORE capabilities: no optional module gates them, and they stay authorized.
//   I6  a MANAGER sees ONLY { id, name, email, role, isActive } about the OTHER managers of their own unit and of the units below it - no attendance, no unit, no subtree, nothing else,
//       anywhere - and NOTHING at all of a manager of an ancestor unit, a sibling unit, another branch or another Organization (absent from lists and totals, 403 by id).
//
// INVENTORY, verified in the code (src/modules/*, src/utils/permissions.js) - the endpoints that create / change / activate / deactivate / re-role / re-password / transfer / assign
// an ACCOUNT, and the verdict for I3:
//   POST   /api/users                       SUPER_ADMIN (ADMIN accounts of any Organization) and ADMIN (MANAGER, EMPLOYEE of their own)      permissions.assertCanCreateRole      I3 ok
//   PATCH  /api/users/:id                   self (name, password) | ADMIN, SUPER_ADMIN -> assertCanManageAccount | MANAGER: { isActive } of an EMPLOYEE of their subtree   I3 ok
//   DELETE /api/users/:id                   SUPER_ADMIN, ADMIN -> assertCanManageAccount (a deactivation)                                    I3 ok
//   PUT    /api/managers/:id/assignment     ADMIN only; the target must be an active MANAGER of their Organization (an ADMIN target: 400 NOT_A_MANAGER)   I3 ok
//   POST   /api/users/:id/transfer          ADMIN only; the target must be an active EMPLOYEE (an ADMIN target: 400 NOT_AN_EMPLOYEE)         I3 ok
//   POST   /api/auth/forgot-password, /reset-password, /logout   unauthenticated / own account: a reset token goes to the OWNER's mailbox, never to the caller   I3 ok
//   (units, Organizations, subscriptions, modules, attendance corrections: not accounts)
// and the endpoints that show user objects to a MANAGER (I6):
//   GET /api/users, GET /api/users/:id       the other managers OF THE SUBTREE: limitedView(); a manager outside it is not listed and is a 403 by id
//   GET /api/org-units/:id/managers          the managers of a unit of the caller's OWN subtree: { id, name, email, isActive } (no role: they are all managers) - inside the rule
//   GET /api/org-units/tree, /:id            units, never users; _count.users is a number
//   PATCH /api/users/:id                     the one thing a manager may do: { isActive } of an EMPLOYEE of their subtree (the answer is that employee)
//   GET /api/attendance                      rows of the caller and of the EMPLOYEES of their subtree, each with user { id, name, orgUnitId } (I1)
//   GET /api/auth/me                         the caller
//   refused to a MANAGER (403, before anything is looked up): /api/managers/*, /api/users/:id/transfer(s), /api/subscription*, /api/organizations*, /api/modules*, /api/subscription-plans*
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
const FULL_KEYS = ["createdAt", "email", "id", "isActive", "mustChangePassword", "name", "orgUnitId", "role", "updatedAt"];
const LIMITED_KEYS = ["email", "id", "isActive", "name", "role"];
const keys = (value) => Object.keys(value).sort();
const shape = (res) => [res.status, res.body?.error?.code, res.body?.error?.message];
const errorKeys = (res) => Object.keys(res.body?.error ?? {}).sort();
const sortedIds = (...users) => users.map((u) => u.id).sort();

describe("I3 / I5 / I6: who administers accounts, what stays core, what a manager sees of other managers", () => {
  let w; // HQ > Sales (manager, employee, peer) ; Ops (outsider, outsiderManager) ; Empty ; admin, superAdmin
  let o; // another Organization: admin, secondAdmin, manager, employee
  let x; // extras of this file
  let users;
  let managers;
  let transfers;
  let mailer;
  let sent;

  before(async () => {
    // the limiters of the recovery flow are not what this file is about
    await h.start({ env: { PASSWORD_RESET_MIN_RESPONSE_MS: "10", PASSWORD_RESET_LIMIT: "10000" } });
    users = require(path.join(h.ROOT, "src", "modules", "users", "users.service.js"));
    managers = require(path.join(h.ROOT, "src", "modules", "manager-assignments", "manager-assignments.service.js"));
    transfers = require(path.join(h.ROOT, "src", "modules", "employee-transfers", "employee-transfers.service.js"));
    mailer = require(path.join(h.ROOT, "src", "utils", "mailer.js"));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
    const team = await h.createOrgUnit({ organizationId: w.organization.id, name: "Team", parentId: w.units.sales.id });
    const vacant = await h.createOrgUnit({ organizationId: w.organization.id, name: "Vacant", parentId: w.units.hq.id });
    x = {
      team,
      vacant, // a unit outside the subtree of the caller that has NO manager
      admin2: await h.createUser("ADMIN", null, { organizationId: w.organization.id }),
      inactiveAdmin: await h.createUser("ADMIN", null, { organizationId: w.organization.id, isActive: false }),
      superAdmin2: await h.createUser("SUPER_ADMIN"),
      teamEmployee: await h.createUser("EMPLOYEE", team.id),
      subManager: await h.createUser("MANAGER", team.id), // a manager INSIDE the subtree of w.manager (a deeper unit)
      coManager: await h.createUser("MANAGER", w.units.sales.id), // a manager of the SAME unit
      aboveManager: await h.createUser("MANAGER", w.units.hq.id), // the unit above
      emptyManager: await h.createUser("MANAGER", w.units.empty.id),
      inactiveManager: await h.createUser("MANAGER", null, { isActive: false }),
    };
    sent = [];
    mailer.setTransport(async (message) => void sent.push(message));
  });

  const patch = (actor, target, body) => h.req(actor, "patch", `/api/users/${target.id}`, body);
  const deactivate = (actor, target) => h.req(actor, "delete", `/api/users/${target.id}`);
  const audit = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const userCount = () => h.ctx.prisma.user.count();
  // the actor the middleware would have built from the database
  const actorOf = async (user) => {
    const row = await h.ctx.prisma.user.findUnique({ where: { id: user.id } });
    return { id: row.id, role: row.role, organizationId: row.organizationId, orgUnitId: row.orgUnitId, isActive: row.isActive, mustChangePassword: row.mustChangePassword };
  };
  const outcome = async (promise) => {
    try {
      await promise;
    } catch (err) {
      return { status: err.status, code: err.code };
    }
    return null;
  };

  // =====================================================================================================================
  describe("I3: an ADMIN manages MANAGER and EMPLOYEE accounts only", () => {
    test("POST /api/users: an ADMIN never creates an ADMIN or a SUPER_ADMIN, however the body is dressed (own Organization, another's, with a unit): 403, audited with the rule, nothing is made", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      const bodies = [];
      for (const role of ["ADMIN", "SUPER_ADMIN"]) {
        for (const extra of [{}, { organizationId: w.organization.id }, { organizationId: o.organization.id }, { orgUnitId: w.units.sales.id }]) {
          bodies.push({ name: "Sneaky Person", email: `sneaky.${bodies.length}@i3.test`, password: "Sneaky-pass-1", role, ...extra });
        }
      }
      for (const body of bodies) {
        const res = await h.req(w.admin, "post", "/api/users", body);
        assert.deepEqual([res.status, res.body.error.code], [403, "FORBIDDEN"], JSON.stringify(body));
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "nothing was made");
      const denied = await audit({ action: "USER_CREATE_DENIED", actorId: w.admin.id });
      assert.equal(denied.length, bodies.length, "every refusal is audited");
      assert.ok(denied.every((row) => row.reason === "PRIVILEGED_ACCOUNT_CREATION"));
    });

    test("PATCH and DELETE: an ADMIN against every ADMIN and SUPER_ADMIN, with every field that matters: an ADMIN of the own Organization is 403, everybody else's is the answer for an id that was never used (404) - nothing changes", async () => {
      const own = [x.admin2, x.inactiveAdmin];
      const elsewhere = [o.admin, o.secondAdmin, w.superAdmin, x.superAdmin2];
      const unit = w.units.sales.id;
      const bodies = [
        { name: "Renamed Person" },
        { email: "renamed@i3.test" },
        { password: "Changed-pass-1" },
        { isActive: false },
        { isActive: true },
        { role: "MANAGER", orgUnitId: unit },
        { role: "EMPLOYEE", orgUnitId: unit },
        { role: "SUPER_ADMIN" },
        { orgUnitId: null },
        { orgUnitId: unit },
        { name: "Renamed Person", isActive: false, role: "EMPLOYEE", orgUnitId: unit },
      ];
      const before = await h.snapshot({ ignoreDenials: true });
      const unknownPatch = shape(await patch(w.admin, { id: UNKNOWN_ID }, { name: "Nobody" }));
      const unknownDelete = shape(await deactivate(w.admin, { id: UNKNOWN_ID }));
      for (const target of own) {
        for (const body of bodies) {
          const res = await patch(w.admin, target, body);
          assert.deepEqual([res.status, res.body.error.code], [403, "FORBIDDEN"], `PATCH own ADMIN ${JSON.stringify(body)}`);
        }
        const res = await deactivate(w.admin, target);
        assert.deepEqual([res.status, res.body.error.code], [403, "FORBIDDEN"], "DELETE own ADMIN");
      }
      for (const target of elsewhere) {
        for (const body of bodies) assert.deepEqual(shape(await patch(w.admin, target, body)), unknownPatch, `PATCH ${target.role} elsewhere ${JSON.stringify(body)}`);
        assert.deepEqual(shape(await deactivate(w.admin, target)), unknownDelete, `DELETE ${target.role} elsewhere`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "not one field of any administrator changed");
      const denied = await audit({ action: "USER_UPDATE_DENIED", actorId: w.admin.id });
      // every refusal that is about an account is audited; the unknown id has no account to be about (the 404 comes before the policy), so it leaves no row
      assert.equal(denied.length, (own.length + elsewhere.length) * bodies.length, "every PATCH refusal about an account is audited");
      const deactivations = await audit({ action: "USER_DEACTIVATE_DENIED", actorId: w.admin.id });
      assert.ok(deactivations.every((row) => ["PRIVILEGED_ACCOUNT", "CROSS_ORGANIZATION"].includes(row.reason)));
      assert.ok(denied.every((row) => ["PRIVILEGED_ACCOUNT", "CROSS_ORGANIZATION"].includes(row.reason) || row.reason === null || row.reason === undefined));
    });

    test("an ADMIN cannot grant or take away a role: promoting a MANAGER or an EMPLOYEE to ADMIN (403 ROLE_ELEVATION) or to SUPER_ADMIN (403, immutable), promoting themselves (400) - and a body with extra fields is refused before anything", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      for (const target of [w.manager, w.employee, x.coManager]) {
        const toAdmin = await patch(w.admin, target, { role: "ADMIN", orgUnitId: null });
        assert.deepEqual([toAdmin.status, toAdmin.body.error.code], [403, "FORBIDDEN"], `${target.role} -> ADMIN`);
        const toSuper = await patch(w.admin, target, { role: "SUPER_ADMIN", orgUnitId: null });
        assert.deepEqual([toSuper.status, toSuper.body.error.code], [403, "FORBIDDEN"], `${target.role} -> SUPER_ADMIN`);
      }
      for (const role of ["ADMIN", "SUPER_ADMIN", "MANAGER"]) {
        const self = await patch(w.admin, w.admin, { role });
        assert.deepEqual([self.status, self.body.error.code], [400, "INVALID_OPERATION"], `self -> ${role}`);
      }
      // mass assignment: unknown fields never reach a column
      for (const target of [w.employee, x.admin2, w.admin]) {
        for (const extra of [{ isAdmin: true }, { tokenVersion: 99 }, { passwordHash: "x" }, { organizationId: o.organization.id }, { id: UNKNOWN_ID }, { permissions: ["*"] }]) {
          const res = await patch(w.admin, target, { name: "Still Me", ...extra });
          assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], JSON.stringify(extra));
        }
      }
      for (const extra of [{ isAdmin: true }, { passwordHash: "x" }, { tokenVersion: 1 }, { isActive: false }, { id: UNKNOWN_ID }]) {
        const res = await h.req(w.admin, "post", "/api/users", { name: "Extra Fields", email: `extra.${Object.keys(extra)[0]}@i3.test`, password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id, ...extra });
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], JSON.stringify(extra));
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
      const reasons = (await audit({ action: "USER_UPDATE_DENIED", actorId: w.admin.id })).map((row) => row.reason);
      assert.ok(reasons.includes("ROLE_ELEVATION") && reasons.includes("SUPER_ADMIN_ROLE_IMMUTABLE") && reasons.includes("SELF_MODIFICATION"), reasons.join(","));
    });

    test("an ADMIN cannot assign an ADMIN as a manager, nor transfer one: 400 (not a manager / not an employee); another Organization's ADMIN and every SUPER_ADMIN do not exist for them (404, the answer for an unknown id)", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      const assign = (target) => h.req(w.admin, "put", `/api/managers/${target.id}/assignment`, { orgUnitId: w.units.sales.id, reason: "I3 probe" });
      const transfer = (target) => h.req(w.admin, "post", `/api/users/${target.id}/transfer`, { orgUnitId: w.units.sales.id, reason: "I3 probe" });
      for (const target of [x.admin2, x.inactiveAdmin]) {
        assert.deepEqual(shape(await assign(target)).slice(0, 2), [400, "NOT_A_MANAGER"]);
        assert.deepEqual(shape(await transfer(target)).slice(0, 2), [400, "NOT_AN_EMPLOYEE"]);
      }
      const unknownAssign = shape(await assign({ id: UNKNOWN_ID }));
      const unknownTransfer = shape(await transfer({ id: UNKNOWN_ID }));
      for (const target of [o.admin, o.secondAdmin, w.superAdmin, x.superAdmin2]) {
        assert.deepEqual(shape(await assign(target)), unknownAssign, `assign ${target.role}`);
        assert.deepEqual(shape(await transfer(target)), unknownTransfer, `transfer ${target.role}`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "no unit changed, no history row");
      assert.equal((await stored(x.admin2.id)).orgUnitId, null);
    });

    test("recovery: the reset token of an ADMIN account goes to its OWNER's mailbox only - an ADMIN who asks for it (with a bearer token or without) gets the same generic answer as for an unknown address, no token, and no other account's password changes", async () => {
      const ask = (actor, email) => h.req(actor, "post", "/api/auth/forgot-password", { email });
      const anonymous = await ask(null, x.admin2.email);
      const asAdmin = await ask(w.admin, x.admin2.email);
      const unknown = await ask(w.admin, "nobody.at.all@i3.test");
      assert.deepEqual([asAdmin.status, asAdmin.body], [anonymous.status, anonymous.body], "the bearer token changes nothing");
      assert.deepEqual([unknown.status, unknown.body], [anonymous.status, anonymous.body], "an unknown address is not told apart");
      for (let i = 0; i < 100 && sent.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(sent.length, 2, "two requests for the one existing account, none for the unknown address");
      assert.ok(sent.every((message) => message.to === x.admin2.email), `recipients: ${sent.map((m) => m.to).join(", ")}`);
      const token = /Your reset code: (\S+)/.exec(sent[1].text)?.[1];
      assert.ok(token, "the owner's mail carries the token");
      for (const res of [anonymous, asAdmin, unknown]) assert.ok(!JSON.stringify(res.body).includes(token), "the API never returns the token");
      assert.equal(await h.ctx.prisma.passwordResetToken.count({ where: { userId: x.admin2.id } }), 1, "the newest request replaced the older one");
      assert.equal(await h.ctx.prisma.passwordResetToken.count({ where: { userId: w.admin.id } }), 0, "the asking ADMIN got nothing");
      const requested = await audit({ action: "PASSWORD_RESET_REQUESTED" });
      assert.ok(requested.length >= 1 && requested.every((row) => row.actorId === null && row.subjectUserId === x.admin2.id), "audited as the system's, about the owner - not attributed to the asking ADMIN");
      // only the owner, with the token, changes the password; the ADMIN's own PATCH is still refused
      assert.equal((await patch(w.admin, x.admin2, { password: "Taken-over-1" })).status, 403);
      const before = (await stored(x.admin2.id)).passwordHash;
      const reset = await h.req(null, "post", "/api/auth/reset-password", { token, password: "Owner-chosen-1" });
      assert.equal(reset.status, 200, JSON.stringify(reset.body));
      assert.notEqual((await stored(x.admin2.id)).passwordHash, before);
    });

    test("positive controls: the SUPER_ADMIN creates, renames, re-passwords, deactivates and re-activates ADMIN accounts; the ADMIN does all of that - and changes roles between MANAGER and EMPLOYEE - for MANAGER and EMPLOYEE accounts of their own Organization", async () => {
      const sa = w.superAdmin;
      const created = await h.req(sa, "post", "/api/users", { name: "Another Admin", email: "another.admin@i3.test", password: "Passw0rd-1", role: "ADMIN", organizationId: o.organization.id });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal((await patch(sa, x.admin2, { name: "Renamed By Platform" })).status, 200);
      assert.equal((await patch(sa, x.admin2, { email: "admin2.renamed@i3.test" })).status, 200);
      assert.equal((await patch(sa, x.admin2, { password: "Reset-by-platform-1" })).status, 200);
      assert.equal((await patch(sa, x.admin2, { isActive: false })).status, 200);
      assert.equal((await patch(sa, x.admin2, { isActive: true })).status, 200);
      assert.equal((await deactivate(sa, x.inactiveAdmin)).status, 200);

      const hired = await h.req(w.admin, "post", "/api/users", { name: "New Employee", email: "new.employee@i3.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      assert.equal(hired.status, 201, JSON.stringify(hired.body));
      const newcomer = { id: hired.body.id };
      assert.equal((await patch(w.admin, newcomer, { name: "Renamed Employee" })).status, 200);
      assert.equal((await patch(w.admin, newcomer, { password: "Reset-by-admin-1" })).status, 200);
      assert.equal((await patch(w.admin, newcomer, { role: "MANAGER" })).status, 200, "EMPLOYEE -> MANAGER keeps the unit");
      assert.equal((await patch(w.admin, newcomer, { role: "EMPLOYEE" })).status, 200);
      assert.equal((await patch(w.admin, newcomer, { isActive: false })).status, 200);
      assert.equal((await patch(w.admin, newcomer, { isActive: true })).status, 200);
      assert.equal((await deactivate(w.admin, w.peer)).status, 200);
      // the platform identity never manages the operational accounts
      assert.equal((await patch(sa, w.employee, { name: "Nope" })).status, 404);
    });
  });

  // =====================================================================================================================
  describe("I3 at SERVICE level: the services refuse an ADMIN actor - real or forged - without the route", () => {
    test("updateUser, deactivateUser, createUser, assignManager, transferEmployee: ADMIN and SUPER_ADMIN targets are refused for a real ADMIN actor, for an ADMIN claiming ANOTHER Organization, for an ADMIN claim made by another identity's id - and for a MANAGER and an EMPLOYEE actor", async () => {
      const realAdmin = await actorOf(w.admin);
      const claimsOther = { ...realAdmin, organizationId: o.organization.id }; // the real id, another Organization claimed
      const otherClaimsHome = { ...(await actorOf(o.admin)), organizationId: w.organization.id }; // an ADMIN of B claiming A
      const employeeClaimsAdmin = { ...(await actorOf(w.employee)), role: "ADMIN", orgUnitId: null }; // an EMPLOYEE's id with an ADMIN role claimed
      const targets = [x.admin2, x.inactiveAdmin, o.admin, o.secondAdmin, w.superAdmin, x.superAdmin2];
      const before = await h.snapshot({ ignoreDenials: true });
      for (const [label, actor] of [["real ADMIN", realAdmin], ["ADMIN claiming another Organization", claimsOther], ["another Organization's ADMIN claiming this one", otherClaimsHome], ["an employee's id claiming ADMIN", employeeClaimsAdmin]]) {
        for (const target of targets) {
          if (target.id === actor.id) continue; // somebody's own account is the self-service rule, not this one
          const targetOrganization = (await stored(target.id)).organizationId;
          // an account of the actor's (claimed) Organization with a role the actor does not manage: 403; anything else does not exist for them: 404
          const sameOrganization = targetOrganization !== null && targetOrganization === actor.organizationId;
          const expectedStatus = sameOrganization ? 403 : 404;
          for (const [what, call] of [
            ["rename", () => users.updateUser(actor, target.id, { name: "Renamed Person" })],
            ["deactivate by PATCH", () => users.updateUser(actor, target.id, { isActive: false })],
            ["activate by PATCH", () => users.updateUser(actor, target.id, { isActive: true })],
            ["demote", () => users.updateUser(actor, target.id, { role: "EMPLOYEE", orgUnitId: w.units.sales.id })],
            ["reset the password", () => users.updateUser(actor, target.id, { password: "Changed-pass-1" })],
            ["deactivate", () => users.deactivateUser(actor, target.id)],
          ]) {
            const refused = await outcome(call());
            assert.equal(refused?.status, expectedStatus, `${label}: ${what} ${target.role} of ${sameOrganization ? "the claimed" : "another"} Organization -> ${JSON.stringify(refused)}`);
          }
          const assigned = await outcome(managers.assignManager(actor, target.id, { orgUnitId: w.units.sales.id }));
          assert.equal(assigned?.status, sameOrganization ? 400 : 404, `${label}: assign ${target.role}`);
          const moved = await outcome(transfers.transferEmployee(actor, target.id, { orgUnitId: w.units.sales.id }));
          assert.equal(moved?.status, sameOrganization ? 400 : 404, `${label}: transfer ${target.role}`);
        }
        for (const role of ["ADMIN", "SUPER_ADMIN"]) {
          const created = await outcome(users.createUser(actor, { name: "Escalated", email: `escalated.${role}.${label.length}@i3.test`, password: "Passw0rd-1", role }));
          assert.equal(created?.status, 403, `${label}: create ${role}`);
        }
      }
      for (const [label, user] of [["MANAGER", w.manager], ["EMPLOYEE", w.employee]]) {
        const actor = await actorOf(user);
        for (const target of [x.admin2, w.superAdmin]) {
          const refused = await outcome(users.updateUser(actor, target.id, { isActive: false }));
          assert.ok(refused && [403, 404].includes(refused.status), `${label} -> ${target.role}: ${JSON.stringify(refused)}`);
        }
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before, "no service call changed anything");
    });
  });

  // =====================================================================================================================
  describe("I3 in the DATABASE: what PostgreSQL backs, for every writer", () => {
    test("the application role cannot DELETE or TRUNCATE users; it can still deactivate one - and the last active ADMIN of an Organization and the last active SUPER_ADMIN stay (23514), for it as for the owner", async () => {
      const rt = h.runtimeClient("i3-rt");
      for (const statement of [`DELETE FROM "User" WHERE "id" = $1`, `TRUNCATE "User" CASCADE`]) {
        assert.equal((await h.failure(rt.$executeRawUnsafe(statement, ...(statement.startsWith("DELETE") ? [x.admin2.id] : []))))?.code, "42501", statement);
      }
      // Organization B has two ADMINs: one may go, the last may not
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, o.secondAdmin.id)), null);
      for (const client of [rt, h.ctx.prisma]) {
        const refused = await h.failure(client.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, o.admin.id));
        assert.equal(refused?.code, "23514");
        assert.match(refused.message, /must keep at least one active administrator/);
      }
      assert.equal((await stored(o.admin.id)).isActive, true);
      // the platform: two SUPER_ADMINs (w.superAdmin, x.superAdmin2): one may go, the last may not
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, x.superAdmin2.id)), null);
      const lastSuper = await h.failure(rt.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, w.superAdmin.id));
      assert.equal(lastSuper?.code, "23514");
      assert.match(lastSuper.message, /must keep at least one active SUPER_ADMIN/);
    });

    test("an ADMIN never has a unit, whoever writes (CHECK): giving one to an ADMIN is refused by the database as it is by the service", async () => {
      for (const client of [h.ctx.prisma, h.runtimeClient("i3-rt-unit")]) {
        const refused = await h.failure(client.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, x.admin2.id, w.units.sales.id));
        assert.equal(refused?.code, "23514");
      }
      assert.equal((await stored(x.admin2.id)).orgUnitId, null);
    });
  });

  // =====================================================================================================================
  describe("I5: transfers and their histories are CORE: no module gates them, and they stay authorized", () => {
    const sa = () => w.superAdmin;

    // an Organization in the state under test: ADMIN, MANAGER and EMPLOYEE of its own, and a second unit to move people to
    async function organizationIn(state) {
      const { organization, unit } = await h.createOrganization(`I5 ${state}`, "Home", { modules: false });
      const second = await h.createOrgUnit({ organizationId: organization.id, name: "Away" });
      if (state === "ON") await h.grantModules(h.ctx.prisma, organization.id);
      if (state === "SUSPENDED") {
        await h.grantModules(h.ctx.prisma, organization.id);
        const res = await h.req(sa(), "patch", `/api/organizations/${organization.id}/subscription`, { status: "SUSPENDED", reason: "I5 probe" });
        assert.equal(res.status, 200, JSON.stringify(res.body));
      }
      if (state === "DEACTIVATED") {
        await h.grantModules(h.ctx.prisma, organization.id);
        const res = await h.req(sa(), "put", `/api/organizations/${organization.id}/modules/ATTENDANCE`, { isEnabled: false });
        assert.equal(res.status, 200, JSON.stringify(res.body));
      }
      if (state === "PLAN_WITHOUT_MODULE") {
        const plan = await h.req(sa(), "post", "/api/subscription-plans", { code: "I5_EMPTY", name: "No optional module", moduleCodes: [] });
        assert.equal(plan.status, 201, JSON.stringify(plan.body));
        assert.equal((await h.req(sa(), "put", `/api/organizations/${organization.id}/subscription`, { planId: plan.body.id })).status, 200);
      }
      const admin = await h.createUser("ADMIN", null, { organizationId: organization.id });
      const manager = await h.createUser("MANAGER", unit.id);
      const employee = await h.createUser("EMPLOYEE", unit.id);
      const other = await h.createUser("EMPLOYEE", unit.id);
      return { organization, unit, second, admin, manager, employee, other };
    }

    // every role against the core endpoints about one employee and one manager: [status, code] - the same in every state, the module state included
    async function probes(s) {
      const out = {};
      const record = async (label, res) => {
        out[label] = [res.status, res.body?.error?.code];
        return res;
      };
      await record("ADMIN transfers an employee", await h.req(s.admin, "post", `/api/users/${s.employee.id}/transfer`, { orgUnitId: s.second.id, reason: "I5 probe" }));
      await record("ADMIN reads the history", await h.req(s.admin, "get", `/api/users/${s.employee.id}/transfers`));
      await record("ADMIN assigns a manager", await h.req(s.admin, "put", `/api/managers/${s.manager.id}/assignment`, { orgUnitId: s.second.id, reason: "I5 probe" }));
      await record("ADMIN reads the assignments", await h.req(s.admin, "get", `/api/managers/${s.manager.id}/assignments`));
      await record("MANAGER transfers", await h.req(s.manager, "post", `/api/users/${s.other.id}/transfer`, { orgUnitId: s.second.id }));
      await record("MANAGER reads a history", await h.req(s.manager, "get", `/api/users/${s.other.id}/transfers`));
      await record("MANAGER assigns", await h.req(s.manager, "put", `/api/managers/${s.manager.id}/assignment`, { orgUnitId: s.unit.id }));
      await record("EMPLOYEE transfers", await h.req(s.other, "post", `/api/users/${s.other.id}/transfer`, { orgUnitId: s.second.id }));
      await record("EMPLOYEE reads their OWN history", await h.req(s.other, "get", `/api/users/${s.other.id}/transfers`));
      await record("EMPLOYEE reads another's history", await h.req(s.other, "get", `/api/users/${s.employee.id}/transfers`));
      await record("SUPER_ADMIN transfers", await h.req(sa(), "post", `/api/users/${s.other.id}/transfer`, { orgUnitId: s.second.id }));
      await record("SUPER_ADMIN reads a history", await h.req(sa(), "get", `/api/users/${s.other.id}/transfers`));
      await record("SUPER_ADMIN assigns", await h.req(sa(), "put", `/api/managers/${s.manager.id}/assignment`, { orgUnitId: s.unit.id }));
      await record("ANOTHER Organization's ADMIN transfers", await h.req(o.admin, "post", `/api/users/${s.other.id}/transfer`, { orgUnitId: s.second.id }));
      await record("ANOTHER Organization's ADMIN reads a history", await h.req(o.admin, "get", `/api/users/${s.other.id}/transfers`));
      await record("ADMIN moves an employee to ANOTHER Organization's unit", await h.req(s.admin, "post", `/api/users/${s.other.id}/transfer`, { orgUnitId: o.units.root.id }));
      return out;
    }

    test("with the module available, deactivated, suspended, outside the plan or never subscribed: every role gets EXACTLY the same answer from every transfer and history endpoint - while the gate itself (attendance) really is closed in the states that say so", async () => {
      const baselineWorld = await organizationIn("ON");
      const baseline = await probes(baselineWorld);
      assert.deepEqual(baseline["ADMIN transfers an employee"], [200, undefined], "the baseline works");
      assert.deepEqual(baseline["ADMIN reads the history"], [200, undefined]);
      assert.deepEqual(baseline["EMPLOYEE reads their OWN history"], [200, undefined]);
      assert.deepEqual(baseline["MANAGER transfers"], [403, "FORBIDDEN"]);
      assert.deepEqual(baseline["SUPER_ADMIN reads a history"], [403, "FORBIDDEN"]);
      assert.deepEqual(baseline["ANOTHER Organization's ADMIN transfers"], [404, "NOT_FOUND"]);
      assert.deepEqual(baseline["ADMIN moves an employee to ANOTHER Organization's unit"], [400, "INVALID_ORG_UNIT"]);
      for (const state of ["NO_SUBSCRIPTION", "PLAN_WITHOUT_MODULE", "SUSPENDED", "DEACTIVATED"]) {
        const s = await organizationIn(state);
        // the control: in this state the optional module is NOT available
        const gate = await h.req(s.admin, "get", "/api/attendance");
        assert.deepEqual([gate.status, gate.body.error?.code], [403, "MODULE_NOT_AVAILABLE"], `${state}: the gate is closed`);
        assert.deepEqual(await probes(s), baseline, `${state}: the core answers as it does with the module on`);
        const moved = await h.ctx.prisma.user.findUnique({ where: { id: s.employee.id } });
        assert.equal(moved.orgUnitId, s.second.id, `${state}: the transfer really happened`);
        assert.equal(await h.ctx.prisma.employeeUnitHistory.count({ where: { userId: s.employee.id } }), 2, `${state}: and was recorded`);
      }
    });

    test("not even a FAILING entitlement lookup touches them: with the module function broken (the gated routes answer 500 MODULE_CHECK_FAILED), transfers, histories, assignments, accounts and units all work", async () => {
      const s = await organizationIn("ON");
      const [{ def }] = await h.sql(`SELECT pg_get_functiondef('organization_module_effective(text,text)'::regprocedure) AS def`);
      await h.exec(`CREATE OR REPLACE FUNCTION organization_module_effective(org text, module_code text) RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'I5 simulated entitlement failure'; END $f$`);
      try {
        const gated = await h.req(s.admin, "get", "/api/attendance");
        assert.deepEqual([gated.status, gated.body.error?.code], [500, "MODULE_CHECK_FAILED"], "the control: the gate fails closed");
        const results = {
          transfer: await h.req(s.admin, "post", `/api/users/${s.employee.id}/transfer`, { orgUnitId: s.second.id, reason: "core" }),
          history: await h.req(s.admin, "get", `/api/users/${s.employee.id}/transfers`),
          ownHistory: await h.req(s.employee, "get", `/api/users/${s.employee.id}/transfers`),
          assign: await h.req(s.admin, "put", `/api/managers/${s.manager.id}/assignment`, { orgUnitId: s.second.id, reason: "core" }),
          assignments: await h.req(s.admin, "get", `/api/managers/${s.manager.id}/assignments`),
          create: await h.req(s.admin, "post", "/api/users", { name: "Core Person", email: "core.person@i5.test", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: s.unit.id }),
          list: await h.req(s.admin, "get", "/api/users"),
          unit: await h.req(s.admin, "post", "/api/org-units", { name: "Core Unit", parentId: s.unit.id }),
          tree: await h.req(s.manager, "get", "/api/org-units/tree"),
        };
        for (const [name, res] of Object.entries(results)) assert.ok(res.status >= 200 && res.status < 300, `${name}: ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`);
        assert.equal(results.transfer.body.changed, true);
      } finally {
        await h.exec(def);
      }
    });

    test("the core modules do not mention the module gate at all: no requireModule, no assertModuleAvailable, no entitlement function - in routes, services and the history helpers (only /auth/me lists the available modules, for navigation)", () => {
      const read = (...segments) => fs.readFileSync(path.join(h.ROOT, "src", ...segments), "utf8");
      const GATE = /requireModule|assertModuleAvailable|organization_module_effective|organization_module_entitled|OrganizationModule\b/;
      const core = [];
      for (const dir of ["users", "manager-assignments", "org-units", "employee-transfers", "organizations"]) {
        for (const file of fs.readdirSync(path.join(h.ROOT, "src", "modules", dir))) core.push(["modules", dir, file]);
      }
      core.push(["utils", "employeeTransfers.js"], ["utils", "managerAssignments.js"], ["utils", "orgUnitAccess.js"], ["utils", "orgTree.js"]);
      for (const segments of core) assert.ok(!GATE.test(read(...segments)), `${segments.join("/")} must not reference the module gate`);
      const auth = read("modules", "auth", "auth.service.js");
      assert.ok(/effectiveModuleCodes/.test(auth) && !/assertModuleAvailable|requireModule/.test(auth), "auth only LISTS the modules");
      // and the one module that is gated mounts the gate in its own routes
      assert.ok(/requireModule/.test(read("modules", "attendance", "attendance.routes.js")));
    });

    test("cross-organization attempts on transfers stay refused when the module is off, and leave no trace but the audited refusal: the other Organization's employee is a 404, its unit a 400, and nothing moves", async () => {
      const s = await organizationIn("NO_SUBSCRIPTION");
      const before = await h.snapshot({ ignoreDenials: true });
      const unknown = shape(await h.req(s.admin, "post", `/api/users/${UNKNOWN_ID}/transfer`, { orgUnitId: s.second.id }));
      for (const stranger of [o.employee, o.manager, o.admin]) {
        assert.deepEqual(shape(await h.req(s.admin, "post", `/api/users/${stranger.id}/transfer`, { orgUnitId: s.second.id })), unknown, `transfer ${stranger.role}`);
        assert.deepEqual(shape(await h.req(s.admin, "get", `/api/users/${stranger.id}/transfers`)), shape(await h.req(s.admin, "get", `/api/users/${UNKNOWN_ID}/transfers`)));
      }
      const foreignUnit = await h.req(s.admin, "post", `/api/users/${s.employee.id}/transfer`, { orgUnitId: o.units.team.id });
      assert.deepEqual([foreignUnit.status, foreignUnit.body.error.code], [400, "INVALID_ORG_UNIT"]);
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });
  });

  // =====================================================================================================================
  describe("uniform answers: a caller cannot learn whether a resource of ANOTHER Organization exists", () => {
    test("for every role and every endpoint that names a user or a unit: an id that exists in another Organization is answered exactly like an id that never existed - status, code and message", async () => {
      const userProbes = {
        "GET /api/users/:id": (actor, id) => h.req(actor, "get", `/api/users/${id}`),
        "PATCH /api/users/:id": (actor, id) => h.req(actor, "patch", `/api/users/${id}`, { name: "Probe Name" }),
        "PATCH /api/users/:id {isActive}": (actor, id) => h.req(actor, "patch", `/api/users/${id}`, { isActive: false }),
        "DELETE /api/users/:id": (actor, id) => h.req(actor, "delete", `/api/users/${id}`),
        "POST /api/users/:id/transfer": (actor, id) => h.req(actor, "post", `/api/users/${id}/transfer`, { orgUnitId: w.units.ops.id }),
        "GET /api/users/:id/transfers": (actor, id) => h.req(actor, "get", `/api/users/${id}/transfers`),
        "PUT /api/managers/:id/assignment": (actor, id) => h.req(actor, "put", `/api/managers/${id}/assignment`, { orgUnitId: w.units.ops.id }),
        "GET /api/managers/:id/assignments": (actor, id) => h.req(actor, "get", `/api/managers/${id}/assignments`),
      };
      const unitProbes = {
        "GET /api/org-units/:id": (actor, id) => h.req(actor, "get", `/api/org-units/${id}`),
        "GET /api/org-units/:id/managers": (actor, id) => h.req(actor, "get", `/api/org-units/${id}/managers`),
        "PATCH /api/org-units/:id": (actor, id) => h.req(actor, "patch", `/api/org-units/${id}`, { name: "Probe Unit" }),
        "DELETE /api/org-units/:id": (actor, id) => h.req(actor, "delete", `/api/org-units/${id}`),
      };
      const mismatches = [];
      const actors = [["ADMIN", w.admin, [o.employee, o.manager, o.admin, o.secondAdmin]], ["MANAGER", w.manager, [o.employee, o.manager, o.admin, o.secondAdmin]], ["EMPLOYEE", w.employee, [o.employee, o.manager, o.admin, o.secondAdmin]], ["SUPER_ADMIN", w.superAdmin, [o.employee, o.manager]]];
      for (const [role, actor, strangers] of actors) {
        for (const [name, probe] of Object.entries(userProbes)) {
          const unknown = shape(await probe(actor, UNKNOWN_ID));
          for (const stranger of strangers) {
            const answer = shape(await probe(actor, stranger.id));
            if (JSON.stringify(answer) !== JSON.stringify(unknown)) mismatches.push(`${role} ${name}: ${stranger.role} of another Organization -> ${JSON.stringify(answer)}, unknown id -> ${JSON.stringify(unknown)}`);
          }
        }
        for (const [name, probe] of Object.entries(unitProbes)) {
          const unknown = shape(await probe(actor, UNKNOWN_ID));
          for (const unit of [o.units.root, o.units.team]) {
            const answer = shape(await probe(actor, unit.id));
            if (JSON.stringify(answer) !== JSON.stringify(unknown)) mismatches.push(`${role} ${name}: a unit of another Organization -> ${JSON.stringify(answer)}, unknown id -> ${JSON.stringify(unknown)}`);
          }
        }
      }
      assert.deepEqual(mismatches, [], "a difference between 'exists elsewhere' and 'does not exist' is an oracle for ids of other Organizations");
    });
  });

  // =====================================================================================================================
  describe("I6: a MANAGER sees ONLY { id, name, email, role, isActive } of the other managers of their own unit and the units below it - and no other manager at all", () => {
    const list = async (actor, query = "") => {
      const res = await h.req(actor, "get", `/api/users${query}`);
      assert.equal(res.status, 200, `${query}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const OUTSIDE = () => [w.outsiderManager, x.aboveManager, x.emptyManager, x.inactiveManager]; // other managers, NOT in the caller's subtree: another branch, the unit above, no unit at all (an inactive one)
    const INSIDE = () => [x.coManager, x.subManager]; // other managers INSIDE the caller's subtree
    const HIDDEN = ["orgUnitId", "mustChangePassword", "createdAt", "updatedAt", "organizationId", "passwordHash", "tokenVersion", "managedUnits", "subtree", "attendance", "unit", "orgUnit"];
    const assertLimited = (view, user, label) => {
      assert.deepEqual(keys(view), LIMITED_KEYS, `${label}: ${user.id} must show exactly id, name, email, role, isActive - got ${keys(view).join(",")}`);
      assert.deepEqual([view.id, view.name, view.email, view.role, view.isActive], [user.id, user.name, user.email, "MANAGER", user.isActive]);
      for (const field of HIDDEN) assert.ok(!(field in view), `${label}: ${field}`);
    };

    test("GET /api/users: every other manager of the caller's subtree is exactly { id, name, email, role, isActive }; every manager outside it - active or not - is ABSENT; the total counts what the caller may see and nothing else", async () => {
      const body = await list(w.manager, "?limit=100");
      const byId = new Map(body.data.map((u) => [u.id, u]));
      for (const user of INSIDE()) assertLimited(byId.get(user.id), user, "list");
      const visible = [w.manager, w.employee, w.peer, x.teamEmployee, ...INSIDE()];
      assert.deepEqual(body.data.map((u) => u.id).sort(), sortedIds(...visible));
      assert.equal(body.meta.total, visible.length, "no hidden row is counted");
      for (const hidden of [...OUTSIDE(), w.admin, w.superAdmin, w.outsider, x.admin2, x.inactiveAdmin, o.admin, o.manager, o.employee]) assert.ok(!byId.has(hidden.id), `${hidden.id} must not be listed`);
    });

    test("pagination, role filter, status filter, search by the visible fields and every filter together: the other managers of the subtree stay { id, name, email, role, isActive } on every page, no manager outside it is on any page or in any total, the pages partition the set, the total is constant", async () => {
      const everyone = new Map();
      for (const limit of [1, 2, 3]) {
        const seen = [];
        let total;
        for (let page = 1; page <= 20; page += 1) {
          const body = await list(w.manager, `?role=MANAGER&limit=${limit}&page=${page}`);
          total ??= body.meta.total;
          assert.equal(body.meta.total, total, "the total is the same on every page");
          if (body.data.length === 0) break;
          for (const user of body.data) {
            seen.push(user.id);
            everyone.set(user.id, user);
          }
        }
        assert.equal(new Set(seen).size, seen.length, `limit ${limit}: no row twice`);
        assert.equal(seen.length, total, `limit ${limit}: no row missing`);
        assert.deepEqual([...seen].sort(), sortedIds(w.manager, ...INSIDE()), `limit ${limit}: the managers the caller may see, and no other`);
        assert.equal(total, 3, `limit ${limit}: the caller and the two managers of their subtree - nobody outside it is counted`);
      }
      for (const user of INSIDE()) assertLimited(everyone.get(user.id), user, "paged list");
      for (const user of OUTSIDE()) assert.ok(!everyone.has(user.id), `${user.id} (outside the subtree) is on no page`);
      // the status is part of the account information - of a manager the caller may see; an inactive manager OUTSIDE the subtree (x.inactiveManager) is not reachable through it
      const inactiveInside = await h.createUser("MANAGER", x.team.id, { isActive: false });
      const inactive = await list(w.manager, "?isActive=false&role=MANAGER");
      assert.deepEqual(inactive.data.map((u) => u.id), [inactiveInside.id], "only the inactive manager of the subtree");
      assert.equal(inactive.meta.total, 1);
      assertLimited(inactive.data[0], inactiveInside, "inactive filter");
      for (const user of INSIDE()) {
        const found = await list(w.manager, `?search=${encodeURIComponent(user.email)}&role=MANAGER&isActive=${user.isActive}`);
        assert.deepEqual(found.data.map((u) => u.id), [user.id], `search by the e-mail of ${user.id}`);
        assertLimited(found.data[0], user, "search");
      }
      for (const user of OUTSIDE()) {
        for (const term of [user.email, user.name]) {
          const found = await list(w.manager, `?search=${encodeURIComponent(term)}&role=MANAGER&isActive=${user.isActive}&limit=100`);
          assert.deepEqual(found.data, [], `a manager outside the subtree is not found by "${term}"`);
          assert.equal(found.meta.total, 0);
        }
      }
    });

    test("nothing hidden can be found out through the query: a search for a unit's name, a unit's id, a creation date or a flag matches only name and e-mail; unit filters outside the subtree reveal nothing; unknown parameters (select, include, sort) change nothing", async () => {
      const baseline = await list(w.manager, "?limit=100");
      const ONLY_VISIBLE_FIELDS = (term) => (user) => `${user.name} ${user.email}`.toLowerCase().includes(term.toLowerCase());
      const hiddenValues = [
        "Ops", "Empty", "HQ", "Vacant", w.units.ops.id, w.units.hq.id, w.units.empty.id,
        (await stored(w.outsiderManager.id)).createdAt.toISOString().slice(0, 10), "true", "false", o.organization.id,
      ];
      for (const term of hiddenValues) {
        const found = await list(w.manager, `?search=${encodeURIComponent(term)}&limit=100`);
        assert.ok(found.data.every(ONLY_VISIBLE_FIELDS(term)), `searching "${term}" returned a row whose name and e-mail do not contain it: a hidden field was matched`);
      }
      // a unit outside the caller's subtree, whether it has managers (Ops, HQ, Empty), has none (Vacant) or belongs to another Organization: the same empty answer
      const answers = [];
      for (const unit of [w.units.ops, w.units.hq, w.units.empty, x.vacant, o.units.root, { id: UNKNOWN_ID }]) {
        for (const query of [`?orgUnitId=${unit.id}`, `?orgUnitId=${unit.id}&role=MANAGER`, `?orgUnitId=${unit.id}&isActive=true`]) {
          const res = await h.req(w.manager, "get", `/api/users${query}`);
          answers.push([res.status, JSON.stringify(res.body.data), res.body.meta?.total, res.body.error?.code]);
        }
      }
      const outsideTree = answers.filter(([, , , code]) => code === undefined);
      assert.ok(outsideTree.every(([status, data, total]) => status === 200 && data === "[]" && total === 0), "a unit outside the subtree reveals nothing, whoever works there");
      for (const probe of ["select=orgUnitId", "include=orgUnit", "sort=createdAt", "orderBy=orgUnitId", "fields=orgUnitId,createdAt", "expand=unit", "mustChangePassword=true", "createdAt=2020-01-01"]) {
        const res = await list(w.manager, `?limit=100&${probe}`);
        assert.deepEqual(res.data.map((u) => u.id).sort(), baseline.data.map((u) => u.id).sort(), `${probe}: the same rows`);
        for (const user of res.data) assert.deepEqual(keys(user), keys(baseline.data.find((b) => b.id === user.id)), `${probe}: the same fields`);
      }
      const other = await h.req(w.manager, "get", `/api/users?organizationId=${o.organization.id}`);
      assert.deepEqual([other.status, other.body.error.code], [403, "FORBIDDEN"], "another Organization may not be named");
    });

    test("GET /api/users/:id: another manager of the subtree is { id, name, email, role, isActive }; a manager outside it is a 403 - the SAME answer as for an employee outside it or an administrator, naming nobody; another Organization's people and the platform identity are a 404 like an unknown id", async () => {
      for (const user of INSIDE()) {
        const res = await h.req(w.manager, "get", `/api/users/${user.id}`);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assertLimited(res.body, user, "single read");
      }
      const refusal = shape(await h.req(w.manager, "get", `/api/users/${w.outsider.id}`));
      assert.deepEqual(refusal.slice(0, 2), [403, "FORBIDDEN"]);
      for (const user of OUTSIDE()) {
        const res = await h.req(w.manager, "get", `/api/users/${user.id}`);
        assert.deepEqual(shape(res), refusal, `${user.id}: a manager outside the subtree is refused like any other person outside it`);
        assert.deepEqual(errorKeys(res), ["code", "message", "requestId"]);
        assert.ok(!JSON.stringify(res.body).includes(user.email) && !JSON.stringify(res.body).includes(user.name), "and the refusal shows nothing of them");
      }
      const unknown = shape(await h.req(w.manager, "get", `/api/users/${UNKNOWN_ID}`));
      for (const stranger of [o.manager, o.employee, o.admin, w.superAdmin]) assert.deepEqual(shape(await h.req(w.manager, "get", `/api/users/${stranger.id}`)), unknown, `${stranger.role}`);
      for (const admin of [w.admin, x.admin2]) assert.deepEqual(shape(await h.req(w.manager, "get", `/api/users/${admin.id}`)).slice(0, 2), [403, "FORBIDDEN"]);
      assert.deepEqual(errorKeys(await h.req(w.manager, "get", `/api/users/${w.admin.id}`)), ["code", "message", "requestId"], "an error body says nothing more");
    });

    test("LITERAL I6: another MANAGER INSIDE the caller's own subtree (a co-manager of the unit, the manager of a deeper unit) is ALSO shown as { id, name, email, role, isActive } only - list, single read, role filter and unit filter", async () => {
      // The decision says "ONLY ... about OTHER MANAGERS", without an exception for managers the caller manages: the people of the caller's subtree are shown in full - EXCEPT another
      // manager, whose orgUnitId, mustChangePassword, createdAt and updatedAt stay hidden (this was a deviation, D1, found and fixed by the security finalization).
      const failures = [];
      const check = (view, user, label) => {
        if (!view) return failures.push(`${label}: ${user.id} is missing`);
        if (JSON.stringify(keys(view)) !== JSON.stringify(LIMITED_KEYS)) failures.push(`${label}: ${user.role} ${user.id} -> keys ${keys(view).join(",")}`);
      };
      const all = await list(w.manager, "?limit=100");
      for (const user of INSIDE()) {
        check(all.data.find((u) => u.id === user.id), user, "GET /api/users");
        check((await h.req(w.manager, "get", `/api/users/${user.id}`)).body, user, `GET /api/users/${user.id}`);
      }
      for (const user of (await list(w.manager, "?role=MANAGER&limit=100")).data) if (user.id !== w.manager.id) check(user, user, "GET /api/users?role=MANAGER");
      for (const unit of [w.units.sales, x.team]) {
        for (const user of (await list(w.manager, `?orgUnitId=${unit.id}&role=MANAGER&limit=100`)).data) if (user.id !== w.manager.id) check(user, user, `GET /api/users?orgUnitId=${unit.name}&role=MANAGER`);
      }
      assert.deepEqual(failures, [], "other managers must never show more than id, name, email, role, isActive");
    });

    test("org-units: the tree and a unit are units, never users; a unit outside the subtree is the same 403 whether it has a manager or none; another Organization's unit is a 404 like an unknown id; the managers of a unit of the caller's OWN subtree carry only { id, name, email, isActive }", async () => {
      const tree = await h.req(w.manager, "get", "/api/org-units/tree");
      assert.equal(tree.status, 200);
      const nodes = [];
      const walk = (list) => list.forEach((node) => (nodes.push(node), walk(node.children)));
      walk(tree.body);
      assert.deepEqual(nodes.map((n) => n.id).sort(), sortedIds(w.units.sales, x.team), "only the subtree");
      for (const node of nodes) assert.deepEqual(keys(node), ["children", "id", "name", "parentId"], "a node carries no person");
      const unit = await h.req(w.manager, "get", `/api/org-units/${w.units.sales.id}`);
      assert.equal(unit.status, 200);
      assert.deepEqual(keys(unit.body), ["_count", "createdAt", "id", "name", "parent", "parentId", "updatedAt"]);
      assert.deepEqual(keys(unit.body._count), ["children", "users"]);
      assert.deepEqual(keys(unit.body.parent), ["id", "name"]);
      for (const route of ["", "/managers"]) {
        const withManager = shape(await h.req(w.manager, "get", `/api/org-units/${w.units.ops.id}${route}`));
        const withoutManager = shape(await h.req(w.manager, "get", `/api/org-units/${x.vacant.id}${route}`));
        assert.deepEqual(withManager, withoutManager, `a unit outside the subtree${route}: with and without a manager look the same`);
        assert.deepEqual(withManager.slice(0, 2), [403, "FORBIDDEN"]);
        assert.deepEqual(shape(await h.req(w.manager, "get", `/api/org-units/${o.units.root.id}${route}`)), shape(await h.req(w.manager, "get", `/api/org-units/${UNKNOWN_ID}${route}`)));
      }
      const managersOfSales = await h.req(w.manager, "get", `/api/org-units/${w.units.sales.id}/managers`);
      assert.equal(managersOfSales.status, 200);
      assert.deepEqual(managersOfSales.body.data.map((m) => m.id).sort(), sortedIds(w.manager, x.coManager));
      for (const manager of managersOfSales.body.data) assert.deepEqual(keys(manager), ["email", "id", "isActive", "name"]);
      const managersOfTeam = await h.req(w.manager, "get", `/api/org-units/${x.team.id}/managers`);
      assert.deepEqual(managersOfTeam.body.data.map((m) => m.id), [x.subManager.id]);
      // an EMPLOYEE has no access to the managers of any unit
      assert.equal((await h.req(w.employee, "get", `/api/org-units/${w.units.sales.id}/managers`)).status, 403);
    });

    test("assignments, transfer histories and the audit-derived histories (subscription, modules) are not a MANAGER's: 403 for every target - another manager, an employee, an unknown id, another Organization's person - with one and the same answer", async () => {
      const targets = [x.coManager, w.outsiderManager, w.employee, o.manager, o.employee, { id: UNKNOWN_ID }];
      const routes = [
        (id) => ["get", `/api/managers/${id}/assignments`],
        (id) => ["put", `/api/managers/${id}/assignment`, { orgUnitId: w.units.ops.id }],
        (id) => ["get", `/api/users/${id}/transfers`],
        (id) => ["post", `/api/users/${id}/transfer`, { orgUnitId: w.units.ops.id }],
      ];
      const before = await h.snapshot({ ignoreDenials: true });
      for (const actor of [w.manager, w.employee]) {
        const statusAndCode = new Set();
        for (const route of routes) {
          const perRoute = new Set(); // what ONE route says must not depend on WHO the target is: another manager, an employee, an unknown id, another Organization's person
          for (const target of targets) {
            const [method, url, body] = route(target.id);
            if (actor === w.employee && target.id === w.employee.id && url.endsWith("/transfers")) continue; // an employee reads their OWN history
            const res = await h.req(actor, method, url, body);
            perRoute.add(JSON.stringify(shape(res)));
            statusAndCode.add(JSON.stringify(shape(res).slice(0, 2)));
            assert.deepEqual(errorKeys(res), ["code", "message", "requestId"]);
          }
          assert.equal(perRoute.size, 1, `${actor.role} ${route(UNKNOWN_ID)[0]} ${route(":id")[1]}: the answer must not depend on the target: ${[...perRoute].join(" | ")}`);
        }
        assert.deepEqual([...statusAndCode], [JSON.stringify([403, "FORBIDDEN"])], `${actor.role}: 403 FORBIDDEN everywhere`);
      }
      for (const url of ["/api/subscription", "/api/organizations", `/api/organizations/${w.organization.id}`, `/api/organizations/${w.organization.id}/subscription`, `/api/organizations/${w.organization.id}/subscription/history`, `/api/organizations/${w.organization.id}/modules/ATTENDANCE/history`, "/api/modules", "/api/subscription-plans"]) {
        for (const actor of [w.manager, w.employee]) assert.deepEqual(shape(await h.req(actor, "get", url)).slice(0, 2), [403, "FORBIDDEN"], `${actor.role} ${url}`);
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });

    test("a MANAGER cannot change another manager, an administrator or themselves beyond the one allowed thing - the refusal says nothing about the person (the same body for a manager, an admin and an employee outside the subtree)", async () => {
      const before = await h.snapshot({ ignoreDenials: true });
      for (const target of [x.coManager, w.outsiderManager, x.aboveManager]) {
        for (const body of [{ isActive: false }, { name: "Renamed" }, { role: "EMPLOYEE" }, { orgUnitId: w.units.ops.id }]) {
          const res = await patch(w.manager, target, body);
          assert.equal(res.status, 403, `${target.id} ${JSON.stringify(body)}`);
          assert.deepEqual(errorKeys(res), ["code", "message", "requestId"]);
        }
      }
      const refused = [await patch(w.manager, x.admin2, { isActive: false }), await patch(w.manager, w.outsider, { isActive: false }), await patch(w.manager, x.coManager, { isActive: false })];
      assert.deepEqual(refused.map((r) => r.status), [403, 403, 403]);
      assert.equal(await h.snapshot({ ignoreDenials: true }), before);
    });

    test("attendance: the nested user of a row is { id, name, orgUnitId } of the caller or of an employee of the subtree - never of another manager - and ?userId=<another manager> returns nothing, with a total of 0", async () => {
      for (const user of [w.manager, w.employee, x.teamEmployee, w.outsider, x.coManager, x.subManager, w.outsiderManager, x.aboveManager]) await h.seedSession(user, { checkedInHoursAgo: 3, workedHours: 1 });
      const body = (await h.req(w.manager, "get", "/api/attendance?limit=100")).body;
      assert.deepEqual(body.data.map((row) => row.user.id).sort(), sortedIds(w.manager, w.employee, x.teamEmployee), "own sessions and the employees' of the subtree: no manager's, no outsider's");
      assert.equal(body.meta.total, 3);
      for (const row of body.data) assert.deepEqual(keys(row.user), ["id", "name", "orgUnitId"]);
      for (const other of [x.coManager, x.subManager, w.outsiderManager, x.aboveManager]) {
        for (const query of [`userId=${other.id}`, `userId=${other.id}&includeVoided=true`]) {
          const res = await h.req(w.manager, "get", `/api/attendance?${query}`);
          assert.deepEqual([res.status, res.body.data, res.body.meta.total], [200, [], 0], query);
        }
      }
    });

    test("the other roles are unchanged: an ADMIN sees every manager in full (without the Organization), an EMPLOYEE lists nobody and reads only themselves, the SUPER_ADMIN lists the ADMIN accounts only - and another Organization's manager sees nothing of this one", async () => {
      const asAdmin = await h.req(w.admin, "get", "/api/users?role=MANAGER&limit=100");
      assert.equal(asAdmin.status, 200);
      assert.deepEqual(asAdmin.body.data.map((u) => u.id).sort(), sortedIds(w.manager, w.outsiderManager, x.coManager, x.subManager, x.aboveManager, x.emptyManager, x.inactiveManager));
      for (const user of asAdmin.body.data) assert.deepEqual(keys(user), FULL_KEYS, "an ADMIN sees an account in full");
      assert.equal((await h.req(w.employee, "get", "/api/users")).status, 403);
      const self = await h.req(w.employee, "get", `/api/users/${w.employee.id}`);
      assert.deepEqual(keys(self.body), FULL_KEYS);
      assert.equal((await h.req(w.employee, "get", `/api/users/${w.manager.id}`)).status, 403);
      const asSuper = await h.req(w.superAdmin, "get", "/api/users?limit=100");
      assert.ok(asSuper.body.data.every((u) => u.role === "ADMIN"), "the platform identity lists the ADMIN accounts only");

      const foreign = await h.req(o.manager, "get", "/api/users?limit=100");
      assert.equal(foreign.status, 200);
      const homeIds = new Set([w.admin, w.manager, w.employee, w.peer, w.outsider, w.outsiderManager, x.coManager, x.subManager, x.aboveManager, x.emptyManager, x.inactiveManager, x.admin2, x.teamEmployee].map((u) => u.id));
      assert.ok(foreign.body.data.every((u) => !homeIds.has(u.id)), "not one person of the other Organization");
      assert.deepEqual(foreign.body.data.map((u) => u.id).sort(), sortedIds(o.manager, o.employee), "its own subtree: itself and its employee");
      assert.deepEqual(shape(await h.req(o.manager, "get", `/api/users/${w.manager.id}`)), shape(await h.req(o.manager, "get", `/api/users/${UNKNOWN_ID}`)));
    });

    test("the SERVICES, called directly, return the same views: another manager of the subtree is { id, name, email, role, isActive }, a manager outside it is absent from the list and refused by id (403); a FORGED manager (another Organization's id or claim) never mixes Organizations", async () => {
      const real = await actorOf(w.manager);
      const listed = await users.listUsers(real, { page: 1, limit: 100 });
      const byId = new Map(listed.data.map((u) => [u.id, u]));
      for (const user of INSIDE()) assertLimited(byId.get(user.id), user, "service list");
      for (const user of INSIDE()) assertLimited(await users.getUser(real, user.id), user, "service getUser");
      assert.deepEqual(listed.data.map((u) => u.id).sort(), sortedIds(w.manager, w.employee, w.peer, x.teamEmployee, ...INSIDE()));
      assert.equal(listed.meta.total, 6, "the total is the scope, not the Organization");
      for (const user of OUTSIDE()) {
        assert.ok(!byId.has(user.id), `${user.id} is not listed`);
        assert.deepEqual(await outcome(users.getUser(real, user.id)), { status: 403, code: "FORBIDDEN" }, `${user.id}: refused by the service itself, not only by the route`);
      }

      // a manager of this Organization whose claimed Organization is ANOTHER one (the unit and the id are this Organization's): the query is confined to the claim
      const claimsOther = { ...real, organizationId: o.organization.id };
      const foreign = await users.listUsers(claimsOther, { page: 1, limit: 100 });
      const homeIds = new Set([w.admin, w.manager, w.employee, w.peer, w.outsider, w.outsiderManager, x.coManager, x.subManager, x.aboveManager, x.emptyManager, x.inactiveManager, x.admin2, x.teamEmployee].map((u) => u.id));
      assert.ok(foreign.data.every((u) => !homeIds.has(u.id)), "the claim of another Organization returns that Organization's people, never this one's");
      for (const user of foreign.data) if (user.id !== real.id) assert.ok(keys(user).length <= FULL_KEYS.length);
      const foreignOne = await outcome(users.getUser(claimsOther, x.coManager.id));
      assert.equal(foreignOne?.status, 404, "this Organization's manager does not exist for a caller who claims the other one");
      // another Organization's manager claiming this one: this Organization's managers are not theirs to read by claim alone
      const otherClaimsHome = { ...(await actorOf(o.manager)), organizationId: w.organization.id };
      const mixed = await users.listUsers(otherClaimsHome, { page: 1, limit: 100 });
      assert.deepEqual(mixed.data, [], "the foreign unit is nobody's subtree here, and the claimed Organization's managers are not theirs by claim: nobody");
      assert.equal(mixed.meta.total, 0);
    });
  });
});
