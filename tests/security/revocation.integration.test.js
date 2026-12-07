const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");
const { withoutRequestId } = require("../support/errors");
const { claims, decode, forge, nowSeconds, sign, b64 } = require("../support/jwt");

// SEC-2: tokens are revocable. Every token carries the user's tokenVersion; the version is raised in the same
// transaction as the security change, so every token issued before stops working on the very next request.
const OLD_SECRET = "retired-secret-retired-secret-retired-secret";
const PASSWORD = "Passw0rd-1";

describe("token revocation (SEC-2)", () => {
  before(() =>
    h.start({
      env: {
        JWT_PREVIOUS_SECRETS: OLD_SECRET,
        LOGIN_FAILURE_LIMIT: "1000",
        PASSWORD_RESET_URL: "https://app.example.com/reset-password",
        PASSWORD_RESET_MIN_RESPONSE_MS: "0",
      },
    }),
  );
  after(h.stop);
  beforeEach(h.reset);

  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const me = (token) => h.call(token, "get", "/api/auth/me");
  const login = (user, password = PASSWORD) => h.req(null, "post", "/api/auth/login", { email: user.email, password });
  const adminUsers = (token) => h.call(token, "get", "/api/users");

  describe("logout", () => {
    test("POST /api/auth/logout answers 204 and revokes the token that was used", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      assert.equal((await me(user.token)).status, 200);
      const res = await h.call(user.token, "post", "/api/auth/logout");
      assert.equal(res.status, 204);
      assert.equal(res.body && Object.keys(res.body).length, 0, "no body");
      assert.equal((await me(user.token)).status, 401);
    });

    test("it revokes EVERY token of the user (all devices), not only the one used", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      const sessions = [user.token, (await login(user)).body.token, (await login(user)).body.token];
      for (const token of sessions) assert.equal((await me(token)).status, 200);

      assert.equal((await h.call(sessions[1], "post", "/api/auth/logout")).status, 204);
      for (const token of sessions) assert.equal((await me(token)).status, 401, "every earlier session is over");
      assert.equal((await stored(user.id)).tokenVersion, 1, "the version moved by exactly one");
    });

    test("another user's sessions are not touched", async () => {
      const [a, b] = await Promise.all([h.createUser("EMPLOYEE"), h.createUser("MANAGER")]);
      await h.call(a.token, "post", "/api/auth/logout");
      assert.equal((await me(b.token)).status, 200);
      assert.equal((await stored(b.id)).tokenVersion, 0);
    });

    test("a new login after the logout works, and its token carries the new version", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      await h.call(user.token, "post", "/api/auth/logout");
      const session = await login(user);
      assert.equal(session.status, 200);
      assert.equal(decode(session.body.token).tv, 1);
      assert.equal((await me(session.body.token)).status, 200);
    });

    test("logging out twice with the same token: the second one is refused (it is already revoked)", async () => {
      const user = await h.createUser("EMPLOYEE");
      assert.equal((await h.call(user.token, "post", "/api/auth/logout")).status, 204);
      const again = await h.call(user.token, "post", "/api/auth/logout");
      assert.equal(again.status, 401);
      assert.equal((await stored(user.id)).tokenVersion, 1, "not raised a second time");
    });

    test("it needs a valid token (anonymous and malformed callers cannot revoke anyone)", async () => {
      const user = await h.createUser("EMPLOYEE");
      assert.equal((await h.call(null, "post", "/api/auth/logout")).status, 401);
      assert.equal((await h.call("garbage", "post", "/api/auth/logout")).status, 401);
      assert.equal((await stored(user.id)).tokenVersion, 0);
    });

    test("it is recorded in the audit trail with the actor and no secrets", async () => {
      const user = await h.createUser("EMPLOYEE");
      await h.call(user.token, "post", "/api/auth/logout");
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { action: "SESSIONS_REVOKED" } });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actorId, user.id);
      assert.equal(rows[0].subjectUserId, user.id);
      assert.ok(rows[0].requestId, "carries the request id");
      assert.ok(!JSON.stringify(rows[0]).includes(user.token));
    });

    test("logout during a burst of requests: nothing answers 500, everything after it is 401", async () => {
      const user = await h.createUser("EMPLOYEE");
      const burst = [];
      for (let i = 0; i < 20; i += 1) burst.push(me(user.token));
      burst.splice(10, 0, h.call(user.token, "post", "/api/auth/logout"));
      const statuses = (await Promise.all(burst)).map((res) => res.status);
      assert.ok(statuses.every((status) => [200, 204, 401].includes(status)), statuses.join(","));
      assert.equal(statuses.filter((s) => s === 204).length, 1);
      assert.equal((await me(user.token)).status, 401);
    });
  });

  describe("every security change revokes the tokens issued before it (and moves the version once)", () => {
    test("a password change by the user", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      const other = (await login(user)).body.token;
      const res = await h.req(user, "patch", `/api/users/${user.id}`, { password: "Another-pass-1", currentPassword: PASSWORD });
      assert.equal(res.status, 200);
      assert.equal((await me(user.token)).status, 401);
      assert.equal((await me(other)).status, 401, "their other session too");
      assert.equal((await stored(user.id)).tokenVersion, 1);
    });

    test("a password set by an administrator", async () => {
      const admin = await h.createUser("ADMIN");
      const user = await h.createUser("EMPLOYEE");
      await h.req(admin, "patch", `/api/users/${user.id}`, { password: "Admin-chosen-1" });
      assert.equal((await me(user.token)).status, 401);
      assert.equal((await me(admin.token)).status, 200);
      assert.equal((await stored(user.id)).tokenVersion, 1);
    });

    test("a role change, in both directions", async () => {
      const admin = await h.createUser("ADMIN");
      const user = await h.createUser("EMPLOYEE");
      await h.req(admin, "patch", `/api/users/${user.id}`, { role: "MANAGER" });
      assert.equal((await adminUsers(user.token)).status, 401, "the employee token is gone");
      const manager = await h.freshToken(user);
      assert.equal((await adminUsers(manager)).status, 200);
      await h.req(admin, "patch", `/api/users/${user.id}`, { role: "EMPLOYEE" });
      assert.equal((await adminUsers(manager)).status, 401, "the manager token is gone");
      assert.equal((await stored(user.id)).tokenVersion, 2);
    });

    test("a role change to the SAME role does not revoke anything", async () => {
      const admin = await h.createUser("ADMIN");
      const user = await h.createUser("EMPLOYEE");
      await h.req(admin, "patch", `/api/users/${user.id}`, { role: "EMPLOYEE", name: "Renamed Person" });
      assert.equal((await stored(user.id)).tokenVersion, 0);
      assert.equal((await me(user.token)).status, 200);
    });

    test("a deactivation, and the token stays dead after the account is re-activated", async () => {
      const admin = await h.createUser("ADMIN");
      const user = await h.createUser("EMPLOYEE");
      assert.equal((await h.req(admin, "delete", `/api/users/${user.id}`)).status, 200);
      assert.equal((await me(user.token)).status, 401);
      await h.req(admin, "patch", `/api/users/${user.id}`, { isActive: true });
      assert.equal((await me(user.token)).status, 401, "re-activation does not bring old tokens back");
      assert.equal((await me(await h.freshToken(user))).status, 200);
      assert.equal((await stored(user.id)).tokenVersion, 1, "only the deactivation raised it");
    });

    test("a password reset by e-mail link", async () => {
      const mailer = require("../../src/utils/mailer");
      const mails = [];
      mailer.setTransport(async (mail) => mails.push(mail));
      try {
        const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
        await h.req(null, "post", "/api/auth/forgot-password", { email: user.email });
        const token = new URL(mails[0].text.match(/https:\/\/\S+/)[0]).searchParams.get("token");
        assert.equal((await h.req(null, "post", "/api/auth/reset-password", { token, password: "Reset-pass-1" })).status, 200);
        assert.equal((await me(user.token)).status, 401);
        assert.equal((await stored(user.id)).tokenVersion, 1);
      } finally {
        mailer.resetTransport();
      }
    });

    test("changes that are NOT security changes keep tokens valid and do not move the version (name, org unit, e-mail)", async () => {
      const admin = await h.createUser("ADMIN");
      const user = await h.createUser("EMPLOYEE");
      const unit = await h.ctx.prisma.orgUnit.create({ data: { name: "Sales" } });
      for (const body of [{ name: "New Name" }, { orgUnitId: unit.id }, { email: "new-address@hr.test" }]) {
        assert.equal((await h.req(admin, "patch", `/api/users/${user.id}`, body)).status, 200, JSON.stringify(body));
      }
      assert.equal((await stored(user.id)).tokenVersion, 0);
      assert.equal((await me(user.token)).status, 200);
    });

    test("a request that is REFUSED revokes nothing (wrong current password, weak password, forbidden actor)", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      const other = await h.createUser("EMPLOYEE");
      await h.req(user, "patch", `/api/users/${user.id}`, { password: "Another-pass-1", currentPassword: "Wrong-pass-1" });
      await h.req(user, "patch", `/api/users/${user.id}`, { password: "weak", currentPassword: PASSWORD });
      await h.req(other, "patch", `/api/users/${user.id}`, { password: "Hijacked-pass-1" });
      assert.equal((await stored(user.id)).tokenVersion, 0);
      assert.equal((await me(user.token)).status, 200);
    });

    test("a failed login does not revoke anything", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      await login(user, "Wrong-pass-1");
      assert.equal((await stored(user.id)).tokenVersion, 0);
      assert.equal((await me(user.token)).status, 200);
    });
  });

  describe("the version inside the token", () => {
    test("must equal the user's CURRENT version: older, newer and exact", async () => {
      const user = await h.createUser("EMPLOYEE");
      await h.ctx.prisma.user.update({ where: { id: user.id }, data: { tokenVersion: 5 } });
      const make = (tv) => forge(claims(user.id, 600, { tokenVersion: tv }), { secret: h.JWT_SECRET });
      assert.equal((await me(make(5))).status, 200, "exact");
      for (const tv of [0, 4, 6, 2 ** 31]) assert.equal((await me(make(tv))).status, 401, `tv ${tv}`);
    });

    test("a token for a user whose row was removed or deactivated is refused", async () => {
      const gone = await h.createUser("EMPLOYEE");
      const inactive = await h.createUser("EMPLOYEE", null, { isActive: false });
      await h.ctx.prisma.user.delete({ where: { id: gone.id } });
      assert.equal((await me(gone.token)).status, 401);
      assert.equal((await me(inactive.token)).status, 401);
    });

    test("the login token carries the stored version, issuer and audience", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      await h.ctx.prisma.user.update({ where: { id: user.id }, data: { tokenVersion: 3 } });
      const payload = decode((await login(user)).body.token);
      assert.equal(payload.tv, 3);
      assert.equal(payload.iss, "hrms");
      assert.equal(payload.aud, "hrms-api");
      assert.equal(payload.sub, user.id);
    });

    test("the role is never read from the token: a signed `role: ADMIN` claim gives nothing", async () => {
      const user = await h.createUser("EMPLOYEE");
      const token = forge(claims(user.id, 600, { role: "ADMIN", isAdmin: true }), { secret: h.JWT_SECRET });
      assert.equal((await me(token)).status, 200);
      assert.equal((await adminUsers(token)).status, 403);
    });

    test("tokens of another environment (issuer or audience) are refused over HTTP", async () => {
      const user = await h.createUser("EMPLOYEE");
      for (const overrides of [{ iss: "hrms-staging" }, { aud: "hrms-api-staging" }, { iss: undefined }, { aud: undefined }, { tv: undefined }]) {
        const token = forge(claims(user.id, 600, overrides), { secret: h.JWT_SECRET });
        assert.equal((await me(token)).status, 401, JSON.stringify(overrides));
      }
    });

    test("every revocation answer looks like any other 401 (nothing says WHY the token is dead)", async () => {
      const user = await h.createUser("EMPLOYEE");
      await h.call(user.token, "post", "/api/auth/logout");
      const revoked = await me(user.token);
      const garbage = await me("garbage");
      assert.equal(revoked.status, 401);
      assert.deepEqual(withoutRequestId(revoked.body), withoutRequestId(garbage.body));
    });
  });

  describe("key rotation over HTTP", () => {
    test("a token signed with the retired secret is accepted until it expires; an unknown secret is not", async () => {
      const user = await h.createUser("EMPLOYEE");
      assert.equal((await me(forge(claims(user.id), { secret: OLD_SECRET }))).status, 200);
      assert.equal((await me(forge(claims(user.id), { secret: "x".repeat(48) }))).status, 401);
    });

    test("a retired-secret token is still revoked by tokenVersion like any other", async () => {
      const user = await h.createUser("EMPLOYEE");
      const old = forge(claims(user.id), { secret: OLD_SECRET });
      await h.call(user.token, "post", "/api/auth/logout");
      assert.equal((await me(old)).status, 401);
    });

    test("a new login is signed with the CURRENT secret, never with the retired one", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      const token = (await login(user)).body.token;
      const [header, body, signature] = token.split(".");
      assert.equal(signature, sign(`${header}.${body}`, h.JWT_SECRET));
      assert.notEqual(signature, sign(`${header}.${body}`, OLD_SECRET));
    });

    test("an expired retired-secret token is refused, as is one without exp", async () => {
      const user = await h.createUser("EMPLOYEE");
      assert.equal((await me(forge(claims(user.id, -5), { secret: OLD_SECRET }))).status, 401);
      assert.equal((await me(forge(claims(user.id, 600, { exp: undefined }), { secret: OLD_SECRET }))).status, 401);
      const manual = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: user.id, tv: 0, iss: "hrms", aud: "hrms-api", iat: nowSeconds(), exp: "tomorrow" })}`;
      assert.equal((await me(`${manual}.${sign(manual, OLD_SECRET)}`)).status, 401);
    });
  });
});
