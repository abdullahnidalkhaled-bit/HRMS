// ATOMICITY AND CONCURRENCY of the operations on Organizations and accounts (Phase 7). Other files fault-inject the audit write for attendance, units, transfers and manager
// assignments; this one does the same for what had none: creating and changing an Organization, creating, changing, deactivating and resetting an account - every operation whose
// audit row shares its transaction. And it races the creation of Organizations and accounts on one e-mail address (a global unique key). Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { PASSWORD, seedWorld, seedOtherOrganization } = require("../support/world");

describe("atomicity and concurrency of Organizations and accounts", () => {
  let w;

  before(async () => {
    await h.start();
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
  });

  const newOrganization = (suffix, email = `admin-${suffix}@example.com`) => ({
    name: `Concurrent Organization ${suffix}`,
    admin: { name: `Admin ${suffix}`, email, password: PASSWORD },
  });
  const count = async (table, where = "true") => (await h.sql(`SELECT count(*)::int AS n FROM "${table}" WHERE ${where}`))[0].n;
  const statuses = (answers) => answers.map((a) => a.status).sort((a, b) => a - b);

  describe("a failing audit write undoes the WHOLE operation (and the answer is an error, never a half-success)", () => {
    // [description, actor, method, route, body] - every one of these is audited in the same transaction as its change
    const operations = () => [
      ["create an Organization (in setup, with its ADMIN)", w.superAdmin, "post", "/api/organizations", newOrganization("atomic")],
      ["rename an Organization", w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { name: "Renamed" }],
      ["deactivate an Organization (and revoke every token of its people)", w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: false }],
      ["create an account", w.admin, "post", "/api/users", { name: "New Person", email: "new.person@example.com", password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id }],
      ["rename an account", w.admin, "patch", `/api/users/${w.employee.id}`, { name: "Renamed Person" }],
      ["change an account's e-mail", w.admin, "patch", `/api/users/${w.employee.id}`, { email: "changed@example.com" }],
      ["change an account's role (and revoke its tokens)", w.admin, "patch", `/api/users/${w.peer.id}`, { role: "MANAGER" }],
      ["reset an account's password (and revoke its tokens)", w.admin, "patch", `/api/users/${w.peer.id}`, { password: "Another-Passw0rd" }],
      ["deactivate an account (and revoke its tokens)", w.admin, "delete", `/api/users/${w.peer.id}`],
      ["deactivate through the update", w.admin, "patch", `/api/users/${w.peer.id}`, { isActive: false }],
      ["change one's OWN password", w.employee, "patch", `/api/users/${w.employee.id}`, { password: "Another-Passw0rd", currentPassword: PASSWORD }],
    ];

    test("every operation: 500, not one row, not one column, no token revoked - and once the audit works again the SAME request succeeds", async () => {
      const role = `"${h.ctx.runtimeRole}"`;
      const ops = operations();
      for (const [description, actor, method, route, body] of ops) {
        const before = await h.snapshot();
        await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
        let res;
        try {
          res = await h.req(actor, method, route, body);
        } finally {
          await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
        }
        assert.equal(res.status, 500, `${description}: ${JSON.stringify(res.body).slice(0, 200)}`);
        assert.equal(res.body.error.code, "INTERNAL_ERROR", description);
        assert.equal(await h.snapshot(), before, `${description}: something changed although the audit row could not be written`);
      }
      // the audit works again: each operation is possible (in the same order, on the state the previous ones left)
      for (const [description, actor, method, route, body] of ops) {
        // a token as the database knows the actor NOW (the deactivation of the Organization above moved every version on)
        const res = await h.req({ ...actor, token: await h.freshToken(actor) }, method, route, body);
        assert.ok(res.status >= 200 && res.status < 300, `${description} after the repair: ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
        if (description.startsWith("deactivate an Organization")) await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: true });
      }
    });
  });

  describe("concurrent creation", () => {
    test("ONE e-mail address for the ADMIN of six new Organizations at once: exactly one is created, the five others are a clean 409 and leave NOTHING behind (no Organization, no unit, no account, no audit row)", async () => {
      const before = { organizations: await count("Organization"), units: await count("OrgUnit"), users: await count("User"), audit: await count("AuditLog") };
      const answers = await Promise.all(Array.from({ length: 6 }, (_, n) => h.req(w.superAdmin, "post", "/api/organizations", newOrganization(n, "shared.admin@example.com"))));
      assert.deepEqual(statuses(answers), [201, 409, 409, 409, 409, 409], JSON.stringify(answers.map((a) => a.body.error?.code)));
      assert.ok(answers.filter((a) => a.status === 409).every((a) => a.body.error.code === "CONFLICT"));

      assert.equal(await count("Organization"), before.organizations + 1, "one Organization");
      assert.equal(await count("OrgUnit"), before.units, "no unit: the Organization is born in setup, its ADMIN creates the first one");
      assert.equal(await count("User"), before.users + 1, "one account");
      assert.equal(await count("AuditLog"), before.audit + 2, "ORGANIZATION_CREATED, USER_CREATED - once");
      assert.equal(await count("Organization", `"setupCompletedAt" IS NULL`), 1, "the one that was made is in setup");
      assert.equal(await count("Organization", `"setupCompletedAt" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "OrgUnit" u WHERE u."organizationId" = "Organization"."id" AND u."isActive")`), 0, "no OPERATIONAL Organization without its unit");
      assert.equal(await count("Organization", `NOT EXISTS (SELECT 1 FROM "User" a WHERE a."organizationId" = "Organization"."id" AND a."role" = 'ADMIN' AND a."isActive")`), 0, "no Organization without its ADMIN");
    });

    test("SIX different Organizations at once: all are created, each with its ADMIN, and nothing deadlocks or fails", async () => {
      const answers = await Promise.all(Array.from({ length: 6 }, (_, n) => h.req(w.superAdmin, "post", "/api/organizations", newOrganization(n))));
      assert.deepEqual(statuses(answers), Array(6).fill(201), JSON.stringify(answers.map((a) => a.body.error)));
      for (const answer of answers) {
        assert.equal(await count("OrgUnit", `"organizationId" = '${answer.body.id}'`), 0, "born without a unit");
        assert.equal(await count("Organization", `"id" = '${answer.body.id}' AND "setupCompletedAt" IS NULL`), 1, "born in setup");
        assert.equal(await count("User", `"organizationId" = '${answer.body.id}' AND "role" = 'ADMIN' AND "mustChangePassword"`), 1);
      }
      assert.equal(new Set(answers.map((a) => a.body.admin.email)).size, 6);
    });

    test("ONE e-mail address for eight new accounts at once: one account, seven 409, one USER_CREATED row", async () => {
      const email = "twin@example.com";
      const answers = await Promise.all(
        Array.from({ length: 8 }, () => h.req(w.admin, "post", "/api/users", { name: "Twin", email, password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id })),
      );
      assert.deepEqual(statuses(answers), [201, 409, 409, 409, 409, 409, 409, 409]);
      assert.equal(await count("User", `"email" = '${email}'`), 1);
      assert.equal(await count("AuditLog", `"action" = 'USER_CREATED' AND "after"->>'email' = '${email}'`), 1);
    });

    test("an e-mail address is global: ANOTHER Organization's ADMIN cannot take an address that is in use, and the answer is the same 409 as for their own", async () => {
      const other = await seedOtherOrganization({ passwords: true });
      const own = await h.req(other.admin, "post", "/api/users", { name: "Dup", email: w.employee.email, password: PASSWORD, role: "EMPLOYEE", orgUnitId: other.units.team.id });
      const mine = await h.req(w.admin, "post", "/api/users", { name: "Dup", email: w.peer.email, password: PASSWORD, role: "EMPLOYEE", orgUnitId: w.units.sales.id });
      assert.deepEqual([own.status, own.body.error.code], [mine.status, mine.body.error.code]);
      assert.equal(own.status, 409);
    });
  });

  describe("concurrent changes of one Organization", () => {
    test("deactivating and renaming one Organization at the same moment: both are applied or one is refused cleanly; the end state is consistent and no token of its people survives a deactivation", async () => {
      const token = await h.freshToken(w.employee);
      const [deactivate, rename] = await Promise.all([
        h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: false }),
        h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { name: "Renamed Meanwhile" }),
      ]);
      assert.ok([deactivate.status, rename.status].every((s) => s === 200), `${deactivate.status} ${rename.status}`);
      const row = await h.ctx.prisma.organization.findUnique({ where: { id: w.organization.id } });
      assert.deepEqual([row.isActive, row.name], [false, "Renamed Meanwhile"]);
      assert.equal((await h.call(token, "get", "/api/auth/me")).status, 401, "the employee's token died with the deactivation");
      assert.equal(await count("AuditLog", `"action" = 'ORGANIZATION_DEACTIVATED' AND "entityId" = '${w.organization.id}'`), 1);
      assert.equal(await count("AuditLog", `"action" = 'ORGANIZATION_RENAMED' AND "entityId" = '${w.organization.id}'`), 1);
    });

    // PHASE 7 DEFECT, FIXED (organizations.service.js, updateOrganization): the Organization was read without a lock, so identical requests at the same moment all saw
    // "active", all deactivated it and each wrote its own ORGANIZATION_DEACTIVATED row (4 requests -> 4 rows, token versions +4). Sequentially "deactivating twice changes and
    // audits nothing" always held; the row lock before the read makes it hold under concurrency too.
    test("four SUPER_ADMIN requests that all deactivate the same Organization: one changes it, three are no-ops, ONE audit row, tokens revoked once", async () => {
      const answers = await Promise.all(Array.from({ length: 4 }, () => h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: false })));
      assert.deepEqual(statuses(answers), [200, 200, 200, 200]);
      assert.equal(await count("AuditLog", `"action" = 'ORGANIZATION_DEACTIVATED'`), 1);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } })).tokenVersion, 1, "the version moved ONCE");
    });

    test("the same for re-activation, and for the same rename: four identical requests, one change, one audit row each", async () => {
      await h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: false });
      const activations = await Promise.all(Array.from({ length: 4 }, () => h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { isActive: true })));
      assert.deepEqual(statuses(activations), [200, 200, 200, 200]);
      assert.equal(await count("AuditLog", `"action" = 'ORGANIZATION_ACTIVATED'`), 1);
      const renames = await Promise.all(Array.from({ length: 4 }, () => h.req(w.superAdmin, "patch", `/api/organizations/${w.organization.id}`, { name: "Renamed Once" })));
      assert.deepEqual(statuses(renames), [200, 200, 200, 200]);
      assert.equal(await count("AuditLog", `"action" = 'ORGANIZATION_RENAMED'`), 1);
    });

    test("an account is the same: four identical deactivations of one account, one change, ONE USER_DEACTIVATED row, tokens revoked once", async () => {
      const answers = await Promise.all(Array.from({ length: 4 }, () => h.req(w.admin, "delete", `/api/users/${w.peer.id}`)));
      assert.ok(answers.every((a) => a.status === 200 || a.status === 204), JSON.stringify(statuses(answers)));
      assert.equal(await count("AuditLog", `"action" = 'USER_DEACTIVATED' AND "entityId" = '${w.peer.id}'`), 1);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.peer.id } })).tokenVersion, 1);
    });
  });
});
