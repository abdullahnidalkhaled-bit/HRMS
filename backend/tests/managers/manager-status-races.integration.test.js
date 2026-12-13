// THE RACES OF A MANAGER'S STATUS CHANGE (Phase 10). The right to activate / deactivate an employee depends on rows that other requests change at the same moment: the employee's
// unit (a transfer), the manager's own unit (a reassignment), the shape of the hierarchy (a unit moved or deactivated), the manager's own account (deactivated, demoted). The service decides
// INSIDE one transaction, under locks taken in a fixed order (shared hierarchy lock, the employee's unit FOR SHARE, the manager row FOR SHARE, the employee row FOR NO KEY UPDATE), so that
// each interleaving is equivalent to one of the serial orders. These tests run the interleavings for real (Promise.all, several rounds, a little jitter so that the requests meet in
// different places) and assert INVARIANTS of the final database and audit state, not one expected winner: whichever came first, the outcome is one of the documented ones, an
// out-of-scope status change never commits, and nothing answers 500. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

const ROUNDS = 8;
const jitter = (ms) => new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * ms)));
const later = (ms, fn) => jitter(ms).then(fn);

describe("a manager's status change racing everything that can change its premises", () => {
  let w; // HQ > Sales (manager, employee, peer) ; Ops (outsider, outsiderManager) ; Empty

  before(() => h.start());
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
  });

  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const patchStatus = (actor, user, isActive) => h.req(actor, "patch", `/api/users/${user.id}`, { isActive });
  const transfer = (user, unit) => h.req(w.admin, "post", `/api/users/${user.id}/transfer`, { orgUnitId: unit.id });
  const unit = (name, parentId = null) => h.createOrgUnit({ organizationId: w.organization.id, name, parentId });
  const audit = (where) => h.ctx.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const deactivations = (subjectUserId, actorId) => audit({ action: "USER_DEACTIVATED", subjectUserId, ...(actorId ? { actorId } : {}) });
  const outOfScopeDenials = (subjectUserId, actorId) => audit({ action: "USER_UPDATE_DENIED", reason: "OUTSIDE_MANAGEMENT_SCOPE", subjectUserId, actorId });
  const history = (userId) => h.ctx.prisma.employeeUnitHistory.findMany({ where: { userId }, orderBy: { effectiveAt: "asc" } });
  const orphans = () => h.sql(`SELECT u."id" FROM "User" u JOIN "OrgUnit" o ON o."id" = u."orgUnitId" WHERE u."isActive" AND NOT o."isActive"`);
  const description = (...responses) => JSON.stringify(responses.map((r) => [r.status, r.body?.error?.code]));
  const noServerError = (...responses) => {
    for (const r of responses) assert.ok(r.status < 500, `a server error: ${description(r)} ${JSON.stringify(r.body).slice(0, 200)}`);
  };

  // The state every round must leave behind, whoever won.
  async function assertSound(round, label) {
    assert.deepEqual(await orphans(), [], `${label} round ${round}: an ACTIVE user in a deactivated unit`);
    const wrong = await h.sql(`
      SELECT u."id" FROM "User" u
       WHERE u."role" = 'EMPLOYEE' AND u."orgUnitId" IS DISTINCT FROM
             (SELECT x."toUnitId" FROM "EmployeeUnitHistory" x WHERE x."userId" = u."id" ORDER BY x."effectiveAt" DESC LIMIT 1)`);
    assert.deepEqual(wrong, [], `${label} round ${round}: an employee whose unit is not the last row of their history`);
  }

  test("(a) the manager deactivates an employee while an ADMIN transfers that employee OUT of the subtree: either the deactivation committed while the employee was still theirs (the transfer is then refused: an inactive employee is not transferred), or the transfer came first and the deactivation is refused - never a status change of an employee who is out of scope", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const e = await h.createUser("EMPLOYEE", w.units.sales.id);
      const [off, moved] = await Promise.all([later(6, () => patchStatus(w.manager, e, false)), later(6, () => transfer(e, w.units.ops))]);
      noServerError(off, moved);
      const now = await stored(e.id);
      const done = await deactivations(e.id, w.manager.id);

      if (off.status === 200) {
        assert.equal(now.isActive, false, `round ${round}`);
        assert.equal(now.orgUnitId, w.units.sales.id, `round ${round}: deactivated while still in scope, so the transfer found an inactive employee`);
        assert.deepEqual([moved.status, moved.body.error?.code], [409, "EMPLOYEE_INACTIVE"], `round ${round}: ${description(moved)}`);
        assert.equal(done.length, 1, `round ${round}: one audit row`);
        assert.equal(now.tokenVersion, 1, `round ${round}: one revocation`);
        assert.equal((await outOfScopeDenials(e.id, w.manager.id)).length, 0, `round ${round}`);
      } else {
        assert.deepEqual([off.status, off.body.error?.code], [403, "FORBIDDEN"], `round ${round}: ${description(off)}`);
        assert.equal(now.isActive, true, `round ${round}: the refused deactivation changed nothing`);
        assert.equal(now.orgUnitId, w.units.ops.id, `round ${round}: the transfer happened first`);
        assert.equal(moved.status, 200, `round ${round}: ${description(moved)}`);
        assert.equal(done.length, 0, `round ${round}: no deactivation without a status change`);
        assert.equal(now.tokenVersion, 0, `round ${round}`);
        assert.equal((await outOfScopeDenials(e.id, w.manager.id)).length, 1, `round ${round}: the refusal is audited with its rule`);
      }
      await assertSound(round, "a");
    }
  });

  test("(b1) an ADMIN moves the employee's unit OUT from under the manager's unit at the same moment: the right follows the hierarchy as it is when the request is decided", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const team = await unit(`Team ${round}`, w.units.sales.id);
      const e = await h.createUser("EMPLOYEE", team.id);
      const [off, moveUnit] = await Promise.all([
        later(6, () => patchStatus(w.manager, e, false)),
        later(6, () => h.req(w.admin, "patch", `/api/org-units/${team.id}`, { parentId: w.units.ops.id })),
      ]);
      noServerError(off, moveUnit);
      assert.equal(moveUnit.status, 200, `round ${round}: a unit with an inactive employee moves like any other: ${description(moveUnit)}`);
      assert.equal((await h.ctx.prisma.orgUnit.findUnique({ where: { id: team.id } })).parentId, w.units.ops.id, `round ${round}`);
      const now = await stored(e.id);
      if (off.status === 200) {
        assert.equal(now.isActive, false, `round ${round}`);
        assert.equal((await deactivations(e.id, w.manager.id)).length, 1, `round ${round}`);
      } else {
        assert.deepEqual([off.status, off.body.error?.code], [403, "FORBIDDEN"], `round ${round}: ${description(off)}`);
        assert.equal(now.isActive, true, `round ${round}`);
        assert.equal((await deactivations(e.id, w.manager.id)).length, 0, `round ${round}`);
        assert.equal((await outOfScopeDenials(e.id, w.manager.id)).length, 1, `round ${round}`);
      }
      await assertSound(round, "b1");
    }
  });

  test("(b2) an ADMIN reassigns the MANAGER to another unit at the same moment - away from the employee, and into the employee's unit: the manager's authority is that of the unit they are in when the request is decided", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      // away: the manager leaves Sales, where the employee is
      const away = await h.createUser("MANAGER", w.units.sales.id);
      const stays = await h.createUser("EMPLOYEE", w.units.sales.id);
      const [offAway, assignAway] = await Promise.all([
        later(6, () => patchStatus(away, stays, false)),
        later(6, () => h.req(w.admin, "put", `/api/managers/${away.id}/assignment`, { orgUnitId: w.units.empty.id, reason: `Away ${round}` })),
      ]);
      noServerError(offAway, assignAway);
      assert.equal(assignAway.status, 200, `round ${round}: ${description(assignAway)}`);
      assert.equal((await stored(away.id)).orgUnitId, w.units.empty.id);
      if (offAway.status === 200) {
        assert.equal((await stored(stays.id)).isActive, false, `round ${round}: it was theirs when it happened`);
        assert.equal((await deactivations(stays.id, away.id)).length, 1);
      } else {
        assert.deepEqual([offAway.status, offAway.body.error?.code], [403, "FORBIDDEN"], `round ${round}: ${description(offAway)}`);
        assert.equal((await stored(stays.id)).isActive, true, `round ${round}`);
        assert.equal((await deactivations(stays.id, away.id)).length, 0);
        assert.equal((await outOfScopeDenials(stays.id, away.id)).length, 1);
      }

      // into: the manager of Sales is reassigned to Ops, where the employee is
      const into = await h.createUser("MANAGER", w.units.sales.id);
      const there = await h.createUser("EMPLOYEE", w.units.ops.id);
      const [offInto, assignInto] = await Promise.all([
        later(6, () => patchStatus(into, there, false)),
        later(6, () => h.req(w.admin, "put", `/api/managers/${into.id}/assignment`, { orgUnitId: w.units.ops.id, reason: `Into ${round}` })),
      ]);
      noServerError(offInto, assignInto);
      assert.equal(assignInto.status, 200, `round ${round}: ${description(assignInto)}`);
      if (offInto.status === 200) {
        assert.equal((await stored(there.id)).isActive, false, `round ${round}: the assignment had committed first`);
        assert.equal((await deactivations(there.id, into.id)).length, 1);
      } else {
        assert.deepEqual([offInto.status, offInto.body.error?.code], [403, "FORBIDDEN"], `round ${round}: ${description(offInto)}`);
        assert.equal((await stored(there.id)).isActive, true, `round ${round}`);
        assert.equal((await deactivations(there.id, into.id)).length, 0);
      }
      await assertSound(round, "b2");
    }
  });

  test("(b3) an ADMIN moves the manager's OWN unit under another branch: the subtree travels with it, so the manager keeps the employee - the deactivation always goes through, and the manager keeps the whole subtree afterwards", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const own = await unit(`Own ${round}`, w.units.hq.id);
      const below = await unit(`Below ${round}`, own.id);
      const m = await h.createUser("MANAGER", own.id);
      const e = await h.createUser("EMPLOYEE", below.id);
      const other = await h.createUser("EMPLOYEE", below.id);
      const [off, moveUnit] = await Promise.all([
        later(6, () => patchStatus(m, e, false)),
        later(6, () => h.req(w.admin, "patch", `/api/org-units/${own.id}`, { parentId: w.units.ops.id })),
      ]);
      noServerError(off, moveUnit);
      assert.deepEqual([off.status, moveUnit.status], [200, 200], `round ${round}: ${description(off, moveUnit)}`);
      assert.equal((await stored(e.id)).isActive, false);
      assert.equal((await deactivations(e.id, m.id)).length, 1);
      assert.equal((await h.ctx.prisma.orgUnit.findUnique({ where: { id: own.id } })).parentId, w.units.ops.id);
      // the manager still holds the whole subtree in its new place
      assert.equal((await patchStatus(m, other, false)).status, 200, `round ${round}: after the move`);
      assert.equal((await patchStatus(m, e, true)).status, 200, `round ${round}: after the move`);
      // and nothing of the old neighbourhood: the manager of Ops-side units is not theirs
      assert.equal((await patchStatus(m, w.outsider, false)).status, 403);
      await assertSound(round, "b3");
    }
  });

  test("(c) the MANAGER is deactivated or demoted while the request is on its way: the outcome is 200 (it was decided before) or a refusal (401 the token ended, 403 no longer a manager) - never both, never a deactivation by somebody who was no longer a manager", async () => {
    for (const [label, change, finalCheck] of [
      ["deactivated", (m) => h.req(w.admin, "patch", `/api/users/${m.id}`, { isActive: false }), async (m) => assert.equal((await stored(m.id)).isActive, false)],
      ["demoted to EMPLOYEE", (m) => h.req(w.admin, "patch", `/api/users/${m.id}`, { role: "EMPLOYEE" }), async (m) => assert.equal((await stored(m.id)).role, "EMPLOYEE")],
    ]) {
      for (let round = 0; round < ROUNDS; round += 1) {
        const m = await h.createUser("MANAGER", w.units.sales.id);
        const e = await h.createUser("EMPLOYEE", w.units.sales.id);
        const [off, changed] = await Promise.all([later(6, () => patchStatus(m, e, false)), later(6, () => change(m))]);
        noServerError(off, changed);
        assert.equal(changed.status, 200, `${label} round ${round}: ${description(changed)}`);
        await finalCheck(m);
        assert.ok([200, 401, 403].includes(off.status), `${label} round ${round}: ${description(off)}`);
        const now = await stored(e.id);
        if (off.status === 200) {
          assert.equal(now.isActive, false, `${label} round ${round}`);
          assert.equal((await deactivations(e.id, m.id)).length, 1, `${label} round ${round}`);
        } else {
          assert.equal(now.isActive, true, `${label} round ${round}: refused, so nothing changed`);
          assert.equal((await deactivations(e.id)).length, 0, `${label} round ${round}`);
        }
        await assertSound(round, label);
      }
    }
  });

  test("(d) TWO managers race for one employee while an ADMIN transfers the employee between their units: at most one of them succeeds, and the one that does is the manager of the unit the employee was in when it happened", async () => {
    // manager 1: Sales; manager 2: Ops; the employee starts in Sales and is transferred to Ops
    for (let round = 0; round < ROUNDS; round += 1) {
      const e = await h.createUser("EMPLOYEE", w.units.sales.id);
      const [one, two, moved] = await Promise.all([
        later(8, () => patchStatus(w.manager, e, false)),
        later(8, () => patchStatus(w.outsiderManager, e, false)),
        later(8, () => transfer(e, w.units.ops)),
      ]);
      noServerError(one, two, moved);
      const now = await stored(e.id);
      const byOne = await deactivations(e.id, w.manager.id);
      const byTwo = await deactivations(e.id, w.outsiderManager.id);
      const successes = [one, two].filter((r) => r.status === 200).length;
      assert.ok(successes <= 1, `round ${round}: both succeeded ${description(one, two)}`);
      assert.equal(byOne.length + byTwo.length, successes, `round ${round}: one audit row per success`);
      for (const r of [one, two]) assert.ok([200, 403].includes(r.status), `round ${round}: ${description(r)}`);

      if (one.status === 200) {
        assert.equal(now.isActive, false);
        assert.equal(now.orgUnitId, w.units.sales.id, `round ${round}: manager 1 acted while the employee was in Sales, and an inactive employee is not transferred`);
        assert.deepEqual([moved.status, moved.body.error?.code], [409, "EMPLOYEE_INACTIVE"], `round ${round}`);
      } else if (two.status === 200) {
        assert.equal(now.isActive, false);
        assert.equal(now.orgUnitId, w.units.ops.id, `round ${round}: manager 2 acted only after the transfer to Ops`);
        assert.equal(moved.status, 200, `round ${round}`);
      } else {
        assert.equal(now.isActive, true, `round ${round}: both refused, so nothing changed`);
        assert.equal(now.tokenVersion, 0);
      }
      assert.equal(now.tokenVersion, successes, `round ${round}: one revocation per real deactivation`);
      await assertSound(round, "d");
    }
  });

  test("(e) the manager ACTIVATES an employee while an ADMIN deactivates that employee's unit: one of them wins and the other is refused cleanly - never an active employee in a deactivated unit", async () => {
    const outcomes = new Set();
    for (let round = 0; round < ROUNDS * 2; round += 1) {
      const sub = await unit(`Closing ${round}`, w.units.sales.id);
      const e = await h.createUser("EMPLOYEE", sub.id, { isActive: false });
      const [on, del] = await Promise.all([later(6, () => patchStatus(w.manager, e, true)), later(6, () => h.req(w.admin, "delete", `/api/org-units/${sub.id}`))]);
      noServerError(on, del);
      const outcome = `${on.status}/${del.status}`;
      outcomes.add(outcome);
      assert.ok(["200/409", "400/204"].includes(outcome), `round ${round}: ${outcome} ${description(on, del)}`);
      const now = await stored(e.id);
      const stillActiveUnit = (await h.ctx.prisma.orgUnit.findUnique({ where: { id: sub.id } })).isActive;
      if (outcome === "200/409") {
        assert.equal(del.body.error.code, "UNIT_NOT_EMPTY", `round ${round}`);
        assert.equal(now.isActive, true);
        assert.equal(stillActiveUnit, true);
      } else {
        assert.equal(on.body.error.code, "INVALID_ORG_UNIT", `round ${round}`);
        assert.equal(now.isActive, false);
        assert.equal(stillActiveUnit, false);
      }
      await assertSound(round, "e");
    }
    assert.ok(outcomes.size >= 1);
  });

  test("(f) the SAME deactivation sent six times at once, then a storm of deactivations and activations: every answer is 200, the real changes alternate - one audit row and one token revocation per deactivation, no more", async () => {
    const e = await h.createUser("EMPLOYEE", w.units.sales.id);
    const six = await Promise.all(Array.from({ length: 6 }, () => patchStatus(w.manager, e, false)));
    assert.ok(six.every((r) => r.status === 200), description(...six));
    assert.equal((await deactivations(e.id, w.manager.id)).length, 1, "exactly one of the six deactivated");
    assert.equal((await stored(e.id)).tokenVersion, 1, "and revoked once");
    assert.equal((await stored(e.id)).isActive, false);

    for (let round = 0; round < ROUNDS; round += 1) {
      const f = await h.createUser("EMPLOYEE", w.units.sales.id);
      const storm = await Promise.all(Array.from({ length: 8 }, (_, n) => later(4, () => patchStatus(w.manager, f, n % 2 === 1))));
      assert.ok(storm.every((r) => r.status === 200), `round ${round}: ${description(...storm)}`);
      const d = (await audit({ action: "USER_DEACTIVATED", subjectUserId: f.id })).length;
      const a = (await audit({ action: "USER_ACTIVATED", subjectUserId: f.id })).length;
      const now = await stored(f.id);
      assert.ok(d === a || d === a + 1, `round ${round}: real changes alternate from "active": ${d} deactivations, ${a} activations`);
      assert.equal(now.isActive, d === a, `round ${round}: the final state is the one the last real change made (active again only after as many activations as deactivations)`);
      assert.equal(now.tokenVersion, d, `round ${round}: one revocation per deactivation`);
      assert.ok(d >= 1, `round ${round}: some request did deactivate`);
    }
  });

  test("(g) NO DEADLOCK: a burst of status changes by two managers, transfers, unit creation, unit moves and unit deactivations by an ADMIN, over the same units and employees - every request is answered in time, only with a documented status, none with 500", async () => {
    const team = await unit("Burst team", w.units.sales.id);
    const spare = [];
    for (let n = 0; n < 3; n += 1) spare.push(await unit(`Burst spare ${n}`));
    const units = [w.units.sales, team, w.units.ops, w.units.empty];
    const employees = [];
    for (let n = 0; n < 8; n += 1) employees.push(await h.createUser("EMPLOYEE", units[n % units.length].id));

    const DOCUMENTED = {
      status: [200, 400, 403],
      transfer: [200, 400, 409],
      create: [201, 409],
      move: [200, 400, 404, 409],
      remove: [204, 404, 409],
    };
    const requests = [];
    const add = (kind, promiseFactory) => requests.push(later(25, promiseFactory).then((res) => ({ kind, res })));
    for (let round = 0; round < 3; round += 1) {
      for (const [n, e] of employees.entries()) {
        add("status", () => patchStatus(w.manager, e, (n + round) % 2 === 1));
        add("status", () => patchStatus(w.outsiderManager, e, (n + round) % 2 === 0));
        add("transfer", () => transfer(e, units[(n + round + 1) % units.length]));
      }
      add("create", () => h.req(w.admin, "post", "/api/org-units", { name: `Burst new ${round}`, parentId: round % 2 ? w.units.hq.id : null }));
      add("move", () => h.req(w.admin, "patch", `/api/org-units/${team.id}`, { parentId: [w.units.ops.id, w.units.sales.id, w.units.hq.id][round % 3] }));
      add("move", () => h.req(w.admin, "patch", `/api/org-units/${w.units.sales.id}`, { parentId: team.id })); // a cycle: always refused
      add("remove", () => h.req(w.admin, "delete", `/api/org-units/${spare[round].id}`));
      add("remove", () => h.req(w.admin, "delete", `/api/org-units/${w.units.empty.id}`));
    }
    const timer = new Promise((_, reject) => setTimeout(() => reject(new Error("the burst did not finish in 90 s: a deadlock or a stuck lock")), 90_000).unref());
    const answered = await Promise.race([Promise.all(requests), timer]);

    for (const { kind, res } of answered) {
      assert.ok(res.status < 500, `${kind}: a server error ${JSON.stringify(res.body).slice(0, 200)}`);
      assert.ok(DOCUMENTED[kind].includes(res.status), `${kind}: ${res.status} ${res.body?.error?.code}`);
    }
    assert.equal(answered.length, requests.length);

    // what must hold afterwards, whatever happened
    assert.deepEqual(await orphans(), [], "no active user in a deactivated unit");
    const cycles = await h.sql(`
      WITH RECURSIVE walk(id, up, depth) AS (
        SELECT "id", "parentId", 1 FROM "OrgUnit"
        UNION ALL
        SELECT w."id", o."parentId", w.depth + 1 FROM walk w JOIN "OrgUnit" o ON o."id" = w.up WHERE w.up IS NOT NULL AND w.depth < 60
      ) SELECT DISTINCT id FROM walk WHERE up = id`);
    assert.deepEqual(cycles, [], "the hierarchy is still a forest");
    const histories = await h.sql(`
      SELECT u."id" FROM "User" u
       WHERE u."role" = 'EMPLOYEE' AND u."orgUnitId" IS DISTINCT FROM
             (SELECT x."toUnitId" FROM "EmployeeUnitHistory" x WHERE x."userId" = u."id" ORDER BY x."effectiveAt" DESC LIMIT 1)`);
    assert.deepEqual(histories, [], "every employee's unit is the last row of their history");
    for (const e of employees) {
      const now = await stored(e.id);
      const d = (await audit({ action: "USER_DEACTIVATED", subjectUserId: e.id })).length;
      const a = (await audit({ action: "USER_ACTIVATED", subjectUserId: e.id })).length;
      assert.ok(d === a || d === a + 1, `${e.id}: the real status changes alternate (${d} / ${a})`);
      assert.equal(now.isActive, d === a, `${e.id}: the state is that of the last real change`);
      assert.equal(now.tokenVersion, d, `${e.id}: one revocation per deactivation`);
      // every status change in the trail was made by one of the two managers
      const actors = new Set((await audit({ action: { in: ["USER_DEACTIVATED", "USER_ACTIVATED"] }, subjectUserId: e.id })).map((r) => r.actorId));
      for (const actor of actors) assert.ok([w.manager.id, w.outsiderManager.id].includes(actor), `${e.id}: unexpected actor`);
    }
  });
});
