// RATE LIMITING, against the real app (Phase 7: until now every other test lifted the limits and none asserted a 429).
// The limits are lowered through the application's own environment variables, so the real middleware chain of the real routes is what is
// exercised. One address (the test's) is all there is, so the order of the tests matters for the per-address counters: the per-address
// limiter of the login is the LAST test, and the budget of the others stays far below it. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const h = require("../support/db");
const { PASSWORD, seedWorld } = require("../support/world");

const LOGIN_IP_LIMIT = 80;
const FAILURE_LIMIT = 5;
const ACCOUNT_THRESHOLD = 2;
const RESET_LIMIT = 2; // forgot: 2 per address+e-mail, 6 per address; reset: 8 per address
const USER_LIMIT = 20;

describe("rate limiting", () => {
  let w;
  let mailer;

  before(async () => {
    await h.start({
      env: {
        LOGIN_IP_LIMIT: String(LOGIN_IP_LIMIT),
        LOGIN_FAILURE_LIMIT: String(FAILURE_LIMIT),
        LOGIN_ACCOUNT_THRESHOLD: String(ACCOUNT_THRESHOLD),
        LOGIN_ACCOUNT_BACKOFF_BASE_SECONDS: "30",
        LOGIN_ACCOUNT_BACKOFF_MAX_SECONDS: "60",
        PASSWORD_RESET_LIMIT: String(RESET_LIMIT),
        PASSWORD_RESET_MIN_RESPONSE_MS: "10",
        RATE_LIMIT_USER_PER_MINUTE: String(USER_LIMIT),
      },
    });
    mailer = require(path.join(h.ROOT, "src", "utils", "mailer.js"));
    mailer.setTransport(async () => {});
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld({ passwords: true });
  });

  const login = (email, password) => h.req(null, "post", "/api/auth/login", { email, password });
  const ghost = () => `ghost-${crypto.randomBytes(6).toString("hex")}@example.com`;
  const statuses = (answers) => answers.map((a) => a.status);
  const tooMany = (res) => {
    assert.equal(res.status, 429);
    assert.equal(res.body.error.code, "TOO_MANY_REQUESTS");
    assert.ok(Number(res.get("retry-after")) >= 1, "Retry-After says when to come back");
  };

  describe("login", () => {
    test("FAILED attempts per address + e-mail: the sixth wrong password is a 429, and so is the right one while it lasts - and the answer says nothing about the account", async () => {
      assert.equal((await login(w.employee.email, PASSWORD)).status, 200, "the address becomes trusted for this account (the account-level throttle no longer applies to it)");
      const wrong = [];
      for (let i = 0; i < FAILURE_LIMIT; i += 1) wrong.push(await login(w.employee.email, "Wrong-Passw0rd"));
      assert.deepEqual(statuses(wrong), Array(FAILURE_LIMIT).fill(401));
      const blocked = await login(w.employee.email, "Wrong-Passw0rd");
      tooMany(blocked);
      const right = await login(w.employee.email, PASSWORD);
      tooMany(right);
      // the only budget published on a login is the per-ADDRESS one (the first layer); the failed attempts of the account are not
      assert.equal(blocked.get("ratelimit-limit"), String(LOGIN_IP_LIMIT), "the published limit is the address's, not the failure counter's");
      assert.ok(!/employee|account|exist|remaining/i.test(JSON.stringify(blocked.body)), JSON.stringify(blocked.body));

      assert.equal((await login(w.manager.email, PASSWORD)).status, 200, "another account, from the same address, is not affected");
    });

    test("the throttle of ONE ACCOUNT (from any address): after the threshold only one probe per cooldown gets through - and an UNKNOWN e-mail is throttled exactly alike", async () => {
      const unknown = ghost();
      const sequence = async (email) => {
        const answers = [];
        for (let i = 0; i <= ACCOUNT_THRESHOLD + 1; i += 1) answers.push(await login(email, "Wrong-Passw0rd"));
        return answers;
      };
      const known = await sequence(w.peer.email);
      const none = await sequence(unknown);
      assert.deepEqual(statuses(known), [401, 401, 401, 429], "two attempts, then the PROBE that starts the cooldown, then refused");
      assert.deepEqual(statuses(none), statuses(known), "the unknown e-mail behaves identically: nothing to enumerate");
      tooMany(known[3]);
      tooMany(none[3]);
      assert.deepEqual(known[3].body.error.message, none[3].body.error.message);
      assert.ok(Number(known[3].get("retry-after")) <= 30 && Number(none[3].get("retry-after")) <= 30, "the first cooldown is the base (30 s)");
      tooMany(await login(w.peer.email, PASSWORD));
      // the throttle is never permanent and never touches another account
      assert.equal((await login(w.admin.email, PASSWORD)).status, 200);
    });

    test("SUCCESSFUL logins never use up the budget of failures", async () => {
      for (let i = 0; i < 12; i += 1) assert.equal((await login(w.admin.email, PASSWORD)).status, 200, `login ${i + 1}`);
    });

    test("a limited login is a clean 429 JSON error, never a 500, and it created no session and changed nothing", async () => {
      const before = await h.snapshot();
      const target = w.superAdmin;
      assert.equal((await login(target.email, PASSWORD)).status, 200);
      for (let i = 0; i < FAILURE_LIMIT; i += 1) await login(target.email, "Wrong-Passw0rd");
      const blocked = await login(target.email, PASSWORD);
      tooMany(blocked);
      assert.equal(blocked.body.token, undefined, "no token in a refusal");
      assert.equal((await h.ctx.prisma.user.findUnique({ where: { id: target.id } })).tokenVersion, 0, "no session was started or ended");
      assert.deepEqual(JSON.parse(await h.snapshot()).audit, JSON.parse(before).audit, "a refused login writes nothing to the audit trail");
    });
  });

  describe("password recovery", () => {
    test("'forgot password': per address + e-mail, known or unknown alike, then per address - and the 429 reveals nothing", async () => {
      const forgot = (email) => h.req(null, "post", "/api/auth/forgot-password", { email });
      const unknown = ghost();
      const known = [await forgot(w.employee.email), await forgot(w.employee.email), await forgot(w.employee.email)];
      const none = [await forgot(unknown), await forgot(unknown), await forgot(unknown)];
      assert.deepEqual(statuses(known), [202, 202, 429]);
      assert.deepEqual(statuses(none), [202, 202, 429], "an unknown address is counted exactly like a known one");
      tooMany(known[2]);
      assert.deepEqual(known[2].body.error.message, none[2].body.error.message);
      // six requests so far from this address: the per-address cap is 3 x the limit, so the seventh is refused whatever its e-mail
      tooMany(await forgot(w.manager.email));
      tooMany(await forgot(ghost()));
    });

    test("'reset password': the attempts of one address are limited (this is about load: the token itself cannot be guessed)", async () => {
      const attempt = () => h.req(null, "post", "/api/auth/reset-password", { token: crypto.randomBytes(32).toString("base64url"), password: "Another-Passw0rd" });
      const answers = [];
      for (let i = 0; i < RESET_LIMIT * 4 + 1; i += 1) answers.push(await attempt());
      assert.deepEqual(statuses(answers), [...Array(RESET_LIMIT * 4).fill(400), 429]);
      tooMany(answers.at(-1));
    });
  });

  describe("the rest of the API", () => {
    test("the precise limit is PER AUTHENTICATED USER: one user exhausts their budget, the colleague beside them (same address) does not feel it", async () => {
      const me = (user) => h.req(user, "get", "/api/auth/me");
      const mine = [];
      for (let i = 0; i < USER_LIMIT; i += 1) mine.push(await me(w.employee));
      assert.deepEqual(statuses(mine), Array(USER_LIMIT).fill(200));
      assert.ok(Number(mine[0].get("ratelimit-remaining")) < USER_LIMIT, "the remaining budget is published here");
      const refused = await me(w.employee);
      tooMany(refused);
      assert.equal((await me(w.manager)).status, 200, "another user, same address");
      assert.equal((await me(w.admin)).status, 200);
    });

    test("a limited request is refused BEFORE it changes anything: the employee's budget is spent, and a state-changing call is a 429 that writes nothing", async () => {
      const spender = w.peer;
      for (let i = 0; i < USER_LIMIT; i += 1) await h.req(spender, "get", "/api/auth/me");
      const before = await h.snapshot();
      const refused = await h.req(spender, "post", "/api/attendance/check-in");
      tooMany(refused);
      assert.equal(await h.snapshot(), before, "no session, no audit row");
    });
  });

  // LAST: it uses up the per-address budget of the login
  describe("login, per address", () => {
    test("every login request counts against the address (known or unknown e-mail, right or wrong password); beyond the limit even the right credentials are a 429", async () => {
      let firstRefused = null;
      for (let i = 1; i <= LOGIN_IP_LIMIT + 1 && firstRefused === null; i += 1) {
        const res = await login(ghost(), "Wrong-Passw0rd");
        if (res.status === 429) firstRefused = i;
        else assert.equal(res.status, 401);
      }
      assert.ok(firstRefused !== null && firstRefused <= LOGIN_IP_LIMIT + 1, "the per-address limit is reached");
      tooMany(await login(w.admin.email, PASSWORD));
    });
  });
});
