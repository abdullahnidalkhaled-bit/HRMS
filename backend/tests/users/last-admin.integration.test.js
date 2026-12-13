const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

// SEC-6: an Organization must never be left without an active administrator. "Is there another admin?" followed by
// "remove this one" is a check-then-act, so two requests removing the two administrators of one Organization at the same moment is the
// dangerous case: every change that can remove an administrator takes ONE advisory lock (key 71540203) and re-reads inside it.
//
// PHASE 2 CHANGED WHO REMOVES AN ADMINISTRATOR, not the rule. In Phase 1 an ADMIN could deactivate or demote another ADMIN; since Phase 2 only a
// SUPER_ADMIN manages ADMIN accounts (an ADMIN is refused with 403), so the actors of these cases are SUPER_ADMINs and the rule is per
// ORGANIZATION: the last active ADMIN of an Organization stays, whatever other Organizations have.
// PHASE 10 TOOK THE LAST WAY OF "DEMOTING" AN ADMINISTRATOR AWAY: the platform identity manages ADMIN accounts (create, activate, deactivate) but never moves a person between
// roles (403 ROLE_ELEVATION), and an ADMIN cannot touch an ADMIN at all. So an administrator is removed by DEACTIVATION only, and every race below is between deactivations;
// that no request can demote one is asserted here as well. (The database refuses a demotion by any writer too: tests/database.) (The same rule, enforced by PostgreSQL too, is
// tested in tests/database/last-privileged-account-protection.integration.test.js; the SUPER_ADMIN's own last-account rule in
// tests/users/last-super-admin.integration.test.js.)
const ADMIN_LOCK_KEY = 71_540_203;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the last active administrator of an Organization (SEC-6)", () => {
  before(() => h.start());
  after(h.stop);
  beforeEach(h.reset);

  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const activeAdmins = (ids) => h.ctx.prisma.user.count({ where: { id: { in: ids }, role: "ADMIN", isActive: true } });
  const admins = (n, organizationId) => Promise.all(Array.from({ length: n }, () => h.createUser("ADMIN", null, organizationId ? { organizationId } : {})));
  const supers = (n) => Promise.all(Array.from({ length: n }, () => h.createUser("SUPER_ADMIN")));
  const deactivate = (actor, target) => h.req(actor, "delete", `/api/users/${target.id}`);
  // A demotion names the unit in the same request (an active EMPLOYEE has one). Since Phase 10 NOBODY may ask for it for an ADMIN: every call is a 403.
  const demote = (actor, target, unit = h.ctx.mainUnit) => h.req(actor, "patch", `/api/users/${target.id}`, { role: "EMPLOYEE", orgUnitId: unit.id });
  // A race needs an Organization of its own: a survivor of an earlier round would be "another administrator", and both removals would be legitimate.
  let organizations = 0;
  const freshOrganization = () => h.createOrganization(`Race organization ${++organizations}`, "Its unit");

  // holds the administrators' advisory lock in another transaction while `body` runs
  async function withAdminLockHeld(body) {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    let acquired;
    const gotLock = new Promise((resolve) => (acquired = resolve));
    const transaction = h.ctx.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMIN_LOCK_KEY})`;
        acquired();
        await held;
      },
      { timeout: 30_000, maxWait: 5_000 },
    );
    await gotLock;
    try {
      await body();
    } finally {
      release();
      await transaction;
    }
  }

  describe("one at a time", () => {
    test("an administrator cannot deactivate or demote themselves, so a lone administrator stays", async () => {
      const [only] = await admins(1);
      assert.equal((await deactivate(only, only)).status, 400);
      assert.equal((await demote(only, only)).status, 400);
      assert.equal((await h.req(only, "patch", `/api/users/${only.id}`, { isActive: false })).status, 400);
      const row = await stored(only.id);
      assert.equal(row.role, "ADMIN");
      assert.equal(row.isActive, true);
    });

    test("an ADMIN cannot remove another ADMIN at all (403), not even when there are two: only a SUPER_ADMIN manages ADMIN accounts", async () => {
      const [a, b] = await admins(2);
      assert.equal((await deactivate(a, b)).status, 403);
      assert.equal((await demote(a, b)).status, 403);
      assert.equal((await h.req(a, "patch", `/api/users/${b.id}`, { isActive: false })).status, 403);
      assert.equal(await activeAdmins([a.id, b.id]), 2);
    });

    test("with two administrators, a SUPER_ADMIN can deactivate one; the remaining one cannot be removed by anyone (409 LAST_ADMIN)", async () => {
      const [a, b] = await admins(2);
      const [root] = await supers(1);
      assert.equal((await deactivate(root, b)).status, 200);
      assert.equal(await activeAdmins([a.id, b.id]), 1);
      assert.equal((await deactivate(b, a)).status, 401, "the deactivated administrator's token is dead: they cannot remove anyone");
      const refused = await deactivate(root, a);
      assert.equal(refused.status, 409, "not even the SUPER_ADMIN can remove the last administrator of an Organization");
      assert.equal(refused.body.error.code, "LAST_ADMIN");
      assert.equal((await h.req(root, "patch", `/api/users/${a.id}`, { isActive: false })).status, 409, "the same through the update");
      assert.equal(await activeAdmins([a.id, b.id]), 1);
      assert.equal((await stored(a.id)).isActive, true);
    });

    test("nobody can demote an administrator (a SUPER_ADMIN gets 403 ROLE_ELEVATION): the way to remove one is deactivation, and re-activating brings a second one back", async () => {
      const [a, b] = await admins(2);
      const [root] = await supers(1);
      const refused = await demote(root, b);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error.code, "FORBIDDEN");
      assert.equal((await h.req(root, "patch", `/api/users/${b.id}`, { role: "MANAGER", orgUnitId: h.ctx.mainUnit.id })).status, 403);
      assert.equal((await stored(b.id)).role, "ADMIN", "nothing changed");
      assert.equal(await activeAdmins([a.id, b.id]), 2);
      assert.equal((await deactivate(root, b)).status, 200);
      assert.equal(await activeAdmins([a.id, b.id]), 1);
      assert.equal((await h.req(root, "patch", `/api/users/${b.id}`, { isActive: true })).status, 200, "re-activation by the platform identity");
      assert.equal(await activeAdmins([a.id, b.id]), 2);
    });

    test("the rule is PER ORGANIZATION: the last administrator of one Organization stays although another Organization has several", async () => {
      const [big1, big2] = await admins(2);
      const other = await h.createOrganization("A second Organization", "Its first unit");
      const [lone] = await admins(1, other.organization.id);
      const [root] = await supers(1);
      assert.equal((await deactivate(root, big1)).status, 200, "the first Organization still has big2");
      const refused = await deactivate(root, lone);
      assert.equal(refused.status, 409, "but the second Organization has only this one");
      assert.equal(refused.body.error.code, "LAST_ADMIN");
      assert.equal((await h.req(root, "patch", `/api/users/${lone.id}`, { isActive: false })).status, 409, "the same through the update");
      assert.equal((await demote(root, lone, other.unit)).status, 403, "and a demotion is not possible for anybody");
      assert.equal(await activeAdmins([big1.id, big2.id, lone.id]), 2);
    });

    test("a manager or employee cannot remove an administrator at all", async () => {
      const [a, other] = await admins(2);
      const manager = await h.createUser("MANAGER");
      const employee = await h.createUser("EMPLOYEE");
      for (const actor of [manager, employee, other]) {
        assert.equal((await deactivate(actor, a)).status, 403);
        assert.equal((await demote(actor, a)).status, 403);
      }
      assert.equal((await stored(a.id)).isActive, true);
    });

    test("removing an administrator is audited exactly once, with who did it and in which Organization", async () => {
      const [a, b] = await admins(2);
      const [root] = await supers(1);
      await deactivate(root, b);
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { action: "USER_DEACTIVATED" } });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actorId, root.id);
      assert.equal(rows[0].subjectUserId, b.id);
      assert.equal(rows[0].organizationId, a.organizationId);
    });
  });

  describe("two requests removing the two administrators of one Organization at the same moment (the race)", () => {
    const ROUNDS = 12;

    // `makeRequests(a, b, s1, s2, unit)`: a and b are the two administrators of ONE Organization, s1 and s2 two SUPER_ADMINs, `unit` a unit of that
    // Organization (a demoted administrator needs one). Both requests are legitimate when taken alone.
    async function race(label, makeRequests) {
      for (let round = 0; round < ROUNDS; round += 1) {
        const { organization, unit } = await freshOrganization();
        const [a, b] = await admins(2, organization.id);
        const [s1, s2] = await supers(2);
        const results = await Promise.all(makeRequests(a, b, s1, s2, unit));
        const statuses = results.map((res) => res.status).sort();

        assert.equal(await activeAdmins([a.id, b.id]), 1, `${label}, round ${round}: exactly one administrator is left (${statuses})`);
        assert.equal(results.filter((res) => res.status === 200).length, 1, `${label}, round ${round}: exactly one request won (${statuses})`);
        const loser = results.find((res) => res.status !== 200);
        assert.equal(loser.status, 409, `${label}, round ${round}: the loser is refused cleanly, not a 500 (${loser.status})`);
        assert.equal(loser.body.error.code, "LAST_ADMIN");
      }
    }

    test("both deactivate each other's counterpart", () => race("deactivate/deactivate", (a, b, s1, s2) => [deactivate(s1, b), deactivate(s2, a)]));
    test("the same through PATCH isActive=false", () =>
      race("patch/patch", (a, b, s1, s2) => [
        h.req(s1, "patch", `/api/users/${b.id}`, { isActive: false }),
        h.req(s2, "patch", `/api/users/${a.id}`, { isActive: false }),
      ]));

    test("nobody can demote the administrators of one Organization at once either: every request is refused (403) and both stay", async () => {
      const { organization, unit } = await freshOrganization();
      const [a, b] = await admins(2, organization.id);
      const [s1, s2] = await supers(2);
      const results = await Promise.all([demote(s1, b, unit), demote(s2, a, unit), deactivate(s1, b).then((r) => ({ ...r, deactivation: true }))]);
      assert.deepEqual(results.slice(0, 2).map((r) => r.status), [403, 403]);
      assert.equal(results[2].status, 200, "the deactivation is the only way, and it is allowed once");
      assert.equal(await activeAdmins([a.id, b.id]), 1);
    });

    test("a ring of three: each SUPER_ADMIN removes the next administrator", async () => {
      for (let round = 0; round < 6; round += 1) {
        const { organization } = await freshOrganization();
        const [a, b, c] = await admins(3, organization.id);
        const [s1, s2, s3] = await supers(3);
        const ids = [a.id, b.id, c.id];
        const results = await Promise.all([deactivate(s1, b), deactivate(s2, c), deactivate(s3, a)]);
        const remaining = await activeAdmins(ids);
        assert.ok(remaining >= 1, `round ${round}: at least one administrator remains (statuses ${results.map((r) => r.status)})`);
        assert.equal(remaining, 3 - results.filter((r) => r.status === 200).length, "the successes are exactly the removals");
        assert.ok(results.every((r) => [200, 409].includes(r.status)), results.map((r) => r.status).join(","));
      }
    });

    test("five requests removing administrators at once: never zero, and the books balance", async () => {
      for (let round = 0; round < 5; round += 1) {
        const { organization } = await freshOrganization();
        const group = await admins(5, organization.id);
        const roots = await supers(5);
        const results = await Promise.all(group.map((_, i) => (i % 2 ? deactivate(roots[i], group[(i + 1) % 5]) : deactivate(roots[i], group[(i + 2) % 5]))));
        const remaining = await activeAdmins(group.map((u) => u.id));
        assert.ok(remaining >= 1, `round ${round}: ${results.map((r) => r.status)}`);
        assert.ok(results.every((r) => [200, 409].includes(r.status)), results.map((r) => r.status).join(","));
        // two requests may aim at the same target, so a 200 does not always remove a different administrator: only bound it
        assert.ok(remaining >= 5 - results.filter((r) => r.status === 200).length);
      }
    });

    test("the winner's request really changed the loser, and the loser's token is revoked", async () => {
      const { organization } = await freshOrganization();
      const [a, b] = await admins(2, organization.id);
      const [s1, s2] = await supers(2);
      const results = await Promise.all([deactivate(s1, b), deactivate(s2, a)]);
      const removed = results[0].status === 200 ? b : a;
      const kept = removed === a ? b : a;
      assert.equal((await stored(removed.id)).isActive, false);
      assert.equal((await h.call(removed.token, "get", "/api/auth/me")).status, 401);
      assert.equal((await h.call(kept.token, "get", "/api/auth/me")).status, 200);
    });
  });

  describe("the lock itself", () => {
    test("deactivating a user waits for the administrators' lock (and completes when it is released)", async () => {
      const [, b] = await admins(2);
      const [root] = await supers(1);
      let pending;
      await withAdminLockHeld(async () => {
        let settled = false;
        pending = Promise.resolve(deactivate(root, b)).then((res) => {
          settled = true;
          return res;
        });
        await sleep(600);
        assert.equal(settled, false, "the request is waiting for the lock");
        assert.equal((await stored(b.id)).isActive, true, "and has changed nothing yet");
      });
      const res = await pending;
      assert.equal(res.status, 200);
      assert.equal((await stored(b.id)).isActive, false);
    });

    test("a role change waits for the lock too (an ADMIN moving a MANAGER to EMPLOYEE: the change that COULD remove an administrator is not told apart in advance)", async () => {
      const [a] = await admins(1);
      const manager = await h.createUser("MANAGER");
      let pending;
      await withAdminLockHeld(async () => {
        let settled = false;
        pending = Promise.resolve(h.req(a, "patch", `/api/users/${manager.id}`, { role: "EMPLOYEE" })).then((res) => {
          settled = true;
          return res;
        });
        await sleep(600);
        assert.equal(settled, false);
        assert.equal((await stored(manager.id)).role, "MANAGER");
      });
      assert.equal((await pending).status, 200);
      assert.equal((await stored(manager.id)).role, "EMPLOYEE");
    });

    test("a change that cannot remove an administrator does not need the lock (a rename goes straight through)", async () => {
      const [a] = await admins(1);
      const employee = await h.createUser("EMPLOYEE");
      await withAdminLockHeld(async () => {
        const started = Date.now();
        const res = await h.req(a, "patch", `/api/users/${employee.id}`, { name: "Renamed Quickly" });
        assert.equal(res.status, 200);
        assert.ok(Date.now() - started < 400, "not held up by the lock");
      });
    });

    test("the lock is released when the request fails (no leaked lock after an error)", async () => {
      const [a, b] = await admins(2);
      const [root] = await supers(1);
      const ghost = "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b";
      assert.equal((await h.req(root, "patch", `/api/users/${ghost}`, { isActive: false })).status, 404);
      assert.equal((await deactivate(root, b)).status, 200);
      assert.equal((await deactivate(root, a)).status, 409, "this one fails INSIDE the lock (the last administrator)");
      const started = Date.now();
      assert.equal((await h.req(root, "patch", `/api/users/${b.id}`, { isActive: true })).status, 200, "a later request is not blocked");
      assert.ok(Date.now() - started < 2000);
    });
  });
});
