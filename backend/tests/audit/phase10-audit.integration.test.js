// THE AUDIT TRAIL OF PHASE 10. Every sensitive operation of the new model - an organization created with its first ADMIN, the setup completed by the first unit, a plan, a plan assigned,
// a module activated or switched off, an exception granted and revoked, an accidental check-out voided, an employee activated or deactivated by a MANAGER - writes ONE audit row, IN THE
// SAME TRANSACTION as the change, with who did it, to whom, in which organization, and NEVER a secret. A refusal of the policy is a row of its own (action *_DENIED, reason = the name of the
// rule, no body). And the trail itself can be neither rewritten nor shortened: by the application role (no privilege) nor, for UPDATE and DELETE, by anybody (trigger).
//
// "In the same transaction" is proven, not assumed: a deferred constraint trigger, created in the test schema, raises AT COMMIT for chosen actions - after the operation has done all its
// work and written its audit row. If the audit row lived in a transaction of its own, the change would survive the failure (a change without its row); if the change lived in another, the
// row would survive it (a row about a change that never happened). Here neither does: the failure takes both. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

// ---- what must never be in an audit row ------------------------------------------------------------------------------------------------------------
// A key that names a secret is a leak - except the two yes/no flags of utils/audit.js ("a password was changed", "the user must choose a new one"), and only while their value is a boolean.
const SECRET_KEY = /pass|hash|token|secret|credential|authorization|cookie/i;
const BOOLEAN_FLAGS = new Set(["passwordChanged", "mustChangePassword"]);
function leaks(row, plainSecrets = []) {
  const problems = [];
  const walk = (value, where) => {
    if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (SECRET_KEY.test(key) && !(BOOLEAN_FLAGS.has(key) && typeof inner === "boolean")) problems.push(`${where}.${key}: a key that names a secret`);
        walk(inner, `${where}.${key}`);
      }
    } else if (typeof value === "string") {
      if (plainSecrets.some((secret) => value.includes(secret))) problems.push(`${where}: contains a secret that the request carried`);
      if (/^[A-Za-z0-9+/=_.-]{60,}$/.test(value) || /scrypt|\$argon|\$2[aby]\$/i.test(value)) problems.push(`${where}: looks like a hash or a token`);
    }
  };
  walk({ before: row.before, after: row.after, reason: row.reason, action: row.action, entity: row.entity, entityId: row.entityId }, `audit ${row.action}`);
  return problems;
}

describe("Phase 10: the audit trail", () => {
  let w;

  before(async () => {
    await h.start();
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
    w = await seedWorld({ passwords: false });
  });
  afterEach(() => h.exec(`DELETE FROM "_fail_audit"`));

  const sa = () => w.superAdmin;
  const failAt = (action) => h.exec(`INSERT INTO "_fail_audit" ("action") VALUES ($1)`, action);
  const liftFailure = () => h.exec(`DELETE FROM "_fail_audit"`);
  const rowsOf = (where = {}) => h.ctx.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const rowOf = async (where) => {
    const rows = await rowsOf(where);
    assert.equal(rows.length, 1, `exactly one audit row for ${JSON.stringify(where)}, found ${rows.length}`);
    return rows[0];
  };
  const countOf = (table, where = "true") => h.sql(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`).then((r) => r[0].n);
  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const noLeaks = (rows, plain = []) => assert.deepEqual(rows.flatMap((row) => leaks(row, plain)), [], "an audit row carries a secret");
  const createPlan = (code, moduleCodes = ["ATTENDANCE"]) => h.req(sa(), "post", "/api/subscription-plans", { code, name: `Plan ${code}`, moduleCodes });

  // =================================================================================================================================================
  describe("what each sensitive operation writes: who, to whom, where - and no secret", () => {
    test("POST /api/organizations: ORGANIZATION_CREATED and USER_CREATED (the first ADMIN), by the SUPER_ADMIN, inside the new organization, and NO unit row (the organization is born in setup)", async () => {
      const password = "Orga-Secret-77x";
      const res = await h.req(sa(), "post", "/api/organizations", { name: "Fresh Company", admin: { name: "Fresh Admin", email: "fresh.admin@example.com", password } });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const organizationId = res.body.id;
      const adminId = res.body.admin.id;

      const rows = await rowsOf({ organizationId });
      assert.deepEqual(rows.map((r) => r.action).sort(), ["ORGANIZATION_CREATED", "USER_CREATED"], "one row each - and no ORG_UNIT_CREATED: no unit exists yet");

      const created = rows.find((r) => r.action === "ORGANIZATION_CREATED");
      assert.deepEqual([created.entity, created.entityId, created.actorId, created.organizationId], ["Organization", organizationId, sa().id, organizationId]);
      assert.equal(created.after.name, "Fresh Company");
      assert.equal(created.requestId, res.get("x-request-id"), "the row carries the request id of the HTTP request that caused it (the log line of that request correlates)");

      const user = rows.find((r) => r.action === "USER_CREATED");
      assert.deepEqual([user.entity, user.entityId, user.subjectUserId, user.actorId, user.organizationId], ["User", adminId, adminId, sa().id, organizationId]);
      assert.equal(user.after.role, "ADMIN");
      assert.equal(user.after.mustChangePassword, true, "the flag that the password is temporary - a boolean, never the password");
      noLeaks(rows, [password, "fresh.admin@example.com"].slice(0, 1));
      assert.equal(await countOf("OrgUnit", `"organizationId" = '${organizationId}'`), 0);
    });

    test("the first root unit: ORG_UNIT_CREATED and ORGANIZATION_SETUP_COMPLETED, once, by the ADMIN of that organization - and a second unit completes nothing", async () => {
      const organization = await h.createPendingOrganization("Setup Co");
      const admin = await h.createUser("ADMIN", null, { organizationId: organization.id });
      const first = await h.req(admin, "post", "/api/org-units", { name: "Head Office" });
      assert.equal(first.status, 201, JSON.stringify(first.body));

      const unit = await rowOf({ action: "ORG_UNIT_CREATED", organizationId: organization.id });
      assert.deepEqual([unit.entityId, unit.actorId], [first.body.id, admin.id]);
      const setup = await rowOf({ action: "ORGANIZATION_SETUP_COMPLETED", organizationId: organization.id });
      assert.deepEqual([setup.entity, setup.entityId, setup.actorId, setup.organizationId], ["Organization", organization.id, admin.id, organization.id]);
      assert.ok(!Number.isNaN(Date.parse(setup.after.setupCompletedAt)), "the row says WHEN: an ISO date");
      assert.equal(setup.requestId, first.get("x-request-id"));

      assert.equal((await h.req(admin, "post", "/api/org-units", { name: "Second Office" })).status, 201);
      assert.equal(await countOf("AuditLog", `"action" = 'ORGANIZATION_SETUP_COMPLETED'`), 1, "the setup is completed exactly once");
      noLeaks(await rowsOf({ organizationId: organization.id }));
    });

    test("SUBSCRIPTION_PLAN_CREATED: no organization, the SUPER_ADMIN as the actor, the code and the module codes", async () => {
      const plan = (await createPlan("AUDITED_PLAN")).body;
      const row = await rowOf({ action: "SUBSCRIPTION_PLAN_CREATED" });
      assert.deepEqual([row.entity, row.entityId, row.actorId, row.organizationId], ["SubscriptionPlan", plan.id, sa().id, null]);
      assert.deepEqual([row.after.code, row.after.moduleCodes], ["AUDITED_PLAN", ["ATTENDANCE"]]);
      noLeaks([row]);
    });

    test("a plan ASSIGNED (first time) and CHANGED (afterwards): before and after carry the plan CODES; assigning the same plan again writes nothing", async () => {
      const { organization } = await h.createOrganization("Bare Co", "HQ", { modules: false });
      const plan = (await createPlan("FIRST_PLAN")).body;
      const put = (planId) => h.req(sa(), "put", `/api/organizations/${organization.id}/subscription`, { planId });

      assert.equal((await put(plan.id)).status, 200);
      const assigned = await rowOf({ action: "ORGANIZATION_SUBSCRIPTION_ASSIGNED", organizationId: organization.id });
      assert.deepEqual([assigned.entity, assigned.actorId, assigned.before.planCode, assigned.after.planCode], ["OrganizationSubscription", sa().id, null, "FIRST_PLAN"]);

      assert.equal((await put(plan.id)).status, 200, "the same plan again");
      const legacy = (await h.req(sa(), "get", "/api/subscription-plans")).body.data.find((p) => p.code === "LEGACY_FULL");
      assert.equal((await put(legacy.id)).status, 200);
      const changed = await rowOf({ action: "ORGANIZATION_SUBSCRIPTION_CHANGED", organizationId: organization.id });
      assert.deepEqual([changed.before.planCode, changed.after.planCode, changed.actorId], ["FIRST_PLAN", "LEGACY_FULL", sa().id]);
      assert.equal((await rowsOf({ organizationId: organization.id, action: { startsWith: "ORGANIZATION_SUBSCRIPTION" } })).length, 2, "two real changes, two rows - not three");
      noLeaks(await rowsOf({ organizationId: organization.id }));
    });

    test("a module switched OFF and ON: ORGANIZATION_MODULE_DISABLED / _ENABLED with the module code and the state before and after; a repeated request writes nothing", async () => {
      const put = (isEnabled) => h.req(sa(), "put", `/api/organizations/${w.organization.id}/modules/ATTENDANCE`, { isEnabled });
      assert.equal((await put(false)).status, 200);
      assert.equal((await put(false)).status, 200, "off again: no change");
      const off = await rowOf({ action: "ORGANIZATION_MODULE_DISABLED", organizationId: w.organization.id });
      assert.deepEqual([off.entity, off.actorId, off.before, off.after], ["OrganizationModule", sa().id, { moduleCode: "ATTENDANCE", isEnabled: true }, { moduleCode: "ATTENDANCE", isEnabled: false }]);
      assert.equal((await put(true)).status, 200);
      const on = await rowOf({ action: "ORGANIZATION_MODULE_ENABLED", organizationId: w.organization.id });
      assert.deepEqual([on.before.isEnabled, on.after.isEnabled], [false, true]);
      noLeaks(await rowsOf({ organizationId: w.organization.id }));
    });

    test("an exception GRANTED and REVOKED: MODULE_EXCEPTION_GRANTED (its reason) and MODULE_EXCEPTION_REVOKED (the reason of the revocation), by the SUPER_ADMIN, in that organization", async () => {
      const grant = await h.req(sa(), "post", `/api/organizations/${w.organization.id}/modules/ATTENDANCE/exception`, { reason: "Pilot customer: attendance for 2026" });
      assert.equal(grant.status, 201, JSON.stringify(grant.body));
      const revoke = await h.req(sa(), "delete", `/api/organizations/${w.organization.id}/modules/ATTENDANCE/exception`, { reason: "The pilot ended" });
      assert.equal(revoke.status, 200, JSON.stringify(revoke.body));

      const granted = await rowOf({ action: "MODULE_EXCEPTION_GRANTED", organizationId: w.organization.id });
      assert.deepEqual([granted.entity, granted.actorId, granted.after.moduleCode, granted.after.reason], ["OrganizationModuleException", sa().id, "ATTENDANCE", "Pilot customer: attendance for 2026"]);
      const revoked = await rowOf({ action: "MODULE_EXCEPTION_REVOKED", organizationId: w.organization.id });
      assert.deepEqual([revoked.entityId, revoked.after.revokeReason, revoked.before.reason], [granted.entityId, "The pilot ended", "Pilot customer: attendance for 2026"]);
      noLeaks([granted, revoked]);
    });

    test("an accidental check-out: ONE row ATTENDANCE_VOIDED (the employee, the code ACCIDENTAL_CHECK_OUT, when) - and no ATTENDANCE_CHECKED_OUT for it; an ordinary check-out writes the ordinary row", async () => {
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-in")).status, 201);
      const out = await h.req(w.employee, "post", "/api/attendance/check-out");
      assert.equal(out.status, 200, JSON.stringify(out.body));
      assert.equal(out.body.voided, true, "the check-out was within the threshold");

      const voided = await rowOf({ action: "ATTENDANCE_VOIDED", subjectUserId: w.employee.id });
      assert.deepEqual([voided.entity, voided.entityId, voided.actorId, voided.organizationId, voided.reason], ["Attendance", out.body.id, w.employee.id, w.organization.id, "ACCIDENTAL_CHECK_OUT"]);
      assert.equal(voided.after.voidReason, "ACCIDENTAL_CHECK_OUT");
      assert.ok(!Number.isNaN(Date.parse(voided.after.voidedAt)), "the row says when it was voided");
      assert.equal(voided.before.checkOutAt ?? null, null, "before: the session was still open");
      assert.equal(await countOf("AuditLog", `"action" = 'ATTENDANCE_CHECKED_OUT' AND "subjectUserId" = '${w.employee.id}'`), 0);
      assert.equal(await countOf("AuditLog", `"action" = 'ATTENDANCE_CHECKED_IN' AND "subjectUserId" = '${w.employee.id}'`), 1, "the check-in itself is recorded, as always");

      await h.seedSession(w.peer, { checkedInHoursAgo: 3 });
      const ordinary = await h.req(w.peer, "post", "/api/attendance/check-out");
      assert.equal(ordinary.status, 200);
      assert.equal(ordinary.body.voided, false);
      assert.equal((await rowOf({ action: "ATTENDANCE_CHECKED_OUT", subjectUserId: w.peer.id })).actorId, w.peer.id);
      noLeaks(await rowsOf({ organizationId: w.organization.id }));
    });

    test("a MANAGER deactivates and re-activates an employee of their unit: USER_DEACTIVATED / USER_ACTIVATED with the MANAGER as the actor, the sessions revoked, in the organization", async () => {
      const off = await h.req(w.manager, "patch", `/api/users/${w.peer.id}`, { isActive: false });
      assert.equal(off.status, 200, JSON.stringify(off.body));
      const deactivated = await rowOf({ action: "USER_DEACTIVATED", subjectUserId: w.peer.id });
      assert.deepEqual([deactivated.entity, deactivated.entityId, deactivated.actorId, deactivated.organizationId], ["User", w.peer.id, w.manager.id, w.organization.id]);
      assert.deepEqual([deactivated.before.isActive, deactivated.after.isActive, deactivated.after.sessionsRevoked], [true, false, true]);

      assert.equal((await h.req(w.manager, "patch", `/api/users/${w.peer.id}`, { isActive: false })).status, 200, "again: no change");
      assert.equal((await h.req(w.manager, "patch", `/api/users/${w.peer.id}`, { isActive: true })).status, 200);
      const activated = await rowOf({ action: "USER_ACTIVATED", subjectUserId: w.peer.id });
      assert.deepEqual([activated.actorId, activated.before.isActive, activated.after.isActive], [w.manager.id, false, true]);
      assert.equal(await countOf("AuditLog", `"action" IN ('USER_ACTIVATED', 'USER_DEACTIVATED')`), 2, "two real changes, two rows");
      noLeaks(await rowsOf({ subjectUserId: w.peer.id }));
    });

    test("the SUPER_ADMIN's management of ADMIN accounts is audited as well (create, deactivate), without the password", async () => {
      const password = "Admin-Secret-91x";
      const created = await h.req(sa(), "post", "/api/users", { name: "Second Admin", email: "second.admin@example.com", password, role: "ADMIN", organizationId: w.organization.id });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const off = await h.req(sa(), "patch", `/api/users/${created.body.id}`, { isActive: false });
      assert.equal(off.status, 200, JSON.stringify(off.body));
      const rows = await rowsOf({ subjectUserId: created.body.id });
      assert.deepEqual(rows.map((r) => r.action), ["USER_CREATED", "USER_DEACTIVATED"]);
      assert.ok(rows.every((r) => r.actorId === sa().id && r.organizationId === w.organization.id));
      noLeaks(rows, [password]);
    });
  });

  // =================================================================================================================================================
  describe("the audit row and the change are ONE transaction: a failure after the row was written takes both", () => {
    // Each case: the failure is armed for the action; the request fails; NOTHING of the change is left (and no row of the action); the failure is lifted; the same request succeeds
    // and now both exist. That the second half works proves the first half failed because of the injected failure and nothing else.
    test("a MANAGER's deactivation of an employee: the account stays active, its sessions stay valid, no row", async () => {
      const before = await stored(w.peer.id);
      await failAt("USER_DEACTIVATED");
      const res = await h.req(w.manager, "patch", `/api/users/${w.peer.id}`, { isActive: false });
      assert.ok(res.status >= 400, `the request must fail: ${res.status}`);
      const after = await stored(w.peer.id);
      assert.deepEqual([after.isActive, after.tokenVersion], [true, before.tokenVersion], "no change, and no session revoked");
      assert.equal(await countOf("AuditLog", `"action" = 'USER_DEACTIVATED'`), 0);
      assert.equal((await h.req(w.peer, "get", "/api/auth/me")).status, 200, "the employee's token still works");

      await liftFailure();
      assert.equal((await h.req(w.manager, "patch", `/api/users/${w.peer.id}`, { isActive: false })).status, 200);
      assert.equal((await stored(w.peer.id)).isActive, false);
      assert.equal(await countOf("AuditLog", `"action" = 'USER_DEACTIVATED'`), 1);
    });

    test("an organization with its first ADMIN: neither exists afterwards", async () => {
      const body = { name: "Atomic Company", admin: { name: "Atomic Admin", email: "atomic.admin@example.com", password: "Passw0rd-1" } };
      await failAt("ORGANIZATION_CREATED");
      const res = await h.req(sa(), "post", "/api/organizations", body);
      assert.ok(res.status >= 400, `the request must fail: ${res.status}`);
      assert.equal(await countOf("Organization", `"name" = 'Atomic Company'`), 0);
      assert.equal(await countOf("User", `"email" = 'atomic.admin@example.com'`), 0, "and no ADMIN of an organization that does not exist");
      assert.equal(await countOf("AuditLog", `"action" IN ('ORGANIZATION_CREATED', 'USER_CREATED') AND "after"::text LIKE '%Atomic%'`), 0);

      await liftFailure();
      assert.equal((await h.req(sa(), "post", "/api/organizations", body)).status, 201);
      assert.equal(await countOf("Organization", `"name" = 'Atomic Company'`), 1);
    });

    test("the first unit of an organization in setup: the unit is not created and the setup stays open", async () => {
      const organization = await h.createPendingOrganization("Atomic Setup Co");
      const admin = await h.createUser("ADMIN", null, { organizationId: organization.id });
      await failAt("ORGANIZATION_SETUP_COMPLETED");
      const res = await h.req(admin, "post", "/api/org-units", { name: "Head Office" });
      assert.ok(res.status >= 400, `the request must fail: ${res.status}`);
      assert.equal(await countOf("OrgUnit", `"organizationId" = '${organization.id}'`), 0, "no unit");
      assert.equal((await h.sql(`SELECT "setupCompletedAt" FROM "Organization" WHERE "id" = $1`, organization.id))[0].setupCompletedAt, null, "still being set up");
      assert.equal(await countOf("AuditLog", `"organizationId" = '${organization.id}'`), 0, "and not even the row of the unit");
      assert.equal((await h.req(admin, "get", "/api/users")).body.error.code, "ORGANIZATION_SETUP_REQUIRED", "the gate is still up");

      await liftFailure();
      assert.equal((await h.req(admin, "post", "/api/org-units", { name: "Head Office" })).status, 201);
      assert.equal((await h.req(admin, "get", "/api/users")).status, 200);
    });

    test("a plan: it does not exist afterwards", async () => {
      await failAt("SUBSCRIPTION_PLAN_CREATED");
      const res = await createPlan("ATOMIC_PLAN");
      assert.ok(res.status >= 400, `the request must fail: ${res.status}`);
      assert.equal(await countOf("SubscriptionPlan", `"code" = 'ATOMIC_PLAN'`), 0);
      assert.equal(await countOf("PlanModule", `"planId" NOT IN (SELECT "id" FROM "SubscriptionPlan")`), 0, "and none of its modules");

      await liftFailure();
      assert.equal((await createPlan("ATOMIC_PLAN")).status, 201);
      assert.equal(await countOf("SubscriptionPlan", `"code" = 'ATOMIC_PLAN'`), 1);
    });

    test("a plan change: the organization keeps its plan", async () => {
      const plan = (await createPlan("ATOMIC_CHANGE", [])).body;
      await failAt("ORGANIZATION_SUBSCRIPTION_CHANGED");
      const res = await h.req(sa(), "put", `/api/organizations/${w.organization.id}/subscription`, { planId: plan.id });
      assert.ok(res.status >= 400, `the request must fail: ${res.status}`);
      assert.equal((await h.sql(`SELECT p."code" FROM "OrganizationSubscription" s JOIN "SubscriptionPlan" p ON p."id" = s."planId" WHERE s."organizationId" = $1`, w.organization.id))[0].code, "LEGACY_FULL");
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).status, 200, "attendance is still available");

      await liftFailure();
      assert.equal((await h.req(sa(), "put", `/api/organizations/${w.organization.id}/subscription`, { planId: plan.id })).status, 200);
      assert.equal((await h.req(w.employee, "get", "/api/attendance/me")).body.error.code, "MODULE_NOT_AVAILABLE");
    });

    test("a module switched off: it stays on", async () => {
      await failAt("ORGANIZATION_MODULE_DISABLED");
      const res = await h.req(sa(), "put", `/api/organizations/${w.organization.id}/modules/ATTENDANCE`, { isEnabled: false });
      assert.ok(res.status >= 400, `the request must fail: ${res.status}`);
      assert.equal((await h.sql(`SELECT "isEnabled" FROM "OrganizationModule" WHERE "organizationId" = $1`, w.organization.id))[0].isEnabled, true);

      await liftFailure();
      assert.equal((await h.req(sa(), "put", `/api/organizations/${w.organization.id}/modules/ATTENDANCE`, { isEnabled: false })).status, 200);
      assert.equal((await h.sql(`SELECT "isEnabled" FROM "OrganizationModule" WHERE "organizationId" = $1`, w.organization.id))[0].isEnabled, false);
    });

    test("an exception: granted, it would exist; revoked, it would end - the failure leaves exactly the state before", async () => {
      await failAt("MODULE_EXCEPTION_GRANTED");
      const grant = await h.req(sa(), "post", `/api/organizations/${w.organization.id}/modules/ATTENDANCE/exception`, { reason: "Pilot customer" });
      assert.ok(grant.status >= 400, `the grant must fail: ${grant.status}`);
      assert.equal(await countOf("OrganizationModuleException"), 0);

      await liftFailure();
      assert.equal((await h.req(sa(), "post", `/api/organizations/${w.organization.id}/modules/ATTENDANCE/exception`, { reason: "Pilot customer" })).status, 201);
      await failAt("MODULE_EXCEPTION_REVOKED");
      const revoke = await h.req(sa(), "delete", `/api/organizations/${w.organization.id}/modules/ATTENDANCE/exception`, { reason: "The pilot ended" });
      assert.ok(revoke.status >= 400, `the revocation must fail: ${revoke.status}`);
      assert.equal(await countOf("OrganizationModuleException", `"revokedAt" IS NULL`), 1, "it is still active: the revocation did not happen");
    });

    test("a VOIDED check-out: the session is still open, not voided - the employee can still check out", async () => {
      assert.equal((await h.req(w.employee, "post", "/api/attendance/check-in")).status, 201);
      await failAt("ATTENDANCE_VOIDED");
      const res = await h.req(w.employee, "post", "/api/attendance/check-out");
      assert.ok(res.status >= 400, `the request must fail: ${res.status}`);
      const [session] = await h.sql(`SELECT "checkOutAt", "voidedAt", "voidReason" FROM "Attendance" WHERE "userId" = $1`, w.employee.id);
      assert.deepEqual([session.checkOutAt, session.voidedAt, session.voidReason], [null, null, null], "still open, nothing voided");

      await liftFailure();
      const again = await h.req(w.employee, "post", "/api/attendance/check-out");
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.equal(again.body.voided, true);
      assert.equal(await countOf("AuditLog", `"action" = 'ATTENDANCE_VOIDED'`), 1);
    });

    test("an operation that is REFUSED before it writes anything leaves neither the change nor the row of success: a duplicate unit name, a duplicate plan code, a duplicate exception", async () => {
      assert.equal((await h.req(w.admin, "post", "/api/org-units", { name: "Dup Unit" })).status, 201);
      assert.equal((await h.req(w.admin, "post", "/api/org-units", { name: "Dup Unit" })).status, 409);
      assert.equal(await countOf("AuditLog", `"action" = 'ORG_UNIT_CREATED' AND "after"->>'name' = 'Dup Unit'`), 1, "one unit, one row");

      assert.equal((await createPlan("DUP_PLAN", [])).status, 201);
      assert.equal((await createPlan("DUP_PLAN", [])).status, 409);
      assert.equal(await countOf("AuditLog", `"action" = 'SUBSCRIPTION_PLAN_CREATED' AND "after"->>'code' = 'DUP_PLAN'`), 1, "one plan, one row");

      const exception = () => h.req(sa(), "post", `/api/organizations/${w.organization.id}/modules/ATTENDANCE/exception`, { reason: "Pilot customer" });
      assert.equal((await exception()).status, 201);
      assert.equal((await exception()).status, 409);
      assert.equal(await countOf("AuditLog", `"action" = 'MODULE_EXCEPTION_GRANTED' AND "organizationId" = '${w.organization.id}'`), 1, "one exception, one row");
    });
  });

  // =================================================================================================================================================
  describe("a refusal of the policy is a row of its own: who asked, which rule said no - and nothing of the request", () => {
    const denial = async (action, subjectUserId) => rowOf(subjectUserId ? { action, subjectUserId } : { action });
    const assertDenialRow = (row, { actor, rule, organizationId }, plain = []) => {
      assert.equal(row.actorId, actor.id);
      assert.equal(row.reason, rule, "reason = the NAME of the rule that refused it");
      assert.match(row.reason, /^[A-Z][A-Z_]+$/, "a name, never a sentence");
      assert.equal(row.organizationId, organizationId, "the organization of the CALLER");
      assert.equal(row.before, null, "no before: the refusal changed nothing");
      assert.equal(row.after, null, "no after: nothing of the request body is copied");
      assert.ok(row.action.endsWith("_DENIED"));
      assert.deepEqual(leaks(row, plain), []);
      const text = JSON.stringify(row);
      for (const secret of plain) assert.ok(!text.includes(secret), `the row does not contain ${secret}`);
    };

    test("the SUPER_ADMIN asks to create an EMPLOYEE (with a password): USER_CREATE_DENIED / ROLE_NOT_CREATABLE, no organization, no body", async () => {
      const res = await h.req(sa(), "post", "/api/users", { name: "Nobody Special", email: "nobody.special@example.com", password: "Denied-Secret-9x", role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      assert.equal(res.status, 403);
      assertDenialRow(await denial("USER_CREATE_DENIED"), { actor: sa(), rule: "ROLE_NOT_CREATABLE", organizationId: null }, ["Denied-Secret-9x", "nobody.special@example.com", "Nobody Special"]);
    });

    test("an ADMIN asks to create an ADMIN: USER_CREATE_DENIED / PRIVILEGED_ACCOUNT_CREATION", async () => {
      const res = await h.req(w.admin, "post", "/api/users", { name: "Another Admin", email: "another.admin@example.com", password: "Denied-Secret-8x", role: "ADMIN" });
      assert.equal(res.status, 403);
      assertDenialRow(await denial("USER_CREATE_DENIED"), { actor: w.admin, rule: "PRIVILEGED_ACCOUNT_CREATION", organizationId: w.organization.id }, ["Denied-Secret-8x", "another.admin@example.com"]);
    });

    test("an ADMIN asks to change the password of another ADMIN: USER_UPDATE_DENIED / PRIVILEGED_ACCOUNT, the password nowhere in the row", async () => {
      const other = await h.createUser("ADMIN");
      const res = await h.req(w.admin, "patch", `/api/users/${other.id}`, { password: "Denied-Secret-7x" });
      assert.equal(res.status, 403);
      assertDenialRow(await denial("USER_UPDATE_DENIED", other.id), { actor: w.admin, rule: "PRIVILEGED_ACCOUNT", organizationId: w.organization.id }, ["Denied-Secret-7x"]);
      assert.equal((await stored(other.id)).passwordHash, "not-a-real-hash", "and nothing changed");
    });

    test("the SUPER_ADMIN asks to change an employee: USER_UPDATE_DENIED / OPERATIONAL_ACCOUNT (to the platform the account does not exist: 404)", async () => {
      const res = await h.req(sa(), "patch", `/api/users/${w.employee.id}`, { name: "Renamed By The Platform" });
      assert.equal(res.status, 404);
      assertDenialRow(await denial("USER_UPDATE_DENIED", w.employee.id), { actor: sa(), rule: "OPERATIONAL_ACCOUNT", organizationId: null }, ["Renamed By The Platform"]);
    });

    test("a MANAGER asks to deactivate an employee OUTSIDE their unit: USER_UPDATE_DENIED / OUTSIDE_MANAGEMENT_SCOPE - and one that is a manager: NOT_A_MANAGEABLE_ROLE", async () => {
      const outside = await h.req(w.manager, "patch", `/api/users/${w.outsider.id}`, { isActive: false });
      assert.equal(outside.status, 403);
      assertDenialRow(await denial("USER_UPDATE_DENIED", w.outsider.id), { actor: w.manager, rule: "OUTSIDE_MANAGEMENT_SCOPE", organizationId: w.organization.id });

      const manager = await h.req(w.manager, "patch", `/api/users/${w.outsiderManager.id}`, { isActive: false });
      assert.equal(manager.status, 403);
      assertDenialRow(await denial("USER_UPDATE_DENIED", w.outsiderManager.id), { actor: w.manager, rule: "NOT_A_MANAGEABLE_ROLE", organizationId: w.organization.id });
      assert.equal((await stored(w.outsider.id)).isActive, true);
      assert.equal((await stored(w.outsiderManager.id)).isActive, true);
    });

    test("a MANAGER sends isActive together with a password: PRIVILEGE_ESCALATION - the password is not in the row", async () => {
      const res = await h.req(w.manager, "patch", `/api/users/${w.peer.id}`, { isActive: false, password: "Denied-Secret-6x" });
      assert.equal(res.status, 403);
      assertDenialRow(await denial("USER_UPDATE_DENIED", w.peer.id), { actor: w.manager, rule: "PRIVILEGE_ESCALATION", organizationId: w.organization.id }, ["Denied-Secret-6x"]);
      assert.equal((await stored(w.peer.id)).isActive, true);
    });

    test("a refusal at the ROUTE (the wrong role for the whole endpoint) never reaches the policy: it writes no row, and changes nothing", async () => {
      const before = await countOf("AuditLog");
      assert.equal((await h.req(w.employee, "post", "/api/users", { name: "Not Allowed", email: "not.allowed@example.com", password: "Denied-Secret-5x", role: "EMPLOYEE" })).status, 403);
      assert.equal((await h.req(w.manager, "delete", `/api/users/${w.peer.id}`)).status, 403);
      assert.equal(await countOf("AuditLog"), before, "the route's own 403 is not a decision of the policy");
    });
  });

  // =================================================================================================================================================
  describe("nothing of any operation above is a secret - and the trail cannot be changed", () => {
    test("the scanner is not blind: it flags a password, a hash, a token, a key that names a secret, a secret the request carried - and lets the two boolean flags through", () => {
      assert.ok(leaks({ action: "X", after: { password: "p" } }).length, "a key named password");
      assert.ok(leaks({ action: "X", after: { passwordHash: "abc" } }).length, "a key named passwordHash");
      assert.ok(leaks({ action: "X", before: { nested: { resetToken: "t" } } }).length, "a nested token key");
      assert.ok(leaks({ action: "X", after: { note: "scrypt$16384$abcdef" } }).length, "a value that looks like a hash");
      assert.ok(leaks({ action: "X", reason: "see Plain-Secret-1x" }, ["Plain-Secret-1x"]).length, "a secret of the request in the reason");
      assert.ok(leaks({ action: "X", after: { jwt: "a".repeat(80) } }).length, "a long opaque string");
      assert.deepEqual(leaks({ action: "X", after: { mustChangePassword: true, passwordChanged: false } }), [], "the two yes/no flags are allowed");
      assert.ok(leaks({ action: "X", after: { mustChangePassword: "hunter2" } }).length, "but only while the value is a boolean");
    });

    test("after a whole day of sensitive operations, no audit row of the installation carries a password, a hash, a token or the like", async () => {
      const secrets = ["Day-Secret-Org-1x", "Day-Secret-Admin-2x", "Day-Secret-Reset-3x"];
      await h.req(sa(), "post", "/api/organizations", { name: "Day Company", admin: { name: "Day Admin", email: "day.admin@example.com", password: secrets[0] } });
      await h.req(sa(), "post", "/api/users", { name: "Day Second Admin", email: "day.second@example.com", password: secrets[1], role: "ADMIN", organizationId: w.organization.id });
      await h.req(w.admin, "post", "/api/users", { name: "Day Employee", email: "day.employee@example.com", password: secrets[2], role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      await h.req(w.admin, "patch", `/api/users/${w.peer.id}`, { password: secrets[2], isActive: true });
      await h.req(w.manager, "patch", `/api/users/${w.employee.id}`, { isActive: false });
      await h.req(w.employee, "post", "/api/attendance/check-in");
      await h.req(sa(), "put", `/api/organizations/${w.organization.id}/modules/ATTENDANCE`, { isEnabled: false });
      await h.req(w.admin, "post", "/api/users", { name: "Denied", email: "denied@example.com", password: secrets[0], role: "ADMIN" });

      const all = await rowsOf();
      assert.ok(all.length >= 8, `a day's work leaves rows (${all.length})`);
      assert.deepEqual(all.flatMap((row) => leaks(row, secrets)), [], "an audit row carries a secret");
      const text = JSON.stringify(all);
      for (const secret of secrets) assert.ok(!text.includes(secret), `${secret} is nowhere in the trail`);
    });

    test("the APPLICATION role can add to the trail and read it - and cannot UPDATE, DELETE or TRUNCATE it, nor switch its trigger off", async () => {
      await h.req(sa(), "post", "/api/subscription-plans", { code: "TRAIL_PLAN", name: "Trail", moduleCodes: [] });
      assert.ok((await countOf("AuditLog")) >= 1);
      const runtime = h.runtimeClient("phase10-audit-append-only");
      for (const statement of [
        `UPDATE "AuditLog" SET "reason" = 'tampered'`,
        `UPDATE "AuditLog" SET "after" = '{}'::jsonb`,
        `DELETE FROM "AuditLog"`,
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

    test("even the OWNER role cannot UPDATE or DELETE an audit row: the trigger AuditLog_append_only refuses it for everybody", async () => {
      await h.req(sa(), "post", "/api/subscription-plans", { code: "TRAIL_PLAN_2", name: "Trail", moduleCodes: [] });
      const total = await countOf("AuditLog");
      for (const statement of [`UPDATE "AuditLog" SET "reason" = 'tampered'`, `UPDATE "AuditLog" SET "action" = 'NOTHING_HAPPENED'`, `DELETE FROM "AuditLog"`]) {
        const failure = await h.failure(h.exec(statement));
        assert.ok(failure, `${statement} must be refused`);
        assert.equal(failure.code, "42501", statement);
        assert.match(failure.message, /AuditLog is append-only/, statement);
      }
      assert.equal(await countOf("AuditLog"), total, "no row was removed");
      assert.equal(await countOf("AuditLog", `"reason" = 'tampered' OR "action" = 'NOTHING_HAPPENED'`), 0, "no row was changed");
    });
  });
});
