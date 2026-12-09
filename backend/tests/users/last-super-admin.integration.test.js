// THE LAST SUPER_ADMIN (Phase 2): the system must always have at least one active SUPER_ADMIN.
//
// THROUGH THE API the rule is kept by three things, in this order: nobody removes THEMSELVES (400), the actor of a removal must still be an active
// SUPER_ADMIN when the request holds the lock (401 otherwise: two SUPER_ADMINs removing each other cannot both succeed), and only then "is there another
// active SUPER_ADMIN" (409 LAST_SUPER_ADMIN) - a check the first two make unreachable for a normal request, kept as defense in depth. PostgreSQL enforces the
// rule for EVERY writer (tests/database/last-privileged-account-protection.integration.test.js). No SUPER_ADMIN is created, granted or demoted through
// the API: the first comes from the bootstrap (tests/bootstrap), and the role of a SUPER_ADMIN cannot change (tests/authorization/roles).
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

describe("the last active SUPER_ADMIN", () => {
  before(() => h.start());
  after(h.stop);
  beforeEach(h.reset);

  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const activeSupers = (ids) => h.ctx.prisma.user.count({ where: { id: { in: ids }, role: "SUPER_ADMIN", isActive: true } });
  const supers = (n) => Promise.all(Array.from({ length: n }, () => h.createUser("SUPER_ADMIN")));
  const deactivate = (actor, target) => h.req(actor, "delete", `/api/users/${target.id}`);

  test("a lone SUPER_ADMIN cannot deactivate themselves, and nobody else can: an ADMIN does not even see the account, a MANAGER is refused", async () => {
    const w = await seedWorld();
    assert.equal((await deactivate(w.superAdmin, w.superAdmin)).status, 400);
    assert.equal((await h.req(w.superAdmin, "patch", `/api/users/${w.superAdmin.id}`, { isActive: false })).status, 400);
    assert.equal((await deactivate(w.admin, w.superAdmin)).status, 404);
    assert.equal((await deactivate(w.manager, w.superAdmin)).status, 403);
    assert.equal((await stored(w.superAdmin.id)).isActive, true);
  });

  test("with two SUPER_ADMINs, one can deactivate the other - and the remaining one can then be removed by NOBODY", async () => {
    const [a, b] = await supers(2);
    assert.equal((await deactivate(a, b)).status, 200);
    assert.equal(await activeSupers([a.id, b.id]), 1);
    assert.equal((await deactivate(b, a)).status, 401, "the deactivated SUPER_ADMIN's token is dead: they cannot remove the last one");
    assert.equal((await deactivate(a, a)).status, 400, "and the last one cannot remove themselves");
    assert.equal(await activeSupers([a.id, b.id]), 1);
    assert.equal((await stored(a.id)).isActive, true);
  });

  test("a re-activated SUPER_ADMIN is a second one again, so either may be removed by the other", async () => {
    const [a, b] = await supers(2);
    assert.equal((await deactivate(a, b)).status, 200);
    assert.equal((await h.req(a, "patch", `/api/users/${b.id}`, { isActive: true })).status, 200);
    assert.equal(await activeSupers([a.id, b.id]), 2);
    assert.equal((await h.call(await h.freshToken(b), "delete", `/api/users/${a.id}`)).status, 200);
    assert.equal(await activeSupers([a.id, b.id]), 1);
  });

  test("the role of a SUPER_ADMIN cannot be changed through the API, so it cannot be 'demoted away' either (403)", async () => {
    const [a, b] = await supers(2);
    const res = await h.req(a, "patch", `/api/users/${b.id}`, { role: "ADMIN" });
    assert.equal(res.status, 403);
    assert.equal((await stored(b.id)).role, "SUPER_ADMIN");
  });

  test("removing a SUPER_ADMIN is audited with the actor; the refused attempts of an ADMIN are audited as refusals", async () => {
    const w = await seedWorld();
    const second = await h.createUser("SUPER_ADMIN");
    await deactivate(w.superAdmin, second);
    await deactivate(w.admin, w.superAdmin); // refused: the account does not exist for an ADMIN
    const done = await h.ctx.prisma.auditLog.findMany({ where: { action: "USER_DEACTIVATED" } });
    assert.deepEqual(done.map((r) => [r.actorId, r.subjectUserId, r.organizationId]), [[w.superAdmin.id, second.id, null]]);
    const denied = await h.ctx.prisma.auditLog.findMany({ where: { action: "USER_DEACTIVATE_DENIED" } });
    assert.deepEqual(denied.map((r) => [r.actorId, r.subjectUserId, r.reason]), [[w.admin.id, w.superAdmin.id, "CROSS_ORGANIZATION"]]);
  });

  describe("two SUPER_ADMINs removing each other at the same moment (the race)", () => {
    const ROUNDS = 12;

    test("exactly one of the two requests wins, every time; the loser is refused cleanly (401 or 409), never a 500", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        await h.reset(); // a clean slate: the survivor of the previous round would be "another SUPER_ADMIN"
        const [a, b] = await supers(2);
        const results = await Promise.all([deactivate(a, b), deactivate(b, a)]);
        const statuses = results.map((r) => r.status).sort();
        assert.equal(await activeSupers([a.id, b.id]), 1, `round ${round}: exactly one SUPER_ADMIN is left (${statuses})`);
        assert.equal(results.filter((r) => r.status === 200).length, 1, `round ${round}: exactly one request won (${statuses})`);
        const loser = results.find((r) => r.status !== 200);
        assert.ok([401, 409].includes(loser.status), `round ${round}: the loser is refused cleanly (${loser.status})`);
        if (loser.status === 409) assert.equal(loser.body.error.code, "LAST_SUPER_ADMIN");
      }
    });

    test("with three, in a ring: at least one always remains, and the successes are exactly the removals", async () => {
      for (let round = 0; round < 6; round += 1) {
        await h.reset();
        const [a, b, c] = await supers(3);
        const results = await Promise.all([deactivate(a, b), deactivate(b, c), deactivate(c, a)]);
        const remaining = await activeSupers([a.id, b.id, c.id]);
        assert.ok(remaining >= 1, `round ${round}: ${results.map((r) => r.status)}`);
        assert.equal(remaining, 3 - results.filter((r) => r.status === 200).length);
        assert.ok(results.every((r) => [200, 401, 409].includes(r.status)), results.map((r) => r.status).join(","));
      }
    });
  });
});
