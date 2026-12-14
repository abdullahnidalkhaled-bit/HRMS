// THE AUDIT TRAIL OF SUBSCRIPTION AND MODULE ADMINISTRATION. Every sensitive operation of the model - the module catalog, the plans and their entitlements, the plan and the state of an
// organization's subscription, the activation of a module, an exception - writes the audit row that says WHO did WHAT to WHICH organization and what it was BEFORE and AFTER (and WHY, where
// a reason is required), IN THE SAME TRANSACTION as the change: both exist or neither does. A request that changes nothing writes nothing; a refusal of the policy is a row of its own
// that names the rule and carries nothing of the request; no row ever holds a secret; the trail cannot be rewritten; and the history endpoints answer with exactly the rows of that
// organization and module - nobody else's.
//
// "In the same transaction" is PROVEN, not assumed: a deferred constraint trigger, created in the test schema, raises AT COMMIT for chosen actions - after the operation has done all its work
// and written its audit row. If the row lived in a transaction of its own, the change would survive the failure; if the change lived in another, the row would. Here the failure takes both,
// and the same request then succeeds, which proves that the first one failed because of the injected failure and nothing else. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

// ---- what must never be in an audit row ----------------------------------------------------------------------------------------------------------------
// A key that names a secret is a leak, and so is a value that is a token the request carried or looks like a hash.
const SECRET_KEY = /pass|hash|token|secret|credential|authorization|cookie/i;
function leaks(row, plainSecrets = []) {
  const problems = [];
  const walk = (value, where) => {
    if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (SECRET_KEY.test(key)) problems.push(`${where}.${key}: a key that names a secret`);
        walk(inner, `${where}.${key}`);
      }
    } else if (typeof value === "string") {
      if (plainSecrets.some((secret) => secret && value.includes(secret))) problems.push(`${where}: contains a secret that the request carried`);
      if (/^[A-Za-z0-9+/=_.-]{60,}$/.test(value) || /scrypt|\$argon|\$2[aby]\$/i.test(value)) problems.push(`${where}: looks like a hash or a token`);
    }
  };
  walk({ before: row.before, after: row.after, reason: row.reason, action: row.action, entity: row.entity, entityId: row.entityId }, `audit ${row.action}`);
  return problems;
}

const label = (res) => `${res.status}${res.body?.error?.code ? ` ${res.body.error.code}` : ""}`;
const TABLES = ["Module", "SubscriptionPlan", "PlanModule", "OrganizationSubscription", "OrganizationModule", "OrganizationModuleException"];

describe("subscriptions and modules: the audit trail", () => {
  let w;
  let service;
  let planCounter = 0;

  before(async () => {
    await h.start();
    service = require(path.join(h.ROOT, "src", "modules", "subscriptions", "subscriptions.service.js"));
    // The failure that happens AT COMMIT, after the audit row was written, for the actions listed in "_fail_audit".
    await h.exec(`CREATE TABLE "_fail_audit" ("action" text PRIMARY KEY)`);
    await h.exec(`GRANT SELECT ON "_fail_audit" TO PUBLIC`);
    await h.exec(`CREATE FUNCTION fail_audit_at_commit() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF EXISTS (SELECT 1 FROM "_fail_audit" WHERE "action" = NEW."action") THEN
          RAISE EXCEPTION 'injected failure at commit: the audit row of % was written, so the whole transaction must go', NEW."action" USING ERRCODE = '23514';
        END IF;
        RETURN NULL;
      END $f$`);
    await h.exec(`CREATE CONSTRAINT TRIGGER "_fail_audit_at_commit" AFTER INSERT ON "AuditLog" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_audit_at_commit()`);
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    await h.exec(`DELETE FROM "PlanModule" WHERE "planId" IN (SELECT "id" FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL')`);
    await h.exec(`DELETE FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL'`);
    await h.exec(`DELETE FROM "Module" WHERE "code" <> 'ATTENDANCE'`);
    await h.exec(`UPDATE "PlanModule" SET "isActive" = true`);
    await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = true`);
    await h.exec(`UPDATE "Module" SET "isActive" = true, "name" = 'Attendance', "description" = 'Check-in, check-out and attendance records'`);
    w = await seedWorld({ passwords: false });
  });
  afterEach(() => h.exec(`DELETE FROM "_fail_audit"`));

  // ---- helpers -------------------------------------------------------------------------------------------------------------------------------------------
  const sa = () => w.superAdmin;
  const failAt = (action) => h.exec(`INSERT INTO "_fail_audit" ("action") VALUES ($1)`, action);
  const liftFailure = () => h.exec(`DELETE FROM "_fail_audit"`);
  const rowsOf = (where = {}) => h.ctx.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const rowOf = async (where) => {
    const rows = await rowsOf(where);
    assert.equal(rows.length, 1, `exactly one audit row for ${JSON.stringify(where)}, found ${rows.length}: ${rows.map((r) => r.action).join(", ")}`);
    return rows[0];
  };
  const countOf = (table, where = "true") => h.sql(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`).then((r) => r[0].n);
  const one = async (query, ...params) => (await h.sql(query, ...params))[0];
  const moduleId = async (code = "ATTENDANCE") => (await one(`SELECT "id" FROM "Module" WHERE "code" = $1`, code)).id;
  const subscriptionId = async (organizationId) => (await one(`SELECT "id" FROM "OrganizationSubscription" WHERE "organizationId" = $1`, organizationId)).id;
  const activationId = async (organizationId, code = "ATTENDANCE") =>
    (await one(`SELECT om."id" FROM "OrganizationModule" om JOIN "Module" m ON m."id" = om."moduleId" WHERE om."organizationId" = $1 AND m."code" = $2`, organizationId, code)).id;

  const REASON = "Pilot customer: attendance for 2026";
  const api = {
    createPlan: (moduleCodes = ["ATTENDANCE"], extra = {}) => {
      planCounter += 1;
      return h.req(sa(), "post", "/api/subscription-plans", { code: `AUDIT_PLAN_${planCounter}`, name: `Audit plan ${planCounter}`, moduleCodes, ...extra });
    },
    patchPlan: (plan, body) => h.req(sa(), "patch", `/api/subscription-plans/${plan.id}`, body),
    planModule: (plan, isIncluded, code = "ATTENDANCE") => h.req(sa(), "put", `/api/subscription-plans/${plan.id}/modules/${code}`, { isIncluded }),
    patchCatalog: (body, code = "ATTENDANCE") => h.req(sa(), "patch", `/api/modules/${code}`, body),
    assign: (org, planId) => h.req(sa(), "put", `/api/organizations/${org.id}/subscription`, { planId }),
    status: (org, status, reason = "Payment is overdue: access paused") => h.req(sa(), "patch", `/api/organizations/${org.id}/subscription`, { status, reason }),
    enable: (org, isEnabled, code = "ATTENDANCE") => h.req(sa(), "put", `/api/organizations/${org.id}/modules/${code}`, { isEnabled }),
    grant: (org, reason = REASON, code = "ATTENDANCE") => h.req(sa(), "post", `/api/organizations/${org.id}/modules/${code}/exception`, { reason }),
    revoke: (org, reason = "The pilot ended", code = "ATTENDANCE") => h.req(sa(), "delete", `/api/organizations/${org.id}/modules/${code}/exception`, { reason }),
  };
  async function ok(promise, statuses = [200, 201]) {
    const res = await promise;
    assert.ok(statuses.includes(res.status), `expected ${statuses.join("/")}, got ${label(res)} ${JSON.stringify(res.body).slice(0, 200)}`);
    return res;
  }
  // An operational organization with NO subscription (what the SUPER_ADMIN starts from).
  async function bareOrg(name = "Bare Company") {
    const { organization } = await h.createOrganization(name, "HQ", { modules: false });
    return organization;
  }

  // The state of the six tables, whole: a change that "disappeared" must leave this string exactly as it was.
  async function snapshot() {
    const out = {};
    for (const table of TABLES) out[table] = await h.sql(`SELECT * FROM "${table}" ORDER BY 1, 2`);
    return JSON.stringify(out);
  }
  const noLeaks = (rows, plain = []) => assert.deepEqual(rows.flatMap((row) => leaks(row, plain)), [], "an audit row carries a secret");

  // The standard checks of one row: who, where, what, and the request that caused it.
  function assertRow(row, { action, entity, entityId, organizationId, before, after, reason }, res) {
    assert.equal(row.action, action);
    assert.deepEqual([row.entity, row.actorId, row.organizationId], [entity, sa().id, organizationId], `${action}: entity, actor (the SUPER_ADMIN) and organization`);
    if (entityId !== undefined) assert.equal(row.entityId, entityId, `${action}: the entity it is about`);
    assert.deepEqual(row.before ?? null, before ?? null, `${action}: before`);
    assert.deepEqual(row.after ?? null, after ?? null, `${action}: after`);
    assert.equal(row.reason ?? null, reason ?? null, `${action}: reason`);
    assert.ok(!Number.isNaN(row.createdAt.getTime()), `${action}: when`);
    if (res) assert.equal(row.requestId, res.get("x-request-id"), `${action}: the row carries the request id of the HTTP request that caused it`);
    assert.ok(typeof row.ipAddress === "string" && row.ipAddress.length > 0 && row.ipAddress.length <= 45, `${action}: where the request came from`);
    assert.deepEqual(leaks(row, [sa().token]), [], `${action}: no secret`);
  }

  // =================================================================================================================================================
  describe("what each administrative operation writes: who, which organization, which resource, before and after, why", () => {
    test("the CATALOG: MODULE_UPDATED (name, description) and MODULE_CATALOG_DEACTIVATED / _ACTIVATED - no organization, the module as the entity", async () => {
      const id = await moduleId();
      const renamed = await ok(api.patchCatalog({ name: "Time and attendance", description: "Clocking in and out" }));
      const updated = await rowOf({ action: "MODULE_UPDATED" });
      assertRow(updated, {
        action: "MODULE_UPDATED", entity: "Module", entityId: id, organizationId: null,
        before: { code: "ATTENDANCE", name: "Attendance", description: "Check-in, check-out and attendance records", isActive: true },
        after: { code: "ATTENDANCE", name: "Time and attendance", description: "Clocking in and out", isActive: true },
      }, renamed);

      const off = await ok(api.patchCatalog({ isActive: false }));
      const deactivated = await rowOf({ action: "MODULE_CATALOG_DEACTIVATED" });
      assertRow(deactivated, {
        action: "MODULE_CATALOG_DEACTIVATED", entity: "Module", entityId: id, organizationId: null,
        before: { code: "ATTENDANCE", name: "Time and attendance", description: "Clocking in and out", isActive: true },
        after: { code: "ATTENDANCE", name: "Time and attendance", description: "Clocking in and out", isActive: false },
      }, off);
      assert.equal(await countOf("AuditLog", `"action" = 'MODULE_UPDATED'`), 1, "withdrawing the module renamed nothing");

      const on = await ok(api.patchCatalog({ isActive: true }));
      const activated = await rowOf({ action: "MODULE_CATALOG_ACTIVATED" });
      assert.deepEqual([activated.before.isActive, activated.after.isActive, activated.requestId], [false, true, on.get("x-request-id")]);
    });

    test("one PATCH that renames AND withdraws writes TWO rows (MODULE_UPDATED and MODULE_CATALOG_DEACTIVATED), the same request, the same transaction", async () => {
      const res = await ok(api.patchCatalog({ name: "Renamed and withdrawn", isActive: false }));
      const rows = await rowsOf({ entity: "Module" });
      assert.deepEqual(rows.map((r) => r.action).sort(), ["MODULE_CATALOG_DEACTIVATED", "MODULE_UPDATED"]);
      assert.ok(rows.every((r) => r.requestId === res.get("x-request-id") && r.actorId === sa().id && r.organizationId === null));
    });

    test("a PLAN created: SUBSCRIPTION_PLAN_CREATED with its code, name, description, state and the module codes - no organization", async () => {
      const created = await ok(api.createPlan(["ATTENDANCE"], { description: "Everything for small companies" }));
      assertRow(await rowOf({ action: "SUBSCRIPTION_PLAN_CREATED" }), {
        action: "SUBSCRIPTION_PLAN_CREATED", entity: "SubscriptionPlan", entityId: created.body.id, organizationId: null,
        after: { code: created.body.code, name: created.body.name, description: "Everything for small companies", isActive: true, moduleCodes: ["ATTENDANCE"] },
      }, created);
    });

    test("a PLAN changed: SUBSCRIPTION_PLAN_UPDATED (name, description), _DEACTIVATED and _ACTIVATED, each with the plan's state before and after", async () => {
      const plan = (await ok(api.createPlan([]))).body;
      const state = { code: plan.code, name: plan.name, description: null, isActive: true };

      const renamed = await ok(api.patchPlan(plan, { name: "A better name", description: "Now described" }));
      assertRow(await rowOf({ action: "SUBSCRIPTION_PLAN_UPDATED" }), {
        action: "SUBSCRIPTION_PLAN_UPDATED", entity: "SubscriptionPlan", entityId: plan.id, organizationId: null,
        before: state, after: { ...state, name: "A better name", description: "Now described" },
      }, renamed);

      const off = await ok(api.patchPlan(plan, { isActive: false }));
      const deactivated = await rowOf({ action: "SUBSCRIPTION_PLAN_DEACTIVATED" });
      assert.deepEqual([deactivated.entityId, deactivated.before.isActive, deactivated.after.isActive, deactivated.actorId, deactivated.organizationId, deactivated.requestId], [plan.id, true, false, sa().id, null, off.get("x-request-id")]);
      await ok(api.patchPlan(plan, { isActive: true }));
      const activated = await rowOf({ action: "SUBSCRIPTION_PLAN_ACTIVATED" });
      assert.deepEqual([activated.before.isActive, activated.after.isActive], [false, true]);
      assert.equal(await countOf("AuditLog", `"action" = 'SUBSCRIPTION_PLAN_UPDATED'`), 1, "switching the state renamed nothing");
    });

    test("an ENTITLEMENT of a plan switched off and on: SUBSCRIPTION_PLAN_MODULE_REMOVED / _ADDED with the module code and isIncluded before and after", async () => {
      const plan = (await ok(api.createPlan(["ATTENDANCE"]))).body;
      const removed = await ok(api.planModule(plan, false));
      assertRow(await rowOf({ action: "SUBSCRIPTION_PLAN_MODULE_REMOVED" }), {
        action: "SUBSCRIPTION_PLAN_MODULE_REMOVED", entity: "SubscriptionPlan", entityId: plan.id, organizationId: null,
        before: { code: plan.code, moduleCode: "ATTENDANCE", isIncluded: true }, after: { code: plan.code, moduleCode: "ATTENDANCE", isIncluded: false },
      }, removed);
      const added = await ok(api.planModule(plan, true));
      assertRow(await rowOf({ action: "SUBSCRIPTION_PLAN_MODULE_ADDED" }), {
        action: "SUBSCRIPTION_PLAN_MODULE_ADDED", entity: "SubscriptionPlan", entityId: plan.id, organizationId: null,
        before: { code: plan.code, moduleCode: "ATTENDANCE", isIncluded: false }, after: { code: plan.code, moduleCode: "ATTENDANCE", isIncluded: true },
      }, added);
    });

    test("a PLAN assigned, changed and taken away: ORGANIZATION_SUBSCRIPTION_ASSIGNED / _CHANGED / _REMOVED in the organization, with the plan CODES before and after and the state", async () => {
      const org = await bareOrg();
      const [first, second] = [(await ok(api.createPlan([]))).body, (await ok(api.createPlan([]))).body];

      const assigned = await ok(api.assign(org, first.id));
      const subscription = await subscriptionId(org.id);
      assertRow(await rowOf({ action: "ORGANIZATION_SUBSCRIPTION_ASSIGNED", organizationId: org.id }), {
        action: "ORGANIZATION_SUBSCRIPTION_ASSIGNED", entity: "OrganizationSubscription", entityId: subscription, organizationId: org.id,
        before: { planCode: null, status: null }, after: { planCode: first.code, status: "ACTIVE" },
      }, assigned);

      const changed = await ok(api.assign(org, second.id));
      assertRow(await rowOf({ action: "ORGANIZATION_SUBSCRIPTION_CHANGED", organizationId: org.id }), {
        action: "ORGANIZATION_SUBSCRIPTION_CHANGED", entity: "OrganizationSubscription", entityId: subscription, organizationId: org.id,
        before: { planCode: first.code, status: "ACTIVE" }, after: { planCode: second.code, status: "ACTIVE" },
      }, changed);

      const removed = await ok(api.assign(org, null));
      assertRow(await rowOf({ action: "ORGANIZATION_SUBSCRIPTION_REMOVED", organizationId: org.id }), {
        action: "ORGANIZATION_SUBSCRIPTION_REMOVED", entity: "OrganizationSubscription", entityId: subscription, organizationId: org.id,
        before: { planCode: second.code, status: "ACTIVE" }, after: { planCode: null, status: "ACTIVE" },
      }, removed);
      assert.equal(await countOf("AuditLog", `"organizationId" = '${org.id}'`), 3, "three real changes, three rows");
    });

    test("a SUBSCRIPTION suspended and reactivated: ORGANIZATION_SUBSCRIPTION_SUSPENDED / _REACTIVATED, the reason in the row, the plan unchanged", async () => {
      const org = await bareOrg();
      const plan = (await ok(api.createPlan([]))).body;
      await ok(api.assign(org, plan.id));
      const subscription = await subscriptionId(org.id);

      const suspended = await ok(api.status(org, "SUSPENDED", "Payment is overdue: access paused"));
      assertRow(await rowOf({ action: "ORGANIZATION_SUBSCRIPTION_SUSPENDED", organizationId: org.id }), {
        action: "ORGANIZATION_SUBSCRIPTION_SUSPENDED", entity: "OrganizationSubscription", entityId: subscription, organizationId: org.id,
        before: { planCode: plan.code, status: "ACTIVE" }, after: { planCode: plan.code, status: "SUSPENDED" }, reason: "Payment is overdue: access paused",
      }, suspended);
      const reactivated = await ok(api.status(org, "ACTIVE", "Paid in full"));
      assertRow(await rowOf({ action: "ORGANIZATION_SUBSCRIPTION_REACTIVATED", organizationId: org.id }), {
        action: "ORGANIZATION_SUBSCRIPTION_REACTIVATED", entity: "OrganizationSubscription", entityId: subscription, organizationId: org.id,
        before: { planCode: plan.code, status: "SUSPENDED" }, after: { planCode: plan.code, status: "ACTIVE" }, reason: "Paid in full",
      }, reactivated);
    });

    test("a MODULE activated and deactivated: ORGANIZATION_MODULE_ENABLED / _DISABLED with the module code and the state before and after", async () => {
      const org = await bareOrg();
      const plan = (await ok(api.createPlan(["ATTENDANCE"]))).body;
      await ok(api.assign(org, plan.id));
      const on = await ok(api.enable(org, true));
      const activation = await activationId(org.id);
      assertRow(await rowOf({ action: "ORGANIZATION_MODULE_ENABLED", organizationId: org.id }), {
        action: "ORGANIZATION_MODULE_ENABLED", entity: "OrganizationModule", entityId: activation, organizationId: org.id,
        before: { moduleCode: "ATTENDANCE", isEnabled: false }, after: { moduleCode: "ATTENDANCE", isEnabled: true },
      }, on);
      const off = await ok(api.enable(org, false));
      assertRow(await rowOf({ action: "ORGANIZATION_MODULE_DISABLED", organizationId: org.id }), {
        action: "ORGANIZATION_MODULE_DISABLED", entity: "OrganizationModule", entityId: activation, organizationId: org.id,
        before: { moduleCode: "ATTENDANCE", isEnabled: true }, after: { moduleCode: "ATTENDANCE", isEnabled: false },
      }, off);
    });

    test("an EXCEPTION granted and revoked: MODULE_EXCEPTION_GRANTED (its reason) and MODULE_EXCEPTION_REVOKED (both reasons), the same exception as the entity", async () => {
      const org = await bareOrg();
      const granted = await ok(api.grant(org, REASON));
      assertRow(await rowOf({ action: "MODULE_EXCEPTION_GRANTED", organizationId: org.id }), {
        action: "MODULE_EXCEPTION_GRANTED", entity: "OrganizationModuleException", entityId: granted.body.id, organizationId: org.id,
        after: { moduleCode: "ATTENDANCE", reason: REASON }, reason: REASON,
      }, granted);
      const revoked = await ok(api.revoke(org, "The pilot ended"));
      assertRow(await rowOf({ action: "MODULE_EXCEPTION_REVOKED", organizationId: org.id }), {
        action: "MODULE_EXCEPTION_REVOKED", entity: "OrganizationModuleException", entityId: granted.body.id, organizationId: org.id,
        before: { moduleCode: "ATTENDANCE", reason: REASON }, after: { moduleCode: "ATTENDANCE", reason: REASON, revokeReason: "The pilot ended" }, reason: "The pilot ended",
      }, revoked);
    });

    test("a reason is REQUIRED where the specification says so: a suspension, a reactivation, a grant and a revocation without one (or with a blank one) are refused 400 and write nothing", async () => {
      const org = await bareOrg();
      const plan = (await ok(api.createPlan([]))).body;
      await ok(api.assign(org, plan.id));
      const before = await countOf("AuditLog");
      for (const [call, what] of [
        [() => h.req(sa(), "patch", `/api/organizations/${org.id}/subscription`, { status: "SUSPENDED" }), "suspension without a reason"],
        [() => h.req(sa(), "patch", `/api/organizations/${org.id}/subscription`, { status: "SUSPENDED", reason: "   " }), "suspension with a blank reason"],
        [() => h.req(sa(), "patch", `/api/organizations/${org.id}/subscription`, { status: "SUSPENDED", reason: "ab" }), "suspension with a two-letter reason"],
        [() => h.req(sa(), "post", `/api/organizations/${org.id}/modules/ATTENDANCE/exception`, {}), "grant without a reason"],
        [() => h.req(sa(), "delete", `/api/organizations/${org.id}/modules/ATTENDANCE/exception`, {}), "revocation without a reason"],
      ]) {
        assert.equal((await call()).status, 400, what);
      }
      assert.equal(await countOf("AuditLog"), before, "nothing was written");
      assert.equal((await one(`SELECT "status" FROM "OrganizationSubscription" WHERE "organizationId" = $1`, org.id)).status, "ACTIVE");
    });
  });

  // =================================================================================================================================================
  describe("the audit row and the change are ONE transaction: a failure after the row was written takes both", () => {
    // Each case: the failure is armed for the action; the request fails; NOTHING of the change is left - not a column, not a row of any of the six tables, and not a single audit row (not even
    // one that the operation had already written before the failure); the failure is lifted; the same request succeeds and now the change and exactly one row of the action exist.
    async function atomic({ setup = async () => ({}), action, call, rows = 1 }) {
      const context = await setup();
      const before = await snapshot();
      const auditBefore = await countOf("AuditLog");
      await failAt(action);
      const failed = await call(context);
      assert.ok(failed.status >= 400, `the request must fail: ${label(failed)}`);
      assert.equal(await snapshot(), before, `${action}: nothing of the change is left`);
      assert.equal(await countOf("AuditLog"), auditBefore, `${action}: and not a single audit row`);

      await liftFailure();
      const succeeded = await call(context);
      assert.ok([200, 201].includes(succeeded.status), `the same request succeeds once the failure is lifted: ${label(succeeded)} ${JSON.stringify(succeeded.body).slice(0, 200)}`);
      assert.notEqual(await snapshot(), before, `${action}: the change happened`);
      assert.equal(await countOf("AuditLog", `"action" = '${action}'`), rows, `${action}: and exactly ${rows} row(s) of it`);
    }
    const withPlan = async (moduleCodes = ["ATTENDANCE"]) => ({ plan: (await ok(api.createPlan(moduleCodes))).body });
    const withOrgOnPlan = async (moduleCodes = ["ATTENDANCE"]) => {
      const { plan } = await withPlan(moduleCodes);
      const org = await bareOrg();
      await ok(api.assign(org, plan.id));
      return { plan, org };
    };

    test("a catalog change: the module is not renamed (MODULE_UPDATED)", () =>
      atomic({ action: "MODULE_UPDATED", call: () => api.patchCatalog({ name: "Never renamed" }) }));

    test("a catalog withdrawal: the module is still offered (MODULE_CATALOG_DEACTIVATED), and when it is re-offered the re-offer is atomic too (MODULE_CATALOG_ACTIVATED)", async () => {
      await atomic({ action: "MODULE_CATALOG_DEACTIVATED", call: () => api.patchCatalog({ isActive: false }) });
      await atomic({ action: "MODULE_CATALOG_ACTIVATED", call: () => api.patchCatalog({ isActive: true }) });
    });

    test("ONE request that writes TWO rows is all or nothing: a failure at the second (MODULE_CATALOG_DEACTIVATED) takes the first (MODULE_UPDATED) and the rename with it", async () => {
      const before = await snapshot();
      await failAt("MODULE_CATALOG_DEACTIVATED");
      const failed = await api.patchCatalog({ name: "Half done", isActive: false });
      assert.ok(failed.status >= 400, label(failed));
      assert.equal(await snapshot(), before, "neither the rename nor the withdrawal");
      assert.equal(await countOf("AuditLog", `"entity" = 'Module'`), 0, "and neither of the two rows");
      await liftFailure();
      assert.equal((await api.patchCatalog({ name: "Half done", isActive: false })).status, 200);
      assert.equal(await countOf("AuditLog", `"entity" = 'Module'`), 2);
    });

    test("a plan: it does not exist afterwards, nor any of its modules (SUBSCRIPTION_PLAN_CREATED)", () =>
      atomic({ action: "SUBSCRIPTION_PLAN_CREATED", call: () => h.req(sa(), "post", "/api/subscription-plans", { code: "ATOMIC_PLAN", name: "Atomic plan", moduleCodes: ["ATTENDANCE"] }) }));

    test("a plan renamed, withdrawn and offered again: each is atomic (SUBSCRIPTION_PLAN_UPDATED / _DEACTIVATED / _ACTIVATED)", async () => {
      await atomic({ setup: withPlan, action: "SUBSCRIPTION_PLAN_UPDATED", call: ({ plan }) => api.patchPlan(plan, { name: "Atomic rename" }) });
      await atomic({ setup: withPlan, action: "SUBSCRIPTION_PLAN_DEACTIVATED", call: ({ plan }) => api.patchPlan(plan, { isActive: false }) });
      await atomic({
        setup: async () => {
          const { plan } = await withPlan();
          await ok(api.patchPlan(plan, { isActive: false }));
          return { plan };
        },
        action: "SUBSCRIPTION_PLAN_ACTIVATED",
        call: ({ plan }) => api.patchPlan(plan, { isActive: true }),
      });
    });

    test("an entitlement of a plan switched off and on: each is atomic, and the organizations on the plan keep what they had (SUBSCRIPTION_PLAN_MODULE_REMOVED / _ADDED)", async () => {
      await atomic({ setup: withOrgOnPlan, action: "SUBSCRIPTION_PLAN_MODULE_REMOVED", call: ({ plan }) => api.planModule(plan, false) });
      await atomic({ setup: () => withOrgOnPlan([]), action: "SUBSCRIPTION_PLAN_MODULE_ADDED", call: ({ plan }) => api.planModule(plan, true) });
    });

    test("a subscription: assigned (ASSIGNED), changed (CHANGED), taken away (REMOVED) - the organization keeps what it had when the row fails", async () => {
      await atomic({ setup: async () => ({ ...(await withPlan()), org: await bareOrg() }), action: "ORGANIZATION_SUBSCRIPTION_ASSIGNED", call: ({ org, plan }) => api.assign(org, plan.id) });
      await atomic({
        setup: async () => ({ ...(await withOrgOnPlan()), other: (await ok(api.createPlan([]))).body }),
        action: "ORGANIZATION_SUBSCRIPTION_CHANGED",
        call: ({ org, other }) => api.assign(org, other.id),
      });
      await atomic({ setup: withOrgOnPlan, action: "ORGANIZATION_SUBSCRIPTION_REMOVED", call: ({ org }) => api.assign(org, null) });
    });

    test("a subscription suspended and reactivated: each is atomic (SUSPENDED / REACTIVATED), and a suspended organization is available again only when the reactivation really commits", async () => {
      await atomic({ setup: withOrgOnPlan, action: "ORGANIZATION_SUBSCRIPTION_SUSPENDED", call: ({ org }) => api.status(org, "SUSPENDED") });
      await atomic({
        setup: async () => {
          const context = await withOrgOnPlan();
          await ok(api.status(context.org, "SUSPENDED"));
          return context;
        },
        action: "ORGANIZATION_SUBSCRIPTION_REACTIVATED",
        call: ({ org }) => api.status(org, "ACTIVE"),
      });
    });

    test("a module activated and deactivated: each is atomic (ENABLED / DISABLED); a failed deactivation leaves the module available to the organization's employees", async () => {
      await atomic({ setup: withOrgOnPlan, action: "ORGANIZATION_MODULE_ENABLED", call: ({ org }) => api.enable(org, true) });

      const { org } = await withOrgOnPlan();
      await ok(api.enable(org, true));
      const employee = await h.createUser("EMPLOYEE", (await h.ctx.prisma.orgUnit.findFirst({ where: { organizationId: org.id } })).id);
      assert.equal((await h.req(employee, "get", "/api/attendance/me")).status, 200);
      const before = await snapshot();
      await failAt("ORGANIZATION_MODULE_DISABLED");
      assert.ok((await api.enable(org, false)).status >= 400);
      assert.equal(await snapshot(), before);
      assert.equal((await h.req(employee, "get", "/api/attendance/me")).status, 200, "the module is still available: the deactivation did not happen");
      await liftFailure();
      assert.equal((await api.enable(org, false)).status, 200);
      assert.equal((await h.req(employee, "get", "/api/attendance/me")).body.error.code, "MODULE_NOT_AVAILABLE");
    });

    test("an exception granted and revoked: each is atomic (GRANTED / REVOKED); a failed revocation leaves the exception ACTIVE", async () => {
      await atomic({ setup: async () => ({ org: await bareOrg() }), action: "MODULE_EXCEPTION_GRANTED", call: ({ org }) => api.grant(org) });
      await atomic({
        setup: async () => {
          const org = await bareOrg();
          await ok(api.grant(org));
          return { org };
        },
        action: "MODULE_EXCEPTION_REVOKED",
        call: ({ org }) => api.revoke(org),
      });
    });

    test("an operation that is REFUSED before it writes anything leaves neither the change nor the row of success: a duplicate plan code, a duplicate exception, an activation without entitlement, a revocation with nothing to revoke", async () => {
      const org = await bareOrg();
      await ok(api.createPlan([]));
      const before = await snapshot();
      const auditBefore = await countOf("AuditLog");
      const dup = await h.req(sa(), "post", "/api/subscription-plans", { code: `AUDIT_PLAN_${planCounter}`, name: "Duplicate", moduleCodes: [] });
      assert.equal(label(dup), "409 PLAN_CODE_EXISTS");
      assert.equal(label(await api.enable(org, true)), "409 SUBSCRIPTION_REQUIRED");
      assert.equal(label(await api.revoke(org)), "404 NOT_FOUND");
      assert.equal(label(await api.status(org, "SUSPENDED")), "404 NOT_FOUND", "no subscription: nothing to suspend");
      assert.equal(await snapshot(), before);
      assert.equal(await countOf("AuditLog"), auditBefore, "a refusal of the state writes no row");
      await ok(api.grant(org));
      assert.equal(label(await api.grant(org)), "409 MODULE_EXCEPTION_EXISTS");
      assert.equal(await countOf("AuditLog", `"action" = 'MODULE_EXCEPTION_GRANTED' AND "organizationId" = '${org.id}'`), 1, "one exception, one row");
    });
  });

  // =================================================================================================================================================
  describe("a request that changes NOTHING writes NO audit row (and changes no row)", () => {
    test("every idempotent repetition: the same plan assigned again, no plan removed again, the same status, a module already on/off, an entitlement already in that state, a plan or catalog value unchanged", async () => {
      const org = await bareOrg();
      const plan = (await ok(api.createPlan(["ATTENDANCE"]))).body;
      await ok(api.assign(org, plan.id));
      await ok(api.enable(org, true));
      const empty = await bareOrg("Empty Company");
      const emptyPlan = (await ok(api.createPlan([]))).body;

      const repetitions = [
        ["the same plan again", () => api.assign(org, plan.id)],
        ["no plan for an organization that has none", () => api.assign(empty, null)],
        ["ACTIVE for an active subscription", () => api.status(org, "ACTIVE")],
        ["a module that is already on", () => api.enable(org, true)],
        ["off for a module that was never activated", () => api.enable(empty, false)],
        ["an entitlement that is already included", () => api.planModule(plan, true)],
        ["an entitlement that is already out (it never was in)", () => api.planModule(emptyPlan, false)],
        ["the plan's own name", () => api.patchPlan(plan, { name: plan.name })],
        ["the plan, active again", () => api.patchPlan(plan, { isActive: true })],
        ["the catalog's own values", () => api.patchCatalog({ name: "Attendance", description: "Check-in, check-out and attendance records", isActive: true })],
      ];
      for (const [what, call] of repetitions) {
        const auditBefore = await countOf("AuditLog");
        const before = await snapshot();
        const res = await call();
        assert.equal(res.status, 200, `${what}: ${label(res)}`);
        assert.equal(await countOf("AuditLog"), auditBefore, `${what}: no audit row`);
        assert.equal(await snapshot(), before, `${what}: no change either`);
      }
    });

    test("a reactivation of an active subscription and a suspension of a suspended one write nothing", async () => {
      const org = await bareOrg();
      await ok(api.assign(org, (await ok(api.createPlan([]))).body.id));
      await ok(api.status(org, "SUSPENDED"));
      const before = await countOf("AuditLog");
      assert.equal((await api.status(org, "SUSPENDED", "Still suspended")).status, 200);
      assert.equal(await countOf("AuditLog"), before);
    });

    test("a plan change that really changes something writes exactly ONE row per real change, however many requests asked for it", async () => {
      const org = await bareOrg();
      const [first, second] = [(await ok(api.createPlan([]))).body, (await ok(api.createPlan([]))).body];
      for (const plan of [first, first, second, second, second, first]) await ok(api.assign(org, plan.id));
      assert.deepEqual((await rowsOf({ organizationId: org.id })).map((r) => r.action), [
        "ORGANIZATION_SUBSCRIPTION_ASSIGNED",
        "ORGANIZATION_SUBSCRIPTION_CHANGED",
        "ORGANIZATION_SUBSCRIPTION_CHANGED",
      ]);
    });
  });

  // =================================================================================================================================================
  describe("nothing of any operation is a secret", () => {
    test("the scanner is not blind: it flags a key that names a secret, a token that the request carried and a value that looks like a hash", () => {
      assert.ok(leaks({ action: "X", after: { password: "p" } }).length, "a key named password");
      assert.ok(leaks({ action: "X", before: { nested: { resetToken: "t" } } }).length, "a nested token key");
      assert.ok(leaks({ action: "X", reason: "see abc.def.ghi" }, ["abc.def.ghi"]).length, "the request's token in the reason");
      assert.ok(leaks({ action: "X", after: { note: "scrypt$16384$abcdef" } }).length, "a value that looks like a hash");
      assert.ok(leaks({ action: "X", after: { jwt: "a".repeat(80) } }).length, "a long opaque string");
      assert.deepEqual(leaks({ action: "X", after: { planCode: "BASIC", status: "ACTIVE", moduleCode: "ATTENDANCE", isEnabled: true } }), [], "the fields of this model are clean");
    });

    test("after a whole day of administration, no audit row of the installation carries a token, a password, a hash or a key that names one", async () => {
      const org = await bareOrg();
      const [plan, other] = [(await ok(api.createPlan(["ATTENDANCE"], { description: "Described" }))).body, (await ok(api.createPlan([]))).body];
      await ok(api.assign(org, plan.id));
      await ok(api.enable(org, true));
      await ok(api.planModule(plan, false));
      await ok(api.planModule(plan, true));
      await ok(api.status(org, "SUSPENDED"));
      await ok(api.status(org, "ACTIVE", "Paid"));
      await ok(api.assign(org, other.id));
      await ok(api.grant(org));
      await ok(api.revoke(org));
      await ok(api.patchPlan(other, { name: "Renamed", isActive: false }));
      await ok(api.patchCatalog({ description: "Described again", isActive: false }));
      await ok(api.patchCatalog({ isActive: true }));
      await ok(api.assign(org, null));
      // refusals of the policy, through the services (what a caller that got past a route would get)
      await service.setSubscription({ id: w.admin.id, role: "ADMIN", organizationId: w.organization.id }, org.id, { planId: plan.id }).catch(() => {});

      const all = await rowsOf();
      assert.ok(all.length >= 15, `a day's work leaves rows (${all.length})`);
      const secrets = [sa().token, w.admin.token, `Bearer ${sa().token}`];
      assert.deepEqual(all.flatMap((row) => leaks(row, secrets)), [], "an audit row carries a secret");
      const text = JSON.stringify(all);
      for (const secret of secrets) assert.ok(!text.includes(secret), "the token of a request is nowhere in the trail");
    });
  });

  // =================================================================================================================================================
  describe("a refusal of the policy is a row of its own: who asked, which rule said no - and nothing of the request", () => {
    const BODY = "Denied-Body-Secret-1x";
    // what a caller that got past a route would get from the service: every service decides for itself
    const OPERATIONS = (context) => [
      ["updateCatalogModule", (a) => service.updateCatalogModule(a, "ATTENDANCE", { name: BODY }), "MODULE_CATALOG_UPDATE_DENIED"],
      ["createPlan", (a) => service.createPlan(a, { code: "DENIED_PLAN", name: BODY, moduleCodes: [] }), "SUBSCRIPTION_PLAN_CREATE_DENIED"],
      ["updatePlan", (a) => service.updatePlan(a, context.plan.id, { name: BODY }), "SUBSCRIPTION_PLAN_UPDATE_DENIED"],
      ["setPlanModule", (a) => service.setPlanModule(a, context.plan.id, "ATTENDANCE", { isIncluded: false }), "SUBSCRIPTION_PLAN_MODULE_CHANGE_DENIED"],
      ["setSubscription", (a) => service.setSubscription(a, context.org.id, { planId: context.plan.id }), "SUBSCRIPTION_CHANGE_DENIED"],
      ["setSubscriptionStatus", (a) => service.setSubscriptionStatus(a, context.org.id, { status: "SUSPENDED", reason: BODY }), "SUBSCRIPTION_STATUS_CHANGE_DENIED"],
      ["setModuleEnabled", (a) => service.setModuleEnabled(a, context.org.id, "ATTENDANCE", { isEnabled: true }), "ORGANIZATION_MODULE_CHANGE_DENIED"],
      ["grantException", (a) => service.grantException(a, context.org.id, "ATTENDANCE", { reason: BODY }), "MODULE_EXCEPTION_GRANT_DENIED"],
      ["revokeException", (a) => service.revokeException(a, context.org.id, "ATTENDANCE", { reason: BODY }), "MODULE_EXCEPTION_REVOKE_DENIED"],
      ["listCatalog", (a) => service.listCatalog(a), "MODULE_CATALOG_READ_DENIED"],
      ["listPlans", (a) => service.listPlans(a), "SUBSCRIPTION_PLAN_LIST_DENIED"],
      ["getSubscription", (a) => service.getSubscription(a, context.org.id), "SUBSCRIPTION_READ_DENIED"],
      ["listModules", (a) => service.listModules(a, context.org.id), "ORGANIZATION_MODULES_READ_DENIED"],
      ["getSubscriptionHistory", (a) => service.getSubscriptionHistory(a, context.org.id, { page: 1, limit: 20 }), "SUBSCRIPTION_HISTORY_READ_DENIED"],
      ["getModuleHistory", (a) => service.getModuleHistory(a, context.org.id, "ATTENDANCE", { page: 1, limit: 20 }), "MODULE_HISTORY_READ_DENIED"],
      ["listExceptions", (a) => service.listExceptions(a, context.org.id, "ATTENDANCE", { page: 1, limit: 20, status: "all" }), "MODULE_EXCEPTIONS_READ_DENIED"],
    ];
    const actorOf = (user) => ({ id: user.id, role: user.role, organizationId: user.organizationId });

    test("an ADMIN, a MANAGER and an EMPLOYEE calling any platform service: 403, a *_DENIED row naming the rule NOT_A_PLATFORM_ADMIN, the organization of the CALLER, no before, no after, no body - and nothing changed", async () => {
      const context = { org: w.organization, plan: (await ok(api.createPlan(["ATTENDANCE"]))).body };
      for (const user of [w.admin, w.manager, w.employee]) {
        const actor = actorOf(user);
        for (const [name, call, action] of OPERATIONS(context)) {
          const before = await snapshot();
          let refusal;
          try {
            await call(actor);
          } catch (err) {
            refusal = err;
          }
          assert.equal(refusal?.status, 403, `${user.role} ${name}`);
          assert.equal(await snapshot(), before, `${user.role} ${name}: nothing changed`);

          const row = (await rowsOf({ action, actorId: user.id })).at(-1);
          assert.ok(row, `${user.role} ${name}: the refusal is on the trail (${action})`);
          assert.equal(row.reason, "NOT_A_PLATFORM_ADMIN", "reason = the NAME of the rule");
          assert.match(row.reason, /^[A-Z][A-Z_]+$/, "a name, never a sentence");
          assert.equal(row.organizationId, user.organizationId, "the organization of the CALLER");
          assert.equal(row.entityId, user.id);
          assert.equal(row.before, null, "no before: the refusal changed nothing");
          assert.equal(row.after, null, "no after: nothing of the request is copied");
          assert.deepEqual(leaks(row, [BODY, user.token]), []);
        }
      }
      assert.ok(!JSON.stringify(await rowsOf()).includes(BODY), "the body of a refused request is nowhere in the trail");
    });

    test("the SUPER_ADMIN is refused the organization-scoped read (getOwnSubscription), and so are a MANAGER and an EMPLOYEE: *_DENIED / NOT_AN_ORGANIZATION_ADMIN", async () => {
      for (const user of [sa(), w.manager, w.employee]) {
        let refusal;
        try {
          await service.getOwnSubscription(actorOf(user));
        } catch (err) {
          refusal = err;
        }
        assert.equal(refusal?.status, 403, user.role);
        const row = (await rowsOf({ action: "OWN_SUBSCRIPTION_READ_DENIED", actorId: user.id })).at(-1);
        assert.ok(row, `${user.role}: on the trail`);
        assert.equal(row.reason, "NOT_AN_ORGANIZATION_ADMIN");
        assert.equal(row.organizationId, user.organizationId ?? null, "the organization of the caller (none for the platform identity)");
        assert.deepEqual([row.before, row.after], [null, null]);
      }
    });

    test("a refusal at the ROUTE (the wrong role for the whole endpoint) never reaches the policy: it writes no row and changes nothing", async () => {
      const before = await snapshot();
      const auditBefore = await countOf("AuditLog");
      for (const user of [w.admin, w.manager, w.employee]) {
        for (const [method, route, body] of [
          ["patch", "/api/modules/ATTENDANCE", { name: BODY }],
          ["post", "/api/subscription-plans", { code: "ROUTE_DENIED", name: BODY, moduleCodes: [] }],
          ["put", `/api/organizations/${w.organization.id}/subscription`, { planId: null }],
          ["patch", `/api/organizations/${w.organization.id}/subscription`, { status: "SUSPENDED", reason: BODY }],
          ["put", `/api/organizations/${w.organization.id}/modules/ATTENDANCE`, { isEnabled: false }],
          ["post", `/api/organizations/${w.organization.id}/modules/ATTENDANCE/exception`, { reason: BODY }],
          ["get", `/api/organizations/${w.organization.id}/subscription/history`],
        ]) {
          assert.equal((await h.req(user, method, route, body)).status, 403, `${user.role} ${method} ${route}`);
        }
      }
      for (const user of [sa(), w.manager, w.employee]) assert.equal((await h.req(user, "get", "/api/subscription")).status, 403, `${user.role} GET /api/subscription`);
      assert.equal(await snapshot(), before);
      assert.equal(await countOf("AuditLog"), auditBefore, "the route's own 403 is not a decision of the policy: no row");
    });
  });

  // =================================================================================================================================================
  describe("the trail cannot be changed", () => {
    test("the APPLICATION role can add to the trail and read it - and cannot UPDATE, DELETE or TRUNCATE it, nor switch its trigger off", async () => {
      const org = await bareOrg();
      await ok(api.assign(org, (await ok(api.createPlan([]))).body.id));
      assert.ok((await countOf("AuditLog", `"action" = 'ORGANIZATION_SUBSCRIPTION_ASSIGNED'`)) >= 1);
      const runtime = h.runtimeClient("subscription-audit-append-only");
      for (const statement of [
        `UPDATE "AuditLog" SET "reason" = 'tampered' WHERE "action" LIKE 'ORGANIZATION_SUBSCRIPTION_%'`,
        `UPDATE "AuditLog" SET "after" = '{}'::jsonb WHERE "entity" = 'OrganizationSubscription'`,
        `DELETE FROM "AuditLog" WHERE "entity" IN ('OrganizationSubscription', 'OrganizationModule', 'SubscriptionPlan', 'Module')`,
        `TRUNCATE "AuditLog"`,
        `ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_append_only"`,
        `DROP TRIGGER "AuditLog_append_only" ON "AuditLog"`,
      ]) {
        const failure = await h.failure(runtime.$executeRawUnsafe(statement));
        assert.equal(failure?.code, "42501", `${statement}: ${failure?.message ?? "it succeeded"}`);
      }
      assert.equal((await runtime.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "AuditLog"`))[0].n >= 1, true, "reading it is allowed");
      assert.equal(await countOf("AuditLog", `"reason" = 'tampered'`), 0);
    });

    test("even the OWNER role cannot UPDATE or DELETE an audit row of this model: the trigger AuditLog_append_only refuses it for everybody", async () => {
      const org = await bareOrg();
      await ok(api.grant(org));
      await ok(api.patchCatalog({ description: "Described for the trail" }));
      const total = await countOf("AuditLog");
      for (const statement of [
        `UPDATE "AuditLog" SET "reason" = 'tampered' WHERE "action" = 'MODULE_EXCEPTION_GRANTED'`,
        `UPDATE "AuditLog" SET "action" = 'NOTHING_HAPPENED' WHERE "action" = 'MODULE_UPDATED'`,
        `DELETE FROM "AuditLog" WHERE "action" IN ('MODULE_EXCEPTION_GRANTED', 'MODULE_UPDATED')`,
      ]) {
        const failure = await h.failure(h.exec(statement));
        assert.ok(failure, `${statement} must be refused`);
        assert.equal(failure.code, "42501", statement);
        assert.match(failure.message, /AuditLog is append-only/, statement);
      }
      assert.equal(await countOf("AuditLog"), total, "no row was removed");
      assert.equal(await countOf("AuditLog", `"reason" = 'tampered' OR "action" = 'NOTHING_HAPPENED'`), 0, "no row was changed");
    });

    test("and so is the EXCEPTION itself, the record behind its rows: never deleted, revoked once, nothing else about it changes - for the owner role as well", async () => {
      const org = await bareOrg();
      const granted = await ok(api.grant(org));
      const deletion = await h.failure(h.exec(`DELETE FROM "OrganizationModuleException" WHERE "id" = $1`, granted.body.id));
      assert.equal(deletion?.code, "23514", deletion?.message);
      const edit = await h.failure(h.exec(`UPDATE "OrganizationModuleException" SET "reason" = 'rewritten' WHERE "id" = $1`, granted.body.id));
      assert.equal(edit?.code, "23514", edit?.message);
      await ok(api.revoke(org));
      const again = await h.failure(h.exec(`UPDATE "OrganizationModuleException" SET "revokeReason" = 'rewritten' WHERE "id" = $1`, granted.body.id));
      assert.equal(again?.code, "23514", again?.message);
      assert.equal((await one(`SELECT "reason" FROM "OrganizationModuleException" WHERE "id" = $1`, granted.body.id)).reason, REASON);
    });
  });

  // =================================================================================================================================================
  describe("the history endpoints answer with exactly the audit rows of that organization and module - nobody else's", () => {
    // Two modules (the second one is added to the catalog by the OWNER role, as a release would) and two organizations that do the same things.
    async function twoOrganizationsTwoModules() {
      await h.exec(`INSERT INTO "Module" ("id", "code", "name", "description", "updatedAt") VALUES (gen_random_uuid()::text, 'PAYROLL', 'Payroll', 'Payroll and payslips', now())`);
      const plan = (await ok(api.createPlan(["ATTENDANCE", "PAYROLL"]))).body;
      const a = await bareOrg("History A");
      const b = await bareOrg("History B");
      for (const org of [a, b]) {
        await ok(api.assign(org, plan.id));
        await ok(api.enable(org, true, "ATTENDANCE"));
      }
      await ok(api.enable(a, true, "PAYROLL"));
      await ok(api.enable(a, false, "ATTENDANCE"));
      await ok(api.status(a, "SUSPENDED"));
      await ok(api.status(a, "ACTIVE", "Paid"));
      await ok(api.enable(a, true, "ATTENDANCE"));
      await ok(api.grant(a, "First pilot", "PAYROLL"));
      await ok(api.revoke(a, "First pilot ended", "PAYROLL"));
      await ok(api.grant(a, "Second pilot", "PAYROLL"));
      await ok(api.enable(b, false, "ATTENDANCE"));
      await ok(api.status(b, "SUSPENDED", "B is suspended"));
      return { a, b, plan };
    }
    const newestFirst = (rows) => [...rows].reverse();

    test("the SUBSCRIPTION history of an organization is exactly its audit rows of that entity, newest first, with the actor - and none of the other organization's", async () => {
      const { a, b } = await twoOrganizationsTwoModules();
      const history = await ok(h.req(sa(), "get", `/api/organizations/${a.id}/subscription/history`), [200]);
      const expected = newestFirst(await rowsOf({ organizationId: a.id, entity: "OrganizationSubscription" }));
      assert.deepEqual(history.body.data.map((r) => r.id), expected.map((r) => r.id), "exactly the rows, in the order newest first");
      assert.equal(history.body.meta.total, expected.length);
      assert.deepEqual(history.body.data.map((r) => r.action), ["ORGANIZATION_SUBSCRIPTION_REACTIVATED", "ORGANIZATION_SUBSCRIPTION_SUSPENDED", "ORGANIZATION_SUBSCRIPTION_ASSIGNED"]);
      const otherIds = new Set((await rowsOf({ organizationId: b.id })).map((r) => r.id));
      assert.ok(history.body.data.every((r) => !otherIds.has(r.id)), "nothing of the other organization");
      for (const entry of history.body.data) {
        assert.deepEqual(Object.keys(entry).sort(), ["action", "actor", "after", "before", "createdAt", "id", "reason"], "the shape: no request id, no address");
        assert.deepEqual(entry.actor, { id: sa().id, name: sa().name });
      }
      const reactivated = history.body.data[0];
      assert.deepEqual([reactivated.before.status, reactivated.after.status, reactivated.reason], ["SUSPENDED", "ACTIVE", "Paid"]);
    });

    test("the history is PAGED without losing or repeating a row", async () => {
      const { a } = await twoOrganizationsTwoModules();
      const everything = (await h.req(sa(), "get", `/api/organizations/${a.id}/subscription/history?limit=100`)).body.data.map((r) => r.id);
      assert.equal(everything.length, 3);
      const pages = [];
      for (const page of [1, 2]) {
        const res = await h.req(sa(), "get", `/api/organizations/${a.id}/subscription/history?limit=2&page=${page}`);
        assert.equal(res.body.meta.total, 3);
        pages.push(...res.body.data.map((r) => r.id));
      }
      assert.deepEqual(pages, everything);
    });

    test("the MODULE history of one module is exactly the rows of THAT module of THAT organization: not the other module's, not the other organization's", async () => {
      const { a, b } = await twoOrganizationsTwoModules();
      for (const code of ["ATTENDANCE", "PAYROLL"]) {
        const res = await h.req(sa(), "get", `/api/organizations/${a.id}/modules/${code}/history`);
        assert.equal(res.status, 200, label(res));
        const expected = newestFirst((await rowsOf({ organizationId: a.id, entity: "OrganizationModule" })).filter((r) => r.after?.moduleCode === code || r.before?.moduleCode === code));
        assert.ok(expected.length >= 1);
        assert.deepEqual(res.body.data.map((r) => r.id), expected.map((r) => r.id), `${code}: exactly its rows, newest first`);
        assert.ok(res.body.data.every((r) => r.after.moduleCode === code), `${code}: no other module's row`);
        assert.equal(res.body.meta.total, expected.length);
      }
      const attendance = (await h.req(sa(), "get", `/api/organizations/${a.id}/modules/ATTENDANCE/history`)).body.data;
      assert.deepEqual(attendance.map((r) => r.action), ["ORGANIZATION_MODULE_ENABLED", "ORGANIZATION_MODULE_DISABLED", "ORGANIZATION_MODULE_ENABLED"]);
      const bIds = new Set((await rowsOf({ organizationId: b.id })).map((r) => r.id));
      assert.ok(attendance.every((r) => !bIds.has(r.id)), "nothing of the other organization");
      const bHistory = (await h.req(sa(), "get", `/api/organizations/${b.id}/modules/ATTENDANCE/history`)).body.data;
      assert.deepEqual(bHistory.map((r) => r.action), ["ORGANIZATION_MODULE_DISABLED", "ORGANIZATION_MODULE_ENABLED"]);
    });

    test("the EXCEPTION history is exactly the rows of that organization and module: the whole history by default, only the active one on request, newest first, with who and why", async () => {
      const { a, b } = await twoOrganizationsTwoModules();
      await ok(api.grant(b, "B's own pilot", "PAYROLL"));
      const all = await h.req(sa(), "get", `/api/organizations/${a.id}/modules/PAYROLL/exceptions`);
      const stored = await h.sql(
        `SELECT e."id", e."reason", e."revokeReason", e."revokedAt" FROM "OrganizationModuleException" e JOIN "Module" m ON m."id" = e."moduleId" WHERE e."organizationId" = $1 AND m."code" = 'PAYROLL' ORDER BY e."createdAt" DESC, e."id" DESC`,
        a.id,
      );
      assert.deepEqual(all.body.data.map((r) => r.id), stored.map((r) => r.id), "exactly the exception rows of that organization and module, newest first");
      assert.equal(all.body.meta.total, 2);
      assert.deepEqual(all.body.data.map((r) => r.reason).sort(), ["First pilot", "Second pilot"]);
      const revoked = all.body.data.find((r) => r.reason === "First pilot");
      assert.deepEqual([revoked.revokeReason, revoked.grantedBy, revoked.revokedBy].map((v) => v?.id ?? v), ["First pilot ended", sa().id, sa().id]);
      assert.ok(revoked.revokedAt);

      const active = await h.req(sa(), "get", `/api/organizations/${a.id}/modules/PAYROLL/exceptions?status=active`);
      assert.deepEqual(active.body.data.map((r) => r.reason), ["Second pilot"]);
      assert.ok(all.body.data.every((r) => r.reason !== "B's own pilot"), "nothing of the other organization");
      assert.equal((await h.req(sa(), "get", `/api/organizations/${a.id}/modules/ATTENDANCE/exceptions`)).body.data.length, 0, "the other module has none");
    });

    test("an unknown organization or module is 404, and an ADMIN of the organization may not read any of the histories (403): they are the platform's", async () => {
      const { a } = await twoOrganizationsTwoModules();
      const unknown = "00000000-0000-4000-8000-000000000000";
      for (const route of [`/api/organizations/${unknown}/subscription/history`, `/api/organizations/${unknown}/modules/ATTENDANCE/history`, `/api/organizations/${unknown}/modules/ATTENDANCE/exceptions`, `/api/organizations/${a.id}/modules/NO_SUCH_MODULE/history`, `/api/organizations/${a.id}/modules/NO_SUCH_MODULE/exceptions`]) {
        assert.equal((await h.req(sa(), "get", route)).status, 404, route);
      }
      const admin = await h.createUser("ADMIN", null, { organizationId: a.id });
      for (const route of [`/api/organizations/${a.id}/subscription/history`, `/api/organizations/${a.id}/modules/ATTENDANCE/history`, `/api/organizations/${a.id}/modules/ATTENDANCE/exceptions`]) {
        assert.equal((await h.req(admin, "get", route)).status, 403, route);
      }
    });
  });

  // =================================================================================================================================================
  describe("what an ADMIN may read about their own organization carries no audit-sensitive detail", () => {
    test("GET /api/subscription shows the plan, the state and the availability - and NOT who changed what, why, or any exception's reason", async () => {
      const plan = (await ok(api.createPlan(["ATTENDANCE"]))).body;
      await ok(api.assign(w.organization, plan.id));
      await ok(api.status(w.organization, "SUSPENDED", "A private reason for the suspension"));
      await ok(api.status(w.organization, "ACTIVE", "Another private reason"));
      await ok(api.grant(w.organization, "A private reason for the exception"));
      const res = await h.req(w.admin, "get", "/api/subscription");
      assert.equal(res.status, 200, label(res));
      assert.deepEqual(Object.keys(res.body).sort(), ["assignedAt", "modules", "plan", "status"]);
      assert.deepEqual(res.body.modules.map((m) => Object.keys(m).sort()), [["code", "effective", "enabled", "entitled", "name"]]);
      const text = JSON.stringify(res.body);
      for (const hidden of ["private reason", sa().id, sa().name, "grantedBy", "assignedBy", w.organization.id]) assert.ok(!text.includes(hidden), `not in the answer: ${hidden}`);
    });
  });
});
