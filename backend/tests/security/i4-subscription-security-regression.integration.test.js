// I4 AND THE SUBSCRIPTION / MODULE SECURITY RULES: a regression suite across routes, services and the database.
//
// I4 (approved): assigning or changing a subscription plan NEVER activates a module. Three facts stay separate - ENTITLEMENT (the plan, or an exception), ACTIVATION (a SUPER_ADMIN
// switched the module on for the Organization: OrganizationModule.isEnabled) and AVAILABILITY (both) - and nothing but an explicit SUPER_ADMIN activation sets the second one.
//
// EVERY CODE PATH THAT COULD SET OrganizationModule.isEnabled = true, and the verdict of the inspection (the tests below prove each verdict, they do not repeat it):
//   1. PUT /api/organizations/:id/modules/:code        subscriptions.service.setModuleEnabled   the ONE request path. SUPER_ADMIN only (route + assertPlatformAdmin), refused unless the
//                                                       database says the Organization is entitled (isModuleEntitled + the trigger OrganizationModule_activation_requires_entitlement).
//   2. prisma/seed.js -> utils/organization.ensureInstallationOrganization                        the first-run seed of an installation that has NO Organization: plan LEGACY_FULL and its
//                                                       modules activated (the documented legacy default). No request reaches it; with an Organization present it writes nothing.
//   3. tests/support/db.js grantModules                the test fixtures' copy of (2). Not production code.
//   NOT writers (each proven below by a before / after comparison of every OrganizationModule row): PUT /subscription (assign, change, remove), PATCH /subscription (suspend,
//   reactivate), PUT /subscription-plans/:id/modules/:code (entitlement), plan create / update / deactivate / reactivate, catalog update (withdraw / re-offer), exception grant and revoke,
//   POST / PATCH / DELETE /api/organizations (onboarding, deactivation, reactivation), the attendance module including its cleanup job (closeStaleSessions), the SQL functions
//   organization_module_entitled / _effective (STABLE, read-only) and every trigger on the six subscription tables (guards: they only RAISE or return).
//
// Authorization, identifiers and atomicity (not repeated from tests/subscriptions/*, which already prove the role x route matrix, the service-level refusals and the audit rows):
//   mass assignment on every write endpoint, hostile and confused identifiers, uniform answers to refused callers on the WRITE methods, header / query manipulation of GET /api/subscription,
//   malformed actors handed to the services, a failing audit write undoing each I4-relevant operation, and I4 under concurrency (the Organization row locks).
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const h = require("../support/db");
const { PASSWORD, seedWorld, seedOtherOrganization } = require("../support/world");

const MODULE = "MODULE_NOT_AVAILABLE";
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
const SLOW = { timeout: 120_000 };

describe("I4 and the subscription security rules", () => {
  let w; // the Organization of the tests: LEGACY_FULL and ATTENDANCE activated (the legacy default)
  let other; // a second, independent Organization in the same legacy state
  let service;
  let attendance;
  let seed;
  let planCounter = 0;

  before(async () => {
    await h.start();
    service = require(path.join(h.ROOT, "src", "modules", "subscriptions", "subscriptions.service.js"));
    attendance = require(path.join(h.ROOT, "src", "modules", "attendance", "attendance.service.js"));
    seed = require(path.join(h.ROOT, "src", "utils", "organization.js"));
    // "a failing audit write undoes the operation": the failure that happens AT COMMIT, after the audit row was written, for the actions listed in "_fail_audit" (the technique of
    // tests/subscriptions/audit.integration.test.js).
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
    await h.reset(); // empties the Organizations and with them every subscription / activation / exception row; the catalog stays
    // what an earlier test did to the catalog is undone (the owner role can; the application role can never delete a plan)
    await h.exec(`DELETE FROM "PlanModule" WHERE "planId" IN (SELECT "id" FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL')`);
    await h.exec(`DELETE FROM "SubscriptionPlan" WHERE "code" <> 'LEGACY_FULL'`);
    await h.exec(`DELETE FROM "Module" WHERE "code" <> 'ATTENDANCE'`);
    await h.exec(`UPDATE "Module" SET "isActive" = true`);
    await h.exec(`UPDATE "SubscriptionPlan" SET "isActive" = true`);
    await h.exec(`UPDATE "PlanModule" SET "isActive" = true`);
    // a SECOND optional module, so that "a plan with MORE modules" and "a module nobody activated" exist (the catalog is managed by releases; a release that adds one does exactly this)
    await h.exec(`INSERT INTO "Module" ("id", "code", "name", "description", "updatedAt") VALUES ($1, 'REPORTS', 'Reports', 'A second optional module', now())`, crypto.randomUUID());
    w = await seedWorld({ passwords: false });
    other = await seedOtherOrganization({ passwords: false });
  });
  afterEach(() => h.exec(`DELETE FROM "_fail_audit"`));

  // ---- helpers ----------------------------------------------------------------------------------------------------------------------------------------
  const sa = () => w.superAdmin;
  const failAt = (action) => h.exec(`INSERT INTO "_fail_audit" ("action") VALUES ($1)`, action);
  const liftFailure = () => h.exec(`DELETE FROM "_fail_audit"`);
  const actorOf = async (user) => {
    const row = await h.ctx.prisma.user.findUnique({ where: { id: user.id } });
    return { id: row.id, role: row.role, organizationId: row.organizationId, orgUnitId: row.orgUnitId, isActive: row.isActive, mustChangePassword: row.mustChangePassword };
  };

  const api = {
    createPlan: (moduleCodes = ["ATTENDANCE"], extra = {}) => {
      planCounter += 1;
      return h.req(sa(), "post", "/api/subscription-plans", { code: `I4_PLAN_${planCounter}`, name: `I4 plan ${planCounter}`, moduleCodes, ...extra });
    },
    patchPlan: (plan, body) => h.req(sa(), "patch", `/api/subscription-plans/${plan.id}`, body),
    planModule: (plan, isIncluded, code = "ATTENDANCE") => h.req(sa(), "put", `/api/subscription-plans/${plan.id}/modules/${code}`, { isIncluded }),
    patchCatalog: (body, code = "ATTENDANCE") => h.req(sa(), "patch", `/api/modules/${code}`, body),
    assign: (org, planId) => h.req(sa(), "put", `/api/organizations/${org.id ?? org}/subscription`, { planId }),
    status: (org, status, reason = "I4 regression: payment overdue") => h.req(sa(), "patch", `/api/organizations/${org.id ?? org}/subscription`, { status, reason }),
    enable: (org, isEnabled, code = "ATTENDANCE") => h.req(sa(), "put", `/api/organizations/${org.id ?? org}/modules/${code}`, { isEnabled }),
    grant: (org, code = "ATTENDANCE", reason = "I4 regression: pilot customer") => h.req(sa(), "post", `/api/organizations/${org.id ?? org}/modules/${code}/exception`, { reason }),
    revoke: (org, code = "ATTENDANCE", reason = "I4 regression: the pilot ended") => h.req(sa(), "delete", `/api/organizations/${org.id ?? org}/modules/${code}/exception`, { reason }),
    patchOrganization: (org, body) => h.req(sa(), "patch", `/api/organizations/${org.id ?? org}`, body),
  };
  async function ok(promise, statuses = [200, 201]) {
    const res = await promise;
    assert.ok(statuses.includes(res.status), `expected ${statuses.join("/")}, got ${res.status} ${JSON.stringify(res.body).slice(0, 220)}`);
    return res;
  }
  const newPlan = async (moduleCodes) => (await ok(api.createPlan(moduleCodes), [201])).body;

  // An operational Organization with NO subscription and nothing activated (what a SUPER_ADMIN starts from), with one person of each role.
  async function bareWorld(name = "Bare Company") {
    const { organization, unit } = await h.createOrganization(name, "HQ", { modules: false });
    return {
      organization,
      unit,
      admin: await h.createUser("ADMIN", null, { organizationId: organization.id }),
      manager: await h.createUser("MANAGER", unit.id),
      employee: await h.createUser("EMPLOYEE", unit.id),
    };
  }

  // EVERY OrganizationModule row of the installation, whole (id, organization, module, isEnabled, createdAt, updatedAt, activatedAt, changedById): a string that must not change.
  const ACTIVATION_SQL = `SELECT om.*, m."code" AS "moduleCode" FROM "OrganizationModule" om JOIN "Module" m ON m."id" = om."moduleId"`;
  const activations = async () => JSON.stringify(await h.sql(`${ACTIVATION_SQL} ORDER BY om."organizationId", m."code"`));
  const activationsOf = async (organizationId) => JSON.stringify(await h.sql(`${ACTIVATION_SQL} WHERE om."organizationId" = $1 ORDER BY m."code"`, organizationId));
  const enabledRows = async (organizationId) => (await h.sql(`SELECT count(*)::int AS n FROM "OrganizationModule" WHERE "organizationId" = $1 AND "isEnabled"`, organizationId))[0].n;
  const auditCount = async (action, organizationId) =>
    (await h.sql(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "action" = $1 AND ($2::text IS NULL OR "organizationId" = $2)`, action, organizationId ?? null))[0].n;
  const eventsOf = async (organizationId) =>
    (await h.sql(`SELECT "action" FROM "AuditLog" WHERE "organizationId" = $1 AND "action" NOT LIKE '%DENIED' ORDER BY "createdAt", "id"`, organizationId)).map((r) => r.action);

  const S = (entitled, enabled, effective) => ({ entitled, enabled, effective });
  const OFF = S(false, false, false);
  // The verdicts of the DATABASE for both modules of one Organization, and the same through the API (SUPER_ADMIN's module list; the ADMIN's own view when given): all three must agree
  // with what the test expects. This is how "entitled but NOT activated => not available" and "activated but no longer entitled => not available" are asserted.
  async function expectState(organizationId, expected, admin = null) {
    const rows = await h.sql(
      `SELECT m."code", "organization_module_entitled"($1, m."code") AS "entitled", COALESCE(om."isEnabled", false) AS "enabled", "organization_module_effective"($1, m."code") AS "effective"
         FROM "Module" m LEFT JOIN "OrganizationModule" om ON om."moduleId" = m."id" AND om."organizationId" = $1 ORDER BY m."code"`,
      organizationId,
    );
    const sql = Object.fromEntries(rows.map((r) => [r.code, S(r.entitled, r.enabled, r.effective)]));
    assert.deepEqual(sql, expected, "the database's verdicts");
    const listed = (await ok(h.req(sa(), "get", `/api/organizations/${organizationId}/modules`))).body.data;
    assert.deepEqual(Object.fromEntries(listed.map((m) => [m.code, S(m.entitled, m.enabled, m.effective)])), expected, "the SUPER_ADMIN's view");
    if (admin) {
      const own = (await ok(h.req(admin, "get", "/api/subscription"))).body.modules;
      assert.deepEqual(Object.fromEntries(own.map((m) => [m.code, S(m.entitled, m.enabled, m.effective)])), expected, "the ADMIN's own view");
    }
  }

  // Every optional route of attendance, for every role that may call it, answers 403 MODULE_NOT_AVAILABLE and records nothing.
  async function assertGated(world) {
    const before = await h.snapshot({ ignoreDenials: true });
    for (const [label, user, method, route, body] of [
      ["EMPLOYEE check-in", world.employee, "post", "/api/attendance/check-in"],
      ["EMPLOYEE check-out", world.employee, "post", "/api/attendance/check-out"],
      ["EMPLOYEE own list", world.employee, "get", "/api/attendance/me"],
      ["MANAGER check-in", world.manager, "post", "/api/attendance/check-in"],
      ["MANAGER own list", world.manager, "get", "/api/attendance/me"],
      ["MANAGER team list", world.manager, "get", "/api/attendance"],
      ["ADMIN list", world.admin, "get", "/api/attendance"],
      ["ADMIN correction", world.admin, "patch", `/api/attendance/${UNKNOWN_ID}`, { checkOutAt: "2026-01-01T00:00:00Z", reason: "gate check" }],
    ]) {
      const res = await h.req(user, method, route, body);
      assert.equal(res.status, 403, `${label}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, MODULE, label);
    }
    assert.equal(await h.snapshot({ ignoreDenials: true }), before, "a refused request changes nothing");
  }
  async function assertAvailable(world) {
    assert.equal((await h.req(world.employee, "get", "/api/attendance/me")).status, 200);
    assert.equal((await h.req(world.admin, "get", "/api/attendance")).status, 200);
  }

  // EVERYTHING the subscription system stores or audits: compare before and after to prove that a refused request changed nothing (a refusal may be audited: *_DENIED rows are left out).
  const platformState = async () => {
    const p = h.ctx.prisma;
    return JSON.stringify({
      modules: await p.module.findMany({ orderBy: { id: "asc" } }),
      plans: await p.subscriptionPlan.findMany({ orderBy: { id: "asc" } }),
      planModules: await p.planModule.findMany({ orderBy: [{ planId: "asc" }, { moduleId: "asc" }] }),
      subscriptions: await p.organizationSubscription.findMany({ orderBy: { id: "asc" } }),
      activations: await p.organizationModule.findMany({ orderBy: { id: "asc" } }),
      exceptions: await p.organizationModuleException.findMany({ orderBy: { id: "asc" } }),
      audit: await p.auditLog.findMany({ where: { NOT: { action: { endsWith: "_DENIED" } } }, orderBy: { id: "asc" } }),
    });
  };
  const everything = async () => `${await platformState()}|${await h.snapshot({ ignoreDenials: true })}`;

  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" ? [] : walk(full);
      return entry.name.endsWith(".js") ? [full] : [];
    });
  const rel = (file) => path.relative(h.ROOT, file).split(path.sep).join("/");
  const codeOf = (file) =>
    fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*\/\/.*$/, "").replace(/\s\/\/\s.*$/, "")) // comments do not write anything
      .join("\n");

  // =================================================================================================================================================
  describe("1. the inventory: nothing but the SUPER_ADMIN's activation (and the first-run seed) can set isEnabled", () => {
    test("SOURCE: the only code that writes OrganizationModule is the SUPER_ADMIN service and the first-run seed (Prisma writes, raw SQL and nested relation writes alike)", () => {
      // the relation fields that point at OrganizationModule (a nested write through them is a write to it as well)
      const schema = fs.readFileSync(path.join(h.ROOT, "prisma", "schema.prisma"), "utf8");
      const relations = [...schema.matchAll(/^\s*(\w+)\s+OrganizationModule\b/gm)].map((m) => m[1]).filter((name) => name !== "model");
      assert.ok(relations.length >= 2, `the relation fields to OrganizationModule were found (${relations.join(", ")})`);
      // the models that carry such a relation field (a nested write is a write THROUGH one of them: Organization, User and Module; a field of the same name on another model, such as
      // SubscriptionPlan.modules, is a write to something else)
      const owners = [...schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)].filter((m) => relations.some((name) => new RegExp(`^\\s*${name}\\s+OrganizationModule\\b`, "m").test(m[2]))).map((m) => m[1]);
      assert.deepEqual(owners.sort(), ["Module", "Organization", "User"]);
      const prismaCall = new RegExp(`\\b(${owners.map((o) => o[0].toLowerCase() + o.slice(1)).join("|")})\\s*\\.\\s*(create|createMany|update|updateMany|upsert)\\s*\\(`, "g");
      const nested = new RegExp(`\\b(${relations.join("|")})\\s*:\\s*\\{\\s*(create|createMany|connectOrCreate|upsert|update|updateMany|set|connect|delete|deleteMany)\\b`);
      const nestedWrite = (code) => [...code.matchAll(prismaCall)].some((m) => nested.test(code.slice(m.index, m.index + 900)));
      const writes = [
        (code) => /\borganizationModule\s*\.\s*(create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\b/.test(code),
        (code) => /(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?OrganizationModule"?\b/i.test(code),
        nestedWrite,
      ];
      const files = [...walk(path.join(h.ROOT, "src")), ...fs.readdirSync(path.join(h.ROOT, "prisma")).filter((f) => f.endsWith(".js")).map((f) => path.join(h.ROOT, "prisma", f))];
      const writers = files.filter((file) => writes.some((isWrite) => isWrite(codeOf(file)))).map(rel).sort();
      // the detector is not blind: it flags a nested write through the relation of the right model, and not the same field name on a model that does not carry it
      assert.equal(nestedWrite("await tx.organization.create({ data: { name, modules: { create: [{ moduleId, isEnabled: true }] } } })"), true);
      assert.equal(nestedWrite("await tx.subscriptionPlan.create({ data: { code, modules: { create: [{ moduleId }] } } })"), false);
      assert.deepEqual(writers, ["src/modules/subscriptions/subscriptions.service.js", "src/utils/organization.js"]);
      // a literal activation in a WRITE payload (data: { ..., isEnabled: true }; `select: { isEnabled: true }` is a read) exists in ONE place only: the seed
      const literalActivation = /\bdata\s*:\s*\{[^{}]*\bisEnabled\s*:\s*true\b/;
      assert.equal(literalActivation.test("tx.organizationModule.create({ data: { organizationId, moduleId, isEnabled: true } })"), true, "the detector sees a literal activation");
      assert.equal(literalActivation.test("findUnique({ where: { id }, select: { id: true, isEnabled: true } })"), false, "and not a read");
      const literal = files.filter((file) => literalActivation.test(codeOf(file))).map(rel);
      assert.deepEqual(literal, ["src/utils/organization.js"]);
    });

    test("SOURCE: the seed is reached from prisma/seed.js alone, and nothing runs it by itself (not start, not postinstall, not a job)", () => {
      const callers = [...walk(path.join(h.ROOT, "src")), path.join(h.ROOT, "prisma", "seed.js"), path.join(h.ROOT, "prisma", "bootstrap-super-admin.js")]
        .filter((file) => /\bensureInstallationOrganization\b/.test(codeOf(file)) && rel(file) !== "src/utils/organization.js")
        .map(rel);
      assert.deepEqual(callers, ["prisma/seed.js"]);
      const manifest = JSON.parse(fs.readFileSync(path.join(h.ROOT, "package.json"), "utf8"));
      for (const [name, command] of Object.entries(manifest.scripts)) assert.ok(!/seed/i.test(command), `npm run ${name} does not seed: ${command}`);
      const jobs = walk(path.join(h.ROOT, "src", "jobs")).filter((file) => /organizationModule|OrganizationModule|organizationSubscription|ensureInstallationOrganization/.test(codeOf(file)));
      assert.deepEqual(jobs.map(rel), [], "no background job touches the subscription tables");
    });

    test("DATABASE: no function, trigger or rule writes to the subscription tables - the two verdict functions only read, the triggers only guard", async () => {
      const writesTo = /(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(\s+TABLE)?)\s+"?(OrganizationModule|OrganizationSubscription|PlanModule|OrganizationModuleException|SubscriptionPlan|Module)"?\b/i;
      const functions = await h.sql(`SELECT p."proname", p."prosrc", p."provolatile"::text AS "volatility" FROM pg_proc p WHERE p."pronamespace" = current_schema()::regnamespace AND p."prokind" = 'f'`);
      assert.ok(functions.length >= 30, "the functions of the schema were read");
      assert.deepEqual(functions.filter((f) => writesTo.test(f.prosrc)).map((f) => f.proname), [], "no function body writes to a subscription table");
      for (const name of ["organization_module_entitled", "organization_module_effective"]) {
        const fn = functions.find((f) => f.proname === name);
        assert.equal(fn.volatility, "s", `${name} is STABLE: it cannot write`);
        assert.ok(!/\b(INSERT|UPDATE|DELETE)\b/i.test(fn.prosrc), `${name} contains no write`);
      }
      const triggers = await h.sql(
        `SELECT c."relname" AS "table", t."tgname" AS "trigger", p."proname" AS "function", p."prosrc" AS "src"
           FROM pg_trigger t JOIN pg_class c ON c."oid" = t."tgrelid" JOIN pg_proc p ON p."oid" = t."tgfoid"
          WHERE c."relnamespace" = current_schema()::regnamespace AND NOT t."tgisinternal"
            AND c."relname" IN ('OrganizationModule', 'OrganizationSubscription', 'PlanModule', 'OrganizationModuleException', 'SubscriptionPlan', 'Module')
          ORDER BY 1, 2`,
      );
      assert.deepEqual(
        triggers.map((t) => `${t.table}.${t.trigger}`),
        [
          "Module.Module_code_is_stable",
          "OrganizationModule.OrganizationModule_activation_requires_entitlement",
          "OrganizationModuleException.OrganizationModuleException_guard",
          "OrganizationSubscription.OrganizationSubscription_plan_must_be_active",
          "SubscriptionPlan.SubscriptionPlan_code_is_stable",
        ],
        "the complete list of triggers on the six tables: nothing else reacts to a change of a plan or a subscription",
      );
      for (const t of triggers) assert.ok(!/\b(INSERT\s+INTO|DELETE\s+FROM)\b|\bUPDATE\s+"/i.test(t.src), `${t.trigger} (${t.function}) is a guard: it writes nothing`);
      const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_rewrite r JOIN pg_class c ON c."oid" = r."ev_class" WHERE c."relnamespace" = current_schema()::regnamespace AND r."ev_type" <> '1'`);
      assert.equal(n, 0, "no rewrite rule (INSERT / UPDATE / DELETE ... INSTEAD / ALSO) exists in the schema");
    });

    test("JOB: the cleanup job closes a forgotten session of an organization that is entitled but NOT activated - and touches no module row, no subscription, no exception", async () => {
      const org = await bareWorld();
      await ok(api.assign(org.organization, (await newPlan(["ATTENDANCE"])).id));
      const forgotten = await h.seedSession(org.employee, { checkedInHoursAgo: 40 }); // history: it is not judged by the module
      const before = { rows: await activations(), state: await platformState() };
      const result = await attendance.closeStaleSessions();
      assert.ok(result.closed >= 1);
      assert.equal((await h.ctx.prisma.attendance.findUnique({ where: { id: forgotten.id } })).autoClosed, true);
      assert.equal(await activations(), before.rows, "no activation row changed");
      const after = JSON.parse(await platformState());
      const was = JSON.parse(before.state);
      for (const table of ["modules", "plans", "planModules", "subscriptions", "activations", "exceptions"]) assert.deepEqual(after[table], was[table], `${table} is as it was`);
      await expectState(org.organization.id, { ATTENDANCE: S(true, false, false), REPORTS: OFF });
    });
  });

  // =================================================================================================================================================
  describe("2. I4 on every path: after each operation every OrganizationModule row of the installation is exactly as it was", () => {
    test("ASSIGN a plan to an organization with no subscription: entitled, NOT activated, NOT available - at the route, in the service and in the database", async () => {
      const org = await bareWorld();
      const plan = await newPlan(["ATTENDANCE"]);
      await expectState(org.organization.id, { ATTENDANCE: OFF, REPORTS: OFF }, org.admin);
      const before = await activations();

      await ok(api.assign(org.organization, plan.id));

      assert.equal(await activations(), before, "no row of the installation changed");
      assert.equal(await activationsOf(org.organization.id), "[]", "and the organization has no activation row at all");
      assert.deepEqual(await eventsOf(org.organization.id), ["ORGANIZATION_SUBSCRIPTION_ASSIGNED"], "the only event is the assignment: no ORGANIZATION_MODULE_ENABLED");
      await expectState(org.organization.id, { ATTENDANCE: S(true, false, false), REPORTS: OFF }, org.admin);
      // ROUTE
      await assertGated(org);
      // SERVICE: called directly
      const refusal = async (promise) => promise.then(() => null, (err) => ({ status: err.status, code: err.code }));
      assert.deepEqual(await refusal(attendance.checkIn(await actorOf(org.employee))), { status: 403, code: MODULE });
      assert.deepEqual(await refusal(attendance.listMine(await actorOf(org.manager), { page: 1, limit: 20 })), { status: 403, code: MODULE });
      assert.deepEqual(await refusal(attendance.listTeam(await actorOf(org.admin), { page: 1, limit: 20 })), { status: 403, code: MODULE });
      // DATABASE: a session written by hand is refused for the owner role and for the application role
      const error = await h.failure(h.seedSession(org.employee, { checkedInHoursAgo: 0 }));
      assert.equal(error?.code, "23514");
      assert.match(error.message, /attendance module is not available/);
      assert.equal(await h.ctx.prisma.attendance.count({ where: { organizationId: org.organization.id } }), 0);
      assert.equal(await activations(), before, "and the refusals changed no module row either");
    });

    test("CHANGE the plan - upgrade to MORE modules, downgrade, the same plan, remove, assign again: nothing is ever activated, in either direction", async () => {
      const org = await bareWorld();
      const [none, attendanceOnly, both] = [await newPlan([]), await newPlan(["ATTENDANCE"]), await newPlan(["ATTENDANCE", "REPORTS"])];
      const baseline = await activations();
      const steps = [
        ["assign a plan with NO module", none, { ATTENDANCE: OFF, REPORTS: OFF }],
        ["upgrade to ATTENDANCE", attendanceOnly, { ATTENDANCE: S(true, false, false), REPORTS: OFF }],
        ["upgrade to ATTENDANCE and REPORTS (MORE modules)", both, { ATTENDANCE: S(true, false, false), REPORTS: S(true, false, false) }],
        ["downgrade to ATTENDANCE", attendanceOnly, { ATTENDANCE: S(true, false, false), REPORTS: OFF }],
        ["the same plan again (a no-op)", attendanceOnly, { ATTENDANCE: S(true, false, false), REPORTS: OFF }],
        ["downgrade to NO module", none, { ATTENDANCE: OFF, REPORTS: OFF }],
        ["remove the plan altogether", { id: null }, { ATTENDANCE: OFF, REPORTS: OFF }],
        ["assign the biggest plan again after the removal", both, { ATTENDANCE: S(true, false, false), REPORTS: S(true, false, false) }],
      ];
      for (const [label, plan, expected] of steps) {
        await ok(api.assign(org.organization, plan.id));
        assert.equal(await activations(), baseline, `${label}: no OrganizationModule row of the installation changed`);
        assert.equal(await enabledRows(org.organization.id), 0, label);
        await expectState(org.organization.id, expected, org.admin);
      }
      assert.equal(await auditCount("ORGANIZATION_MODULE_ENABLED", org.organization.id), 0, "no activation event was ever written");
      await assertGated(org);
    });

    test("an ACTIVATED module under plan changes: its row is byte-identical (updatedAt included), it follows the entitlement - off when lost, back by itself - and a module nobody activated stays off", async () => {
      const org = await bareWorld();
      const [none, attendanceOnly, both] = [await newPlan([]), await newPlan(["ATTENDANCE"]), await newPlan(["ATTENDANCE", "REPORTS"])];
      await ok(api.assign(org.organization, attendanceOnly.id));
      await ok(api.enable(org.organization, true));
      const activated = await activationsOf(org.organization.id);
      const all = await activations();
      assert.equal(await auditCount("ORGANIZATION_MODULE_ENABLED", org.organization.id), 1);
      await expectState(org.organization.id, { ATTENDANCE: S(true, true, true), REPORTS: OFF }, org.admin);
      await assertAvailable(org);

      const steps = [
        ["upgrade to ATTENDANCE and REPORTS", both, { ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) }],
        ["downgrade to ATTENDANCE", attendanceOnly, { ATTENDANCE: S(true, true, true), REPORTS: OFF }],
        ["downgrade to NO module: the module is gone AT ONCE, the activation is KEPT", none, { ATTENDANCE: S(false, true, false), REPORTS: OFF }],
        ["back to ATTENDANCE: it returns BY ITSELF", attendanceOnly, { ATTENDANCE: S(true, true, true), REPORTS: OFF }],
        ["remove the plan", { id: null }, { ATTENDANCE: S(false, true, false), REPORTS: OFF }],
        ["restore it", attendanceOnly, { ATTENDANCE: S(true, true, true), REPORTS: OFF }],
      ];
      for (const [label, plan, expected] of steps) {
        await ok(api.assign(org.organization, plan.id));
        assert.equal(await activationsOf(org.organization.id), activated, `${label}: the activation row is byte-identical`);
        assert.equal(await activations(), all, `${label}: and so is every other row`);
        await expectState(org.organization.id, expected, org.admin);
        if (expected.ATTENDANCE.effective) await assertAvailable(org);
        else await assertGated(org);
      }
      assert.deepEqual((await eventsOf(org.organization.id)).filter((a) => a.startsWith("ORGANIZATION_MODULE_")), ["ORGANIZATION_MODULE_ENABLED"], "one activation event, no other: losing and regaining an entitlement is not an activation");
    });

    test("SUSPEND and REACTIVATE the subscription: availability goes and comes back, every activation row stays, an entitled-but-never-activated module is not switched on by the reactivation", async () => {
      const org = await bareWorld();
      const both = await newPlan(["ATTENDANCE", "REPORTS"]);
      await ok(api.assign(org.organization, both.id));
      await ok(api.enable(org.organization, true, "ATTENDANCE")); // ATTENDANCE is activated, REPORTS is entitled but never activated
      const rows = await activations();
      await expectState(org.organization.id, { ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) }, org.admin);

      await ok(api.status(org.organization, "SUSPENDED"));
      assert.equal(await activations(), rows, "suspended: no row changed");
      await expectState(org.organization.id, { ATTENDANCE: S(false, true, false), REPORTS: OFF }, org.admin);
      await assertGated(org);

      await ok(api.status(org.organization, "ACTIVE"));
      assert.equal(await activations(), rows, "reactivated: no row changed - nothing was activated by it");
      await expectState(org.organization.id, { ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) }, org.admin);
      assert.equal(await enabledRows(org.organization.id), 1, "REPORTS is still not activated");
      await assertAvailable(org);
    });

    test("PLAN-LEVEL and CATALOG-LEVEL changes (an entitlement switched on and off, a plan withdrawn and offered again, a module withdrawn and offered again) activate nothing for any organization on the plan", async () => {
      const a = await bareWorld("Company A");
      const b = await bareWorld("Company B");
      const plan = await newPlan(["ATTENDANCE"]);
      await ok(api.assign(a.organization, plan.id));
      await ok(api.assign(b.organization, plan.id));
      await ok(api.enable(a.organization, true)); // only A activated ATTENDANCE
      const rows = await activations();
      const expectBoth = async (aState, bState) => {
        await expectState(a.organization.id, aState);
        await expectState(b.organization.id, bState);
        assert.equal(await activations(), rows, "no row changed");
      };

      await ok(api.planModule(plan, true, "REPORTS")); // the plan now includes a SECOND module: nobody activated it
      await expectBoth({ ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) }, { ATTENDANCE: S(true, false, false), REPORTS: S(true, false, false) });
      await ok(api.planModule(plan, false)); // ... and loses ATTENDANCE: A keeps its activation, B has none
      await expectBoth({ ATTENDANCE: S(false, true, false), REPORTS: S(true, false, false) }, { ATTENDANCE: OFF, REPORTS: S(true, false, false) });
      await ok(api.planModule(plan, true)); // ... and gets it back: A is available again by itself, B is entitled and NOT activated
      await expectBoth({ ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) }, { ATTENDANCE: S(true, false, false), REPORTS: S(true, false, false) });

      await ok(api.patchPlan(plan, { isActive: false })); // withdrawn: the organizations on it keep what it entitles them to
      await expectBoth({ ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) }, { ATTENDANCE: S(true, false, false), REPORTS: S(true, false, false) });
      await ok(api.patchPlan(plan, { isActive: true }));
      await expectBoth({ ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) }, { ATTENDANCE: S(true, false, false), REPORTS: S(true, false, false) });

      await ok(api.patchCatalog({ isActive: false }, "REPORTS")); // a module withdrawn from the catalog is entitled to nobody ...
      await expectBoth({ ATTENDANCE: S(true, true, true), REPORTS: OFF }, { ATTENDANCE: S(true, false, false), REPORTS: OFF });
      await ok(api.patchCatalog({ isActive: true }, "REPORTS")); // ... and offered again it is entitled again, activated by nobody
      await expectBoth({ ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) }, { ATTENDANCE: S(true, false, false), REPORTS: S(true, false, false) });
      await ok(api.patchCatalog({ isActive: false })); // ATTENDANCE withdrawn: A keeps its activation and loses availability; offered again it returns by itself
      await expectBoth({ ATTENDANCE: S(false, true, false), REPORTS: S(true, false, false) }, { ATTENDANCE: OFF, REPORTS: S(true, false, false) });
      await ok(api.patchCatalog({ isActive: true }));
      await expectBoth({ ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) }, { ATTENDANCE: S(true, false, false), REPORTS: S(true, false, false) });
    });

    test("EXCEPTIONS entitle and activate nothing: granted - entitled, not activated; revoked - the entitlement ends and an activation made meanwhile is KEPT; granted again - it returns, with no new activation", async () => {
      const org = await bareWorld();
      const attendanceOnly = await newPlan(["ATTENDANCE"]);
      await ok(api.assign(org.organization, attendanceOnly.id));
      const none = await activations();

      await ok(api.grant(org.organization, "REPORTS")); // the plan lacks REPORTS: an exception entitles
      assert.equal(await activations(), none, "granted: no activation row");
      await expectState(org.organization.id, { ATTENDANCE: S(true, false, false), REPORTS: S(true, false, false) }, org.admin);

      await ok(api.enable(org.organization, true, "REPORTS")); // activated by a SUPER_ADMIN, explicitly
      const activated = await activationsOf(org.organization.id);
      assert.equal(await enabledRows(org.organization.id), 1);
      await ok(api.revoke(org.organization, "REPORTS"));
      assert.equal(await activationsOf(org.organization.id), activated, "revoked: the activation row is byte-identical (kept)");
      await expectState(org.organization.id, { ATTENDANCE: S(true, false, false), REPORTS: S(false, true, false) }, org.admin);

      await ok(api.grant(org.organization, "REPORTS")); // a NEW exception
      assert.equal(await activationsOf(org.organization.id), activated, "granted again: still the same row, no new activation");
      await expectState(org.organization.id, { ATTENDANCE: S(true, false, false), REPORTS: S(true, true, true) }, org.admin);
      assert.equal(await auditCount("ORGANIZATION_MODULE_ENABLED", org.organization.id), 1, "one activation event in all of it");
    });

    test("an exception grants NOTHING without a plan, with a suspended subscription or for a withdrawn module - and activation still needs the entitlement (409), whoever asks", async () => {
      const org = await bareWorld();
      await ok(api.grant(org.organization, "ATTENDANCE")); // an exception with NO subscription at all
      await expectState(org.organization.id, { ATTENDANCE: OFF, REPORTS: OFF });
      assert.equal((await api.enable(org.organization, true)).body.error.code, "SUBSCRIPTION_REQUIRED");
      await ok(api.assign(org.organization, null)); // a subscription row without a plan
      await expectState(org.organization.id, { ATTENDANCE: OFF, REPORTS: OFF });
      await ok(api.assign(org.organization, (await newPlan([])).id)); // a plan without the module: now the exception entitles
      await expectState(org.organization.id, { ATTENDANCE: S(true, false, false), REPORTS: OFF });
      await ok(api.status(org.organization, "SUSPENDED")); // suspended: the exception is overridden
      await expectState(org.organization.id, { ATTENDANCE: OFF, REPORTS: OFF });
      const refused = await api.enable(org.organization, true);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error.code, "SUBSCRIPTION_SUSPENDED");
      assert.equal(await activationsOf(org.organization.id), "[]", "nothing was activated by the attempts");
      await ok(api.status(org.organization, "ACTIVE"));
      await ok(api.patchCatalog({ isActive: false })); // ... and a withdrawn module
      await expectState(org.organization.id, { ATTENDANCE: OFF, REPORTS: OFF });
      assert.equal((await api.enable(org.organization, true)).body.error.code, "MODULE_INACTIVE");
      assert.equal(await activationsOf(org.organization.id), "[]");
    });

    test("ORGANIZATIONS: onboarding creates no subscription and no activation; deactivating and reactivating an organization keeps its rows and gives it nothing", async () => {
      const rows = await activations();
      const subscriptions = (await h.sql(`SELECT count(*)::int AS n FROM "OrganizationSubscription"`))[0].n;
      const created = await ok(h.req(sa(), "post", "/api/organizations", { name: "Onboarding Co", admin: { name: "New Admin", email: "new.admin@onboarding.test", password: PASSWORD } }), [201]);
      const admin = await h.createUser("ADMIN", null, { organizationId: created.body.id });
      assert.equal(await activations(), rows, "created: no activation row for anybody");
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "OrganizationSubscription"`))[0].n, subscriptions, "and no subscription - LEGACY_FULL is not handed to a new organization");
      assert.equal((await h.req(admin, "post", "/api/org-units", { name: "Headquarters" })).status, 201, "the ADMIN completes the setup");
      assert.equal(await activations(), rows, "set up: still none");
      await expectState(created.body.id, { ATTENDANCE: OFF, REPORTS: OFF }, admin);

      // a request that tries to hand it a plan or an activation while creating it is refused (strict body) and creates nothing
      const organizations = (await h.sql(`SELECT count(*)::int AS n FROM "Organization"`))[0].n;
      const sneaky = await h.req(sa(), "post", "/api/organizations", {
        name: "Sneaky Co",
        admin: { name: "Sneaky Admin", email: "sneaky@onboarding.test", password: PASSWORD },
        planId: (await newPlan(["ATTENDANCE"])).id,
        modules: ["ATTENDANCE"],
        isEnabled: true,
      });
      assert.equal(sneaky.status, 400);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Organization"`))[0].n, organizations, "no organization was created");
      assert.equal(await activations(), rows);

      // a real organization: entitled and activated, then deactivated and reactivated
      const live = await bareWorld("Live Company");
      await ok(api.assign(live.organization, (await newPlan(["ATTENDANCE"])).id));
      await ok(api.enable(live.organization, true));
      const liveRows = await activationsOf(live.organization.id);
      await ok(api.patchOrganization(live.organization, { isActive: false }));
      assert.equal(await activationsOf(live.organization.id), liveRows, "deactivated: the row is kept");
      await expectState(live.organization.id, { ATTENDANCE: S(false, true, false), REPORTS: OFF });
      await ok(api.patchOrganization(live.organization, { isActive: true }));
      assert.equal(await activationsOf(live.organization.id), liveRows, "reactivated: byte-identical, no new activation");
      await expectState(live.organization.id, { ATTENDANCE: S(true, true, true), REPORTS: OFF });
    });

    test("the FIRST-RUN SEED is the legacy default and nothing else: with an Organization present it writes nothing; with several it refuses; on an empty installation it creates exactly LEGACY_FULL with ATTENDANCE activated", async () => {
      await h.reset();
      await h.exec(`DELETE FROM "Module" WHERE "code" = 'REPORTS'`); // the catalog this installation shipped with
      const { organization } = await h.createOrganization("The Only One", "HQ", { modules: false });
      const state = async () => `${await platformState()}|${JSON.stringify(await h.sql(`SELECT * FROM "Organization" ORDER BY 1`))}|${JSON.stringify(await h.sql(`SELECT * FROM "OrgUnit" ORDER BY 1`))}`;
      const before = await state();
      assert.equal(await seed.ensureInstallationOrganization(h.ctx.prisma), organization.id, "the existing organization is returned");
      assert.equal(await state(), before, "and nothing at all was written: it gets no plan and no activation from the seed");
      await h.createOrganization("A Second One", "HQ", { modules: false });
      await assert.rejects(() => seed.ensureInstallationOrganization(h.ctx.prisma), /several Organizations exist/);

      await h.reset();
      const id = await seed.ensureInstallationOrganization(h.ctx.prisma);
      const [subscription] = await h.sql(`SELECT s."status", p."code" FROM "OrganizationSubscription" s JOIN "SubscriptionPlan" p ON p."id" = s."planId" WHERE s."organizationId" = $1`, id);
      assert.deepEqual({ ...subscription }, { status: "ACTIVE", code: "LEGACY_FULL" });
      const rows = await h.sql(`${ACTIVATION_SQL} WHERE om."organizationId" = $1`, id);
      assert.deepEqual(rows.map((r) => [r.moduleCode, r.isEnabled, r.activatedAt instanceof Date]), [["ATTENDANCE", true, true]]);
      assert.equal((await h.sql(`SELECT "organization_module_effective"($1, 'ATTENDANCE') AS "e"`, id))[0].e, true, "the legacy default is available out of the box");
      assert.equal(await seed.ensureInstallationOrganization(h.ctx.prisma), id, "a second run is a no-op");
    });

    test("the FIRST-RUN SEED activates only what its plan entitles: a catalog with a second module that LEGACY_FULL does not include must not break it, and the second module stays off", async () => {
      await h.reset(); // REPORTS (in the catalog, not in LEGACY_FULL) exists: a release that adds a module does exactly this
      let id = null;
      let failure = null;
      try {
        id = await seed.ensureInstallationOrganization(h.ctx.prisma);
      } catch (err) {
        failure = err;
      }
      assert.equal(failure, null, `the first-run seed failed on a catalog with a second module: ${String(failure?.message ?? "").replace(/\s+/g, " ").slice(0, 200)}`);
      const rows = await h.sql(`${ACTIVATION_SQL} WHERE om."organizationId" = $1 ORDER BY m."code"`, id);
      assert.deepEqual(rows.map((r) => [r.moduleCode, r.isEnabled]), [["ATTENDANCE", true]], "ATTENDANCE only: REPORTS is not part of the legacy plan, so nothing activates it");
    });
  });

  // =================================================================================================================================================
  describe("3. authorization: mass assignment and hostile identifiers", () => {
    const hostileBodies = (org, plan) => {
      const o = `/api/organizations/${org.id}`;
      const reason = "mass assignment attempt";
      return [
        ["assign + isEnabled (activate while assigning)", "put", `${o}/subscription`, { planId: plan.id, isEnabled: true }],
        ["assign + activate list", "put", `${o}/subscription`, { planId: plan.id, activate: ["ATTENDANCE"] }],
        ["assign + modules", "put", `${o}/subscription`, { planId: plan.id, modules: [{ code: "ATTENDANCE", isEnabled: true }] }],
        ["assign + status", "put", `${o}/subscription`, { planId: plan.id, status: "SUSPENDED" }],
        ["assign + organizationId of another organization", "put", `${o}/subscription`, { planId: plan.id, organizationId: other.organization.id }],
        ["assign without planId", "put", `${o}/subscription`, {}],
        ["assign: planId is a number", "put", `${o}/subscription`, { planId: 123 }],
        ["assign: planId is an object", "put", `${o}/subscription`, { planId: { id: plan.id } }],
        ["assign: planId is an array", "put", `${o}/subscription`, { planId: [plan.id] }],
        ["assign: planId is a plan CODE, not an id", "put", `${o}/subscription`, { planId: "LEGACY_FULL" }],
        ["status + planId", "patch", `${o}/subscription`, { status: "ACTIVE", reason, planId: plan.id }],
        ["status + isEnabled", "patch", `${o}/subscription`, { status: "ACTIVE", reason, isEnabled: true }],
        ["status in lower case", "patch", `${o}/subscription`, { status: "active", reason }],
        ["status with a short reason", "patch", `${o}/subscription`, { status: "SUSPENDED", reason: "no" }],
        ["activation + organizationId", "put", `${o}/modules/ATTENDANCE`, { isEnabled: true, organizationId: other.organization.id }],
        ["activation + moduleId", "put", `${o}/modules/ATTENDANCE`, { isEnabled: true, moduleId: UNKNOWN_ID }],
        ["activation + activatedAt", "put", `${o}/modules/ATTENDANCE`, { isEnabled: true, activatedAt: "2020-01-01T00:00:00Z" }],
        ["activation + entitled / effective", "put", `${o}/modules/ATTENDANCE`, { isEnabled: true, entitled: true, effective: true }],
        ["activation: isEnabled as a string", "put", `${o}/modules/ATTENDANCE`, { isEnabled: "true" }],
        ["activation: isEnabled as 1", "put", `${o}/modules/ATTENDANCE`, { isEnabled: 1 }],
        ["activation: isEnabled null", "put", `${o}/modules/ATTENDANCE`, { isEnabled: null }],
        ["activation: empty body", "put", `${o}/modules/ATTENDANCE`, {}],
        ["exception + revokedAt (granted already revoked)", "post", `${o}/modules/ATTENDANCE/exception`, { reason, revokedAt: "2030-01-01T00:00:00Z" }],
        ["exception + isEnabled (activate with it)", "post", `${o}/modules/ATTENDANCE/exception`, { reason, isEnabled: true }],
        ["exception + grantedById", "post", `${o}/modules/ATTENDANCE/exception`, { reason, grantedById: w.admin.id }],
        ["revocation + isEnabled", "delete", `${o}/modules/ATTENDANCE/exception`, { reason, isEnabled: false }],
        ["plan create + organizations / activate", "post", "/api/subscription-plans", { code: "MASS_PLAN", name: "Mass plan", moduleCodes: [], organizationIds: [org.id], activate: true }],
        ["plan create + isActive", "post", "/api/subscription-plans", { code: "MASS_PLAN", name: "Mass plan", moduleCodes: [], isActive: false }],
        ["plan update: the code", "patch", `/api/subscription-plans/${plan.id}`, { code: "RENAMED_CODE" }],
        ["plan update + id", "patch", `/api/subscription-plans/${plan.id}`, { name: "Another name", id: crypto.randomUUID() }],
        ["plan entitlement + organizationId", "put", `/api/subscription-plans/${plan.id}/modules/ATTENDANCE`, { isIncluded: true, organizationId: org.id }],
        ["plan entitlement: isIncluded as a string", "put", `/api/subscription-plans/${plan.id}/modules/ATTENDANCE`, { isIncluded: "false" }],
        ["catalog: the code", "patch", "/api/modules/ATTENDANCE", { code: "OTHER_CODE" }],
        ["catalog + id", "patch", "/api/modules/ATTENDANCE", { name: "Attendance", id: crypto.randomUUID() }],
        ["organization create + plan / modules / activation", "post", "/api/organizations", { name: "Mass Co", admin: { name: "Mass Admin", email: "mass@mass.test", password: PASSWORD }, planId: plan.id, modules: ["ATTENDANCE"], isEnabled: true }],
        ["organization update + planId", "patch", o, { name: "Renamed", planId: plan.id }],
        ["organization update + modules", "patch", o, { isActive: true, modules: ["ATTENDANCE"] }],
      ];
    };

    test("EVERY write endpoint refuses a body that carries a field it does not define - or a value of the wrong type - with 400 VALIDATION_ERROR, and nothing changes (no activation can ride along)", async () => {
      const org = await bareWorld();
      const plan = await newPlan(["ATTENDANCE"]);
      await ok(api.assign(org.organization, plan.id));
      const before = await everything();
      const rows = await activations();
      const bodies = hostileBodies(org.organization, plan);
      assert.ok(bodies.length >= 35);
      for (const [label, method, route, body] of bodies) {
        const res = await h.req(sa(), method, route, body);
        assert.equal(res.status, 400, `${label}: ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
        assert.equal(res.body.error.code, "VALIDATION_ERROR", label);
      }
      assert.equal(await everything(), before, "not one row of anything changed");
      assert.equal(await activations(), rows);
      await expectState(org.organization.id, { ATTENDANCE: S(true, false, false), REPORTS: OFF });
    });

    test("a request body with an own '__proto__' or 'constructor' key is refused as an unknown field: nothing is activated, nothing is polluted", async () => {
      const org = await bareWorld();
      await ok(api.assign(org.organization, (await newPlan(["ATTENDANCE"])).id)); // entitled: an honest { isEnabled: true } WOULD be accepted (the control below)
      const before = await everything();
      const route = `/api/organizations/${org.organization.id}/modules/ATTENDANCE`;
      for (const body of [
        JSON.parse('{"isEnabled": true, "__proto__": {"isEnabled": true}}'),
        JSON.parse('{"__proto__": {"isEnabled": true}}'),
        JSON.parse('{"constructor": {"prototype": {"isEnabled": true}}, "isEnabled": true}'),
      ]) {
        const res = await h.req(sa(), "put", route, body);
        assert.equal(res.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(res.body).slice(0, 160)}`);
        assert.equal(res.body.error.code, "VALIDATION_ERROR");
      }
      assert.equal(({}).isEnabled, undefined, "Object.prototype is untouched in this process");
      assert.equal(await everything(), before, "nothing changed");
      assert.equal(await enabledRows(org.organization.id), 0);
      // the control: the honest request activates (so the refusals above are about the extra key, not about the entitlement)
      await ok(api.enable(org.organization, true));
      assert.equal(await enabledRows(org.organization.id), 1);
    });

    test("HOSTILE and CONFUSED identifiers in the path: 400 for a malformed one, 404 for one that names nothing (or something of another kind) - never a 2xx, never a 500, never a row", async () => {
      const org = await bareWorld();
      const plan = await newPlan(["ATTENDANCE"]);
      const before = await everything();
      const rows = await activations();
      const malformed = ["not-a-uuid", "' OR 1=1 --", "1; DROP TABLE \"OrganizationModule\"", "%00", "..%2f..%2fetc", "A".repeat(300), "00000000-0000-4000-8000-00000000000"];
      // ids that name NOTHING of the kind the route expects: unknown, or the id of something else (a USER, a UNIT, and a PLAN where an organization is expected and vice versa)
      const notAnOrganization = [UNKNOWN_ID, w.employee.id, org.unit.id, plan.id];
      const notAPlan = [UNKNOWN_ID, w.employee.id, org.unit.id, org.organization.id];
      const routes = (orgId, planId, code) => [
        ["get subscription", "get", `/api/organizations/${orgId}/subscription`],
        ["assign", "put", `/api/organizations/${orgId}/subscription`, { planId: plan.id }],
        ["suspend", "patch", `/api/organizations/${orgId}/subscription`, { status: "SUSPENDED", reason: "hostile identifier" }],
        ["history", "get", `/api/organizations/${orgId}/subscription/history`],
        ["modules", "get", `/api/organizations/${orgId}/modules`],
        ["activate", "put", `/api/organizations/${orgId}/modules/${code}`, { isEnabled: true }],
        ["module history", "get", `/api/organizations/${orgId}/modules/${code}/history`],
        ["exceptions", "get", `/api/organizations/${orgId}/modules/${code}/exceptions`],
        ["grant", "post", `/api/organizations/${orgId}/modules/${code}/exception`, { reason: "hostile identifier" }],
        ["revoke", "delete", `/api/organizations/${orgId}/modules/${code}/exception`, { reason: "hostile identifier" }],
        ["plan read", "get", `/api/subscription-plans/${planId}`],
        ["plan update", "patch", `/api/subscription-plans/${planId}`, { name: "Hostile" }],
        ["plan entitlement", "put", `/api/subscription-plans/${planId}/modules/${code}`, { isIncluded: true }],
        ["catalog read", "get", `/api/modules/${code}`],
        ["catalog update", "patch", `/api/modules/${code}`, { name: "Hostile" }],
      ];
      const check = async (label, expected, orgId, planId, code, applies) => {
        for (const [name, method, route, body] of routes(orgId, planId, code)) {
          if (!applies(route)) continue;
          const res = await h.req(sa(), method, route, body);
          assert.equal(res.status, expected, `${label} / ${name}: ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`);
        }
      };
      const forOrg = (r) => r.includes("/organizations/");
      const forPlan = (r) => r.includes("/subscription-plans/");
      for (const bad of malformed) {
        await check(`malformed organization id ${JSON.stringify(bad).slice(0, 30)}`, 400, bad, plan.id, "ATTENDANCE", forOrg);
        await check(`malformed plan id ${JSON.stringify(bad).slice(0, 30)}`, 400, org.organization.id, bad, "ATTENDANCE", forPlan);
      }
      for (const bad of notAnOrganization) await check(`organization id of the wrong kind ${bad}`, 404, bad, plan.id, "ATTENDANCE", forOrg);
      for (const bad of notAPlan) await check(`plan id of the wrong kind ${bad}`, 404, org.organization.id, bad, "ATTENDANCE", forPlan);
      for (const code of ["attendance", "ATTENDANCE;DROP", "A", "Attendance"]) await check(`malformed module code ${code}`, 400, org.organization.id, plan.id, code, (r) => r.includes("/modules/"));
      for (const code of ["NO_SUCH_MODULE", "ATTENDANCE_X"]) {
        await check(`unknown module code ${code}`, 404, org.organization.id, plan.id, code, (r) => r.includes("/modules/"));
      }
      assert.equal(await everything(), before, "nothing changed, nothing was created for a name that does not exist");
      assert.equal(await activations(), rows);
    });

    test("a SUPER_ADMIN's request about ONE organization changes that organization alone: the other organizations' subscription, activation, exception and history rows are untouched", async () => {
      const a = await bareWorld("Company A");
      const b = await bareWorld("Company B");
      const plan = await newPlan(["ATTENDANCE"]);
      await ok(api.assign(b.organization, plan.id));
      await ok(api.enable(b.organization, true));
      await ok(api.grant(b.organization, "REPORTS"));
      const rowsOfOthers = async () => `${await activationsOf(b.organization.id)}|${await activationsOf(w.organization.id)}|${await activationsOf(other.organization.id)}|${JSON.stringify(await h.sql(`SELECT * FROM "OrganizationSubscription" WHERE "organizationId" <> $1 ORDER BY 1`, a.organization.id))}|${JSON.stringify(await h.sql(`SELECT * FROM "OrganizationModuleException" WHERE "organizationId" <> $1 ORDER BY 1`, a.organization.id))}|${JSON.stringify(await h.sql(`SELECT * FROM "AuditLog" WHERE "organizationId" <> $1 ORDER BY 1`, a.organization.id))}`;
      const before = await rowsOfOthers();
      await ok(api.assign(a.organization, plan.id));
      await ok(api.enable(a.organization, true));
      await ok(api.status(a.organization, "SUSPENDED"));
      await ok(api.grant(a.organization, "REPORTS"));
      await ok(api.revoke(a.organization, "REPORTS"));
      await ok(api.status(a.organization, "ACTIVE"));
      await ok(api.assign(a.organization, null));
      assert.equal(await rowsOfOthers(), before, "every row that is not organization A's is exactly as it was");
      await expectState(b.organization.id, { ATTENDANCE: S(true, true, true), REPORTS: S(true, false, false) });
    });
  });

  // =================================================================================================================================================
  describe("4. a refused caller learns nothing - on the WRITE methods too", () => {
    const writeRoutes = (orgId, planId) => [
      ["assign", "put", `/api/organizations/${orgId}/subscription`, { planId }],
      ["assign (invalid body)", "put", `/api/organizations/${orgId}/subscription`, { planId: "nonsense", isEnabled: true }],
      ["suspend", "patch", `/api/organizations/${orgId}/subscription`, { status: "SUSPENDED", reason: "not mine to suspend" }],
      ["suspend (invalid body)", "patch", `/api/organizations/${orgId}/subscription`, { status: "gone" }],
      ["activate", "put", `/api/organizations/${orgId}/modules/ATTENDANCE`, { isEnabled: true }],
      ["activate (invalid body)", "put", `/api/organizations/${orgId}/modules/ATTENDANCE`, { isEnabled: "yes" }],
      ["activate (unknown module)", "put", `/api/organizations/${orgId}/modules/NO_SUCH_MODULE`, { isEnabled: true }],
      ["grant", "post", `/api/organizations/${orgId}/modules/REPORTS/exception`, { reason: "an exception I may not grant" }],
      ["revoke", "delete", `/api/organizations/${orgId}/modules/REPORTS/exception`, { reason: "an exception I may not revoke" }],
    ];

    test("ADMIN, MANAGER, EMPLOYEE, an ADMIN of another organization and an anonymous caller get ONE answer per method - the same status, code and message for an organization that exists, one that belongs to somebody else, one that does not exist and a malformed id, with a valid body or an invalid one", async () => {
      const plan = await newPlan(["ATTENDANCE"]);
      const before = await everything();
      const callers = [
        ["anonymous", () => null, 401],
        ["ADMIN", () => w.admin, 403],
        ["MANAGER", () => w.manager, 403],
        ["EMPLOYEE", () => w.employee, 403],
        ["ADMIN of another organization", () => other.admin, 403],
      ];
      for (const [label, who, status] of callers) {
        const answers = new Map();
        for (const target of [w.organization.id, other.organization.id, UNKNOWN_ID, "not-a-uuid"]) {
          for (const [name, method, route, body] of writeRoutes(target, plan.id)) {
            const res = await h.req(who(), method, route, body);
            assert.equal(res.status, status, `${label} ${name} on ${target}: ${JSON.stringify(res.body)}`);
            const key = `${res.status}|${res.body.error.code}|${res.body.error.message}|${JSON.stringify(res.body.error.details ?? null)}`;
            answers.set(key, (answers.get(key) ?? 0) + 1);
          }
        }
        assert.equal(answers.size, 1, `${label}: every write answers the same way, whatever it targets or carries: ${[...answers.keys()].join(" ## ")}`);
      }
      assert.equal(await everything(), before, "and nothing changed");
    });

    test("an ADMIN's reads of the platform's data are refused alike for an organization of their own, another's and none; GET /api/subscription is theirs alone and cannot be steered", async () => {
      const own = await ok(h.req(w.admin, "get", "/api/subscription"));
      // two organizations on DIFFERENT plans, the other one with an exception whose reason is a secret of the platform
      const secretReason = "SECRET exception reason of the other organization";
      const ownPlan = await newPlan(["ATTENDANCE"]);
      const otherPlan = await newPlan(["ATTENDANCE", "REPORTS"]);
      await ok(api.assign(w.organization, ownPlan.id));
      await ok(api.assign(other.organization, otherPlan.id));
      await ok(api.grant(other.organization, "REPORTS", secretReason));
      const baseline = await ok(h.req(w.admin, "get", "/api/subscription"));
      assert.notDeepEqual(baseline.body, own.body, "control: the platform's change is visible to the ADMIN of that organization");
      assert.equal(baseline.body.plan.code, ownPlan.code);

      const forbidden = [otherPlan.code, otherPlan.id, other.organization.id, other.admin.id, secretReason, ownPlan.id, w.organization.id];
      const raw = async (route, headers = {}) => {
        const res = await fetch(h.ctx.baseUrl + route, { method: "GET", headers: { accept: "application/json", authorization: `Bearer ${w.admin.token}`, ...headers } });
        const text = await res.text();
        return { status: res.status, text, body: text ? JSON.parse(text) : {} };
      };
      const org = other.organization.id;
      const steering = [
        ["/api/subscription", { "x-organization-id": org }],
        ["/api/subscription", { "organization-id": org, "x-org-id": org, "x-tenant-id": org, "x-forwarded-organization": org }],
        ["/api/subscription", { "x-http-method-override": "PUT", "x-original-url": `/api/organizations/${org}/subscription` }],
        [`/api/subscription?organizationId=${org}&orgId=${org}&tenant=${org}`, {}],
        [`/api/subscription?planId=${otherPlan.id}&include=all&expand=exceptions&fields=*&limit=500`, {}],
        ["/api/subscription/", {}],
        ["/api/subscription?organizationId[]=" + org + "&organizationId[]=" + w.organization.id, {}],
      ];
      for (const [route, headers] of steering) {
        const res = await raw(route, headers);
        assert.equal(res.status, 200, `${route} ${JSON.stringify(headers)}: ${res.text.slice(0, 160)}`);
        assert.deepEqual(res.body, baseline.body, `${route}: the answer is the ADMIN's own, whatever the request says`);
        for (const secret of forbidden.slice(0, 5)) assert.ok(!res.text.includes(secret), `${route}: the answer mentions ${secret}`);
      }
      // a path that names another organization is not theirs: refused, and says nothing of it
      for (const route of [`/api/subscription/${org}`, `/api/organizations/${org}/subscription`, `/api/organizations/${w.organization.id}/subscription`, `/api/organizations/${org}/modules`]) {
        const res = await raw(route);
        assert.ok([403, 404].includes(res.status), `${route}: ${res.status}`);
        for (const secret of forbidden.slice(0, 5)) assert.ok(!res.text.includes(secret), `${route}: the refusal mentions ${secret}`);
      }
      // the other organization's ADMIN gets THEIR plan, not this one's
      const theirs = await ok(h.req(other.admin, "get", "/api/subscription"));
      assert.equal(theirs.body.plan.code, otherPlan.code);
      assert.ok(!JSON.stringify(theirs.body).includes(ownPlan.code) && !JSON.stringify(theirs.body).includes(secretReason));
    });
  });

  // =================================================================================================================================================
  describe("5. the services decide for themselves: a caller with a wrong or malformed role is refused - and nothing is written", () => {
    const calls = (orgId, planId) => [
      ["getSubscription", (a) => service.getSubscription(a, orgId)],
      ["setSubscription", (a) => service.setSubscription(a, orgId, { planId })],
      ["setSubscriptionStatus", (a) => service.setSubscriptionStatus(a, orgId, { status: "SUSPENDED", reason: "malformed actor" })],
      ["getSubscriptionHistory", (a) => service.getSubscriptionHistory(a, orgId, { page: 1, limit: 20 })],
      ["listModules", (a) => service.listModules(a, orgId)],
      ["setModuleEnabled", (a) => service.setModuleEnabled(a, orgId, "ATTENDANCE", { isEnabled: true })],
      ["getModuleHistory", (a) => service.getModuleHistory(a, orgId, "ATTENDANCE", { page: 1, limit: 20 })],
      ["grantException", (a) => service.grantException(a, orgId, "REPORTS", { reason: "malformed actor" })],
      ["revokeException", (a) => service.revokeException(a, orgId, "REPORTS", { reason: "malformed actor" })],
      ["listExceptions", (a) => service.listExceptions(a, orgId, "REPORTS", { page: 1, limit: 20, status: "all" })],
      ["listCatalog", (a) => service.listCatalog(a)],
      ["getCatalogModule", (a) => service.getCatalogModule(a, "ATTENDANCE")],
      ["updateCatalogModule", (a) => service.updateCatalogModule(a, "ATTENDANCE", { name: "Hacked" })],
      ["listPlans", (a) => service.listPlans(a, { page: 1, limit: 20 })],
      ["getPlan", (a) => service.getPlan(a, planId)],
      ["createPlan", (a) => service.createPlan(a, { code: "MALFORMED_ACTOR", name: "Malformed", moduleCodes: [] })],
      ["updatePlan", (a) => service.updatePlan(a, planId, { name: "Hacked" })],
      ["setPlanModule", (a) => service.setPlanModule(a, planId, "REPORTS", { isIncluded: true })],
    ];
    const rejection = (promise) => promise.then(() => null, (err) => err);

    test("an actor whose role is not exactly 'SUPER_ADMIN' (another case, trailing blank, an array, a missing role, the role of an ADMIN) is refused 403 by every platform service, and the refusal is audited without the request", async () => {
      const org = await bareWorld();
      const plan = await newPlan(["ATTENDANCE"]);
      const real = await actorOf(w.admin);
      const before = await everything();
      const actors = [
        ["role in lower case", { ...real, role: "super_admin" }],
        ["role with a trailing blank", { ...real, role: "SUPER_ADMIN " }],
        ["role as an array", { ...real, role: ["SUPER_ADMIN"] }],
        ["role missing", { ...real, role: undefined }],
        ["an ADMIN claiming an organization-less identity", { ...real, organizationId: null }],
        ["a MANAGER", await actorOf(w.manager)],
        ["an EMPLOYEE of another organization", await actorOf(other.employee)],
      ];
      for (const [label, actor] of actors) {
        for (const [name, run] of calls(org.organization.id, plan.id)) {
          const err = await rejection(run(actor));
          assert.ok(err, `${label} / ${name}: the call was NOT refused`);
          assert.equal(err.status, 403, `${label} / ${name}: ${err.status} ${err.code} ${String(err.message).slice(0, 100)}`);
          assert.equal(err.code, "FORBIDDEN", `${label} / ${name}`);
        }
      }
      assert.equal(await everything(), before, "nothing changed");
      const denied = await h.sql(`SELECT "action", "reason", "before", "after" FROM "AuditLog" WHERE "action" LIKE '%\\_DENIED' ESCAPE '\\' AND "reason" = 'NOT_A_PLATFORM_ADMIN'`);
      assert.ok(denied.length >= actors.length * 10, "the refusals are on the trail with the rule's name");
      assert.ok(denied.every((r) => r.before === null && r.after === null), "and carry nothing of the request");
    });

    test("a missing actor (null, undefined) never succeeds and never writes - it cannot occur through HTTP (authentication always supplies one), so the service just does not go through", async () => {
      const org = await bareWorld();
      const plan = await newPlan(["ATTENDANCE"]);
      const before = await everything();
      for (const actor of [null, undefined]) {
        for (const [name, run] of calls(org.organization.id, plan.id)) {
          const err = await rejection(run(actor));
          assert.ok(err, `${String(actor)} / ${name}: the call did not fail`);
        }
        assert.ok(await rejection(service.getOwnSubscription(actor)));
      }
      assert.equal(await everything(), before);
    });

    test("getOwnSubscription refuses every role but ADMIN - and for an ADMIN it reads the organization of the ACTOR, never an id that arrives with the call", async () => {
      const own = await rejection(service.getOwnSubscription({ ...(await actorOf(w.admin)), role: "admin" }));
      assert.equal(own?.status, 403);
      for (const user of [sa(), w.manager, w.employee]) assert.equal((await rejection(service.getOwnSubscription(await actorOf(user))))?.status, 403);
      await ok(api.assign(w.organization, (await newPlan(["ATTENDANCE"])).id));
      const mine = await service.getOwnSubscription({ ...(await actorOf(w.admin)), organizationId: w.organization.id });
      assert.equal(mine.modules.find((m) => m.code === "ATTENDANCE").entitled, true);
      assert.equal(JSON.stringify(mine).includes(other.organization.id), false);
    });
  });

  // =================================================================================================================================================
  describe("6. a failing audit write undoes the operation - and with it any activation, subscription or status change", () => {
    const tables = ["OrganizationSubscription", "OrganizationModule", "OrganizationModuleException", "SubscriptionPlan", "PlanModule", "Module"];
    const stateOfTables = async () => {
      const out = {};
      for (const table of tables) out[table] = await h.sql(`SELECT * FROM "${table}" ORDER BY 1, 2`);
      return JSON.stringify(out);
    };
    const auditTotal = async () => (await h.sql(`SELECT count(*)::int AS n FROM "AuditLog"`))[0].n;

    // The failure is armed for the action; the request fails; NOTHING of the change is left (not a column, not a row of any of the six tables, not one audit row); the failure is lifted;
    // the same request succeeds and now exactly one row of the action exists.
    async function atomic({ action, call, after }) {
      const before = await stateOfTables();
      const auditBefore = await auditTotal();
      await failAt(action);
      const failed = await call();
      assert.ok(failed.status >= 400, `${action}: the request must fail, answered ${failed.status}`);
      assert.equal(await stateOfTables(), before, `${action}: nothing of the change is left`);
      assert.equal(await auditTotal(), auditBefore, `${action}: not a single audit row either`);
      await liftFailure();
      await ok(call());
      assert.notEqual(await stateOfTables(), before, `${action}: the change happened once the failure was lifted`);
      assert.equal(await auditCount(action), 1, `${action}: exactly one row of it`);
      if (after) await after();
    }

    test("ASSIGN: no subscription and no activation row is left by the failed request - and the successful one still activates nothing", async () => {
      const org = await bareWorld();
      const plan = await newPlan(["ATTENDANCE"]);
      await atomic({
        action: "ORGANIZATION_SUBSCRIPTION_ASSIGNED",
        call: () => api.assign(org.organization, plan.id),
        after: async () => {
          assert.equal(await activationsOf(org.organization.id), "[]");
          await expectState(org.organization.id, { ATTENDANCE: S(true, false, false), REPORTS: OFF });
        },
      });
    });

    test("CHANGE of plan: the old plan and the activation row stay exactly as they were when the audit write fails", async () => {
      const org = await bareWorld();
      const [attendanceOnly, none] = [await newPlan(["ATTENDANCE"]), await newPlan([])];
      await ok(api.assign(org.organization, attendanceOnly.id));
      await ok(api.enable(org.organization, true));
      const row = await activationsOf(org.organization.id);
      await atomic({ action: "ORGANIZATION_SUBSCRIPTION_CHANGED", call: () => api.assign(org.organization, none.id), after: async () => assert.equal(await activationsOf(org.organization.id), row) });
    });

    test("ACTIVATE: the module is not activated, not available and has no row when the audit write fails", async () => {
      const org = await bareWorld();
      await ok(api.assign(org.organization, (await newPlan(["ATTENDANCE"])).id));
      await atomic({
        action: "ORGANIZATION_MODULE_ENABLED",
        call: () => api.enable(org.organization, true),
        after: async () => await expectState(org.organization.id, { ATTENDANCE: S(true, true, true), REPORTS: OFF }),
      });
    });

    test("SUSPEND: the subscription is still ACTIVE and the module still available when the audit write fails", async () => {
      const org = await bareWorld();
      await ok(api.assign(org.organization, (await newPlan(["ATTENDANCE"])).id));
      await ok(api.enable(org.organization, true));
      const before = await failAt("ORGANIZATION_SUBSCRIPTION_SUSPENDED").then(() => api.status(org.organization, "SUSPENDED"));
      assert.ok(before.status >= 400);
      await expectState(org.organization.id, { ATTENDANCE: S(true, true, true), REPORTS: OFF });
      assert.equal((await h.sql(`SELECT "status" FROM "OrganizationSubscription" WHERE "organizationId" = $1`, org.organization.id))[0].status, "ACTIVE");
      await assertAvailable(org);
      await liftFailure();
      await ok(api.status(org.organization, "SUSPENDED"));
      await expectState(org.organization.id, { ATTENDANCE: S(false, true, false), REPORTS: OFF });
    });

    test("EXCEPTION grant and revocation: neither entitlement nor revocation survives a failed audit write", async () => {
      const org = await bareWorld();
      await ok(api.assign(org.organization, (await newPlan(["ATTENDANCE"])).id));
      await atomic({ action: "MODULE_EXCEPTION_GRANTED", call: () => api.grant(org.organization, "REPORTS") });
      await atomic({ action: "MODULE_EXCEPTION_REVOKED", call: () => api.revoke(org.organization, "REPORTS") });
      await expectState(org.organization.id, { ATTENDANCE: S(true, false, false), REPORTS: OFF });
    });
  });

  // =================================================================================================================================================
  describe("7. I4 under concurrency: the Organization row locks (administration FOR NO KEY UPDATE, attendance FOR SHARE) neither deadlock nor open a gap", () => {
    const jitter = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 15));
    async function fire(label, run) {
      await jitter();
      let timer;
      const started = Date.now();
      const res = await Promise.race([
        run(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label}: no answer within 20 s (a deadlock?)`)), 20_000);
        }),
      ]).finally(() => clearTimeout(timer));
      return { label, status: res.status, code: res.body?.error?.code, ms: Date.now() - started };
    }

    test("an organization that is ENTITLED but NOT ACTIVATED, while its plan is assigned, changed, suspended and reactivated at the same moment employees check in and out: every attendance request is 403 MODULE_NOT_AVAILABLE, no session, no activation, no 5xx", SLOW, async () => {
      const org = await bareWorld();
      const [attendanceOnly, both] = [await newPlan(["ATTENDANCE"]), await newPlan(["ATTENDANCE", "REPORTS"])];
      await ok(api.assign(org.organization, attendanceOnly.id));
      const rows = await activations();
      for (let round = 1; round <= 4; round += 1) {
        const results = await Promise.all([
          fire("assign A", () => api.assign(org.organization, attendanceOnly.id)),
          fire("assign AB", () => api.assign(org.organization, both.id)),
          fire("assign A again", () => api.assign(org.organization, attendanceOnly.id)),
          fire("suspend", () => api.status(org.organization, "SUSPENDED")),
          fire("reactivate", () => api.status(org.organization, "ACTIVE")),
          fire("plan entitlement", () => api.planModule(both, round % 2 === 0, "REPORTS")),
          fire("employee check-in", () => h.req(org.employee, "post", "/api/attendance/check-in")),
          fire("employee check-out", () => h.req(org.employee, "post", "/api/attendance/check-out")),
          fire("manager check-in", () => h.req(org.manager, "post", "/api/attendance/check-in")),
          fire("employee list", () => h.req(org.employee, "get", "/api/attendance/me")),
          fire("admin list", () => h.req(org.admin, "get", "/api/attendance")),
        ]);
        for (const r of results) {
          assert.ok(r.status < 500, `round ${round}: ${r.label} answered ${r.status} ${r.code}`);
          if (/^(employee|manager|admin)/.test(r.label)) assert.deepEqual([r.status, r.code], [403, MODULE], `round ${round}: ${r.label}`);
          else assert.equal(r.status, 200, `round ${round}: ${r.label} ${r.code}`);
        }
        assert.equal(await activations(), rows, `round ${round}: no activation row appeared anywhere`);
        assert.equal(await enabledRows(org.organization.id), 0, `round ${round}`);
        assert.equal(await h.ctx.prisma.attendance.count({ where: { organizationId: org.organization.id } }), 0, `round ${round}: no session was recorded`);
      }
      assert.equal(await auditCount("ORGANIZATION_MODULE_ENABLED", org.organization.id), 0);
      await ok(api.status(org.organization, "ACTIVE"));
    });

    test("an ACTIVATED organization whose plan is flipped between two plans that BOTH include the module while employees check in and out: the module is never unavailable (no spurious 403), no 5xx, the activation row is never touched", SLOW, async () => {
      const org = await bareWorld();
      const [attendanceOnly, both] = [await newPlan(["ATTENDANCE"]), await newPlan(["ATTENDANCE", "REPORTS"])];
      await ok(api.assign(org.organization, attendanceOnly.id));
      await ok(api.enable(org.organization, true));
      const row = await activationsOf(org.organization.id);
      for (let round = 1; round <= 4; round += 1) {
        const results = await Promise.all([
          fire("flip 1", () => api.assign(org.organization, both.id)),
          fire("flip 2", () => api.assign(org.organization, attendanceOnly.id)),
          fire("flip 3", () => api.assign(org.organization, both.id)),
          fire("flip 4", () => api.assign(org.organization, attendanceOnly.id)),
          fire("plan entitlement of the OTHER module", () => api.planModule(both, round % 2 === 0, "REPORTS")),
          fire("employee check-in", () => h.req(org.employee, "post", "/api/attendance/check-in")),
          fire("employee check-in again", () => h.req(org.employee, "post", "/api/attendance/check-in")),
          fire("employee check-out", () => h.req(org.employee, "post", "/api/attendance/check-out")),
          fire("manager check-in", () => h.req(org.manager, "post", "/api/attendance/check-in")),
          fire("employee list", () => h.req(org.employee, "get", "/api/attendance/me")),
          fire("manager list", () => h.req(org.manager, "get", "/api/attendance")),
          fire("admin list", () => h.req(org.admin, "get", "/api/attendance")),
        ]);
        for (const r of results) {
          assert.ok(r.status < 500, `round ${round}: ${r.label} answered ${r.status} ${r.code}`);
          assert.notEqual(r.code, MODULE, `round ${round}: ${r.label}: the module was refused although the entitlement never lapsed`);
        }
        assert.equal(await activationsOf(org.organization.id), row, `round ${round}: the activation row is byte-identical`);
        assert.ok((await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "organizationId" = $1 AND "checkOutAt" IS NULL GROUP BY "userId" HAVING count(*) > 1`, org.organization.id)).length === 0, `round ${round}: at most one open session per user`);
        // start the next round from a closed state
        await h.req(org.employee, "post", "/api/attendance/check-out");
        await h.req(org.manager, "post", "/api/attendance/check-out");
      }
      assert.equal(await auditCount("ORGANIZATION_MODULE_ENABLED", org.organization.id), 1, "the one activation event of the test itself");
      assert.equal(await auditCount("ORGANIZATION_MODULE_DISABLED", org.organization.id), 0);
    });
  });
});
