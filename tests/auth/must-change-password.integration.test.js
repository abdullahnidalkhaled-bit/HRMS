const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");
const { decode } = require("../support/jwt");

// SEC-6: a password chosen by an ADMINISTRATOR (PATCH /api/users/:id with `password` for another user) must be replaced
// by its owner. Until then the account can only read /api/auth/me, log out and change its own password.
describe("mustChangePassword (SEC-6)", () => {
  before(() => h.start({ env: { PASSWORD_RESET_URL: "https://app.example.com/reset-password", PASSWORD_RESET_MIN_RESPONSE_MS: "0", PASSWORD_RESET_LIMIT: "1000" } }));
  after(h.stop);
  beforeEach(h.reset);

  const TEMP = "Temp-password-1";
  const OWN = "My-own-password-2";
  const stored = (id) => h.ctx.prisma.user.findUnique({ where: { id } });
  const login = (email, password) => h.req(null, "post", "/api/auth/login", { email, password });

  // an administrator sets a temporary password for `user`; returns a session of the user using it
  async function adminSetsPassword(admin, user, password = TEMP) {
    const res = await h.req(admin, "patch", `/api/users/${user.id}`, { password });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const session = await login(user.email, password);
    assert.equal(session.status, 200);
    return session.body;
  }

  test("an administrator setting someone's password marks the account, revokes its tokens and is audited", async () => {
    const admin = await h.createUser("ADMIN", null, { password: "Admin-pass-1" });
    const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
    const before = await stored(user.id);

    const res = await h.req(admin, "patch", `/api/users/${user.id}`, { password: TEMP });
    assert.equal(res.status, 200);
    assert.equal(res.body.mustChangePassword, true);
    assert.ok(!JSON.stringify(res.body).includes("passwordHash"));

    const after = await stored(user.id);
    assert.equal(after.mustChangePassword, true);
    assert.equal(after.tokenVersion, before.tokenVersion + 1);
    assert.equal((await h.call(user.token, "get", "/api/auth/me")).status, 401, "the user's earlier session ended");
    assert.equal((await h.call(admin.token, "get", "/api/auth/me")).status, 200, "the administrator's own session did not");

    const rows = await h.ctx.prisma.auditLog.findMany({ where: { action: "USER_PASSWORD_RESET_BY_ADMIN" } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actorId, admin.id);
    assert.equal(rows[0].subjectUserId, user.id);
    assert.ok(!JSON.stringify(rows[0]).includes(TEMP));
    assert.ok(!JSON.stringify(rows[0]).includes(after.passwordHash));
  });

  test("the login response and /me tell the client that a new password is required", async () => {
    const admin = await h.createUser("ADMIN");
    const user = await h.createUser("EMPLOYEE");
    const session = await adminSetsPassword(admin, user);
    assert.equal(session.user.mustChangePassword, true);
    assert.equal(decode(session.token).tv, (await stored(user.id)).tokenVersion);

    const me = await h.call(session.token, "get", "/api/auth/me");
    assert.equal(me.status, 200);
    assert.equal(me.body.user.mustChangePassword, true);
  });

  test("while it is required, everything else is refused with 403 PASSWORD_CHANGE_REQUIRED", async () => {
    const admin = await h.createUser("ADMIN");
    const manager = await h.createUser("MANAGER");
    const other = await h.createUser("EMPLOYEE");
    const session = await adminSetsPassword(admin, manager);

    const blocked = [
      ["get", "/api/users"],
      ["get", `/api/users/${other.id}`],
      ["post", "/api/users", { name: "Eve", email: "eve@hr.test", password: "Passw0rd-1" }],
      ["patch", `/api/users/${other.id}`, { name: "Renamed" }],
      ["delete", `/api/users/${other.id}`],
      ["get", "/api/org-units/tree"],
      ["post", "/api/org-units", { name: "Sneaky" }],
      ["post", "/api/attendance/check-in"],
      ["post", "/api/attendance/check-out"],
      ["get", "/api/attendance/me"],
      ["get", "/api/attendance"],
      ["post", "/api/auth/login-as", {}], // an unknown route is also gated (the gate runs before routing decisions)
    ];
    const before = await h.snapshot();
    for (const [method, route, body] of blocked) {
      const res = await h.call(session.token, method, route, body);
      if (route === "/api/auth/login-as") {
        assert.equal(res.status, 404, "a route that does not exist is a plain 404");
        continue;
      }
      assert.equal(res.status, 403, `${method.toUpperCase()} ${route}`);
      assert.equal(res.body.error.code, "PASSWORD_CHANGE_REQUIRED", `${method.toUpperCase()} ${route}`);
    }
    assert.equal(await h.snapshot(), before, "nothing was changed by the refused requests");
  });

  test("the gate also holds against look-alike paths for the allowed requests", async () => {
    const admin = await h.createUser("ADMIN");
    const user = await h.createUser("EMPLOYEE");
    const other = await h.createUser("EMPLOYEE");
    const session = await adminSetsPassword(admin, user);

    // PATCH is allowed only on the user's OWN record
    const patchOther = await h.call(session.token, "patch", `/api/users/${other.id}`, { password: OWN, currentPassword: TEMP });
    assert.equal(patchOther.status, 403);
    assert.equal(patchOther.body.error.code, "PASSWORD_CHANGE_REQUIRED");
    // GET on the own record is not on the list (only /api/auth/me is)
    const getSelf = await h.call(session.token, "get", `/api/users/${user.id}`);
    assert.equal(getSelf.body.error.code, "PASSWORD_CHANGE_REQUIRED");
    // other methods on /api/auth/me
    assert.equal((await h.call(session.token, "post", "/api/auth/me")).status, 404);
    // the allowed paths with different spelling must not open anything else
    const upper = await h.call(session.token, "get", `/API/USERS/${other.id}`);
    assert.equal(upper.status, 403);
    assert.equal(upper.body.error.code, "PASSWORD_CHANGE_REQUIRED");
    assert.equal((await stored(other.id)).tokenVersion, 0);
  });

  test("it may read who it is, log out, and change its own password", async () => {
    const admin = await h.createUser("ADMIN");
    const user = await h.createUser("EMPLOYEE");
    const first = await adminSetsPassword(admin, user);

    assert.equal((await h.call(first.token, "get", "/api/auth/me")).status, 200);
    assert.equal((await h.call(first.token, "post", "/api/auth/logout")).status, 204, "logout is allowed");
    assert.equal((await h.call(first.token, "get", "/api/auth/me")).status, 401, "and it works");
    assert.equal((await stored(user.id)).mustChangePassword, true, "logging out does not clear the requirement");

    const second = (await login(user.email, TEMP)).body;
    assert.equal(second.user.mustChangePassword, true);
    const change = await h.call(second.token, "patch", `/api/users/${user.id}`, { password: OWN, currentPassword: TEMP });
    assert.equal(change.status, 200);
    assert.equal(change.body.mustChangePassword, false);
  });

  test("changing it needs the TEMPORARY password; a refused attempt leaves the requirement in place", async () => {
    const admin = await h.createUser("ADMIN");
    const user = await h.createUser("EMPLOYEE");
    const session = await adminSetsPassword(admin, user);

    const attempts = [
      [{ password: OWN }, "INVALID_CURRENT_PASSWORD"],
      [{ password: OWN, currentPassword: "Not-the-temp-1" }, "INVALID_CURRENT_PASSWORD"],
      [{ password: "short", currentPassword: TEMP }, "VALIDATION_ERROR"],
      [{ password: "nodigitsatall", currentPassword: TEMP }, "VALIDATION_ERROR"],
    ];
    for (const [body, code] of attempts) {
      const res = await h.call(session.token, "patch", `/api/users/${user.id}`, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, code);
    }
    assert.equal((await stored(user.id)).mustChangePassword, true);
    assert.equal((await h.call(session.token, "get", "/api/auth/me")).status, 200, "the session is still alive");
  });

  test("a name-only change does not end the requirement", async () => {
    const admin = await h.createUser("ADMIN");
    const user = await h.createUser("EMPLOYEE");
    const session = await adminSetsPassword(admin, user);
    const res = await h.call(session.token, "patch", `/api/users/${user.id}`, { name: "New Name" });
    assert.equal(res.status, 200);
    assert.equal(res.body.mustChangePassword, true);
    assert.equal((await h.call(session.token, "get", "/api/users")).body.error.code, "PASSWORD_CHANGE_REQUIRED");
  });

  test("after choosing its own password the account is free: the old session ends, a new login has full access", async () => {
    const admin = await h.createUser("ADMIN");
    const user = await h.createUser("MANAGER");
    const session = await adminSetsPassword(admin, user);

    const change = await h.call(session.token, "patch", `/api/users/${user.id}`, { password: OWN, currentPassword: TEMP });
    assert.equal(change.status, 200);
    assert.equal((await stored(user.id)).mustChangePassword, false);
    assert.equal((await h.call(session.token, "get", "/api/auth/me")).status, 401, "a password change ends the session it was made in");

    assert.equal((await login(user.email, TEMP)).status, 401, "the temporary password is gone");
    const fresh = await login(user.email, OWN);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.user.mustChangePassword, false);
    assert.equal((await h.call(fresh.body.token, "get", "/api/users")).status, 200, "manager access is back");
    assert.equal((await h.call(fresh.body.token, "post", "/api/attendance/check-in")).status, 201);
  });

  test("a password chosen by its OWNER never sets the requirement (an admin changing their own, a user changing theirs)", async () => {
    const admin = await h.createUser("ADMIN", null, { password: "Admin-pass-1" });
    const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });

    const adminChange = await h.req(admin, "patch", `/api/users/${admin.id}`, { password: OWN, currentPassword: "Admin-pass-1" });
    assert.equal(adminChange.status, 200);
    assert.equal(adminChange.body.mustChangePassword, false);

    const userChange = await h.req(user, "patch", `/api/users/${user.id}`, { password: OWN, currentPassword: "Passw0rd-1" });
    assert.equal(userChange.status, 200);
    assert.equal(userChange.body.mustChangePassword, false);
  });

  test("creating a user with a password does not set it (the administrator hands the password over personally)", async () => {
    const admin = await h.createUser("ADMIN");
    const res = await h.req(admin, "post", "/api/users", { name: "New Hire", email: "new.hire@hr.test", password: "Welcome-pass-1" });
    assert.equal(res.status, 201);
    assert.equal(res.body.mustChangePassword, false);
    assert.equal((await login("new.hire@hr.test", "Welcome-pass-1")).body.user.mustChangePassword, false);
  });

  test("an administrator can set the password of another ADMINISTRATOR, who is then gated too", async () => {
    const [a, b] = [await h.createUser("ADMIN"), await h.createUser("ADMIN")];
    const session = await adminSetsPassword(a, b);
    const res = await h.call(session.token, "get", "/api/users");
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "PASSWORD_CHANGE_REQUIRED");
    assert.equal((await h.call(a.token, "get", "/api/users")).status, 200, "the other administrator keeps working");
  });

  test("the password policy applies to a password chosen by an administrator", async () => {
    const admin = await h.createUser("ADMIN");
    const user = await h.createUser("EMPLOYEE");
    for (const password of ["short1", "onlyletters", "12345678", "a".repeat(200) + "1"]) {
      const res = await h.req(admin, "patch", `/api/users/${user.id}`, { password });
      assert.equal(res.status, 400, password.slice(0, 20));
    }
    const row = await stored(user.id);
    assert.equal(row.mustChangePassword, false);
    assert.equal(row.tokenVersion, 0, "a refused request revokes nothing");
  });

  test("a non-admin cannot set someone else's password, and a manager cannot make the requirement vanish", async () => {
    const admin = await h.createUser("ADMIN");
    const manager = await h.createUser("MANAGER");
    const user = await h.createUser("EMPLOYEE");
    await adminSetsPassword(admin, user);
    const res = await h.req(manager, "patch", `/api/users/${user.id}`, { password: OWN });
    assert.equal(res.status, 403);
    assert.equal((await stored(user.id)).mustChangePassword, true);
    // the flag is not a writable field
    const direct = await h.req(admin, "patch", `/api/users/${user.id}`, { mustChangePassword: false });
    assert.equal(direct.status, 400, "unknown field");
    assert.equal((await stored(user.id)).mustChangePassword, true);
  });

  test("the gate is read from the database on every request: it applies to a token issued before the flag was set", async () => {
    const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
    // the flag is set without touching the token version, e.g. by a direct database change or another instance
    await h.ctx.prisma.user.update({ where: { id: user.id }, data: { mustChangePassword: true } });
    const res = await h.req(user, "get", "/api/users/" + user.id);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "PASSWORD_CHANGE_REQUIRED");
  });

  test("the gate is lifted for a user that finishes a password reset by e-mail link", async () => {
    const mailer = require(path.join(__dirname, "..", "..", "src/utils/mailer"));
    const mails = [];
    mailer.setTransport(async (mail) => mails.push(mail));
    try {
      const admin = await h.createUser("ADMIN");
      const user = await h.createUser("EMPLOYEE");
      await adminSetsPassword(admin, user);
      assert.equal((await h.req(null, "post", "/api/auth/forgot-password", { email: user.email })).status, 202);
      const token = new URL(mails[0].text.match(/https:\/\/\S+/)[0]).searchParams.get("token");
      assert.equal((await h.req(null, "post", "/api/auth/reset-password", { token, password: OWN })).status, 200);
      const session = await login(user.email, OWN);
      assert.equal(session.body.user.mustChangePassword, false);
      assert.equal((await h.call(session.body.token, "get", `/api/users/${user.id}`)).status, 200);
    } finally {
      mailer.resetTransport();
    }
  });

  test("a deactivated account with the requirement still cannot log in at all", async () => {
    const admin = await h.createUser("ADMIN");
    const user = await h.createUser("EMPLOYEE");
    await adminSetsPassword(admin, user);
    await h.req(admin, "delete", `/api/users/${user.id}`);
    assert.equal((await login(user.email, TEMP)).status, 401);
  });
});
