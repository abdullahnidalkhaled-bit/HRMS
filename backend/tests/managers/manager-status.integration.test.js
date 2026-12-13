// THE ONE THING A MANAGER MAY DO TO SOMEBODY ELSE (Phase 10): activate or deactivate an EMPLOYEE of their unit subtree, with PATCH /api/users/:id and { isActive } as the ONLY field - and
// nothing else, about anybody. tests/authorization/roles.integration.test.js has the basic matrix; this file is the exhaustive one: every employee a manager may reach (own unit, a deep
// descendant), every account they may not (a sibling branch, the unit above, another branch, another manager, an ADMIN, a SUPER_ADMIN, another Organization, themselves), every field
// that may not travel with it, the state of the manager and of the unit, and everything else a manager is still refused (users, units, assignments, transfers, histories).
// Each refusal is exact (status, code), leaves the database untouched and - when it is a decision of the policy - is written to the audit trail with the rule that said no.
// The races of the same operation are in manager-status-races.integration.test.js. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld, seedOtherOrganization } = require("../support/world");

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

describe("a manager's status changes: the employees of their subtree, and nothing else", () => {
  let w; // HQ > Sales (manager, employee, peer) ; Ops (outsider, outsiderManager) ; Empty
  let o; // another Organization
  let team; // Sales > Team
  let squad; // Sales > Team > Squad (a DEEP descendant)

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
    o = await seedOtherOrganization();
    team = await h.createOrgUnit({ organizationId: w.organization.id, name: "Team", parentId: w.units.sales.id });
    squad = await h.createOrgUnit({ organizationId: w.organization.id, name: "Squad", parentId: team.id });
  });

  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const patch = (actor, id, body) => h.req(actor, "patch", `/api/users/${id}`, body);
  const audit = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const denials = (rule, subjectUserId) => audit({ action: "USER_UPDATE_DENIED", reason: rule, ...(subjectUserId ? { subjectUserId } : {}) });
  const answer = (res) => [res.status, res.body?.error?.code, res.body?.error?.message];
  const SECRET = /passwordHash|password_hash|not-a-real-hash|"token"|tokenVersion/i;

  describe("ALLOWED: an employee in the manager's own unit or in a deeper unit of their subtree", () => {
    test("the employee is deactivated and re-activated: 200, the sessions of a deactivated employee end, ONE audit row each - by the manager, in the Organization, with before / after and no secret", async () => {
      const e = await h.createUser("EMPLOYEE", w.units.sales.id);
      const tokenVersion = (await stored(e.id)).tokenVersion;

      const off = await patch(w.manager, e.id, { isActive: false });
      assert.equal(off.status, 200, JSON.stringify(off.body));
      assert.equal(off.body.id, e.id);
      assert.equal(off.body.isActive, false);
      assert.ok(!("organizationId" in off.body), "a manager's answer hides the Organization");
      assert.ok(!SECRET.test(JSON.stringify(off.body)), "no secret in the answer");
      assert.equal((await stored(e.id)).tokenVersion, tokenVersion + 1, "every older token of the deactivated employee is revoked");
      assert.equal((await h.req(e, "get", "/api/auth/me")).status, 401, "the deactivated employee's token ended");

      const on = await patch(w.manager, e.id, { isActive: true });
      assert.equal(on.status, 200, JSON.stringify(on.body));
      assert.equal(on.body.isActive, true);
      assert.equal((await stored(e.id)).tokenVersion, tokenVersion + 1, "re-activating revokes nothing more");
      assert.equal((await h.req(e, "get", "/api/auth/me")).status, 401, "the old token stays dead after the re-activation");
      assert.equal((await h.call(await h.freshToken(e), "get", "/api/auth/me")).status, 200, "a new login works again");

      const rows = await audit({ subjectUserId: e.id, action: { in: ["USER_DEACTIVATED", "USER_ACTIVATED"] } });
      assert.deepEqual(rows.map((r) => [r.action, r.actorId, r.organizationId, r.entity, r.entityId]), [
        ["USER_DEACTIVATED", w.manager.id, w.organization.id, "User", e.id],
        ["USER_ACTIVATED", w.manager.id, w.organization.id, "User", e.id],
      ]);
      assert.equal(rows[0].before.isActive, true);
      assert.equal(rows[0].after.isActive, false);
      assert.equal(rows[0].after.sessionsRevoked, true);
      assert.equal(rows[1].before.isActive, false);
      assert.equal(rows[1].after.isActive, true);
      for (const row of rows) assert.ok(!SECRET.test(JSON.stringify([row.before, row.after, row.reason])), `${row.action}: no secret in the trail`);
    });

    test("an employee of a DEEP descendant unit (Sales > Team > Squad) is the manager's too: every level of the subtree, both directions", async () => {
      for (const unit of [w.units.sales, team, squad]) {
        const e = await h.createUser("EMPLOYEE", unit.id);
        const off = await patch(w.manager, e.id, { isActive: false });
        assert.equal(off.status, 200, `${unit.name}: ${JSON.stringify(off.body)}`);
        assert.equal((await stored(e.id)).isActive, false, unit.name);
        const on = await patch(w.manager, e.id, { isActive: true });
        assert.equal(on.status, 200, `${unit.name}: ${JSON.stringify(on.body)}`);
        assert.equal((await stored(e.id)).isActive, true, unit.name);
        assert.equal((await audit({ subjectUserId: e.id, actorId: w.manager.id, action: { in: ["USER_DEACTIVATED", "USER_ACTIVATED"] } })).length, 2, unit.name);
      }
    });

    test("it is IDEMPOTENT: repeating a status the employee already has is a 200 that writes nothing - no audit row, no token bump, no history row", async () => {
      const e = await h.createUser("EMPLOYEE", team.id);
      const history = await h.ctx.prisma.employeeUnitHistory.count({ where: { userId: e.id } });
      assert.equal((await patch(w.manager, e.id, { isActive: true })).status, 200, "already active");
      const first = await stored(e.id);
      assert.equal((await audit({ subjectUserId: e.id, action: { in: ["USER_DEACTIVATED", "USER_ACTIVATED"] } })).length, 0, "activating an active employee changes nothing");
      assert.equal(first.tokenVersion, 0);

      assert.equal((await patch(w.manager, e.id, { isActive: false })).status, 200);
      const afterFirst = await stored(e.id);
      assert.equal((await patch(w.manager, e.id, { isActive: false })).status, 200, "already inactive");
      const afterSecond = await stored(e.id);
      assert.equal(afterSecond.tokenVersion, afterFirst.tokenVersion, "no second revocation");
      assert.deepEqual(afterSecond.updatedAt, afterFirst.updatedAt, "the row was not written again");
      assert.equal((await audit({ subjectUserId: e.id, action: "USER_DEACTIVATED" })).length, 1, "one real change, one audit row");
      assert.equal(await h.ctx.prisma.employeeUnitHistory.count({ where: { userId: e.id } }), history, "a status change is not a transfer");
    });

    test("a status change touches NOTHING else of the account: name, e-mail, role, unit, password hash, Organization stay as they were", async () => {
      const e = await h.createUser("EMPLOYEE", squad.id);
      const before = await stored(e.id);
      assert.equal((await patch(w.manager, e.id, { isActive: false })).status, 200);
      const after = await stored(e.id);
      for (const field of ["name", "email", "role", "orgUnitId", "organizationId", "passwordHash", "mustChangePassword", "createdAt"]) {
        assert.deepEqual(after[field], before[field], field);
      }
      assert.equal(await h.ctx.prisma.managerAssignmentHistory.count({ where: { managerId: e.id } }), 0);
    });
  });

  describe("REFUSED, with the rule: nobody else, nothing else", () => {
    // [label, how to get the target, body, status, code, rule that is audited]
    const reachable = (label, make, body, status, code, rule) => ({ label, make, body, status, code, rule });
    const CASES = [
      reachable("an employee of a SIBLING unit (HQ > Sales / HQ > Sibling)", async () => h.createUser("EMPLOYEE", (await h.createOrgUnit({ organizationId: w.organization.id, name: "Sibling", parentId: w.units.hq.id })).id), { isActive: false }, 403, "FORBIDDEN", "OUTSIDE_MANAGEMENT_SCOPE"),
      reachable("an employee of the PARENT unit (no access to a parent merely because it contains the manager's unit)", async () => h.createUser("EMPLOYEE", w.units.hq.id), { isActive: false }, 403, "FORBIDDEN", "OUTSIDE_MANAGEMENT_SCOPE"),
      reachable("an employee of ANOTHER BRANCH (Ops)", async () => w.outsider, { isActive: false }, 403, "FORBIDDEN", "OUTSIDE_MANAGEMENT_SCOPE"),
      reachable("an employee deep in another branch (Ops > Child)", async () => h.createUser("EMPLOYEE", (await h.createOrgUnit({ organizationId: w.organization.id, name: "Ops child", parentId: w.units.ops.id })).id), { isActive: false }, 403, "FORBIDDEN", "OUTSIDE_MANAGEMENT_SCOPE"),
      reachable("the same, to ACTIVATE (an inactive employee of another branch)", async () => h.createUser("EMPLOYEE", w.units.ops.id, { isActive: false }), { isActive: true }, 403, "FORBIDDEN", "OUTSIDE_MANAGEMENT_SCOPE"),
      reachable("another MANAGER of the same unit", async () => h.createUser("MANAGER", w.units.sales.id), { isActive: false }, 403, "FORBIDDEN", "NOT_A_MANAGEABLE_ROLE"),
      reachable("another MANAGER inside the subtree (Squad)", async () => h.createUser("MANAGER", squad.id), { isActive: false }, 403, "FORBIDDEN", "NOT_A_MANAGEABLE_ROLE"),
      reachable("a MANAGER of another branch", async () => w.outsiderManager, { isActive: false }, 403, "FORBIDDEN", "NOT_A_MANAGEABLE_ROLE"),
      reachable("an ADMIN of the Organization", async () => w.admin, { isActive: false }, 403, "FORBIDDEN", "NOT_A_MANAGEABLE_ROLE"),
      reachable("a SUPER_ADMIN (it does not belong to the Organization: the answer is the one for an unknown id)", async () => w.superAdmin, { isActive: false }, 404, "NOT_FOUND", "CROSS_ORGANIZATION"),
      reachable("an employee of ANOTHER ORGANIZATION (404: ids of other Organizations cannot be probed)", async () => o.employee, { isActive: false }, 404, "NOT_FOUND", "CROSS_ORGANIZATION"),
      reachable("a MANAGER of another Organization", async () => o.manager, { isActive: false }, 404, "NOT_FOUND", "CROSS_ORGANIZATION"),
      reachable("an ADMIN of another Organization", async () => o.admin, { isActive: false }, 404, "NOT_FOUND", "CROSS_ORGANIZATION"),
    ];
    for (const c of CASES) {
      test(`${c.label}: ${c.status} ${c.code}, audited as ${c.rule}, nothing changes`, async () => {
        const target = await c.make();
        const snapshot = await h.snapshot({ ignoreDenials: true });
        const res = await patch(w.manager, target.id, c.body);
        assert.equal(res.status, c.status, JSON.stringify(res.body));
        assert.equal(res.body.error.code, c.code);
        assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot, "a refused request changes nothing (a refusal itself is audited)");
        const rows = await denials(c.rule, target.id);
        assert.equal(rows.length, 1, `one audit row for the rule ${c.rule}`);
        assert.deepEqual([rows[0].actorId, rows[0].subjectUserId, rows[0].organizationId], [w.manager.id, target.id, w.organization.id]);
        assert.ok(!SECRET.test(JSON.stringify(rows[0])), "the refusal carries the rule's name only: no secret, no body");
      });
    }

    test("an employee of another Organization gets the SAME answer as an id that never existed", async () => {
      const real = await patch(w.manager, o.employee.id, { isActive: false });
      const never = await patch(w.manager, UNKNOWN_ID, { isActive: false });
      assert.deepEqual(answer(real), answer(never));
      assert.equal((await stored(o.employee.id)).isActive, true);
    });

    test("THEMSELVES: a manager never changes their own status (and no one is told the status of the rule that applies to others)", async () => {
      const snapshot = await h.snapshot({ ignoreDenials: true });
      for (const isActive of [false, true]) {
        const res = await patch(w.manager, w.manager.id, { isActive });
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.error.code, "FORBIDDEN");
      }
      assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot);
      const rows = await denials("PRIVILEGE_ESCALATION", w.manager.id);
      assert.ok(rows.length >= 1, "the attempt is on the trail");
      assert.ok(rows.every((r) => r.actorId === w.manager.id));
    });

    describe("{ isActive } is the ONLY field: any other field beside it, even a harmless one, refuses the whole request", () => {
      const EXTRAS = [
        ["name", { name: "Renamed By Manager" }],
        ["role", { role: "MANAGER" }],
        ["orgUnitId", () => ({ orgUnitId: w.units.ops.id })],
        ["password", { password: "Passw0rd-Reset-9" }],
        ["email", { email: "taken.over@example.com" }],
        ["currentPassword", { currentPassword: "Whatever-1" }],
      ];
      for (const [field, extra] of EXTRAS) {
        for (const isActive of [false, true]) {
          test(`isActive: ${isActive} together with ${field}: 403, audited as PRIVILEGE_ESCALATION, the employee is untouched`, async () => {
            const e = await h.createUser("EMPLOYEE", w.units.sales.id, { isActive: isActive ? false : true });
            const before = await stored(e.id);
            const snapshot = await h.snapshot({ ignoreDenials: true });
            const res = await patch(w.manager, e.id, { isActive, ...(typeof extra === "function" ? extra() : extra) });
            assert.equal(res.status, 403, JSON.stringify(res.body));
            assert.equal(res.body.error.code, "FORBIDDEN");
            assert.deepEqual(await stored(e.id), before);
            assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot);
            assert.equal((await denials("PRIVILEGE_ESCALATION", e.id)).length, 1);
          });
        }
      }

      test("the request has to be a request at all: an empty body, a string for isActive, null, or an unknown field are 400 before any decision (nothing is written, nothing audited)", async () => {
        const e = await h.createUser("EMPLOYEE", w.units.sales.id);
        const snapshot = await h.snapshot();
        for (const body of [{}, { isActive: "false" }, { isActive: null }, { isActive: 0 }, { isActive: false, organizationId: w.organization.id }, { isActive: false, tokenVersion: 9 }, { status: "INACTIVE" }]) {
          const res = await patch(w.manager, e.id, body);
          assert.equal(res.status, 400, JSON.stringify(body));
          assert.equal(res.body.error.code, "VALIDATION_ERROR");
        }
        assert.equal(await h.snapshot(), snapshot, "not even a refusal row: it never reached the policy");
      });

      test("an unknown id is a plain 404", async () => {
        const res = await patch(w.manager, UNKNOWN_ID, { isActive: false });
        assert.equal(res.status, 404);
        assert.equal(res.body.error.code, "NOT_FOUND");
      });
    });
  });

  describe("the state of the unit: an employee whose UNIT is inactive cannot be activated or deactivated (400 INVALID_ORG_UNIT, audited as UNIT_INACTIVE)", () => {
    test("both directions, at any depth of the subtree; the unit's state is only said to a manager whose subtree it is in", async () => {
      for (const unit of [w.units.sales, squad]) {
        const sub = await h.createOrgUnit({ organizationId: w.organization.id, name: `Inactive under ${unit.name}`, parentId: unit.id });
        const active = await h.createUser("EMPLOYEE", sub.id);
        const inactive = await h.createUser("EMPLOYEE", sub.id, { isActive: false });
        await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE id = '${sub.id}'`); // the unit was deactivated around a (data-wise) active employee
        const snapshot = await h.snapshot({ ignoreDenials: true });
        for (const [e, isActive] of [[active, false], [inactive, true]]) {
          const res = await patch(w.manager, e.id, { isActive });
          assert.equal(res.status, 400, `${unit.name} ${isActive}: ${JSON.stringify(res.body)}`);
          assert.equal(res.body.error.code, "INVALID_ORG_UNIT");
        }
        assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot);
        assert.equal((await denials("UNIT_INACTIVE")).filter((r) => [active.id, inactive.id].includes(r.subjectUserId)).length, 2);
        // it is the unit's state that blocks, nothing else: once the unit is active again the same request goes through
        await h.exec(`UPDATE "OrgUnit" SET "isActive" = true WHERE id = '${sub.id}'`);
        assert.equal((await patch(w.manager, active.id, { isActive: false })).status, 200);
        assert.equal((await patch(w.manager, inactive.id, { isActive: true })).status, 200);
      }
    });

    test("an inactive unit OUTSIDE the subtree is not described to this manager: the refusal is the one for 'not yours' (403 OUTSIDE_MANAGEMENT_SCOPE), never 'the unit is inactive'", async () => {
      const elsewhere = await h.createOrgUnit({ organizationId: w.organization.id, name: "Ops inactive", parentId: w.units.ops.id });
      const e = await h.createUser("EMPLOYEE", elsewhere.id);
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE id = '${elsewhere.id}'`);
      const res = await patch(w.manager, e.id, { isActive: false });
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, "FORBIDDEN");
      assert.equal((await denials("OUTSIDE_MANAGEMENT_SCOPE", e.id)).length, 1);
      assert.equal((await denials("UNIT_INACTIVE", e.id)).length, 0);
    });
  });

  describe("the state of the MANAGER: the right is theirs only while they are an active MANAGER of an active Organization", () => {
    test("a deactivated manager's token is dead (401) and the employee is untouched; a re-activated manager needs a new login", async () => {
      const e = await h.createUser("EMPLOYEE", w.units.sales.id);
      assert.equal((await patch(w.admin, w.manager.id, { isActive: false })).status, 200);
      assert.equal((await patch(w.manager, e.id, { isActive: false })).status, 401);
      assert.equal((await stored(e.id)).isActive, true);
      assert.equal((await patch(w.admin, w.manager.id, { isActive: true })).status, 200);
      assert.equal((await patch(w.manager, e.id, { isActive: false })).status, 401, "the old token stays revoked");
      assert.equal((await patch({ token: await h.freshToken(w.manager) }, e.id, { isActive: false })).status, 200);
      assert.equal((await stored(e.id)).isActive, false);
    });

    test("a manager demoted to EMPLOYEE has no such right (their old token is dead; the new one is an employee's: 403)", async () => {
      const e = await h.createUser("EMPLOYEE", w.units.sales.id);
      assert.equal((await patch(w.admin, w.manager.id, { role: "EMPLOYEE" })).status, 200);
      assert.equal((await patch(w.manager, e.id, { isActive: false })).status, 401);
      assert.equal((await patch({ token: await h.freshToken(w.manager) }, e.id, { isActive: false })).status, 403);
      assert.equal((await stored(e.id)).isActive, true);
    });

    test("a manager of a DEACTIVATED Organization is gone (401, every token); when the Organization is re-activated they log in again and the right is back", async () => {
      const e = await h.createUser("EMPLOYEE", w.units.sales.id);
      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: false })).status, 200);
      assert.equal((await patch(w.manager, e.id, { isActive: false })).status, 401);
      assert.equal((await patch({ token: await h.freshToken(w.manager) }, e.id, { isActive: false })).status, 401, "a new token is no use either");
      assert.equal((await stored(e.id)).isActive, true);
      assert.equal((await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: true })).status, 200);
      assert.equal((await patch(w.manager, e.id, { isActive: false })).status, 401, "the sessions that ended with the deactivation do not come back");
      assert.equal((await patch({ token: await h.freshToken(w.manager) }, e.id, { isActive: false })).status, 200);
    });

    test("the right follows the manager's CURRENT unit, not the unit they were in: after a reassignment their former employees are no longer theirs, their new unit's are", async () => {
      const inSales = await h.createUser("EMPLOYEE", w.units.sales.id);
      const inEmpty = await h.createUser("EMPLOYEE", w.units.empty.id);
      assert.equal((await h.req(w.admin, "put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.empty.id, reason: "Moved to Empty" })).status, 200);
      assert.equal((await patch(w.manager, inSales.id, { isActive: false })).status, 403);
      assert.equal((await patch(w.manager, inEmpty.id, { isActive: false })).status, 200);
      assert.equal((await stored(inSales.id)).isActive, true);
      assert.equal((await stored(inEmpty.id)).isActive, false);
    });
  });

  describe("EVERYTHING ELSE stays an administrator's: a manager cannot create or delete users, create / change / delete units, assign managers, transfer employees or read the transfer histories", () => {
    const FORBIDDEN = [
      ["create a user", () => ["post", "/api/users", { name: "Made By Manager", email: "made.by.manager@example.com", password: "Passw0rd-1", role: "EMPLOYEE", orgUnitId: w.units.sales.id }]],
      ["create an ADMIN", () => ["post", "/api/users", { name: "Made Admin", email: "made.admin@example.com", password: "Passw0rd-1", role: "ADMIN" }]],
      ["delete (deactivate) a user through DELETE", () => ["delete", `/api/users/${w.employee.id}`]],
      ["delete themselves", () => ["delete", `/api/users/${w.manager.id}`]],
      ["create a unit", () => ["post", "/api/org-units", { name: "Made By Manager", parentId: w.units.sales.id }]],
      ["create a root unit", () => ["post", "/api/org-units", { name: "Made Root By Manager" }]],
      ["rename a unit", () => ["patch", `/api/org-units/${w.units.sales.id}`, { name: "Renamed By Manager" }]],
      ["move a unit (restructure the hierarchy)", () => ["patch", `/api/org-units/${team.id}`, { parentId: w.units.ops.id }]],
      ["delete a unit", () => ["delete", `/api/org-units/${w.units.empty.id}`]],
      ["delete their own unit", () => ["delete", `/api/org-units/${w.units.sales.id}`]],
      ["assign a manager to a unit (another manager)", () => ["put", `/api/managers/${w.outsiderManager.id}/assignment`, { orgUnitId: w.units.sales.id, reason: "Taken" }]],
      ["assign themselves to another unit", () => ["put", `/api/managers/${w.manager.id}/assignment`, { orgUnitId: w.units.ops.id, reason: "Promotion" }]],
      ["read a manager's assignment history", () => ["get", `/api/managers/${w.manager.id}/assignments`]],
      ["transfer an employee out of the subtree", () => ["post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: w.units.ops.id, reason: "Taken" }]],
      ["transfer an employee within the subtree", () => ["post", `/api/users/${w.employee.id}/transfer`, { orgUnitId: team.id, reason: "Reorganized" }]],
      ["read the transfer history of an employee they manage", () => ["get", `/api/users/${w.employee.id}/transfers`]],
      ["read their own transfer history", () => ["get", `/api/users/${w.manager.id}/transfers`]],
    ];
    for (const [what, call] of FORBIDDEN) {
      test(`cannot ${what}: 403 FORBIDDEN, nothing changes`, async () => {
        const snapshot = await h.snapshot({ ignoreDenials: true });
        const [method, path, body] = call();
        const res = await h.req(w.manager, method, path, body);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.error.code, "FORBIDDEN");
        assert.equal(await h.snapshot({ ignoreDenials: true }), snapshot);
      });
    }

    test("what a manager CAN still read is unchanged: the tree of their subtree, a unit of it, its managers - and the employees of the subtree", async () => {
      assert.equal((await h.req(w.manager, "get", "/api/org-units/tree")).status, 200);
      assert.equal((await h.req(w.manager, "get", `/api/org-units/${team.id}`)).status, 200);
      assert.equal((await h.req(w.manager, "get", `/api/org-units/${w.units.sales.id}/managers`)).status, 200);
      assert.equal((await h.req(w.manager, "get", `/api/users/${w.employee.id}`)).status, 200);
      assert.equal((await h.req(w.manager, "get", `/api/org-units/${w.units.ops.id}`)).status, 403, "a unit outside the subtree is still refused");
    });
  });
});
