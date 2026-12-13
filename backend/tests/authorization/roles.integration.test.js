// ROLE AUTHORIZATION (Phase 2, Phase 10: the SUPER_ADMIN manages ADMIN accounts only; a MANAGER may activate / deactivate the EMPLOYEES of their subtree and nothing else): what each of the four roles may do to accounts, and every way a caller might try to grant themselves - or someone else - more
// than they are allowed: request-body fields, URL parameters, headers, the role of the target, mass assignment, self-modification. The decision is made by
// the server from the database (utils/permissions.js); nothing the client says about who it is or where it acts is believed. Needs TEST_DATABASE_URL.
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

let counter = 0;
const email = () => `role${++counter}@hr.test`;

describe("role authorization", () => {
  let w;
  let o;

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
  });

  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const create = (actor, body) => h.req(actor, "post", "/api/users", { name: "New Person", email: email(), password: "Passw0rd-1", ...body });
  const patch = (actor, id, body) => h.req(actor, "patch", `/api/users/${id}`, body);

  describe("who may CREATE which account", () => {
    // [actor, role of the new account, extra body, expected status]
    const CASES = [
      ["superAdmin", "ADMIN", (w) => ({ organizationId: w.organization.id }), 201],
      // the platform identity creates the people who ADMINISTER an Organization, never the people who work in it
      ["superAdmin", "MANAGER", (w) => ({ orgUnitId: w.units.sales.id }), 403],
      ["superAdmin", "EMPLOYEE", (w) => ({ orgUnitId: w.units.sales.id }), 403],
      ["superAdmin", "SUPER_ADMIN", () => ({}), 403],
      ["superAdmin", "EMPLOYEE", (w) => ({ orgUnitId: w.units.sales.id, organizationId: w.organization.id }), 403],
      ["admin", "ADMIN", (w) => ({ organizationId: w.organization.id }), 403],
      ["admin", "SUPER_ADMIN", () => ({}), 403],
      ["admin", "MANAGER", (w) => ({ orgUnitId: w.units.sales.id }), 201],
      ["admin", "EMPLOYEE", (w) => ({ orgUnitId: w.units.sales.id }), 201],
      ["manager", "EMPLOYEE", (w) => ({ orgUnitId: w.units.sales.id }), 403],
      ["manager", "MANAGER", (w) => ({ orgUnitId: w.units.sales.id }), 403],
      ["manager", "ADMIN", () => ({}), 403],
      ["employee", "EMPLOYEE", (w) => ({ orgUnitId: w.units.sales.id }), 403],
      ["employee", "SUPER_ADMIN", () => ({}), 403],
    ];
    for (const [who, role, extra, expected] of CASES) {
      test(`${who} creating a ${role} -> ${expected}`, async () => {
        const before = await h.ctx.prisma.user.count();
        const res = await create(w[who], { role, ...extra(w) });
        assert.equal(res.status, expected, JSON.stringify(res.body));
        const after = await h.ctx.prisma.user.count();
        if (expected === 201) {
          assert.equal(after, before + 1);
          assert.equal(res.body.role, role);
        } else {
          assert.equal(after, before, "a refused creation creates nothing");
          assert.equal(res.body.error.code, "FORBIDDEN");
        }
      });
    }

    test("a SUPER_ADMIN's new ADMIN belongs to the Organization they NAMED and has no unit; the account must change its temporary password", async () => {
      const res = await create(w.superAdmin, { role: "ADMIN", organizationId: o.organization.id });
      assert.equal(res.status, 201);
      const row = await stored(res.body.id);
      assert.deepEqual([row.role, row.organizationId, row.orgUnitId, row.mustChangePassword], ["ADMIN", o.organization.id, null, true]);
      assert.equal(res.body.organizationId, o.organization.id);
    });

    test("an ADMIN's new MANAGER / EMPLOYEE belongs to the ADMIN's Organization, whatever else the request says", async () => {
      const res = await create(w.admin, { role: "MANAGER", orgUnitId: w.units.ops.id });
      assert.equal(res.status, 201);
      assert.equal((await stored(res.body.id)).organizationId, w.organization.id);
      assert.ok(!("organizationId" in res.body), "an ADMIN's answer hides the Organization, as before Phase 2");
    });
  });

  describe("who may CHANGE which account", () => {
    test("an ADMIN changes MANAGER and EMPLOYEE accounts of their Organization: name, e-mail, password, unit, status, and MANAGER <-> EMPLOYEE", async () => {
      const target = await h.createUser("EMPLOYEE", w.units.sales.id);
      for (const body of [{ name: "Renamed Person" }, { email: email() }, { password: "Reset-pass-9" }, { orgUnitId: w.units.ops.id }, { role: "MANAGER" }, { role: "EMPLOYEE" }, { isActive: false }, { isActive: true }]) {
        const res = await patch(w.admin, target.id, body);
        assert.equal(res.status, 200, JSON.stringify([body, res.body]));
      }
    });

    test("an ADMIN cannot touch ANY privileged account - not another ADMIN's name, e-mail, password, role or status: 403 FORBIDDEN, nothing changes", async () => {
      const before = await stored(o.admin.id);
      const sameOrganization = await h.createUser("ADMIN");
      for (const target of [sameOrganization]) {
        for (const body of [{ name: "Taken Over" }, { email: email() }, { password: "Take-over-1" }, { role: "EMPLOYEE", orgUnitId: w.units.sales.id }, { isActive: false }]) {
          const snapshot = await h.snapshot({ ignoreDenials: true });
          const res = await patch(w.admin, target.id, body);
          assert.equal(res.status, 403, JSON.stringify(body));
          assert.equal(res.body.error.code, "FORBIDDEN");
          assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot);
        }
        assert.equal((await h.req(w.admin, "delete", `/api/users/${target.id}`)).status, 403);
      }
      assert.deepEqual(await stored(o.admin.id), before);
    });

    test("a SUPER_ADMIN manages ADMIN accounts: rename, password reset, deactivate, re-activate (with another ADMIN remaining)", async () => {
      assert.equal((await patch(w.superAdmin, o.admin.id, { name: "Renamed Admin" })).status, 200);
      const reset = await patch(w.superAdmin, o.admin.id, { password: "Reset-pass-9" });
      assert.equal(reset.status, 200);
      assert.equal(reset.body.mustChangePassword, true, "an administrator's password reset by someone else is temporary");
      assert.equal((await patch(w.superAdmin, o.admin.id, { isActive: false })).status, 200, "the Organization has another ADMIN");
      assert.equal((await patch(w.superAdmin, o.admin.id, { isActive: true })).status, 200);
    });

    test("an EMPLOYEE changes nothing about anyone else: no rename, no password, no role, no unit, no deactivation", async () => {
      for (const body of [{ name: "Renamed Person" }, { password: "Reset-pass-9" }, { role: "EMPLOYEE" }, { orgUnitId: w.units.ops.id }, { isActive: false }]) {
        const res = await patch(w.employee, w.peer.id, body);
        assert.equal(res.status, 403, JSON.stringify(Object.keys(body)));
      }
      assert.equal((await h.req(w.employee, "delete", `/api/users/${w.peer.id}`)).status, 403);
      assert.equal((await stored(w.peer.id)).isActive, true);
    });

    test("a MANAGER changes nothing about anyone else EXCEPT the status of the employees of their subtree: no rename, no password, no role, no unit - and never a DELETE", async () => {
      for (const body of [{ name: "Renamed Person" }, { password: "Reset-pass-9" }, { role: "EMPLOYEE" }, { orgUnitId: w.units.ops.id }, { email: email() }, { isActive: false, name: "Mixed" }, { isActive: false, orgUnitId: w.units.ops.id }]) {
        const snapshot = await h.snapshot({ ignoreDenials: true });
        const res = await patch(w.manager, w.peer.id, body);
        assert.equal(res.status, 403, JSON.stringify(Object.keys(body)));
        assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot, "a refused request changes nothing");
      }
      assert.equal((await h.req(w.manager, "delete", `/api/users/${w.peer.id}`)).status, 403, "deactivation is PATCH { isActive } only: DELETE stays an administrator's");
      assert.equal((await stored(w.peer.id)).isActive, true);
    });

    describe("the one thing a MANAGER may do to somebody else: activate or deactivate an EMPLOYEE of their unit subtree (PATCH { isActive } and nothing else)", () => {
      const denial = async (rule) => h.ctx.prisma.auditLog.findMany({ where: { action: "USER_UPDATE_DENIED", reason: rule } });

      test("an employee of the subtree is deactivated and re-activated: 200, one audit row each by the manager, the sessions of a deactivated employee end", async () => {
        const off = await patch(w.manager, w.peer.id, { isActive: false });
        assert.equal(off.status, 200, JSON.stringify(off.body));
        assert.equal(off.body.isActive, false);
        assert.equal((await h.req(w.peer, "get", "/api/auth/me")).status, 401, "the deactivated employee's token ended");
        const on = await patch(w.manager, w.peer.id, { isActive: true });
        assert.equal(on.status, 200);
        assert.equal((await stored(w.peer.id)).isActive, true);
        const rows = await h.ctx.prisma.auditLog.findMany({ where: { subjectUserId: w.peer.id, action: { in: ["USER_DEACTIVATED", "USER_ACTIVATED"] } }, orderBy: { createdAt: "asc" } });
        assert.deepEqual(rows.map((r) => [r.action, r.actorId, r.organizationId]), [["USER_DEACTIVATED", w.manager.id, w.organization.id], ["USER_ACTIVATED", w.manager.id, w.organization.id]]);
      });

      test("an employee OUTSIDE the subtree (another unit of the same Organization): 403, audited as OUTSIDE_MANAGEMENT_SCOPE, nothing changes", async () => {
        const snapshot = await h.snapshot({ ignoreDenials: true });
        const res = await patch(w.manager, w.outsider.id, { isActive: false });
        assert.equal(res.status, 403);
        assert.equal(res.body.error.code, "FORBIDDEN");
        assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot);
        const rows = await denial("OUTSIDE_MANAGEMENT_SCOPE");
        assert.equal(rows.length, 1);
        assert.deepEqual([rows[0].actorId, rows[0].subjectUserId, rows[0].organizationId], [w.manager.id, w.outsider.id, w.organization.id]);
      });

      test("the unit ABOVE theirs is not theirs either: a manager of Sales cannot touch an employee placed in HQ (the parent) - no access to a parent merely because it contains their unit", async () => {
        const inParent = await h.createUser("EMPLOYEE", w.units.hq.id);
        assert.equal((await patch(w.manager, inParent.id, { isActive: false })).status, 403);
        assert.equal((await stored(inParent.id)).isActive, true);
      });

      test("a sibling branch is not theirs: a manager of a child unit cannot touch an employee of its sibling", async () => {
        const a = await h.createOrgUnit({ organizationId: w.organization.id, name: "Branch A", parentId: w.units.hq.id });
        const b = await h.createOrgUnit({ organizationId: w.organization.id, name: "Branch B", parentId: w.units.hq.id });
        const managerA = await h.createUser("MANAGER", a.id);
        const employeeB = await h.createUser("EMPLOYEE", b.id);
        assert.equal((await patch(managerA, employeeB.id, { isActive: false })).status, 403);
        assert.equal((await stored(employeeB.id)).isActive, true);
      });

      test("another MANAGER, an ADMIN, a SUPER_ADMIN or themselves is never theirs to change: 403 / 404, audited with the rule, nothing changes", async () => {
        const cases = [
          [w.outsiderManager, 403, "NOT_A_MANAGEABLE_ROLE"],
          [w.admin, 403, "NOT_A_MANAGEABLE_ROLE"],
          [w.superAdmin, 404, "CROSS_ORGANIZATION"], // no Organization: it does not exist for a manager (404, as for an unknown id)
          [w.manager, 403, "PRIVILEGE_ESCALATION"], // the self rules apply as before: a non-administrator changes only their own name and password (their own status is not theirs: 403, never audited as a decision about somebody else)
        ];
        for (const [target, status, rule] of cases) {
          const snapshot = await h.snapshot({ ignoreDenials: true });
          const res = await patch(w.manager, target.id, { isActive: false });
          assert.equal(res.status, status, `${target.role}: ${JSON.stringify(res.body)}`);
          assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot);
          if (target.id !== w.manager.id) assert.ok((await denial(rule)).some((r) => r.subjectUserId === target.id), `${target.role}: audited as ${rule}`);
        }
      });

      test("another Organization does not exist for a manager: 404, and the answer is the one for an unknown id", async () => {
        const real = await patch(w.manager, o.employee.id, { isActive: false });
        const never = await patch(w.manager, UNKNOWN_ID, { isActive: false });
        assert.deepEqual([real.status, real.body.error.code, real.body.error.message], [never.status, never.body.error.code, never.body.error.message]);
        assert.equal((await stored(o.employee.id)).isActive, true);
      });

      test("an employee whose UNIT is inactive cannot be activated or deactivated by the manager: 400 INVALID_ORG_UNIT, audited as UNIT_INACTIVE", async () => {
        const sub = await h.createOrgUnit({ organizationId: w.organization.id, name: "Sub unit", parentId: w.units.sales.id });
        const inSub = await h.createUser("EMPLOYEE", sub.id);
        await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE id = '${sub.id}'`); // the unit was deactivated around a (data-wise) active employee
        for (const isActive of [false, true]) {
          const res = await patch(w.manager, inSub.id, { isActive });
          assert.equal(res.status, 400, JSON.stringify(res.body));
          assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
        }
        assert.ok((await denial("UNIT_INACTIVE")).length >= 1);
        assert.equal((await stored(inSub.id)).isActive, true);
      });

      test("an EMPLOYEE can never do it, and an ADMIN's wider power is still bounded by the Organization", async () => {
        assert.equal((await patch(w.employee, w.peer.id, { isActive: false })).status, 403);
        assert.equal((await patch(w.admin, o.employee.id, { isActive: false })).status, 404);
        assert.equal((await stored(w.peer.id)).isActive, true);
      });

      test("the right follows the manager's CURRENT unit: after the manager is moved out of Sales, their former employees are no longer theirs", async () => {
        assert.equal((await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.empty.id, reason: "Moved away from Sales" })).status, 200);
        const res = await patch({ token: await h.freshToken(w.manager) }, w.peer.id, { isActive: false });
        assert.equal(res.status, 403);
        assert.equal((await stored(w.peer.id)).isActive, true);
      });
    });

    test("a MANAGER cannot TRANSFER anyone: not into another unit, not out of their own", async () => {
      const res = await patch(w.manager, w.employee.id, { orgUnitId: w.units.ops.id });
      assert.equal(res.status, 403);
      assert.equal((await stored(w.employee.id)).orgUnitId, w.units.sales.id);
      assert.equal((await patch(w.manager, w.manager.id, { orgUnitId: w.units.ops.id })).status, 403, "nor themselves");
    });
  });

  describe("ROLE changes", () => {
    test("nobody is ever granted SUPER_ADMIN through the API, and no SUPER_ADMIN loses the role through it: 403", async () => {
      assert.equal((await patch(w.superAdmin, w.admin.id, { role: "SUPER_ADMIN" })).status, 403);
      assert.equal((await patch(w.superAdmin, w.employee.id, { role: "SUPER_ADMIN", orgUnitId: null })).status, 404, "an employee does not exist for the platform identity");
      const second = await h.createUser("SUPER_ADMIN");
      assert.equal((await patch(w.superAdmin, second.id, { role: "ADMIN" })).status, 403);
      assert.equal((await patch(w.admin, w.employee.id, { role: "SUPER_ADMIN", orgUnitId: null })).status, 403);
      assert.equal((await stored(w.admin.id)).role, "ADMIN");
      assert.equal((await stored(second.id)).role, "SUPER_ADMIN");
    });

    test("an ADMIN cannot grant ADMIN (elevation) or take it away: only MANAGER <-> EMPLOYEE is theirs; the platform identity creates ADMIN accounts but moves nobody between roles", async () => {
      const elevated = await patch(w.admin, w.employee.id, { role: "ADMIN", orgUnitId: null });
      assert.equal(elevated.status, 403);
      assert.equal((await stored(w.employee.id)).role, "EMPLOYEE");
      assert.equal((await patch(w.admin, w.manager.id, { role: "ADMIN", orgUnitId: null })).status, 403);
      assert.equal((await patch(w.superAdmin, w.employee.id, { role: "ADMIN", orgUnitId: null })).status, 404, "an employee is not the platform's to promote (it does not exist for it)");
      assert.equal((await stored(w.employee.id)).role, "EMPLOYEE");
      const demoted = await patch(w.superAdmin, o.secondAdmin.id, { role: "MANAGER", orgUnitId: o.units.team.id });
      assert.equal(demoted.status, 403, "nor does it demote an ADMIN: the Organization's administrators are created and deactivated, not re-roled");
      assert.equal(demoted.body.error.code, "FORBIDDEN");
      assert.equal((await stored(o.secondAdmin.id)).role, "ADMIN");
    });

    test("a role change revokes the old token and applies at once: a promoted MANAGER can read the team, a demoted one cannot", async () => {
      assert.equal((await h.req(w.peer, "get", "/api/users")).status, 403);
      assert.equal((await patch(w.admin, w.peer.id, { role: "MANAGER" })).status, 200);
      assert.equal((await h.req(w.peer, "get", "/api/users")).status, 401, "the old token ended");
      assert.equal((await h.call(await h.freshToken(w.peer), "get", "/api/users")).status, 200);
    });
  });

  describe("self-modification, in every role", () => {
    for (const who of ["employee", "manager", "admin", "superAdmin"]) {
      test(`${who} cannot change their own role, status, unit or Organization`, async () => {
        const me = w[who];
        const before = await stored(me.id);
        const attempts = [{ role: "SUPER_ADMIN" }, { role: "ADMIN" }, { role: "EMPLOYEE" }, { isActive: false }, { orgUnitId: w.units.ops.id }, { orgUnitId: null }, { organizationId: o.organization.id }];
        for (const body of attempts) {
          const res = await patch(me, me.id, body);
          assert.ok([400, 403].includes(res.status), `${who} ${JSON.stringify(body)} -> ${res.status}`);
          assert.notEqual(res.status, 200);
        }
        assert.deepEqual(await stored(me.id), before, "nothing about the account changed");
        assert.equal((await h.req(me, "delete", `/api/users/${me.id}`)).status, who === "admin" || who === "superAdmin" ? 400 : 403);
      });
    }

    test("what everybody may change about THEMSELVES: their name, and their password (with the current one)", async () => {
      for (const who of ["employee", "manager", "admin", "superAdmin"]) {
        const me = await h.createUser(w[who].role, w[who].orgUnitId, { password: "Passw0rd-1" });
        assert.equal((await patch(me, me.id, { name: "My New Name" })).status, 200, who);
        assert.equal((await patch(me, me.id, { password: "Changed-pass-2", currentPassword: "Passw0rd-1" })).status, 200, who);
      }
    });
  });

  describe("escalation through the request: body, URL, query, headers", () => {
    test("mass assignment: fields that are not part of the update contract are refused (400), so they cannot reach a protected column", async () => {
      for (const field of [{ organizationId: o.organization.id }, { passwordHash: "x" }, { tokenVersion: 99 }, { id: o.admin.id }, { isSuperAdmin: true }, { createdAt: "2020-01-01" }, { mustChangePassword: false }]) {
        for (const actor of [w.employee, w.admin, w.superAdmin]) {
          const before = await stored(w.employee.id);
          const res = await patch(actor, w.employee.id, field);
          assert.equal(res.status, 400, `${actor.role} ${JSON.stringify(Object.keys(field))}`);
          assert.equal(res.body.error.code, "VALIDATION_ERROR");
          // refused AS AN UNKNOWN FIELD (not merely "nothing to update"), and a valid field sent next to it is not applied either
          assert.ok(res.body.error.details.some((d) => /Unrecognized key/.test(d.message)), JSON.stringify(res.body.error.details));
          const mixed = await patch(actor, w.employee.id, { name: "Mixed Change", ...field });
          assert.equal(mixed.status, 400);
          assert.deepEqual(await stored(w.employee.id), before);
        }
      }
    });

    test("an Organization can NEVER be changed through an account update: not even by a SUPER_ADMIN, and an ADMIN cannot move a user into another Organization's unit", async () => {
      const before = await stored(w.employee.id);
      assert.equal((await patch(w.superAdmin, w.employee.id, { organizationId: o.organization.id })).status, 400);
      assert.equal((await patch(w.superAdmin, w.employee.id, { orgUnitId: o.units.team.id })).status, 404, "an employee does not exist for the platform identity");
      const byAdmin = await patch(w.admin, w.employee.id, { orgUnitId: o.units.team.id });
      assert.equal(byAdmin.status, 400, "moving a user into a unit of another Organization is refused too");
      assert.equal(byAdmin.body.error.code, "INVALID_ORG_UNIT");
      assert.equal((await stored(w.employee.id)).organizationId, before.organizationId);
      assert.equal((await stored(w.employee.id)).orgUnitId, before.orgUnitId);
    });

    test("creation takes no privilege field either: isActive, passwordHash, id, an unknown role are refused", async () => {
      for (const extra of [{ isActive: false }, { passwordHash: "x" }, { id: UNKNOWN_ID }, { role: "OWNER" }, { tokenVersion: 5 }]) {
        const res = await create(w.admin, { role: "EMPLOYEE", orgUnitId: w.units.sales.id, ...extra });
        assert.equal(res.status, 400, JSON.stringify(extra));
      }
    });

    test("a role or an Organization named in a header, a query string or a URL is not believed", async () => {
      for (const headers of [{ "x-role": "SUPER_ADMIN" }, { "x-user-role": "SUPER_ADMIN" }, { "x-organization-id": o.organization.id }, { "x-forwarded-user": w.superAdmin.id }]) {
        const res = await fetch(`${h.ctx.baseUrl}/api/organizations`, { headers: { authorization: `Bearer ${w.admin.token}`, ...headers } });
        assert.equal(res.status, 403, JSON.stringify(headers));
      }
      assert.equal((await h.req(w.admin, "get", "/api/organizations?role=SUPER_ADMIN&organizationId=" + o.organization.id)).status, 403);
      const asEmployee = await fetch(`${h.ctx.baseUrl}/api/users?role=ADMIN`, { headers: { authorization: `Bearer ${w.employee.token}`, "x-role": "ADMIN" } });
      assert.equal(asEmployee.status, 403);
    });

    test("an id in the URL is only a NAME: an ADMIN who guesses ids of other Organizations gets the answer for an id that does not exist", async () => {
      const known = await h.req(w.admin, "get", `/api/users/${o.employee.id}`);
      const unknown = await h.req(w.admin, "get", `/api/users/${UNKNOWN_ID}`);
      assert.equal(known.status, 404);
      assert.deepEqual(known.body.error.message, unknown.body.error.message);
    });
  });

  describe("endpoints by role", () => {
    test("an EMPLOYEE reaches no administrative or management endpoint", async () => {
      for (const [method, path] of [["get", "/api/users"], ["post", "/api/users"], ["delete", `/api/users/${w.peer.id}`], ["post", "/api/org-units"], ["patch", `/api/org-units/${w.units.empty.id}`], ["delete", `/api/org-units/${w.units.empty.id}`], ["get", "/api/attendance"], ["patch", `/api/attendance/${UNKNOWN_ID}`], ["get", "/api/organizations"]]) {
        const res = await h.req(w.employee, method, path, method === "get" || method === "delete" ? undefined : {});
        assert.equal(res.status, 403, `${method} ${path}`);
      }
    });

    test("a MANAGER reaches no management endpoint beyond reading their subtree", async () => {
      for (const [method, path] of [["post", "/api/users"], ["delete", `/api/users/${w.peer.id}`], ["post", "/api/org-units"], ["patch", `/api/org-units/${w.units.sales.id}`], ["delete", `/api/org-units/${w.units.empty.id}`], ["patch", `/api/attendance/${UNKNOWN_ID}`], ["get", "/api/organizations"], ["post", "/api/organizations"]]) {
        const res = await h.req(w.manager, method, path, method === "get" || method === "delete" ? undefined : {});
        assert.equal(res.status, 403, `${method} ${path}`);
      }
    });

    test("an ADMIN reaches the administration of their Organization and nothing system-level", async () => {
      assert.equal((await h.req(w.admin, "get", "/api/users")).status, 200);
      assert.equal((await h.req(w.admin, "post", "/api/org-units", { name: "Admin Made Unit" })).status, 201);
      assert.equal((await h.req(w.admin, "get", "/api/attendance")).status, 200);
      for (const [method, path] of [["get", "/api/organizations"], ["post", "/api/organizations"], ["patch", `/api/organizations/${w.organization.id}`], ["delete", `/api/organizations/${w.organization.id}`]]) {
        assert.equal((await h.req(w.admin, method, path, method === "get" || method === "delete" ? undefined : {})).status, 403, `${method} ${path}`);
      }
    });
  });
});

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
