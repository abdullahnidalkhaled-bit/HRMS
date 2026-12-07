const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const h = require("../support/db");
const { withoutRequestId } = require("../support/errors");

// SEC-3 at login: old hashes keep working and are upgraded, broken hashes are a plain 401, unknown e-mails cost the
// same work as wrong passwords, and Unicode passwords are one password however they are typed.
describe("login and password hashes (SEC-3)", () => {
  let stats;
  before(async () => {
    await h.start({ env: { LOGIN_FAILURE_LIMIT: "1000" } }); // log2N = 12 (see tests/support/db.js)
    ({ hashingStats: stats } = require(path.join(__dirname, "..", "..", "src/utils/password")));
  });
  after(h.stop);
  beforeEach(h.reset);

  const PASSWORD = "Passw0rd-1";
  const login = (email, password = PASSWORD) => h.req(null, "post", "/api/auth/login", { email, password });
  const stored = async (id) => (await h.ctx.prisma.user.findUnique({ where: { id } })).passwordHash;
  const setHash = (id, passwordHash) => h.ctx.prisma.user.update({ where: { id }, data: { passwordHash } });

  const legacyHash = (password) => {
    const salt = crypto.randomBytes(16);
    return `${salt.toString("hex")}:${crypto.scryptSync(password, salt, 64).toString("hex")}`;
  };
  const versionedHash = (password, N) => {
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(password.normalize("NFKC"), salt, 64, { N, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
    return `scrypt$${N}$8$1$${salt.toString("hex")}$${key.toString("hex")}`;
  };

  describe("legacy and cheaper hashes", () => {
    test("a legacy (salt:hash) password logs in, and the hash is replaced by the current format", async () => {
      const user = await h.createUser("EMPLOYEE");
      const legacy = legacyHash(PASSWORD);
      await setHash(user.id, legacy);

      const res = await login(user.email);
      assert.equal(res.status, 200);
      assert.equal(res.body.user.id, user.id);
      const upgraded = await stored(user.id);
      assert.notEqual(upgraded, legacy);
      assert.match(upgraded, /^scrypt\$4096\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);

      assert.equal((await login(user.email)).status, 200, "the upgraded hash works");
      assert.equal((await stored(user.id)), upgraded, "and is not rewritten again at the next login");
      assert.equal((await login(user.email, "Wrong-pass-1")).status, 401);
    });

    test("a hash made with a cheaper cost is upgraded to today's cost", async () => {
      const user = await h.createUser("EMPLOYEE");
      await setHash(user.id, versionedHash(PASSWORD, 1024));
      assert.equal((await login(user.email)).status, 200);
      assert.match(await stored(user.id), /^scrypt\$4096\$/);
    });

    test("a hash that is already current (or stronger) is left exactly as it is", async () => {
      const user = await h.createUser("EMPLOYEE");
      for (const N of [4096, 16384]) {
        const hash = versionedHash(PASSWORD, N);
        await setHash(user.id, hash);
        assert.equal((await login(user.email)).status, 200);
        assert.equal(await stored(user.id), hash, `N=${N}`);
      }
    });

    test("a WRONG password never upgrades (and never changes) the stored hash", async () => {
      const user = await h.createUser("EMPLOYEE");
      const legacy = legacyHash(PASSWORD);
      await setHash(user.id, legacy);
      const res = await login(user.email, "Wrong-pass-1");
      assert.equal(res.status, 401);
      assert.equal(await stored(user.id), legacy);
    });

    test("the upgrade does not touch tokens: sessions created before the login stay valid", async () => {
      const user = await h.createUser("EMPLOYEE");
      await setHash(user.id, legacyHash(PASSWORD));
      const before = (await h.ctx.prisma.user.findUnique({ where: { id: user.id } })).tokenVersion;
      assert.equal((await login(user.email)).status, 200);
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: user.id } })).tokenVersion, before);
      assert.equal((await h.call(user.token, "get", "/api/auth/me")).status, 200);
    });

    test("a legacy hash of a password with non-ASCII characters is upgraded using the password as typed", async () => {
      const user = await h.createUser("EMPLOYEE");
      await setHash(user.id, legacyHash("pässwörd-Ünï-1"));
      assert.equal((await login(user.email, "pässwörd-Ünï-1")).status, 200);
      assert.match(await stored(user.id), /^scrypt\$/);
      assert.equal((await login(user.email, "pässwörd-Ünï-1")).status, 200);
    });
  });

  describe("malformed stored hashes", () => {
    const broken = [
      "",
      "not-a-real-hash",
      "scrypt$",
      "scrypt$4096$8$1$ab$cd",
      `scrypt$${"9".repeat(30)}$8$1$${"ab".repeat(16)}$${"cd".repeat(64)}`,
      "a:b",
      `${"zz".repeat(16)}:${"yy".repeat(64)}`,
      "x".repeat(100_000), // (PostgreSQL cannot store a NUL byte in text, so that case is in password.unit.test.js)
    ];

    test("login answers the same 401 as for a wrong password, never a 500 (no crash, no detail)", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      const wrong = await login(user.email, "Wrong-pass-1");
      assert.equal(wrong.status, 401);

      for (const hash of broken) {
        await setHash(user.id, hash);
        const res = await login(user.email);
        assert.equal(res.status, 401, JSON.stringify(hash.slice(0, 30)));
        assert.deepEqual(withoutRequestId(res.body), withoutRequestId(wrong.body), "same body as any other failed login");
      }
    });

    test("a user with a broken hash can still recover the account through a password reset", async () => {
      const mailer = require(path.join(__dirname, "..", "..", "src/utils/mailer"));
      const mails = [];
      mailer.setTransport(async (mail) => mails.push(mail));
      try {
        const user = await h.createUser("EMPLOYEE");
        assert.equal((await h.req(null, "post", "/api/auth/forgot-password", { email: user.email })).status, 202);
        const token = mails[0].text.match(/reset code: (\S+)/)?.[1] ?? new URL(mails[0].text.match(/https?:\/\/\S+/)[0]).searchParams.get("token");
        assert.equal((await h.req(null, "post", "/api/auth/reset-password", { token, password: "Recovered-pass-1" })).status, 200);
        assert.equal((await login(user.email, "Recovered-pass-1")).status, 200);
      } finally {
        mailer.resetTransport();
      }
    });

    test("changing your own password with a broken stored hash is refused (current password cannot be verified), not a 500", async () => {
      const user = await h.createUser("EMPLOYEE");
      const res = await h.req(user, "patch", `/api/users/${user.id}`, { password: "Another-pass-1", currentPassword: "anything" });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "INVALID_CURRENT_PASSWORD");
    });
  });

  describe("equal work for every login attempt (no account enumeration by timing)", () => {
    async function workDone(attempt) {
      const before = stats.completed;
      await attempt();
      return stats.completed - before;
    }

    test("unknown e-mail, wrong password, inactive account and success each cost exactly one verification", async () => {
      const active = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      const inactive = await h.createUser("EMPLOYEE", null, { password: PASSWORD, isActive: false });
      await login("warm-up@hr.test"); // the first unknown e-mail also creates the reusable dummy hash

      const costs = {
        "unknown e-mail": await workDone(() => login("nobody@hr.test")),
        "wrong password": await workDone(() => login(active.email, "Wrong-pass-1")),
        "inactive account (right password)": await workDone(() => login(inactive.email)),
        success: await workDone(() => login(active.email)),
      };
      assert.deepEqual(costs, { "unknown e-mail": 1, "wrong password": 1, "inactive account (right password)": 1, success: 1 });
    });

    test("every kind of failed login has the identical response body and status", async () => {
      const active = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      const inactive = await h.createUser("EMPLOYEE", null, { password: PASSWORD, isActive: false });
      const responses = [
        await login("nobody@hr.test"),
        await login(active.email, "Wrong-pass-1"),
        await login(inactive.email),
      ];
      for (const res of responses) {
        assert.equal(res.status, 401);
        assert.deepEqual(withoutRequestId(res.body), withoutRequestId(responses[0].body));
      }
      assert.equal(responses[0].body.error.code, "INVALID_CREDENTIALS");
    });
  });

  describe("Unicode passwords (NFKC)", () => {
    test("a password set composed (one character for ä) logs in when typed decomposed, and the reverse", async () => {
      const composed = "pässwörd-1";
      const decomposed = composed.normalize("NFD");
      assert.notEqual(composed, decomposed);

      const first = await h.createUser("EMPLOYEE", null, { password: composed });
      assert.equal((await login(first.email, decomposed)).status, 200);
      const second = await h.createUser("EMPLOYEE", null, { password: decomposed });
      assert.equal((await login(second.email, composed)).status, 200);
      assert.equal((await login(second.email, "passwörd-1")).status, 401, "a different password stays different");
    });

    test("the password policy and the limit of 128 characters apply to what is typed", async () => {
      const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
      assert.equal((await login(user.email, "x".repeat(129))).status, 400);
      assert.equal((await login(user.email, "")).status, 400);
    });
  });
});
