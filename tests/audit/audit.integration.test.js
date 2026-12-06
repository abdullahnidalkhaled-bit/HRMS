const path = require("node:path");
const { after, before, beforeEach, afterEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

const ROOT = path.resolve(__dirname, "..", "..");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// SEC-5: the audit trail, on a real PostgreSQL. The audit row and the change it describes are ONE transaction, the
// request id correlates both with the HTTP response, and no secret can reach the table.
describe("audit trail", () => {
  before(() => h.start({ env: { PASSWORD_RESET_MIN_RESPONSE_MS: "0", MAIL_TRANSPORT: "none" } }));
  after(h.stop);
  beforeEach(h.reset);

  const prisma = () => h.ctx.prisma;
  const rows = (where = {}) => prisma().auditLog.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const everything = async () => JSON.stringify(await rows());
  let admin;
  beforeEach(async () => {
    admin = await h.createUser("ADMIN");
  });

  describe("what is recorded", () => {
    test("creating, renaming, moving and deleting a unit: one row per change, with actor, entity and a trimmed before/after", async () => {
      const hq = (await h.req(admin, "post", "/api/org-units", { name: "HQ" })).body;
      const sales = (await h.req(admin, "post", "/api/org-units", { name: "Sales", parentId: hq.id })).body;
      const ops = (await h.req(admin, "post", "/api/org-units", { name: "Ops" })).body;
      assert.equal((await h.req(admin, "patch", `/api/org-units/${sales.id}`, { name: "Sales EMEA" })).status, 200);
      assert.equal((await h.req(admin, "patch", `/api/org-units/${sales.id}`, { parentId: ops.id })).status, 200);
      assert.equal((await h.req(admin, "delete", `/api/org-units/${sales.id}`)).status, 204);

      const log = await rows({ entity: "OrgUnit" });
      assert.deepEqual(
        log.map((r) => r.action),
        ["ORG_UNIT_CREATED", "ORG_UNIT_CREATED", "ORG_UNIT_CREATED", "ORG_UNIT_RENAMED", "ORG_UNIT_MOVED", "ORG_UNIT_DELETED"],
      );
      assert.ok(log.every((r) => r.actorId === admin.id), "the authenticated admin is the actor");

      const [, created, , renamed, moved, deleted] = log;
      assert.deepEqual(created.after, { name: "Sales", parentId: hq.id });
      assert.equal(created.before, null);
      assert.deepEqual(renamed.before, { name: "Sales", parentId: hq.id });
      assert.deepEqual(renamed.after, { name: "Sales EMEA", parentId: hq.id });
      assert.deepEqual(moved.before, { name: "Sales EMEA", parentId: hq.id });
      assert.deepEqual(moved.after, { name: "Sales EMEA", parentId: ops.id });
      assert.deepEqual(deleted.before, { name: "Sales EMEA", parentId: ops.id });
      assert.equal(deleted.after, null);
      for (const row of log) assert.ok(!("createdAt" in (row.after ?? {})) && !("id" in (row.after ?? {})), "only allowlisted fields");
    });

    test("a rename AND a move in one request are two rows (each action is searchable)", async () => {
      const a = (await h.req(admin, "post", "/api/org-units", { name: "A" })).body;
      const b = (await h.req(admin, "post", "/api/org-units", { name: "B" })).body;
      await h.req(admin, "patch", `/api/org-units/${b.id}`, { name: "B2", parentId: a.id });
      assert.deepEqual((await rows({ entityId: b.id })).map((r) => r.action), ["ORG_UNIT_CREATED", "ORG_UNIT_MOVED", "ORG_UNIT_RENAMED"]);
    });

    test("user changes: created, renamed, role changed, deactivated: each with the subject, no secret anywhere", async () => {
      const created = await h.req(admin, "post", "/api/users", { name: "Ada Lovelace", email: "ada@hr.test", password: "Sup3r-secret-pw", role: "EMPLOYEE" });
      assert.equal(created.status, 201);
      const id = created.body.id;
      assert.equal((await h.req(admin, "patch", `/api/users/${id}`, { name: "Ada L." })).status, 200);
      assert.equal((await h.req(admin, "patch", `/api/users/${id}`, { role: "MANAGER" })).status, 200);
      assert.equal((await h.req(admin, "delete", `/api/users/${id}`)).status, 200);

      const log = await rows({ subjectUserId: id });
      assert.deepEqual(log.map((r) => r.action), ["USER_CREATED", "USER_RENAMED", "USER_ROLE_CHANGED", "USER_DEACTIVATED"]);
      assert.ok(log.every((r) => r.actorId === admin.id && r.entity === "User" && r.entityId === id));
      assert.deepEqual(log[0].after, { name: "Ada Lovelace", email: "ada@hr.test", role: "EMPLOYEE", isActive: true, orgUnitId: null, mustChangePassword: false });
      assert.equal(log[1].before.name, "Ada Lovelace");
      assert.equal(log[1].after.name, "Ada L.");
      assert.equal(log[2].after.sessionsRevoked, true, "a role change revokes the sessions and says so");
    });

    test("a password set by an admin is recorded as a FLAG (mustChangePassword, passwordChanged), never as a value", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
      const stored = await prisma().user.findUnique({ where: { id: user.id } });
      assert.equal((await h.req(admin, "patch", `/api/users/${user.id}`, { password: "Admin-chosen-pw1" })).status, 200);

      const [row] = await rows({ action: "USER_PASSWORD_RESET_BY_ADMIN" });
      assert.equal(row.after.passwordChanged, true);
      assert.equal(row.after.sessionsRevoked, true);
      assert.equal(row.after.mustChangePassword, true, "the flag that forces the user to choose a new password is audited");
      const text = JSON.stringify(row);
      assert.ok(!text.includes("Admin-chosen-pw1") && !text.includes("scrypt") && !text.includes(stored.passwordHash));
    });

    test("an attendance correction records before, after and the TRIMMED reason", async () => {
      const user = await h.createUser("EMPLOYEE");
      const session = await h.seedSession(user, { checkedInHoursAgo: 30 });
      const checkOutAt = new Date(session.checkInAt.getTime() + 8 * h.HOUR).toISOString();

      const res = await h.req(admin, "patch", `/api/attendance/${session.id}`, { checkOutAt, reason: "   forgot to check out, confirmed by phone   " });
      assert.equal(res.status, 200);
      const [row] = await rows({ action: "ATTENDANCE_CORRECTED" });
      assert.equal(row.reason, "forgot to check out, confirmed by phone");
      assert.equal(row.before.checkOutAt, null);
      assert.equal(row.after.checkOutAt, checkOutAt);
      assert.equal(row.subjectUserId, user.id);
      assert.equal(row.actorId, admin.id);
    });

    test("the reason is limited: shorter than 3 or longer than 500 characters is refused and nothing is written", async () => {
      const user = await h.createUser("EMPLOYEE");
      const session = await h.seedSession(user, { checkedInHoursAgo: 30 });
      const checkOutAt = new Date(session.checkInAt.getTime() + 8 * h.HOUR).toISOString();
      const before = await everything();
      for (const reason of ["", "  ab  ", "x".repeat(501)]) {
        const res = await h.req(admin, "patch", `/api/attendance/${session.id}`, { checkOutAt, reason });
        assert.equal(res.status, 400, JSON.stringify(reason.slice(0, 10)));
      }
      assert.equal(await everything(), before);
      assert.equal((await h.req(admin, "patch", `/api/attendance/${session.id}`, { checkOutAt, reason: "x".repeat(500) })).status, 200, "exactly 500 is fine");
    });

    test("operations that fail write NO audit row (validation, 403, 404, 409)", async () => {
      const employee = await h.createUser("EMPLOYEE");
      const a = (await h.req(admin, "post", "/api/org-units", { name: "A" })).body;
      const before = await everything();

      assert.equal((await h.req(admin, "post", "/api/org-units", { name: "a" })).status, 409, "duplicate name (case-insensitive)");
      assert.equal((await h.req(admin, "patch", `/api/org-units/${a.id}`, { parentId: a.id })).status, 400, "own parent");
      assert.equal((await h.req(employee, "post", "/api/org-units", { name: "X" })).status, 403);
      assert.equal((await h.req(admin, "delete", "/api/org-units/3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b")).status, 404);
      assert.equal((await h.req(admin, "patch", `/api/users/${admin.id}`, { role: "EMPLOYEE" })).status, 400, "own role");
      assert.equal(await everything(), before);
    });
  });

  describe("the request id", () => {
    test("the audit row carries the request id the client sent (x-request-id) and the response echoes it", async () => {
      const res = await h.ctx.api.post("/api/org-units").set("Authorization", `Bearer ${admin.token}`).set("x-request-id", "client-req-0123456789").send({ name: "Traced" });
      assert.equal(res.status, 201);
      assert.equal(res.headers["x-request-id"], "client-req-0123456789");
      const [row] = await rows({ entityId: res.body.id });
      assert.equal(row.requestId, "client-req-0123456789");
    });

    test("without the header a UUID is generated, it is in the response header and in the audit row", async () => {
      const res = await h.req(admin, "post", "/api/org-units", { name: "Generated" });
      const id = res.headers["x-request-id"];
      assert.match(id, UUID);
      assert.equal((await rows({ entityId: res.body.id }))[0].requestId, id);
    });

    test("a malformed id from the client (spaces, control characters, too long) is replaced, so it cannot forge a log line", async () => {
      for (const bad of ["has space in it", "x".repeat(300), "short"]) {
        const res = await h.ctx.api.post("/api/org-units").set("Authorization", `Bearer ${admin.token}`).set("x-request-id", bad).send({ name: `N${bad.length}` });
        assert.equal(res.status, 201);
        assert.match(res.headers["x-request-id"], UUID, `replaced: ${bad.slice(0, 20)}`);
        assert.equal((await rows({ entityId: res.body.id }))[0].requestId, res.headers["x-request-id"]);
      }
    });

    test("two requests at the same time keep their own request ids", async () => {
      const names = Array.from({ length: 8 }, (_, i) => `Parallel ${i}`);
      const results = await Promise.all(
        names.map((name, i) => h.ctx.api.post("/api/org-units").set("Authorization", `Bearer ${admin.token}`).set("x-request-id", `parallel-request-${i}-aaaa`).send({ name })),
      );
      for (const [i, res] of results.entries()) {
        assert.equal(res.status, 201);
        assert.equal((await rows({ entityId: res.body.id }))[0].requestId, `parallel-request-${i}-aaaa`);
      }
    });

    test("a request that changes several things (rename + move) shares one request id across its rows", async () => {
      const a = (await h.req(admin, "post", "/api/org-units", { name: "A" })).body;
      const b = (await h.req(admin, "post", "/api/org-units", { name: "B" })).body;
      const res = await h.ctx.api.patch(`/api/org-units/${b.id}`).set("Authorization", `Bearer ${admin.token}`).set("x-request-id", "shared-request-id-1").send({ name: "B2", parentId: a.id });
      assert.equal(res.status, 200);
      const log = (await rows({ entityId: b.id })).filter((r) => r.action !== "ORG_UNIT_CREATED");
      assert.equal(log.length, 2);
      assert.ok(log.every((r) => r.requestId === "shared-request-id-1"));
    });
  });

  describe("same transaction (the change and its audit row stand or fall together)", () => {
    // Test-only triggers on the AuditLog table of this test's schema.
    const q = (sql) => prisma().$executeRawUnsafe(sql);
    const schema = () => `"${h.ctx.schema}"`;

    async function failAuditInsert() {
      await q(`CREATE FUNCTION ${schema()}.hr_test_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit insert refused (test)'; END $$`);
      await q(`CREATE TRIGGER hr_test_audit_fail BEFORE INSERT ON ${schema()}."AuditLog" FOR EACH ROW EXECUTE FUNCTION ${schema()}.hr_test_audit_fail()`);
    }
    // A DEFERRED constraint trigger fires at COMMIT, after every statement of the operation succeeded, the audit insert included.
    async function failAtCommit() {
      await q(`CREATE FUNCTION ${schema()}.hr_test_commit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit refused (test)'; END $$`);
      await q(`CREATE CONSTRAINT TRIGGER hr_test_commit_fail AFTER INSERT ON ${schema()}."AuditLog" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${schema()}.hr_test_commit_fail()`);
    }
    // The business change itself fails at COMMIT (after the audit insert succeeded): the audit row must not survive it.
    async function failBusinessCommit(table, event = "INSERT") {
      await q(`CREATE FUNCTION ${schema()}.hr_test_business_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'business commit refused (test)'; END $$`);
      await q(`CREATE CONSTRAINT TRIGGER hr_test_business_fail AFTER ${event} ON ${schema()}."${table}" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${schema()}.hr_test_business_fail()`);
    }
    afterEach(async () => {
      for (const table of ["OrgUnit", "User"]) await q(`DROP TRIGGER IF EXISTS hr_test_business_fail ON ${schema()}."${table}"`);
      await q(`DROP FUNCTION IF EXISTS ${schema()}.hr_test_business_fail()`);
      await q(`DROP TRIGGER IF EXISTS hr_test_audit_fail ON ${schema()}."AuditLog"`);
      await q(`DROP TRIGGER IF EXISTS hr_test_commit_fail ON ${schema()}."AuditLog"`);
      await q(`DROP FUNCTION IF EXISTS ${schema()}.hr_test_audit_fail()`);
      await q(`DROP FUNCTION IF EXISTS ${schema()}.hr_test_commit_fail()`);
    });

    const counts = async () => ({
      units: await prisma().orgUnit.count(),
      audit: await prisma().auditLog.count(),
    });

    test("if the audit insert fails, the unit is not created (500) and nothing is written", async () => {
      const before = await counts();
      await failAuditInsert();
      const res = await h.req(admin, "post", "/api/org-units", { name: "Ghost" });
      assert.equal(res.status, 500);
      assert.deepEqual(await counts(), before);
    });

    test("if the commit fails AFTER the audit insert, both the unit and the audit row are rolled back", async () => {
      const before = await counts();
      await failAtCommit();
      const res = await h.req(admin, "post", "/api/org-units", { name: "Ghost" });
      assert.equal(res.status, 500);
      assert.deepEqual(await counts(), before, "no unit without its audit row, no audit row without its unit");
    });

    test("if the unit's own commit fails AFTER the audit insert, there is no audit row for a unit that was never created", async () => {
      const before = await counts();
      await failBusinessCommit("OrgUnit");
      assert.equal((await h.req(admin, "post", "/api/org-units", { name: "Never existed" })).status, 500);
      assert.deepEqual(await counts(), before);
    });

    test("the same for a user change: a role change that cannot commit leaves no USER_ROLE_CHANGED row", async () => {
      const user = await h.createUser("EMPLOYEE");
      const before = await counts();
      await failBusinessCommit("User", "UPDATE");
      assert.equal((await h.req(admin, "patch", `/api/users/${user.id}`, { role: "MANAGER" })).status, 500);
      assert.deepEqual(await counts(), before);
      assert.equal((await prisma().user.findUnique({ where: { id: user.id } })).role, "EMPLOYEE");
    });

    test("the same for a rename: the name does not change when the audit cannot be written", async () => {
      const unit = (await h.req(admin, "post", "/api/org-units", { name: "Before" })).body;
      await failAuditInsert();
      assert.equal((await h.req(admin, "patch", `/api/org-units/${unit.id}`, { name: "After" })).status, 500);
      assert.equal((await prisma().orgUnit.findUnique({ where: { id: unit.id } })).name, "Before");
    });

    test("the same for a delete: the unit is still there when the audit cannot be written", async () => {
      const unit = (await h.req(admin, "post", "/api/org-units", { name: "Keep" })).body;
      await failAtCommit();
      assert.equal((await h.req(admin, "delete", `/api/org-units/${unit.id}`)).status, 500);
      assert.equal(await prisma().orgUnit.count({ where: { id: unit.id } }), 1);
    });

    test("user changes: the role is not changed and the sessions are not revoked when the audit cannot be written", async () => {
      const user = await h.createUser("EMPLOYEE");
      const before = await prisma().user.findUnique({ where: { id: user.id } });
      await failAtCommit();
      assert.equal((await h.req(admin, "patch", `/api/users/${user.id}`, { role: "MANAGER", name: "Changed" })).status, 500);
      const after = await prisma().user.findUnique({ where: { id: user.id } });
      assert.deepEqual(after, before, "role, name AND tokenVersion are unchanged: the token is not revoked for a change that did not happen");
      assert.equal((await h.call(user.token, "get", "/api/auth/me")).status, 200);
    });

    test("user creation: no user without its audit row", async () => {
      await failAuditInsert();
      const res = await h.req(admin, "post", "/api/users", { name: "Nobody", email: "nobody@hr.test", password: "Passw0rd-1" });
      assert.equal(res.status, 500);
      assert.equal(await prisma().user.count({ where: { email: "nobody@hr.test" } }), 0);
    });

    test("attendance correction: the check-out is not changed when the audit cannot be written", async () => {
      const user = await h.createUser("EMPLOYEE");
      const session = await h.seedSession(user, { checkedInHoursAgo: 30 });
      await failAtCommit();
      const checkOutAt = new Date(session.checkInAt.getTime() + 8 * h.HOUR).toISOString();
      assert.equal((await h.req(admin, "patch", `/api/attendance/${session.id}`, { checkOutAt, reason: "forgot to check out" })).status, 500);
      const after = await prisma().attendance.findUnique({ where: { id: session.id } });
      assert.equal(after.checkOutAt, null);
      assert.equal(after.correctedAt, null);
    });

    test("the other way round: a failure AFTER the audit insert (inside the operation) leaves no audit row", async () => {
      const audit = require(path.join(ROOT, "src/utils/audit"));
      const user = await h.createUser("EMPLOYEE");
      const before = await counts();
      await assert.rejects(
        prisma().$transaction(async (tx) => {
          await tx.user.update({ where: { id: user.id }, data: { name: "Half done" } });
          await audit.record(tx, { action: "USER_RENAMED", entity: "User", entityId: user.id, subjectUserId: user.id, after: { name: "Half done" } });
          throw new Error("the operation failed after the audit insert");
        }),
        /failed after the audit insert/,
      );
      assert.deepEqual(await counts(), before);
      assert.notEqual((await prisma().user.findUnique({ where: { id: user.id } })).name, "Half done");
    });
  });

  describe("no secret reaches the table", () => {
    test("a full account lifecycle (create, password changes, reset flow, logout) leaves no password, hash or token in any row", async () => {
      const mailer = require(path.join(ROOT, "src/utils/mailer"));
      const mails = [];
      mailer.setTransport(async (mail) => mails.push(mail));
      try {
        const created = await h.req(admin, "post", "/api/users", { name: "Grace Hopper", email: "grace@hr.test", password: "First-pw-1234" });
        const id = created.body.id;
        const grace = { ...created.body, token: await h.freshToken({ id }) };
        assert.equal((await h.req(grace, "patch", `/api/users/${id}`, { password: "Second-pw-1234", currentPassword: "First-pw-1234" })).status, 200);
        assert.equal((await h.req(admin, "patch", `/api/users/${id}`, { password: "Third-pw-1234" })).status, 200);

        assert.equal((await h.req(null, "post", "/api/auth/forgot-password", { email: "grace@hr.test" })).status, 202);
        for (let i = 0; i < 50 && mails.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(mails.length, 1, "the reset mail was handed to the transport");
        const token = /token=([A-Za-z0-9_-]+)|code: ([A-Za-z0-9_-]+)/.exec(mails[0].text);
        const resetToken = token[1] ?? token[2];
        assert.equal((await h.req(null, "post", "/api/auth/reset-password", { token: resetToken, password: "Fourth-pw-1234" })).status, 200);

        const secrets = ["First-pw-1234", "Second-pw-1234", "Third-pw-1234", "Fourth-pw-1234", resetToken];
        const stored = await prisma().user.findUnique({ where: { id } });
        secrets.push(stored.passwordHash, "scrypt$");
        for (const row of await prisma().passwordResetToken.findMany()) secrets.push(row.tokenHash);

        const text = JSON.stringify(await rows());
        for (const secret of secrets) assert.ok(!text.includes(secret), `the audit trail contains a secret: ${secret.slice(0, 12)}...`);
        const actions = (await rows({ subjectUserId: id })).map((r) => r.action);
        for (const expected of ["USER_CREATED", "USER_PASSWORD_CHANGED", "USER_PASSWORD_RESET_BY_ADMIN", "PASSWORD_RESET_REQUESTED", "PASSWORD_RESET_COMPLETED"]) {
          assert.ok(actions.includes(expected), `${expected} was audited (${actions.join(", ")})`);
        }
      } finally {
        mailer.resetTransport();
      }
    });

    test("every JSON key of every audit row belongs to the allowlist (a regression guard on real data)", async () => {
      const unit = (await h.req(admin, "post", "/api/org-units", { name: "Guard" })).body;
      await h.req(admin, "patch", `/api/org-units/${unit.id}`, { name: "Guard 2" });
      const user = (await h.req(admin, "post", "/api/users", { name: "Guard User", email: "guard@hr.test", password: "Passw0rd-1" })).body;
      await h.req(admin, "patch", `/api/users/${user.id}`, { name: "Guard User 2", password: "Passw0rd-2" });
      const { ALLOWED_FIELDS } = require(path.join(ROOT, "src/utils/audit"));
      for (const row of await rows()) {
        const allowed = new Set(ALLOWED_FIELDS[row.entity]);
        for (const side of [row.before, row.after]) {
          for (const key of Object.keys(side ?? {})) assert.ok(allowed.has(key), `${row.action}: ${key} is not allowlisted for ${row.entity}`);
        }
      }
    });
  });
});
