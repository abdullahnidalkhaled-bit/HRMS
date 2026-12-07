const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

// POST /api/auth/login and GET /api/auth/me on the real app and a real database.
describe("authentication: login", () => {
  before(h.start);
  after(h.stop);
  beforeEach(h.reset);

  const PASSWORD = "Passw0rd-1";
  const login = (email, password) => h.req(null, "post", "/api/auth/login", { email, password });

  test("valid credentials return a token and the public user fields only", async () => {
    const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
    const res = await login(user.email, PASSWORD);

    assert.equal(res.status, 200);
    assert.equal(typeof res.body.token, "string");
    assert.deepEqual(Object.keys(res.body.user).sort(), ["email", "id", "mustChangePassword", "name", "role"]);
    assert.equal(res.body.user.mustChangePassword, false);
    assert.equal(res.body.user.id, user.id);
    assert.ok(!JSON.stringify(res.body).includes("passwordHash"), "the password hash is never returned");
  });

  test("the token it returns opens protected endpoints", async () => {
    const user = await h.createUser("MANAGER", null, { password: PASSWORD });
    const { body } = await login(user.email, PASSWORD);

    const me = await h.call(body.token, "get", "/api/auth/me");
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.user, { id: user.id, role: "MANAGER", orgUnitId: null, isActive: true, mustChangePassword: false });
  });

  test("the email is trimmed and case-insensitive", async () => {
    const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
    const res = await login(`  ${user.email.toUpperCase()}  `, PASSWORD);
    assert.equal(res.status, 200);
    assert.equal(res.body.user.id, user.id);
  });

  test("wrong password, unknown email and deactivated user all get the same 401 (no account enumeration)", async () => {
    const active = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
    const inactive = await h.createUser("EMPLOYEE", null, { password: PASSWORD, isActive: false });

    const answers = [
      await login(active.email, "Wrong-pass-9"),
      await login("nobody@hr.test", PASSWORD),
      await login(inactive.email, PASSWORD), // right password, but the account is deactivated
    ];
    for (const res of answers) {
      assert.equal(res.status, 401);
      // the same body for all three, carrying the request id the client can quote (the one of the x-request-id header)
      assert.deepEqual(res.body, { error: { code: "INVALID_CREDENTIALS", message: "Invalid email or password", requestId: res.headers["x-request-id"] } });
    }
  });

  test("malformed bodies are rejected with 400 before touching the database", async () => {
    for (const body of [{}, { email: "a@b.co" }, { password: PASSWORD }, { email: "not-an-email", password: PASSWORD }, { email: "a@b.co", password: "" }]) {
      const res = await h.req(null, "post", "/api/auth/login", body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
    }
  });

  test("a password hash is never accepted as a password", async () => {
    const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
    const stored = (await h.ctx.prisma.user.findUnique({ where: { id: user.id } })).passwordHash;
    const res = await login(user.email, stored);
    assert.ok([400, 401].includes(res.status), `status ${res.status}`); // too long for the password rule (400) or simply wrong (401)
    assert.equal(res.body.token, undefined);
  });

  test("GET /api/auth/me needs a token", async () => {
    assert.equal((await h.req(null, "get", "/api/auth/me")).status, 401);
  });
});
