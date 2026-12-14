// SUBSCRIPTIONS AND MODULES UNDER CONCURRENCY. Every administrative operation of the model - assigning a plan, switching a module on and off, granting and revoking an exception, suspending a
// subscription, switching an entitlement of a plan, withdrawing a module from the catalog - runs here against the same state AT THE SAME TIME, over the real HTTP stack and the restricted
// application role. Nothing below asserts WHICH interleaving happened (that is up to the scheduler); every test asserts what must hold for ALL of them:
//   - nothing answers 500, nothing deadlocks, nothing times out (a deadlock victim is a 409 CONFLICT "retryable", a lock timeout a 503: neither is in any list of allowed outcomes), every request
//     finishes within a bounded time;
//   - the audit trail is a CHAIN: each row's "before" is the state the previous row's "after" left (no lost update, no change that did not happen), and the stored state is the last "after";
//   - the verdict of the database ("organization_module_effective") is the one of the facts, of the module listing and of the module's own routes, always;
//   - a change that was refused left no row, and a change that was accepted left exactly one;
//   - an operation that needed the entitlement never succeeded "after" it was lost, and an operation of a module that became unavailable either committed BEFORE that change took effect or was refused.
// Each scenario is repeated in several rounds with a random pause before every request, so the interleavings differ. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { sleep } = require("../support/concurrency");

const ROUNDS = 4;
const SLOW = { timeout: 240_000 };

let planCounter = 0;
let orgCounter = 0;

// the outcome of a response as one comparable string: "200", "409 MODULE_NOT_ENTITLED" ...
const label = (res) => `${res.status}${res.body?.error?.code ? ` ${res.body.error.code}` : ""}`;
const countOf = (results, wanted) => results.filter((res) => label(res) === wanted).length;

// a small deterministic generator, so that a failing burst can be reproduced from its seed
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("subscriptions and modules: concurrent administration", () => {
  let sa;

  // RACE_TALLY=1 prints, per scenario, how often each outcome occurred: a diagnostic to see that the races really contend (both outcomes of a race appear over the rounds).
  const tally = new Map();
  let currentTest = "";
  before(() => h.start());
  after(async () => {
    if (process.env.RACE_TALLY) for (const [where, counts] of tally) console.log(`# tally ${where}: ${[...counts].map(([k, v]) => `${k} x${v}`).join(", ")}`);
    await h.stop();
  });
  beforeEach(async (t) => {
    currentTest = t.name;
    await h.reset(); // the Organizations and, with them, every subscription / activation / exception row
    await h.exec(`DELETE FROM "PlanModule" WHERE "planId" IN (SELECT "id" FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL')`);
    await h.exec(`DELETE FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL'`);
    await h.exec(`UPDATE "PlanModule" SET "isActive" = true`);
    await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = true`);
    await h.exec(`UPDATE "Module" SET "isActive" = true, "name" = 'Attendance', "description" = 'Check-in, check-out and attendance records'`);
    sa = await h.createUser("SUPER_ADMIN");
  });

  // ---- the operations --------------------------------------------------------------------------------------------------------------------------------
  const api = {
    assign: (org, planId) => h.req(sa, "put", `/api/organizations/${org.id}/subscription`, { planId }),
    status: (org, status) => h.req(sa, "patch", `/api/organizations/${org.id}/subscription`, { status, reason: `Race: ${status}` }),
    enable: (org, isEnabled) => h.req(sa, "put", `/api/organizations/${org.id}/modules/ATTENDANCE`, { isEnabled }),
    grant: (org) => h.req(sa, "post", `/api/organizations/${org.id}/modules/ATTENDANCE/exception`, { reason: "Race: pilot customer" }),
    revoke: (org) => h.req(sa, "delete", `/api/organizations/${org.id}/modules/ATTENDANCE/exception`, { reason: "Race: pilot ended" }),
    planModule: (plan, isIncluded) => h.req(sa, "put", `/api/subscription-plans/${plan.id}/modules/ATTENDANCE`, { isIncluded }),
    planPatch: (plan, body) => h.req(sa, "patch", `/api/subscription-plans/${plan.id}`, body),
    catalog: (body) => h.req(sa, "patch", "/api/modules/ATTENDANCE", body),
  };

  async function makePlan(moduleCodes) {
    const code = `RACE_PLAN_${++planCounter}`;
    const res = await h.req(sa, "post", "/api/subscription-plans", { code, name: `Race plan ${planCounter}`, moduleCodes });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { id: res.body.id, code, moduleCodes };
  }

  // An operational organization with NO subscription (what the SUPER_ADMIN starts from), then - through the API - a plan and an activation when asked for.
  async function makeOrg({ plan = null, activate = false, employees = 0, admin = false } = {}) {
    const { organization, unit } = await h.createOrganization(`Race Company ${++orgCounter}`, "HQ", { modules: false });
    const org = { id: organization.id, unit, employees: [], admin: null };
    if (plan) assert.equal((await api.assign(org, plan.id)).status, 200);
    if (activate) assert.equal((await api.enable(org, true)).status, 200);
    for (let i = 0; i < employees; i += 1) org.employees.push(await h.createUser("EMPLOYEE", unit.id));
    if (admin) org.admin = await h.createUser("ADMIN", null, { organizationId: org.id });
    return org;
  }

  // ---- running them at once ----------------------------------------------------------------------------------------------------------------------------
  async function race(calls, { limitMs = 40_000, jitterMs = 12 } = {}) {
    const started = Date.now();
    const results = await Promise.all(
      calls.map(async (call) => {
        await sleep(Math.floor(Math.random() * jitterMs));
        return call();
      }),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < limitMs, `the burst finished in ${elapsed} ms (limit ${limitMs}): nothing may hang`);
    return results;
  }
  // Only these outcomes are allowed. A deadlock victim ("409 CONFLICT"), a lock timeout ("503 ..."), a 500 are in no list.
  function assertOutcomes(results, allowed, where) {
    const scenario = `${currentTest.slice(0, 70)} [${String(where).replace(/round d+/, "round").replace(/ (seed d+)/, "")}]`;
    const counts = tally.get(scenario) ?? new Map();
    tally.set(scenario, counts);
    for (const res of results) counts.set(label(res), (counts.get(label(res)) ?? 0) + 1);
    for (const res of results) {
      assert.ok(allowed.includes(label(res)), `${where}: unexpected outcome "${label(res)}" ${JSON.stringify(res.body).slice(0, 200)} (allowed: ${allowed.join(" | ")})`);
    }
  }

  // ---- reading the state -------------------------------------------------------------------------------------------------------------------------------
  const one = async (query, ...params) => (await h.sql(query, ...params))[0];
  const subRow = (org) =>
    one(`SELECT s."status", s."planId", p."code" AS "planCode" FROM "OrganizationSubscription" s LEFT JOIN "SubscriptionPlan" p ON p."id" = s."planId" WHERE s."organizationId" = $1`, org.id);
  const activation = (org) => one(`SELECT "isEnabled", "activatedAt" FROM "OrganizationModule" WHERE "organizationId" = $1`, org.id);
  const exceptionRows = (org) => h.sql(`SELECT * FROM "OrganizationModuleException" WHERE "organizationId" = $1 ORDER BY "createdAt", "id"`, org.id);
  const auditRows = (org, where = {}) => h.ctx.prisma.auditLog.findMany({ where: { organizationId: org.id, ...where }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const fnEffective = async (org) => (await one(`SELECT organization_module_effective($1, 'ATTENDANCE') AS v`, org.id)).v;
  const fnEntitled = async (org) => (await one(`SELECT organization_module_entitled($1, 'ATTENDANCE') AS v`, org.id)).v;

  // The facts, read independently of the function: this is the ORACLE of the tests, the function is what is under test.
  async function oracle(org) {
    const row = await one(
      `SELECT COALESCE((
          o."isActive" AND m."isActive" AND s."status" = 'ACTIVE' AND s."planId" IS NOT NULL
          AND (EXISTS (SELECT 1 FROM "PlanModule" pm WHERE pm."planId" = s."planId" AND pm."moduleId" = m."id" AND pm."isActive")
               OR EXISTS (SELECT 1 FROM "OrganizationModuleException" e WHERE e."organizationId" = o."id" AND e."moduleId" = m."id" AND e."revokedAt" IS NULL))
        ), false) AS "entitled",
        COALESCE(om."isEnabled", false) AS "enabled"
       FROM "Organization" o CROSS JOIN "Module" m
       LEFT JOIN "OrganizationSubscription" s ON s."organizationId" = o."id"
       LEFT JOIN "OrganizationModule" om ON om."organizationId" = o."id" AND om."moduleId" = m."id"
      WHERE o."id" = $1 AND m."code" = 'ATTENDANCE'`,
      org.id,
    );
    return { entitled: row.entitled, effective: row.entitled && row.enabled };
  }

  // The verdict of the database, the facts, the SUPER_ADMIN's listing and the module's own route say the same thing - whatever happened before.
  async function assertCoherent(org, where) {
    const verdict = { entitled: await fnEntitled(org), effective: await fnEffective(org) };
    assert.deepEqual(verdict, await oracle(org), `${where}: the function and the facts disagree`);
    const listed = (await h.req(sa, "get", `/api/organizations/${org.id}/modules`)).body.data.find((entry) => entry.code === "ATTENDANCE");
    assert.deepEqual([listed.entitled, listed.effective], [verdict.entitled, verdict.effective], `${where}: the listing disagrees with the function`);
    if (org.employees.length > 0) {
      const route = await h.req(org.employees[0], "get", "/api/attendance/me");
      assert.equal(route.status === 200, verdict.effective, `${where}: the module's own route (${label(route)}) disagrees with the function (${verdict.effective})`);
      if (!verdict.effective) assert.equal(label(route), "403 MODULE_NOT_AVAILABLE");
    }
    return verdict;
  }

  // ---- the chains -------------------------------------------------------------------------------------------------------------------------------------------
  async function assertSubscriptionChain(org, where) {
    const rows = await auditRows(org, { entity: "OrganizationSubscription" });
    let previous = { planCode: null, status: null };
    for (const row of rows) {
      assert.deepEqual(row.before, previous, `${where}: "before" of ${row.action} must be the state the previous change left (no lost update, no phantom change)`);
      previous = row.after;
    }
    const stored = await subRow(org);
    if (rows.length === 0) assert.equal(stored, undefined, `${where}: no row, so no subscription`);
    else assert.deepEqual({ planCode: stored?.planCode ?? null, status: stored?.status }, previous, `${where}: the stored subscription is the last "after"`);
    return rows;
  }
  async function assertActivationChain(org, where) {
    const rows = await auditRows(org, { entity: "OrganizationModule" });
    let previous = false;
    for (const row of rows) {
      assert.equal(row.before.isEnabled, previous, `${where}: "before" of ${row.action} must be the state the previous change left`);
      assert.equal(row.action, row.after.isEnabled ? "ORGANIZATION_MODULE_ENABLED" : "ORGANIZATION_MODULE_DISABLED", `${where}: the action says what the row did`);
      previous = row.after.isEnabled;
    }
    const stored = await activation(org);
    assert.equal(stored?.isEnabled ?? false, previous, `${where}: the stored activation is the last "after"`);
    if (stored?.isEnabled) assert.ok(stored.activatedAt, `${where}: an activation has its time`);
    return rows;
  }
  async function assertExceptionHistory(org, results, where) {
    const rows = await exceptionRows(org);
    const active = rows.filter((row) => row.revokedAt === null);
    assert.ok(active.length <= 1, `${where}: at most ONE active exception (found ${active.length})`);
    for (const row of rows) {
      if (row.revokedAt !== null) assert.ok(row.revokeReason && row.revokedById, `${where}: a revoked exception says who and why`);
      else assert.deepEqual([row.revokedById, row.revokeReason], [null, null], `${where}: an active exception has no revocation`);
    }
    const audits = await auditRows(org, { entity: "OrganizationModuleException" });
    assert.equal(audits.filter((row) => row.action === "MODULE_EXCEPTION_GRANTED").length, rows.length, `${where}: one GRANTED row per exception row`);
    assert.equal(audits.filter((row) => row.action === "MODULE_EXCEPTION_REVOKED").length, rows.length - active.length, `${where}: one REVOKED row per revoked exception`);
    if (results) {
      assert.equal(countOf(results.grants, "201"), rows.length, `${where}: every 201 made a row, and nothing else did`);
      assert.equal(countOf(results.revokes, "200"), rows.length - active.length, `${where}: every 200 revoked one, and nothing else did`);
    }
    return { rows, active };
  }

  // =====================================================================================================================================================
  describe("assigning plans", () => {
    test("simultaneous IDENTICAL assignments: one change, one ASSIGNED row, the others are no-ops (200)", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const plan = await makePlan(["ATTENDANCE"]);
        const org = await makeOrg();
        const results = await race(Array.from({ length: 6 }, () => () => api.assign(org, plan.id)));
        assertOutcomes(results, ["200"], `round ${round}`);
        for (const res of results) assert.equal(res.body.plan.code, plan.code, "every answer shows the plan");

        const rows = await assertSubscriptionChain(org, `round ${round}`);
        assert.deepEqual(rows.map((row) => row.action), ["ORGANIZATION_SUBSCRIPTION_ASSIGNED"], "exactly one change, exactly one row");
        assert.equal((await one(`SELECT count(*)::int AS n FROM "OrganizationSubscription" WHERE "organizationId" = $1`, org.id)).n, 1, "one subscription row");
        assert.equal((await subRow(org)).status, "ACTIVE");
        assert.equal((await activation(org)), undefined, "assigning a plan activated nothing");
      }
    });

    test("simultaneous DIFFERENT assignments (plans, no plan): one final plan, and the audit rows chain up with no lost update", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const [p1, p2, p3] = [await makePlan(["ATTENDANCE"]), await makePlan([]), await makePlan(["ATTENDANCE"])];
        const org = await makeOrg({ employees: 1 });
        const wanted = [p1.id, p2.id, p3.id, null, p1.id, p2.id, null, p3.id];
        const results = await race(wanted.map((planId) => () => api.assign(org, planId)));
        assertOutcomes(results, ["200"], `round ${round}`);

        const rows = await assertSubscriptionChain(org, `round ${round}`);
        assert.ok(rows.length >= 1 && rows.length <= wanted.length);
        assert.equal(rows[0].action, "ORGANIZATION_SUBSCRIPTION_ASSIGNED", "the first change creates the subscription");
        for (const row of rows.slice(1)) {
          assert.ok(["ORGANIZATION_SUBSCRIPTION_CHANGED", "ORGANIZATION_SUBSCRIPTION_REMOVED", "ORGANIZATION_SUBSCRIPTION_ASSIGNED"].includes(row.action), row.action);
          assert.notDeepEqual(row.before, row.after, "a row is written only for a real change");
        }
        assert.equal((await one(`SELECT count(*)::int AS n FROM "OrganizationSubscription" WHERE "organizationId" = $1`, org.id)).n, 1);
        await assertCoherent(org, `round ${round}`);
      }
    });
  });

  // =====================================================================================================================================================
  describe("activating modules", () => {
    test("simultaneous activations of one module: one ENABLED row, one activation row, the others are no-ops (200)", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const plan = await makePlan(["ATTENDANCE"]);
        const org = await makeOrg({ plan, employees: 1 });
        const results = await race(Array.from({ length: 6 }, () => () => api.enable(org, true)));
        assertOutcomes(results, ["200"], `round ${round}`);

        const rows = await assertActivationChain(org, `round ${round}`);
        assert.deepEqual(rows.map((row) => row.action), ["ORGANIZATION_MODULE_ENABLED"]);
        assert.equal((await one(`SELECT count(*)::int AS n FROM "OrganizationModule" WHERE "organizationId" = $1`, org.id)).n, 1);
        assert.equal((await assertCoherent(org, `round ${round}`)).effective, true);
      }
    });

    test("simultaneous activate and deactivate: the stored state is what the LAST audit row says, and the chain has no gap", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const plan = await makePlan(["ATTENDANCE"]);
        const org = await makeOrg({ plan, employees: 1 });
        const results = await race(Array.from({ length: 10 }, (_, i) => () => api.enable(org, i % 2 === 0)));
        assertOutcomes(results, ["200"], `round ${round}`);
        const rows = await assertActivationChain(org, `round ${round}`);
        assert.ok(rows.length <= 10);
        for (let i = 1; i < rows.length; i += 1) assert.notEqual(rows[i].action, rows[i - 1].action, "two identical rows in a row would be a change that did not happen");
        await assertCoherent(org, `round ${round}`);
      }
    });

    test("an activation racing a plan change that TAKES AWAY the entitlement: accepted only if it committed before, else 409 - and the module is never available afterwards", SLOW, async () => {
      for (let round = 0; round < ROUNDS * 2; round += 1) {
        const [withModule, without] = [await makePlan(["ATTENDANCE"]), await makePlan([])];
        const org = await makeOrg({ plan: withModule, employees: 1 });
        const [moved, enabled] = await race([() => api.assign(org, without.id), () => api.enable(org, true)]);
        assertOutcomes([moved], ["200"], `round ${round}`);
        assertOutcomes([enabled], ["200", "409 MODULE_NOT_ENTITLED"], `round ${round}`);

        const changedRow = (await auditRows(org, { action: "ORGANIZATION_SUBSCRIPTION_CHANGED" }))[0];
        const enabledRows = await auditRows(org, { action: "ORGANIZATION_MODULE_ENABLED" });
        if (label(enabled) === "200") {
          assert.equal(enabledRows.length, 1);
          assert.ok(enabledRows[0].createdAt <= changedRow.createdAt, `round ${round}: an accepted activation was made while the organization was still entitled: it committed BEFORE the plan change`);
          assert.equal((await activation(org)).isEnabled, true, "the activation is KEPT even though the module is no longer available");
        } else {
          assert.equal(enabledRows.length, 0, "a refused activation left no row");
          assert.equal((await activation(org)), undefined);
        }
        await assertActivationChain(org, `round ${round}`);
        await assertSubscriptionChain(org, `round ${round}`);
        assert.equal((await assertCoherent(org, `round ${round}`)).effective, false, "no plan includes the module any more: it is not available, whatever the activation says");
      }
    });

    test("an activation racing a plan change that GIVES the entitlement: 409 if it came first, 200 if it came after - and the final state agrees", SLOW, async () => {
      for (let round = 0; round < ROUNDS * 2; round += 1) {
        const [withModule, without] = [await makePlan(["ATTENDANCE"]), await makePlan([])];
        const org = await makeOrg({ plan: without, employees: 1 });
        const [moved, enabled] = await race([() => api.assign(org, withModule.id), () => api.enable(org, true)]);
        assertOutcomes([moved], ["200"], `round ${round}`);
        assertOutcomes([enabled], ["200", "409 MODULE_NOT_ENTITLED"], `round ${round}`);

        if (label(enabled) === "200") {
          const changed = (await auditRows(org, { action: "ORGANIZATION_SUBSCRIPTION_CHANGED" }))[0];
          const on = (await auditRows(org, { action: "ORGANIZATION_MODULE_ENABLED" }))[0];
          assert.ok(changed.createdAt <= on.createdAt, `round ${round}: the activation was accepted only AFTER the entitlement existed`);
        }
        await assertActivationChain(org, `round ${round}`);
        assert.equal((await assertCoherent(org, `round ${round}`)).effective, label(enabled) === "200", "available exactly when the activation was accepted");
      }
    });

    test("an activation racing a SUSPENSION of the subscription: 409 if the suspension came first, 200 if it came after - and the module is unavailable at the end", SLOW, async () => {
      for (let round = 0; round < ROUNDS * 2; round += 1) {
        const plan = await makePlan(["ATTENDANCE"]);
        const org = await makeOrg({ plan, employees: 1 });
        const [suspended, enabled] = await race([() => api.status(org, "SUSPENDED"), () => api.enable(org, true)]);
        assertOutcomes([suspended], ["200"], `round ${round}`);
        assertOutcomes([enabled], ["200", "409 SUBSCRIPTION_SUSPENDED"], `round ${round}`);
        if (label(enabled) === "200") {
          const on = (await auditRows(org, { action: "ORGANIZATION_MODULE_ENABLED" }))[0];
          const off = (await auditRows(org, { action: "ORGANIZATION_SUBSCRIPTION_SUSPENDED" }))[0];
          assert.ok(on.createdAt <= off.createdAt, `round ${round}: the accepted activation committed before the suspension`);
        } else {
          assert.equal((await activation(org)), undefined);
        }
        await assertSubscriptionChain(org, `round ${round}`);
        await assertActivationChain(org, `round ${round}`);
        assert.equal((await subRow(org)).status, "SUSPENDED");
        assert.equal((await assertCoherent(org, `round ${round}`)).effective, false, "a suspended subscription makes nothing available");
      }
    });
  });

  // =====================================================================================================================================================
  describe("exceptions", () => {
    // an organization on a plan WITHOUT the module: only an exception can entitle it
    const exceptionOrg = async () => makeOrg({ plan: await makePlan([]), employees: 1 });

    test("simultaneous grants: exactly one 201, all the others 409 MODULE_EXCEPTION_EXISTS, one row, one GRANTED row", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const org = await exceptionOrg();
        const results = await race(Array.from({ length: 6 }, () => () => api.grant(org)));
        assertOutcomes(results, ["201", "409 MODULE_EXCEPTION_EXISTS"], `round ${round}`);
        assert.equal(countOf(results, "201"), 1, "exactly one grant won");
        const { rows } = await assertExceptionHistory(org, { grants: results, revokes: [] }, `round ${round}`);
        assert.equal(rows.length, 1);
        const verdict = await assertCoherent(org, `round ${round}`);
        assert.deepEqual(verdict, { entitled: true, effective: false }, "an exception ENTITLES and activates nothing");
      }
    });

    test("simultaneous revocations: exactly one 200, all the others 404, the row is kept and revoked once, one REVOKED row", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const org = await exceptionOrg();
        assert.equal((await api.grant(org)).status, 201);
        const results = await race(Array.from({ length: 5 }, () => () => api.revoke(org)));
        assertOutcomes(results, ["200", "404 NOT_FOUND"], `round ${round}`);
        assert.equal(countOf(results, "200"), 1, "exactly one revocation won");
        const { rows, active } = await assertExceptionHistory(org, null, `round ${round}`);
        assert.deepEqual([rows.length, active.length], [1, 0], "the row stays: it is the record of the grant");
        assert.equal((await assertCoherent(org, `round ${round}`)).entitled, false);
      }
    });

    test("a grant racing a revocation of the exception that exists: either order is valid, and no row is lost", SLOW, async () => {
      for (let round = 0; round < ROUNDS * 2; round += 1) {
        const org = await exceptionOrg();
        assert.equal((await api.grant(org)).status, 201);
        const [grant, revoke] = await race([() => api.grant(org), () => api.revoke(org)]);
        assertOutcomes([revoke], ["200"], `round ${round}`);
        assertOutcomes([grant], ["201", "409 MODULE_EXCEPTION_EXISTS"], `round ${round}`);
        const { rows, active } = await assertExceptionHistory(org, null, `round ${round}`);
        if (label(grant) === "201") assert.deepEqual([rows.length, active.length], [2, 1], "revoked first, then granted again: two rows, one active");
        else assert.deepEqual([rows.length, active.length], [1, 0], "granted (refused) first, then revoked: one row, none active");
        assert.equal((await assertCoherent(org, `round ${round}`)).entitled, active.length === 1);
      }
    });

    test("grants, revocations and re-grants all at once: at most one active exception, every row intact, and one audit row per real change", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const org = await exceptionOrg();
        const calls = [api.grant, api.revoke, api.grant, api.revoke, api.grant, api.revoke, api.grant, api.revoke].map((call) => () => call(org));
        const results = await race(calls);
        assertOutcomes(results, ["201", "409 MODULE_EXCEPTION_EXISTS", "200", "404 NOT_FOUND"], `round ${round}`);
        const grants = results.filter((_, i) => i % 2 === 0);
        const revokes = results.filter((_, i) => i % 2 === 1);
        const { rows, active } = await assertExceptionHistory(org, { grants, revokes }, `round ${round}`);
        assert.ok(rows.length >= 0);
        assert.equal((await assertCoherent(org, `round ${round}`)).entitled, active.length === 1);
      }
    });
  });

  // =====================================================================================================================================================
  describe("the state of the subscription", () => {
    test("simultaneous suspensions and reactivations: the stored status is what the LAST audit row says, and no two rows say the same thing in a row", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const plan = await makePlan(["ATTENDANCE"]);
        const org = await makeOrg({ plan, activate: true, employees: 1 });
        const results = await race(Array.from({ length: 10 }, (_, i) => () => api.status(org, i % 2 === 0 ? "SUSPENDED" : "ACTIVE")));
        assertOutcomes(results, ["200"], `round ${round}`);
        const rows = await assertSubscriptionChain(org, `round ${round}`);
        const changes = rows.filter((row) => row.action === "ORGANIZATION_SUBSCRIPTION_SUSPENDED" || row.action === "ORGANIZATION_SUBSCRIPTION_REACTIVATED");
        assert.ok(changes.length >= 1 && changes.length <= 10);
        for (let i = 1; i < changes.length; i += 1) assert.notEqual(changes[i].action, changes[i - 1].action, "a row is written only for a real change");
        assert.equal((await assertCoherent(org, `round ${round}`)).effective, (await subRow(org)).status === "ACTIVE", "available exactly while the subscription is active (the activation was kept)");
      }
    });
  });

  // =====================================================================================================================================================
  describe("plan-level and catalog-level changes", () => {
    test("switching an ENTITLEMENT of a plan on and off while its organizations activate and are re-assigned: no deadlock, the final availability agrees with the facts", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const [shared, other] = [await makePlan(["ATTENDANCE"]), await makePlan(["ATTENDANCE"])];
        const orgs = [await makeOrg({ plan: shared, employees: 1 }), await makeOrg({ plan: shared, employees: 1 }), await makeOrg({ plan: shared, employees: 1 })];
        const calls = [
          ...[false, true, false, true, false, true].map((on) => () => api.planModule(shared, on)),
          ...orgs.map((org) => () => api.enable(org, true)),
          () => api.assign(orgs[0], other.id),
          () => api.assign(orgs[1], shared.id),
          () => api.assign(orgs[2], other.id),
          () => api.assign(orgs[2], shared.id),
        ];
        const results = await race(calls);
        assertOutcomes(results, ["200", "409 MODULE_NOT_ENTITLED"], `round ${round}`);
        assert.equal(countOf(results.slice(0, 6), "200"), 6, "an entitlement can always be switched");

        // the entitlement of the plan: a chain too, and the stored value is the last one
        const rows = await h.ctx.prisma.auditLog.findMany({ where: { entityId: shared.id, action: { in: ["SUBSCRIPTION_PLAN_MODULE_ADDED", "SUBSCRIPTION_PLAN_MODULE_REMOVED"] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
        let previous = true;
        for (const row of rows) {
          assert.equal(row.before.isIncluded, previous, `round ${round}: "before" of ${row.action}`);
          previous = row.after.isIncluded;
        }
        assert.equal((await one(`SELECT "isActive" FROM "PlanModule" WHERE "planId" = $1`, shared.id)).isActive, previous, "the stored entitlement is the last change");
        for (const org of orgs) {
          await assertActivationChain(org, `round ${round}`);
          await assertSubscriptionChain(org, `round ${round}`);
          await assertCoherent(org, `round ${round}`);
        }
      }
    });

    test("withdrawing the module from the CATALOG while check-ins arrive: a check-in either completed before, or is refused 403 MODULE_NOT_AVAILABLE; no session is recorded afterwards", SLOW, async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const plan = await makePlan(["ATTENDANCE"]);
        const org = await makeOrg({ plan, activate: true, employees: 12 });
        const first = org.employees.slice(0, 8);
        const later = org.employees.slice(8);
        const results = await race([() => api.catalog({ isActive: false }), ...first.map((user) => () => h.req(user, "post", "/api/attendance/check-in"))], { jitterMs: 40 });
        const [withdrawn, ...checkIns] = results;
        assertOutcomes([withdrawn], ["200"], `round ${round}`);
        assertOutcomes(checkIns, ["201", "403 MODULE_NOT_AVAILABLE"], `round ${round}`);

        const withdrawal = (await h.ctx.prisma.auditLog.findMany({ where: { action: "MODULE_CATALOG_DEACTIVATED" }, orderBy: { createdAt: "desc" } }))[0];
        for (const [index, user] of first.entries()) {
          const sessions = await h.ctx.prisma.attendance.findMany({ where: { userId: user.id } });
          if (label(checkIns[index]) === "201") {
            assert.equal(sessions.length, 1, "a 201 recorded the session");
            assert.ok(sessions[0].createdAt <= withdrawal.createdAt, `round ${round}: a session recorded AFTER the module was withdrawn (session ${sessions[0].createdAt.toISOString()}, withdrawal ${withdrawal.createdAt.toISOString()})`);
          } else {
            assert.equal(sessions.length, 0, "a refused check-in recorded nothing");
          }
        }
        // after the withdrawal was answered, nothing is recorded any more
        const wave = await race(later.map((user) => () => h.req(user, "post", "/api/attendance/check-in")));
        assertOutcomes(wave, ["403 MODULE_NOT_AVAILABLE"], `round ${round}, after the withdrawal`);
        assert.equal((await h.ctx.prisma.attendance.count({ where: { userId: { in: later.map((user) => user.id) } } })), 0);
        assert.equal((await assertCoherent(org, `round ${round}`)).effective, false);
        assert.equal((await api.catalog({ isActive: true })).status, 200, "offered again");
        assert.equal((await assertCoherent(org, `round ${round}, offered again`)).effective, true, "the activation was KEPT: it works again by itself");
      }
    });

    test("a burst of MIXED administrative operations over several organizations and plans: everything finishes, only documented outcomes, every chain and every verdict consistent", SLOW, async () => {
      for (let round = 0; round < 3; round += 1) {
        const rand = prng(round + 1);
        const pick = (list) => list[Math.floor(rand() * list.length)];
        const plans = [await makePlan(["ATTENDANCE"]), await makePlan(["ATTENDANCE"]), await makePlan([])];
        const included = new Map(plans.map((plan) => [plan.id, plan.moduleCodes.includes("ATTENDANCE")]));
        const orgs = [];
        for (let i = 0; i < 4; i += 1) orgs.push(await makeOrg({ plan: i % 2 === 0 ? plans[0] : null, employees: 1 }));

        const operations = [
          () => api.assign(pick(orgs), pick([...plans.map((plan) => plan.id), null])),
          () => api.status(pick(orgs), pick(["SUSPENDED", "ACTIVE"])),
          () => api.enable(pick(orgs), rand() < 0.6),
          () => api.grant(pick(orgs)),
          () => api.revoke(pick(orgs)),
          () => api.planModule(pick(plans), rand() < 0.5),
          () => api.planPatch(pick(plans), { isActive: rand() < 0.7 }),
          () => api.planPatch(pick(plans), { name: `Renamed ${Math.floor(rand() * 1000)}` }),
          () => api.catalog({ description: `Described ${Math.floor(rand() * 1000)}` }),
          () => api.catalog({ isActive: rand() < 0.8 }),
          () => h.req(sa, "get", `/api/organizations/${pick(orgs).id}/modules`),
          () => h.req(sa, "get", `/api/organizations/${pick(orgs).id}/subscription/history`),
          () => h.req(sa, "get", `/api/organizations/${pick(orgs).id}/modules/ATTENDANCE/exceptions`),
        ];
        const calls = Array.from({ length: 20 }, () => pick(operations));
        const results = await race(calls, { limitMs: 60_000 });
        assertOutcomes(
          results,
          ["200", "201", "404 NOT_FOUND", "409 PLAN_INACTIVE", "409 MODULE_INACTIVE", "409 MODULE_EXCEPTION_EXISTS", "409 MODULE_NOT_ENTITLED", "409 SUBSCRIPTION_REQUIRED", "409 SUBSCRIPTION_SUSPENDED"],
          `round ${round} (seed ${round + 1})`,
        );

        // the catalog and the plans: chains of their own
        const moduleRows = await h.ctx.prisma.auditLog.findMany({ where: { entity: "Module", action: { in: ["MODULE_CATALOG_ACTIVATED", "MODULE_CATALOG_DEACTIVATED"] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
        let moduleActive = true;
        for (const row of moduleRows) {
          assert.equal(row.before.isActive, moduleActive, `catalog "before" of ${row.action}`);
          moduleActive = row.after.isActive;
        }
        assert.equal((await one(`SELECT "isActive" FROM "Module" WHERE "code" = 'ATTENDANCE'`)).isActive, moduleActive, "the stored catalog state is the last change");
        for (const plan of plans) {
          const planRows = await h.ctx.prisma.auditLog.findMany({ where: { entityId: plan.id, action: { in: ["SUBSCRIPTION_PLAN_ACTIVATED", "SUBSCRIPTION_PLAN_DEACTIVATED"] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
          let active = true;
          for (const row of planRows) {
            assert.equal(row.before.isActive, active, `plan "before" of ${row.action}`);
            active = row.after.isActive;
          }
          assert.equal((await one(`SELECT "isActive" FROM "SubscriptionPlan" WHERE "id" = $1`, plan.id)).isActive, active);
          const entitlementRows = await h.ctx.prisma.auditLog.findMany({ where: { entityId: plan.id, action: { in: ["SUBSCRIPTION_PLAN_MODULE_ADDED", "SUBSCRIPTION_PLAN_MODULE_REMOVED"] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
          let on = included.get(plan.id);
          for (const row of entitlementRows) {
            assert.equal(row.before.isIncluded, on, `plan entitlement "before" of ${row.action}`);
            on = row.after.isIncluded;
          }
          const stored = await one(`SELECT "isActive" FROM "PlanModule" WHERE "planId" = $1`, plan.id);
          assert.equal(stored?.isActive ?? false, on, "the stored entitlement is the last change");
        }
        // every organization: its chains, its exceptions, its verdict
        for (const org of orgs) {
          await assertSubscriptionChain(org, `round ${round}`);
          await assertActivationChain(org, `round ${round}`);
          await assertExceptionHistory(org, null, `round ${round}`);
          await assertCoherent(org, `round ${round}`);
        }
        await api.catalog({ isActive: true });
      }
    });
  });

  // =====================================================================================================================================================
  describe("protected operations racing the change that takes the module away", () => {
    const HOUR = h.HOUR;
    // each way of making the module unavailable, with the audit row that says when it took effect
    const WAYS = [
      { name: "the module is switched OFF for the organization", act: (org) => api.enable(org, false), action: "ORGANIZATION_MODULE_DISABLED", global: false },
      { name: "the subscription is SUSPENDED", act: (org) => api.status(org, "SUSPENDED"), action: "ORGANIZATION_SUBSCRIPTION_SUSPENDED", global: false },
      { name: "the organization is moved to a plan WITHOUT the module", act: (org, plans) => api.assign(org, plans.without.id), action: "ORGANIZATION_SUBSCRIPTION_CHANGED", global: false },
      { name: "the module is withdrawn from the CATALOG", act: () => api.catalog({ isActive: false }), action: "MODULE_CATALOG_DEACTIVATED", global: true },
    ];

    for (const way of WAYS) {
      test(`${way.name}: every attendance operation either committed before it took effect or is refused 403 MODULE_NOT_AVAILABLE - never half-applied, never a 500`, SLOW, async () => {
        for (let round = 0; round < 3; round += 1) {
          const plans = { with: await makePlan(["ATTENDANCE"]), without: await makePlan([]) };
          const org = await makeOrg({ plan: plans.with, activate: true, employees: 11, admin: true });
          const [ci1, ci2, ci3, co1, co2, cr1, cr2, w2ci, w2co, w2cr, reader] = org.employees;
          const openA = await h.seedSession(co1, { checkedInHoursAgo: 3 });
          const openB = await h.seedSession(co2, { checkedInHoursAgo: 3 });
          const closedA = await h.seedSession(cr1, { checkedInHoursAgo: 6, workedHours: 2 });
          const closedB = await h.seedSession(cr2, { checkedInHoursAgo: 6, workedHours: 2 });
          const w2Open = await h.seedSession(w2co, { checkedInHoursAgo: 3 });
          const w2Closed = await h.seedSession(w2cr, { checkedInHoursAgo: 6, workedHours: 2 });

          const checkIn = (user) => h.req(user, "post", "/api/attendance/check-in");
          const checkOut = (user) => h.req(user, "post", "/api/attendance/check-out");
          const correct = (session) => h.req(org.admin, "patch", `/api/attendance/${session.id}`, { checkOutAt: new Date(session.checkInAt.getTime() + 3 * HOUR).toISOString(), reason: "Corrected in the race" });

          const MODULE = ["403 MODULE_NOT_AVAILABLE"];
          const results = await race([
            () => way.act(org, plans),
            () => checkIn(ci1),
            () => checkIn(ci2),
            () => checkIn(ci3),
            () => checkOut(co1),
            () => checkOut(co2),
            () => correct(closedA),
            () => correct(closedB),
            () => h.req(reader, "get", "/api/attendance/me"),
            () => h.req(org.admin, "get", "/api/attendance"),
          ], { jitterMs: 40 });
          const [change, ...operations] = results;
          assertOutcomes([change], ["200"], `round ${round}`);
          assertOutcomes(operations.slice(0, 3), ["201", ...MODULE], `round ${round} check-in`);
          assertOutcomes(operations.slice(3, 5), ["200", ...MODULE], `round ${round} check-out`);
          assertOutcomes(operations.slice(5, 7), ["200", ...MODULE], `round ${round} correction`);
          assertOutcomes(operations.slice(7), ["200", ...MODULE], `round ${round} reads`);

          const takenAway = way.global
            ? (await h.ctx.prisma.auditLog.findMany({ where: { action: way.action }, orderBy: { createdAt: "desc" } }))[0]
            : (await auditRows(org, { action: way.action }))[0];
          assert.ok(takenAway, `the change wrote its row (${way.action})`);
          const rowsOf = (userId, actions) => h.ctx.prisma.auditLog.findMany({ where: { subjectUserId: userId, action: { in: actions } } });

          // check-ins: a session and its row, or neither
          for (const [i, user] of [ci1, ci2, ci3].entries()) {
            const sessions = await h.ctx.prisma.attendance.findMany({ where: { userId: user.id } });
            const rows = await rowsOf(user.id, ["ATTENDANCE_CHECKED_IN"]);
            if (label(operations[i]) === "201") {
              assert.deepEqual([sessions.length, rows.length], [1, 1], "a check-in that succeeded: the session AND its audit row");
              assert.ok(rows[0].createdAt <= takenAway.createdAt, `round ${round}: it committed before the module was taken away`);
            } else assert.deepEqual([sessions.length, rows.length], [0, 0], "a refused check-in: no session, no row");
          }
          // check-outs: closed and audited, or still open and silent
          for (const [i, [user, session]] of [[co1, openA], [co2, openB]].entries()) {
            const stored = await h.ctx.prisma.attendance.findUnique({ where: { id: session.id } });
            const rows = await rowsOf(user.id, ["ATTENDANCE_CHECKED_OUT", "ATTENDANCE_VOIDED", "ATTENDANCE_AUTO_CLOSED"]);
            if (label(operations[3 + i]) === "200") {
              assert.ok(stored.checkOutAt, "a check-out that succeeded closed the session");
              assert.equal(rows.length, 1, "and wrote its row");
              assert.ok(rows[0].createdAt <= takenAway.createdAt, `round ${round}: it committed before the module was taken away`);
            } else assert.deepEqual([stored.checkOutAt, rows.length], [null, 0], "a refused check-out: still open, no row");
          }
          // corrections: corrected and audited, or untouched and silent
          for (const [i, session] of [closedA, closedB].entries()) {
            const stored = await h.ctx.prisma.attendance.findUnique({ where: { id: session.id } });
            const rows = await h.ctx.prisma.auditLog.findMany({ where: { entityId: session.id, action: "ATTENDANCE_CORRECTED" } });
            if (label(operations[5 + i]) === "200") {
              assert.ok(stored.correctedAt && stored.checkOutAt.getTime() === session.checkInAt.getTime() + 3 * HOUR, "a correction that succeeded changed the session");
              assert.equal(rows.length, 1);
              assert.ok(rows[0].createdAt <= takenAway.createdAt, `round ${round}: it committed before the module was taken away`);
            } else assert.deepEqual([stored.correctedAt, stored.checkOutAt.getTime(), rows.length], [null, session.checkOutAt.getTime(), 0], "a refused correction: the session is as it was, no row");
          }

          // once the change was ANSWERED, every operation is refused
          const wave = await race([() => checkIn(w2ci), () => checkOut(w2co), () => correct(w2Closed), () => h.req(reader, "get", "/api/attendance/me"), () => h.req(org.admin, "get", "/api/attendance")]);
          assertOutcomes(wave, MODULE, `round ${round}, after the change`);
          assert.equal((await h.ctx.prisma.attendance.count({ where: { userId: w2ci.id } })), 0);
          assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: w2Open.id } })).checkOutAt, null);
          assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: w2Closed.id } })).correctedAt, null);
          assert.equal((await assertCoherent(org, `round ${round}`)).effective, false);
          if (way.global) assert.equal((await api.catalog({ isActive: true })).status, 200);
        }
      });
    }
  });
});
