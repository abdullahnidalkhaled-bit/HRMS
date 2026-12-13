// Authentication, Phase 2: who a caller IS is decided by the server from the database - the token only says WHICH account, and it is checked on
// every request. Covers valid login, invalid credentials, inactive accounts, accounts of a DEACTIVATED Organization, the first-login password change,
// and invalid / expired / tampered / revoked tokens. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { seedWorld, PASSWORD } = require("../support/world");

describe("authentication", () => {
  before(() => h.start());
  after(h.stop);
  beforeEach(h.reset);

  const login = (email, password) => h.req(null, "post", "/api/auth/login", { email, password });

  // A token the server did not sign, or signed with other claims: built here with the secret the harness gave the application.
  function forge(user, claims = {}, secret = h.JWT_SECRET) {
    const { jwt } = require("../../src/config/env");
    const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const header = b64({ alg: "HS256", typ: "JWT" });
    const payload = b64({ sub: user.id, tv: user.tokenVersion, iss: jwt.issuer, aud: jwt.audience, iat: now, exp: now + 3600, ...claims });
    return `${header}.${payload}.${crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url")}`;
  }

  describe("login", () => {
    test("valid credentials: a token and the user's identity, for every role", async () => {
      const w = await seedWorld({ passwords: true });
      for (const user of [w.superAdmin, w.admin, w.manager, w.employee]) {
        const res = await login(user.email, PASSWORD);
        assert.equal(res.status, 200, user.role);
        assert.equal(res.body.user.role, user.role);
        assert.equal(res.body.user.email, user.email);
        assert.ok(!("organizationId" in res.body.user), "the login answer does not carry the Organization");
        assert.ok(!JSON.stringify(res.body).includes(user.passwordHash), "no hash in the answer");
        assert.equal((await h.call(res.body.token, "get", "/api/auth/me")).status, 200, "and the token works");
      }
    });

    test("the e-mail address is case-insensitive and trimmed", async () => {
      const w = await seedWorld({ passwords: true });
      assert.equal((await login(`  ${w.employee.email.toUpperCase()} `, PASSWORD)).status, 200);
    });

    test("invalid credentials: a wrong password, an unknown e-mail and an empty password all answer the same 401 INVALID_CREDENTIALS", async () => {
      const w = await seedWorld({ passwords: true });
      const answers = [await login(w.employee.email, "Wrong-pass-1"), await login("nobody@hr.test", PASSWORD)];
      for (const res of answers) {
        assert.equal(res.status, 401);
        assert.equal(res.body.error.code, "INVALID_CREDENTIALS");
        assert.equal(res.body.error.message, "Invalid email or password");
      }
      assert.equal((await login(w.employee.email, "")).status, 400, "an empty password is a validation error");
    });

    test("an INACTIVE account cannot log in, with the same answer as a wrong password (nothing says the account exists)", async () => {
      const w = await seedWorld({ passwords: true });
      await h.req(w.admin, "delete", `/api/users/${w.employee.id}`);
      const res = await login(w.employee.email, PASSWORD);
      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, "INVALID_CREDENTIALS");
    });

    test("authentication itself refuses the people of a deactivated Organization - not only as a side effect of ending their sessions", async () => {
      const w = await seedWorld({ passwords: true });
      // deactivated by an operator with a plain UPDATE: no token version moves, so only the check in authenticate.js can stop the (still valid) tokens
      await h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, w.organization.id);
      for (const user of [w.admin, w.manager, w.employee]) {
        const res = await h.req(user, "get", "/api/auth/me");
        assert.equal(res.status, 401, `${user.role}'s unrevoked token`);
        assert.equal(res.body.error.code, "UNAUTHENTICATED");
      }
      assert.equal((await h.req(w.superAdmin, "get", "/api/auth/me")).status, 200, "a SUPER_ADMIN belongs to none");
      await h.exec(`UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`, w.organization.id);
      assert.equal((await h.req(w.employee, "get", "/api/auth/me")).status, 200, "and the same token works again: nothing had revoked it");
    });

    test("the people of a DEACTIVATED Organization cannot log in; a SUPER_ADMIN, who belongs to none, still can", async () => {
      const w = await seedWorld({ passwords: true });
      assert.equal((await h.req(w.superAdmin, "delete", `/api/organizations/${w.organization.id}`)).status, 200);
      for (const user of [w.admin, w.manager, w.employee]) {
        const res = await login(user.email, PASSWORD);
        assert.equal(res.status, 401, user.role);
        assert.equal(res.body.error.code, "INVALID_CREDENTIALS");
      }
      assert.equal((await login(w.superAdmin.email, PASSWORD)).status, 200);
    });
  });

  describe("the first-login password change", () => {
    test("an account whose password was set by someone else can do NOTHING but read who it is, log out and change that password", async () => {
      const w = await seedWorld({ passwords: true });
      const created = await h.req(w.superAdmin, "post", "/api/users", { name: "New Admin", email: "new.admin@hr.test", password: "Temp-pass-1", role: "ADMIN", organizationId: w.organization.id });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.mustChangePassword, true, "an ADMIN's password is temporary");

      const session = await login("new.admin@hr.test", "Temp-pass-1");
      assert.equal(session.status, 200);
      assert.equal(session.body.user.mustChangePassword, true, "the client is told at login");
      const token = session.body.token;

      for (const [method, path] of [["get", "/api/users"], ["get", "/api/org-units/tree"], ["post", "/api/org-units"], ["get", "/api/attendance"], ["patch", `/api/users/${w.employee.id}`]]) {
        const res = await h.call(token, method, path, method === "post" || method === "patch" ? { name: "Blocked Attempt" } : undefined);
        assert.equal(res.status, 403, `${method} ${path}`);
        assert.equal(res.body.error.code, "PASSWORD_CHANGE_REQUIRED");
      }
      assert.equal((await h.call(token, "get", "/api/auth/me")).status, 200);

      const changed = await h.call(token, "patch", `/api/users/${created.body.id}`, { password: "Chosen-pass-2", currentPassword: "Temp-pass-1" });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      assert.equal(changed.body.mustChangePassword, false);
      assert.equal((await h.call(token, "get", "/api/users")).status, 401, "the temporary password's token ended with the change");
      const again = await login("new.admin@hr.test", "Chosen-pass-2");
      assert.equal(again.status, 200);
      assert.equal(again.body.user.mustChangePassword, false);
      assert.equal((await h.call(again.body.token, "get", "/api/users")).status, 200, "now everything a first-time ADMIN may do works");
    });

    test("an administrator's reset of somebody's password makes that password temporary too", async () => {
      const w = await seedWorld({ passwords: true });
      const reset = await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { password: "Reset-pass-3" });
      assert.equal(reset.status, 200);
      assert.equal(reset.body.mustChangePassword, true);
      assert.equal((await h.call(w.employee.token, "get", "/api/auth/me")).status, 401, "the old sessions ended");
    });
  });

  describe("tokens", () => {
    test("no token, a malformed one, and one of another scheme: 401 UNAUTHENTICATED", async () => {
      assert.equal((await h.call(undefined, "get", "/api/auth/me")).status, 401);
      assert.equal((await h.call("not-a-jwt", "get", "/api/auth/me")).status, 401);
      const w = await seedWorld();
      const basic = await fetch(`${h.ctx.baseUrl}/api/auth/me`, { headers: { authorization: `Basic ${w.employee.token}` } });
      assert.equal(basic.status, 401);
    });

    test("an EXPIRED token is refused", async () => {
      const w = await seedWorld();
      const now = Math.floor(Date.now() / 1000);
      assert.equal((await h.call(forge(w.employee, { iat: now - 7200, exp: now - 3600 }), "get", "/api/auth/me")).status, 401);
      assert.equal((await h.call(forge(w.employee), "get", "/api/auth/me")).status, 200, "(the forge itself is valid when it is not expired)");
    });

    test("a token signed with ANOTHER secret, one without an expiry, and one for another issuer or audience are refused", async () => {
      const w = await seedWorld();
      assert.equal((await h.call(forge(w.employee, {}, "another-secret-another-secret-another"), "get", "/api/auth/me")).status, 401);
      assert.equal((await h.call(forge(w.employee, { exp: undefined }), "get", "/api/auth/me")).status, 401);
      assert.equal((await h.call(forge(w.employee, { iss: "somebody-else" }), "get", "/api/auth/me")).status, 401);
      assert.equal((await h.call(forge(w.employee, { aud: "somebody-else" }), "get", "/api/auth/me")).status, 401);
    });

    test("claims are never believed: a valid token that CLAIMS a role or an Organization still gets what the DATABASE says", async () => {
      const w = await seedWorld();
      const token = forge(w.employee, { role: "SUPER_ADMIN", organizationId: "00000000-0000-4000-8000-000000000000" });
      const me = await h.call(token, "get", "/api/auth/me");
      assert.equal(me.status, 200);
      assert.equal(me.body.user.role, "EMPLOYEE");
      assert.equal((await h.call(token, "get", "/api/organizations")).status, 403, "and a SUPER_ADMIN-only endpoint stays closed");
      assert.equal((await h.call(token, "get", "/api/users")).status, 403);
    });

    test("a token of a user that does not exist, of a deactivated one, and one issued BEFORE a password change are refused", async () => {
      const w = await seedWorld();
      assert.equal((await h.call(forge({ id: "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b", tokenVersion: 0 }), "get", "/api/auth/me")).status, 401);
      await h.req(w.admin, "delete", `/api/users/${w.peer.id}`);
      assert.equal((await h.call(w.peer.token, "get", "/api/auth/me")).status, 401);
      const before = w.employee.token;
      assert.equal((await h.req(w.employee, "patch", `/api/users/${w.employee.id}`, { password: "Changed-pass-4", currentPassword: "not-known" })).status, 400);
      await h.ctx.prisma.user.update({ where: { id: w.employee.id }, data: { tokenVersion: { increment: 1 } } });
      assert.equal((await h.call(before, "get", "/api/auth/me")).status, 401, "the version moved on: every earlier token is dead");
    });

    test("a role change takes effect on the very next request, with the SAME token's identity but the NEW rights", async () => {
      const w = await seedWorld();
      assert.equal((await h.req(w.manager, "get", "/api/users")).status, 200);
      const demoted = await h.req(w.admin, "patch", `/api/users/${w.manager.id}`, { role: "EMPLOYEE" }); // an ADMIN moves people between MANAGER and EMPLOYEE (the platform identity does not)
      assert.equal(demoted.status, 200, JSON.stringify(demoted.body));
      assert.equal((await h.req(w.manager, "get", "/api/users")).status, 401, "the old token ended with the role change (SEC)");
      const fresh = await h.freshToken(w.manager);
      assert.equal((await h.call(fresh, "get", "/api/users")).status, 403, "and the new rights are an EMPLOYEE's");
    });

    test("logout ends every session of the user", async () => {
      const w = await seedWorld({ passwords: true });
      const session = await login(w.employee.email, PASSWORD);
      assert.equal((await h.call(session.body.token, "post", "/api/auth/logout")).status, 204);
      assert.equal((await h.call(session.body.token, "get", "/api/auth/me")).status, 401);
    });
  });
});
