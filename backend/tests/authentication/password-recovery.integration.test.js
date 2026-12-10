// PASSWORD RECOVERY: POST /api/auth/forgot-password and POST /api/auth/reset-password, against the real app and a real PostgreSQL. (Phase 7: this flow had no test.)
// The mail boundary is the one the application documents (utils/mailer.setTransport): the test is the "provider" and receives the message, token included, exactly
// as a real one would - the API itself never returns or logs it. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const h = require("../support/db");
const { PASSWORD, seedWorld, seedOtherOrganization } = require("../support/world");

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const NEW_PASSWORD = "Brand-New-Passw0rd";

describe("password recovery", () => {
  let w;
  let sent;
  let mailer;

  before(async () => {
    // the limiters are not what this file is about (they are tested in rate-limiting.integration.test.js): they are lifted so that many requests from one address are fine
    await h.start({ env: { PASSWORD_RESET_MIN_RESPONSE_MS: "10", PASSWORD_RESET_LIMIT: "10000", LOGIN_FAILURE_LIMIT: "10000", LOGIN_ACCOUNT_THRESHOLD: "10000" } });
    mailer = require(path.join(h.ROOT, "src", "utils", "mailer.js"));
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
    sent = [];
    mailer.setTransport(async (message) => void sent.push(message));
  });

  const forgot = (email) => h.req(null, "post", "/api/auth/forgot-password", { email });
  const reset = (token, password) => h.req(null, "post", "/api/auth/reset-password", { token, password });
  const login = (user, password) => h.req(null, "post", "/api/auth/login", { email: user.email, password });
  const tokenFromMail = (message) => /Your reset code: (\S+)/.exec(message.text)?.[1];
  const tokensOf = (user) => h.ctx.prisma.passwordResetToken.findMany({ where: { userId: user.id } });
  const auditOf = (action) => h.ctx.prisma.auditLog.findMany({ where: { action }, orderBy: { createdAt: "asc" } });
  // the mail is sent after the answer for an existing account (it must not slow it down): wait until the transport has been called
  const mailArrived = async (count = 1) => {
    for (let i = 0; i < 100 && sent.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    return sent;
  };
  const request = async (user) => {
    const before = sent.length;
    assert.equal((await forgot(user.email)).status, 202);
    await mailArrived(before + 1);
    return tokenFromMail(sent[sent.length - 1]);
  };

  describe("requesting a reset", () => {
    test("an existing account: 202 with the generic message, ONE hashed token row, ONE audit row, and the mail carries the token - the API and the database never do", async () => {
      const res = await forgot(w.employee.email);
      assert.equal(res.status, 202);
      assert.deepEqual(res.body, { message: "If the e-mail address belongs to an account, a reset link has been sent." });
      await mailArrived();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].to, w.employee.email);
      const token = tokenFromMail(sent[0]);
      assert.ok(token && token.length >= 40, "a long random token (256 bits)");
      assert.ok(!JSON.stringify(res.body).includes(token), "the answer does not contain the token");

      const [row, ...others] = await tokensOf(w.employee);
      assert.equal(others.length, 0);
      assert.equal(row.tokenHash, sha256(token), "only the SHA-256 of the token is stored");
      assert.notEqual(row.tokenHash, token);
      assert.equal(row.usedAt, null);
      const minutes = (row.expiresAt.getTime() - Date.now()) / 60_000;
      assert.ok(minutes > 25 && minutes <= 30.5, `expires in 30 minutes (${minutes.toFixed(1)})`);

      const [audit, ...more] = await auditOf("PASSWORD_RESET_REQUESTED");
      assert.equal(more.length, 0);
      assert.deepEqual([audit.entity, audit.entityId, audit.actorId, audit.subjectUserId, audit.organizationId], ["User", w.employee.id, null, w.employee.id, w.organization.id]);
      assert.ok(!JSON.stringify(audit).includes(token) && !JSON.stringify(audit).includes(row.tokenHash), "no token, no hash in the audit row");
    });

    test("NO ACCOUNT ENUMERATION: an unknown address, an inactive account and an account of a deactivated Organization get exactly the same answer, and nothing is created or sent", async () => {
      const o = await seedOtherOrganization({ passwords: true });
      await h.ctx.prisma.user.update({ where: { id: w.peer.id }, data: { isActive: false } });
      await h.ctx.prisma.organization.update({ where: { id: o.organization.id }, data: { isActive: false } });
      const known = await forgot(w.employee.email);
      await mailArrived();
      const answers = [await forgot("nobody@example.com"), await forgot(w.peer.email), await forgot(o.employee.email)];
      for (const answer of answers) assert.deepEqual([answer.status, answer.body], [known.status, known.body]);
      assert.equal(sent.length, 1, "only the active account of the active Organization received a mail");
      assert.equal(await h.ctx.prisma.passwordResetToken.count(), 1);
      assert.equal((await auditOf("PASSWORD_RESET_REQUESTED")).length, 1);
    });

    test("a new request CANCELS the older token: only the newest works", async () => {
      const first = await request(w.employee);
      const second = await request(w.employee);
      assert.notEqual(first, second);
      assert.equal((await tokensOf(w.employee)).length, 1, "one live token per account");
      assert.deepEqual([(await reset(first, NEW_PASSWORD)).status, (await reset(first, NEW_PASSWORD)).body.error.code], [400, "INVALID_RESET_TOKEN"]);
      assert.equal((await reset(second, NEW_PASSWORD)).status, 200);
    });

    test("the e-mail is validated and normalized; unknown fields are refused; nothing is created for a bad request", async () => {
      for (const body of [{}, { email: "not-an-address" }, { email: "a@b.co", role: "ADMIN" }, { email: "x".repeat(260) + "@example.com" }]) {
        const res = await h.req(null, "post", "/api/auth/forgot-password", body);
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], JSON.stringify(body).slice(0, 60));
      }
      assert.equal((await forgot(`  ${w.employee.email.toUpperCase()}  `)).status, 202, "case and spaces do not matter");
      await mailArrived();
      assert.equal(sent.length, 1);
    });

    test("an account that must change its password can still ask for a reset (it is the way out when the temporary password is lost)", async () => {
      await h.ctx.prisma.user.update({ where: { id: w.employee.id }, data: { mustChangePassword: true } });
      const token = await request(w.employee);
      assert.equal((await reset(token, NEW_PASSWORD)).status, 200);
    });

    test("a failing audit write undoes the request: no token row survives, no mail is sent - and the ANSWER is still the same generic one", async () => {
      const role = `"${h.ctx.runtimeRole}"`;
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      try {
        const res = await forgot(w.employee.email);
        assert.equal(res.status, 202, "the answer never reveals that something went wrong behind it");
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(await h.ctx.prisma.passwordResetToken.count(), 0, "the token is not kept without its audit row");
      assert.equal(sent.length, 0);
    });
  });

  describe("resetting the password", () => {
    test("a valid token sets the password, ends EVERY session (the old token dies), clears the forced change, single-use, and writes one audit row with no secret", async () => {
      await h.ctx.prisma.user.update({ where: { id: w.employee.id }, data: { mustChangePassword: true } });
      const oldToken = (await login(w.employee, PASSWORD)).body.token;
      assert.equal((await h.call(oldToken, "get", "/api/auth/me")).status, 200);
      const token = await request(w.employee);
      const before = await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } });

      const res = await reset(token, NEW_PASSWORD);
      assert.deepEqual([res.status, res.body], [200, { message: "Your password was changed. Log in with the new password." }]);

      const after = await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } });
      assert.notEqual(after.passwordHash, before.passwordHash);
      assert.equal(after.mustChangePassword, false);
      assert.equal(after.tokenVersion, before.tokenVersion + 1);
      assert.equal((await h.call(oldToken, "get", "/api/auth/me")).status, 401, "a session opened before the reset is dead");
      assert.equal((await login(w.employee, PASSWORD)).status, 401, "the old password no longer works");
      assert.equal((await login(w.employee, NEW_PASSWORD)).status, 200, "the new one does");

      assert.deepEqual((await tokensOf(w.employee)).map((t) => t.usedAt !== null), [true], "the token is spent (and no other token of the user remains)");
      const [audit, ...more] = await auditOf("PASSWORD_RESET_COMPLETED");
      assert.equal(more.length, 0);
      assert.deepEqual([audit.actorId, audit.subjectUserId, audit.organizationId, audit.after], [w.employee.id, w.employee.id, w.organization.id, { passwordChanged: true, sessionsRevoked: true, mustChangePassword: false }]);
      const everything = JSON.stringify(await h.ctx.prisma.auditLog.findMany());
      for (const secret of [token, NEW_PASSWORD, PASSWORD, after.passwordHash, sha256(token)]) assert.ok(!everything.includes(secret), "no credential, token or hash is in any audit row");
    });

    test("a token works ONCE; an unknown, a malformed and an EXPIRED one are the same 400 INVALID_RESET_TOKEN", async () => {
      const token = await request(w.employee);
      assert.equal((await reset(token, NEW_PASSWORD)).status, 200);
      const again = await reset(token, "Another-Passw0rd");
      assert.deepEqual([again.status, again.body.error.code], [400, "INVALID_RESET_TOKEN"]);
      assert.equal((await login(w.employee, NEW_PASSWORD)).status, 200, "the reuse changed nothing");

      const unknown = await reset(crypto.randomBytes(32).toString("base64url"), NEW_PASSWORD);
      assert.deepEqual([unknown.status, unknown.body.error.code], [400, "INVALID_RESET_TOKEN"]);

      const expiring = await request(w.manager);
      await h.exec(`UPDATE "PasswordResetToken" SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE "userId" = $1`, w.manager.id);
      const expired = await reset(expiring, NEW_PASSWORD);
      assert.deepEqual([expired.status, expired.body.error.code], [400, "INVALID_RESET_TOKEN"]);
      assert.equal((await login(w.manager, PASSWORD)).status, 200, "the old password still works: nothing was changed");
    });

    test("a token expiring at the very moment is refused: the edge is exclusive (expiresAt <= now)", async () => {
      const token = await request(w.employee);
      await h.exec(`UPDATE "PasswordResetToken" SET "expiresAt" = (now() AT TIME ZONE 'UTC') WHERE "userId" = $1`, w.employee.id);
      assert.equal((await reset(token, NEW_PASSWORD)).status, 400);
    });

    test("the password must meet the policy: a weak one is a 400 and the token is NOT consumed (the user can try again)", async () => {
      const token = await request(w.employee);
      for (const password of ["short1", "alllettersnodigit", "12345678901", "x".repeat(129) + "1"]) {
        const res = await reset(token, password);
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"], password.slice(0, 12));
      }
      assert.deepEqual((await tokensOf(w.employee)).map((t) => t.usedAt), [null]);
      assert.equal((await reset(token, NEW_PASSWORD)).status, 200);
    });

    test("the body is strict: extra fields, a short token and a missing password are 400s", async () => {
      for (const body of [{ token: "x".repeat(30), password: NEW_PASSWORD, userId: w.admin.id }, { token: "short", password: NEW_PASSWORD }, { token: "x".repeat(30) }, { password: NEW_PASSWORD }]) {
        const res = await h.req(null, "post", "/api/auth/reset-password", body);
        assert.deepEqual([res.status, res.body.error.code], [400, "VALIDATION_ERROR"]);
      }
    });

    test("an account deactivated AFTER asking, or whose Organization was, cannot use its token", async () => {
      const o = await seedOtherOrganization({ passwords: true });
      const mine = await request(w.employee);
      const theirs = await request(o.employee);
      await h.ctx.prisma.user.update({ where: { id: w.employee.id }, data: { isActive: false } });
      await h.ctx.prisma.organization.update({ where: { id: o.organization.id }, data: { isActive: false } });
      assert.equal((await reset(mine, NEW_PASSWORD)).status, 400);
      assert.equal((await reset(theirs, NEW_PASSWORD)).status, 400);
      await h.ctx.prisma.user.update({ where: { id: w.employee.id }, data: { isActive: true } });
      assert.equal((await login(w.employee, PASSWORD)).status, 200, "nothing was changed by the refused resets");
    });

    test("a reset of one account touches no other account", async () => {
      const before = await h.ctx.prisma.user.findMany({ where: { id: { not: w.employee.id } }, orderBy: { id: "asc" } });
      assert.equal((await reset(await request(w.employee), NEW_PASSWORD)).status, 200);
      assert.deepEqual(await h.ctx.prisma.user.findMany({ where: { id: { not: w.employee.id } }, orderBy: { id: "asc" } }), before);
    });

    test("CONCURRENT resets with ONE token (six at once, six different passwords): exactly one wins and exactly one of the passwords works", async () => {
      const token = await request(w.employee);
      const passwords = Array.from({ length: 6 }, (_, n) => `Winner-Candidate-${n}x`);
      const answers = await Promise.all(passwords.map((password) => reset(token, password)));
      assert.deepEqual(answers.map((a) => a.status).sort(), [200, 400, 400, 400, 400, 400], JSON.stringify(answers.map((a) => a.body)));
      assert.ok(answers.filter((a) => a.status === 400).every((a) => a.body.error.code === "INVALID_RESET_TOKEN"));
      const working = [];
      for (const password of passwords) if ((await login(w.employee, password)).status === 200) working.push(password);
      assert.equal(working.length, 1, "one password, the winner's");
      assert.equal(passwords.indexOf(working[0]), answers.findIndex((a) => a.status === 200), "and it is the password of the request that got the 200");
      assert.equal((await auditOf("PASSWORD_RESET_COMPLETED")).length, 1);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } })).tokenVersion, 1, "sessions revoked once");
    });

    test("a failing audit write undoes the whole reset: the password is unchanged, the old session lives, and the token is NOT consumed", async () => {
      const token = await request(w.employee);
      const session = (await login(w.employee, PASSWORD)).body.token;
      const before = await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } });
      const role = `"${h.ctx.runtimeRole}"`;
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      let res;
      try {
        res = await reset(token, NEW_PASSWORD);
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      assert.equal(res.status, 500);
      assert.deepEqual(await h.ctx.prisma.user.findUnique({ where: { id: w.employee.id } }), before, "not a column of the account changed");
      assert.deepEqual((await tokensOf(w.employee)).map((t) => t.usedAt), [null], "the token is still usable");
      assert.equal((await h.call(session, "get", "/api/auth/me")).status, 200);
      assert.equal((await auditOf("PASSWORD_RESET_COMPLETED")).length, 0, "no row of success without the success");
      assert.equal((await reset(token, NEW_PASSWORD)).status, 200, "and once the audit works again, the same token resets");
    });

    test("a SUPER_ADMIN can recover too, and nobody's recovery produces a token for somebody else", async () => {
      const token = await request(w.superAdmin);
      assert.equal((await tokensOf(w.admin)).length, 0);
      assert.equal((await reset(token, NEW_PASSWORD)).status, 200);
      assert.equal((await login(w.superAdmin, NEW_PASSWORD)).status, 200);
    });
  });
});
