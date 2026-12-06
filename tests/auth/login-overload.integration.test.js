const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const h = require("../support/db");

// SEC-3: password hashing is bounded. With room for 1 hash at a time and 1 waiting, a burst of logins is answered
// quickly: what fits is served, the rest gets 503 SERVICE_BUSY + Retry-After at once instead of queueing without limit.
describe("password hashing under load (SEC-3)", () => {
  let verifyPassword;

  before(async () => {
    await h.start({
      env: {
        PASSWORD_HASH_CONCURRENCY: "1",
        PASSWORD_HASH_QUEUE_LIMIT: "1",
        PASSWORD_RESET_URL: "https://app.example.com/reset-password",
        PASSWORD_RESET_MIN_RESPONSE_MS: "0",
      },
    });
    ({ verifyPassword } = require(path.join(__dirname, "..", "..", "src/utils/password")));
  });
  after(h.stop);
  beforeEach(h.reset);

  const PASSWORD = "Passw0rd-1";
  const login = (email, password = PASSWORD) => h.req(null, "post", "/api/auth/login", { email, password });
  const burst = (n, make) => Promise.all(Array.from({ length: n }, (_, i) => make(i)));
  // one after the other: creating a user hashes too, and the hasher here has room for a single job
  async function usersWithPasswords(n) {
    const users = [];
    for (let i = 0; i < n; i += 1) users.push(await h.createUser("EMPLOYEE", null, { password: PASSWORD }));
    return users;
  }

  // A stored hash that is deliberately expensive (2^17): verifying it keeps the single hashing slot busy for a while.
  function slowHash() {
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync("x", salt, 64, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
    return `scrypt$131072$8$1$${salt.toString("hex")}$${key.toString("hex")}`;
  }

  test("a burst of logins: some are served, the rest gets 503 SERVICE_BUSY with Retry-After, nothing else", async () => {
    // one user per request: the failed-attempt budget of a single user is not what this test is about
    const users = await usersWithPasswords(10);
    const results = await burst(10, (i) => login(users[i].email));
    const statuses = results.map((res) => res.status);

    assert.ok(statuses.every((status) => status === 200 || status === 503), statuses.join(","));
    assert.ok(statuses.includes(200), "what fits is served");
    assert.ok(statuses.includes(503), "the overflow is refused instead of queued");
    for (const res of results.filter((r) => r.status === 503)) {
      assert.equal(res.body.error.code, "SERVICE_BUSY");
      assert.ok(Number(res.headers["retry-after"]) >= 1, "tells the client when to try again");
      assert.ok(!JSON.stringify(res.body).includes("scrypt"), "no internals in the answer");
      assert.equal(res.body.token, undefined);
    }
  });

  test("a refused login is not a failed login: the server's own overload does not lock a user out", async () => {
    const [user] = await usersWithPasswords(1);
    // fill the only slot and the only queue place with slow work, then log in repeatedly meanwhile
    const stored = slowHash();
    const saturators = [verifyPassword("x", stored), verifyPassword("x", stored)];
    const statuses = [];
    for (let i = 0; i < 8; i += 1) statuses.push((await login(user.email)).status);
    await Promise.all(saturators);

    const refused = statuses.filter((status) => status === 503).length;
    assert.ok(refused >= 6, `more than the failure budget (5) of this user must be refused for the test to mean anything: ${statuses.join(",")}`);
    assert.ok(statuses.every((status) => status === 503 || status === 200), `never a 429 caused by our own 503s: ${statuses.join(",")}`);

    const calm = await login(user.email);
    assert.equal(calm.status, 200, "the next, calm, login works: the 503s did not count as wrong passwords");
  });

  test("real failures still count: 5 wrong passwords lock the address+account pair (503 did not weaken the limiter)", async () => {
    const [user] = await usersWithPasswords(1);
    const statuses = [];
    for (let i = 0; i < 7; i += 1) statuses.push((await login(user.email, "Wrong-pass-1")).status);
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429]);
  });

  test("the server recovers at once: after the burst everything is served normally", async () => {
    const users = await usersWithPasswords(4);
    await burst(10, (i) => login(users[i % 4].email));
    for (const user of users) assert.equal((await login(user.email)).status, 200);
  });

  test("wrong passwords and unknown e-mails go through the same limit (no cheap path for an attacker, no 500)", async () => {
    const users = await usersWithPasswords(5);
    const results = await burst(10, (i) => login(i % 2 ? users[(i - 1) / 2].email : `nobody${i}@hr.test`, "Wrong-pass-1"));
    const statuses = results.map((res) => res.status);
    assert.ok(statuses.every((status) => status === 401 || status === 503), statuses.join(","));
    assert.ok(statuses.includes(503), "the unknown-e-mail path hashes too, so it is limited too");
    assert.ok(statuses.includes(401));
  });

  test("creating users while overloaded: 503 for the overflow, no 500, and exactly the accepted users exist", async () => {
    const admin = await h.createUser("ADMIN");
    const results = await burst(8, (i) => h.req(admin, "post", "/api/users", { name: `Person ${i}`, email: `person${i}@hr.test`, password: PASSWORD }));
    const statuses = results.map((res) => res.status);
    assert.ok(statuses.every((status) => status === 201 || status === 503), statuses.join(","));
    assert.ok(statuses.includes(201) && statuses.includes(503));
    assert.equal(await h.ctx.prisma.user.count({ where: { email: { startsWith: "person" } } }), statuses.filter((s) => s === 201).length);
  });

  test("a refused password change changes nothing", async () => {
    const [user] = await usersWithPasswords(1);
    const before = await h.ctx.prisma.user.findUnique({ where: { id: user.id } });
    const results = await burst(8, () => h.req(user, "patch", `/api/users/${user.id}`, { password: "Changed-pass-1", currentPassword: PASSWORD }));
    const statuses = results.map((res) => res.status);
    assert.ok(statuses.every((status) => [200, 400, 401, 503].includes(status)), statuses.join(","));
    const after = await h.ctx.prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(after.passwordHash !== before.passwordHash, statuses.includes(200), "the hash changed only if a request succeeded");
    assert.equal(after.tokenVersion, before.tokenVersion + statuses.filter((s) => s === 200).length, "every accepted change revoked the tokens, no refused one did");
  });

  test("a password reset refused because of the overload does not use up the link: it works once the server is calm", async () => {
    const mailer = require(path.join(__dirname, "..", "..", "src/utils/mailer"));
    const mails = [];
    mailer.setTransport(async (mail) => mails.push(mail));
    try {
      const [user] = await usersWithPasswords(1);
      assert.equal((await h.req(null, "post", "/api/auth/forgot-password", { email: user.email })).status, 202);
      const token = new URL(mails[0].text.match(/https:\/\/\S+/)[0]).searchParams.get("token");
      const hashBefore = (await h.ctx.prisma.user.findUnique({ where: { id: user.id } })).passwordHash;

      const stored = slowHash();
      const saturators = [verifyPassword("x", stored), verifyPassword("x", stored)];
      const refused = await h.req(null, "post", "/api/auth/reset-password", { token, password: "Brand-new-pass-2" });
      await Promise.all(saturators);

      assert.equal(refused.status, 503);
      assert.equal(refused.body.error.code, "SERVICE_BUSY");
      assert.equal((await h.ctx.prisma.passwordResetToken.findFirst({ where: { userId: user.id } })).usedAt, null, "the link was not consumed");
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: user.id } })).passwordHash, hashBefore);

      assert.equal((await h.req(null, "post", "/api/auth/reset-password", { token, password: "Brand-new-pass-2" })).status, 200);
      assert.equal((await login(user.email, "Brand-new-pass-2")).status, 200);
    } finally {
      mailer.resetTransport();
    }
  });

  test("a login that succeeds while the hasher is full of an old hash still works (the upgrade is best effort)", async () => {
    const [user] = await usersWithPasswords(1);
    const salt = crypto.randomBytes(16);
    const legacy = `${salt.toString("hex")}:${crypto.scryptSync(PASSWORD, salt, 64).toString("hex")}`;
    await h.ctx.prisma.user.update({ where: { id: user.id }, data: { passwordHash: legacy } });
    const res = await login(user.email);
    assert.equal(res.status, 200);
    const after = (await h.ctx.prisma.user.findUnique({ where: { id: user.id } })).passwordHash;
    assert.ok(after === legacy || after.startsWith("scrypt$"), "either still the old hash or the upgraded one, never lost");
    assert.equal((await login(user.email)).status, 200);
  });

  test("requests that do not hash are not affected by the overload (the health endpoint, /me)", async () => {
    const [user] = await usersWithPasswords(1);
    const others = await usersWithPasswords(6);
    const [, health, me] = await Promise.all([burst(6, (i) => login(others[i].email)), h.ctx.api.get("/health"), h.req(user, "get", "/api/auth/me")]);
    assert.equal(health.status, 200);
    assert.equal(me.status, 200);
  });
});
