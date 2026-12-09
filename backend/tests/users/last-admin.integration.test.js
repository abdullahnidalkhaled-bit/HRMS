const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

// SEC-6: the system must never be left without an active administrator. "Is there another admin?" followed by
// "remove this one" is a check-then-act, so two admins removing each other at the same moment is the dangerous case:
// every change that can remove an administrator takes ONE advisory lock (key 71540203) and re-reads inside it.
const ADMIN_LOCK_KEY = 71_540_203;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the last active administrator (SEC-6)", () => {
  before(() => h.start());
  after(h.stop);
  beforeEach(h.reset);

  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const activeAdmins = (ids) => h.ctx.prisma.user.count({ where: { id: { in: ids }, role: "ADMIN", isActive: true } });
  const admins = (n) => Promise.all(Array.from({ length: n }, () => h.createUser("ADMIN")));
  const deactivate = (actor, target) => h.req(actor, "delete", `/api/users/${target.id}`);
  // Phase 1: an ADMIN has no unit and an active EMPLOYEE has one, so a demotion names the unit in the same request.
const demote = (actor, target) => h.req(actor, "patch", `/api/users/${target.id}`, { role: "EMPLOYEE", orgUnitId: h.ctx.mainUnit.id });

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

    test("with two administrators, one can deactivate the other; the remaining one cannot be removed by anyone", async () => {
      const [a, b] = await admins(2);
      assert.equal((await deactivate(a, b)).status, 200);
      assert.equal(await activeAdmins([a.id, b.id]), 1);
      assert.equal((await deactivate(b, a)).status, 401, "the deactivated administrator's token is dead: they cannot remove the last one");
      assert.equal((await demote(b, a)).status, 401);
      assert.equal(await activeAdmins([a.id, b.id]), 1);
      assert.equal((await stored(a.id)).isActive, true);
    });

    test("demoting the other administrator works, and re-activating brings a second one back", async () => {
      const [a, b] = await admins(2);
      assert.equal((await demote(a, b)).status, 200);
      assert.equal((await stored(b.id)).role, "EMPLOYEE");
      assert.equal(await activeAdmins([a.id, b.id]), 1);
      // promoting back: an ADMIN has no unit, so the unit is cleared in the same request (Phase 1)
      assert.equal((await h.req(a, "patch", `/api/users/${b.id}`, { role: "ADMIN", orgUnitId: null })).status, 200);
      assert.equal(await activeAdmins([a.id, b.id]), 2);
    });

    test("a manager or employee cannot remove an administrator at all", async () => {
      const [a] = await admins(1);
      const manager = await h.createUser("MANAGER");
      const employee = await h.createUser("EMPLOYEE");
      for (const actor of [manager, employee]) {
        assert.equal((await deactivate(actor, a)).status, 403);
        assert.equal((await demote(actor, a)).status, 403);
      }
      assert.equal((await stored(a.id)).isActive, true);
    });

    test("removing an administrator is audited exactly once, with who did it", async () => {
      const [a, b] = await admins(2);
      await deactivate(a, b);
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { action: "USER_DEACTIVATED" } });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actorId, a.id);
      assert.equal(rows[0].subjectUserId, b.id);
    });
  });

  describe("two administrators removing each other at the same moment (the race)", () => {
    const ROUNDS = 12;

    async function race(label, makeRequests) {
      for (let round = 0; round < ROUNDS; round += 1) {
        const [a, b] = await admins(2);
        const results = await Promise.all(makeRequests(a, b));
        const statuses = results.map((res) => res.status).sort();

        assert.equal(await activeAdmins([a.id, b.id]), 1, `${label}, round ${round}: exactly one administrator is left (${statuses})`);
        assert.equal(results.filter((res) => res.status === 200).length, 1, `${label}, round ${round}: exactly one request won (${statuses})`);
        const loser = results.find((res) => res.status !== 200);
        assert.ok([401, 409].includes(loser.status), `${label}, round ${round}: the loser is refused cleanly, not a 500 (${loser.status})`);
        if (loser.status === 409) assert.equal(loser.body.error.code, "LAST_ADMIN");
      }
    }

    test("both deactivate each other", () => race("deactivate/deactivate", (a, b) => [deactivate(a, b), deactivate(b, a)]));
    test("both demote each other", () => race("demote/demote", (a, b) => [demote(a, b), demote(b, a)]));
    test("one deactivates while the other demotes", () => race("deactivate/demote", (a, b) => [deactivate(a, b), demote(b, a)]));
    test("the same through PATCH isActive=false", () =>
      race("patch/patch", (a, b) => [
        h.req(a, "patch", `/api/users/${b.id}`, { isActive: false }),
        h.req(b, "patch", `/api/users/${a.id}`, { isActive: false }),
      ]));

    test("a ring of three: each deactivates the next one", async () => {
      for (let round = 0; round < 6; round += 1) {
        const [a, b, c] = await admins(3);
        const ids = [a.id, b.id, c.id];
        const results = await Promise.all([deactivate(a, b), deactivate(b, c), deactivate(c, a)]);
        const remaining = await activeAdmins(ids);
        assert.ok(remaining >= 1, `round ${round}: at least one administrator remains (statuses ${results.map((r) => r.status)})`);
        assert.equal(remaining, 3 - results.filter((r) => r.status === 200).length, "the successes are exactly the removals");
        assert.ok(results.every((r) => [200, 401, 409].includes(r.status)), results.map((r) => r.status).join(","));
      }
    });

    test("five administrators all removing someone at once: never zero, and the books balance", async () => {
      for (let round = 0; round < 5; round += 1) {
        const group = await admins(5);
        const results = await Promise.all(group.map((actor, i) => (i % 2 ? deactivate(actor, group[(i + 1) % 5]) : demote(actor, group[(i + 2) % 5]))));
        const remaining = await activeAdmins(group.map((u) => u.id));
        assert.ok(remaining >= 1, `round ${round}: ${results.map((r) => r.status)}`);
        assert.ok(results.every((r) => [200, 401, 409].includes(r.status)), results.map((r) => r.status).join(","));
        // two requests may aim at the same target, so a 200 does not always remove a different administrator: only bound it
        assert.ok(remaining >= 5 - results.filter((r) => r.status === 200).length);
      }
    });

    test("the winner's request really changed the loser, and the loser's token is revoked", async () => {
      const [a, b] = await admins(2);
      const results = await Promise.all([deactivate(a, b), deactivate(b, a)]);
      const winner = results[0].status === 200 ? a : b;
      const loser = winner === a ? b : a;
      assert.equal((await stored(loser.id)).isActive, false);
      assert.equal((await h.call(loser.token, "get", "/api/auth/me")).status, 401);
      assert.equal((await h.call(winner.token, "get", "/api/auth/me")).status, 200);
    });
  });

  describe("the lock itself", () => {
    test("deactivating a user waits for the administrators' lock (and completes when it is released)", async () => {
      const [a, b] = await admins(2);
      let pending;
      await withAdminLockHeld(async () => {
        let settled = false;
        pending = Promise.resolve(deactivate(a, b)).then((res) => {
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

    test("a role change waits for the lock too", async () => {
      const [a, b] = await admins(2);
      let pending;
      await withAdminLockHeld(async () => {
        let settled = false;
        pending = Promise.resolve(demote(a, b)).then((res) => {
          settled = true;
          return res;
        });
        await sleep(600);
        assert.equal(settled, false);
        assert.equal((await stored(b.id)).role, "ADMIN");
      });
      assert.equal((await pending).status, 200);
      assert.equal((await stored(b.id)).role, "EMPLOYEE");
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
      const ghost = "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b";
      assert.equal((await h.req(a, "patch", `/api/users/${ghost}`, { role: "EMPLOYEE" })).status, 404);
      assert.equal((await h.req(a, "patch", `/api/users/${b.id}`, { role: "EMPLOYEE", isActive: false, orgUnitId: ghost })).status, 400);
      const started = Date.now();
      assert.equal((await deactivate(a, b)).status, 200, "a later request is not blocked");
      assert.ok(Date.now() - started < 2000);
    });
  });
});
