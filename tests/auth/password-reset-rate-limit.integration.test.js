const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");

// SEC-6: the limits on the public recovery endpoints (src/middlewares/recoveryRateLimit.js), with a small budget.
//   forgot-password: PASSWORD_RESET_LIMIT per client address + e-mail, 3x per client address over all e-mails;
//   reset-password:  4x per client address.
// Every test is a different client (TRUST_PROXY=1 and its own X-Forwarded-For), so budgets never overlap.
const LIMIT = 2;

describe("password recovery rate limits (SEC-6)", () => {
  let mailer;
  let sent;

  before(async () => {
    await h.start({
      env: {
        PASSWORD_RESET_LIMIT: String(LIMIT),
        PASSWORD_RESET_WINDOW_SECONDS: "3600",
        PASSWORD_RESET_MIN_RESPONSE_MS: "0",
        TRUST_PROXY: "1",
      },
    });
    mailer = require(path.join(__dirname, "..", "..", "src/utils/mailer"));
  });
  after(async () => {
    mailer?.resetTransport();
    await h.stop();
  });
  beforeEach(async () => {
    await h.reset();
    sent = 0;
    mailer.setTransport(async () => {
      sent += 1;
    });
  });

  let counter = 0;
  const newClient = () => `198.51.100.${(counter += 1)}`;
  const email = () => `limit-${(counter += 1)}@hr.test`;
  const forgot = (client, address) => h.ctx.api.post("/api/auth/forgot-password").set("X-Forwarded-For", client).send({ email: address });
  const resetAttempt = (client, body = { token: "x".repeat(43), password: "Whatever-pass-9" }) =>
    h.ctx.api.post("/api/auth/reset-password").set("X-Forwarded-For", client).send(body);

  test("asking too often for the same e-mail gets 429 in the API error format, with Retry-After, and sends no mail", async () => {
    const client = newClient();
    const user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
    const statuses = [];
    for (let i = 0; i < LIMIT + 1; i += 1) statuses.push((await forgot(client, user.email)).status);
    assert.deepEqual(statuses, [202, 202, 429]);
    assert.equal(sent, LIMIT, "the refused request sent no mail");

    const refused = await forgot(client, user.email);
    assert.equal(refused.status, 429);
    assert.deepEqual(refused.body, { error: { code: "TOO_MANY_REQUESTS", message: "Too many requests, try again later", requestId: refused.headers["x-request-id"] } });
    assert.ok(Number(refused.headers["retry-after"]) >= 1);
  });

  test("an unknown address is limited in exactly the same way: the limiter reveals nothing", async () => {
    const client = newClient();
    const unknown = email();
    const statuses = [];
    for (let i = 0; i < LIMIT + 1; i += 1) statuses.push((await forgot(client, unknown)).status);
    assert.deepEqual(statuses, [202, 202, 429]);
    assert.equal(sent, 0);
  });

  test("the budget is per e-mail address: another address from the same client is still served", async () => {
    const client = newClient();
    const [a, b] = [email(), email()];
    for (let i = 0; i < LIMIT + 1; i += 1) await forgot(client, a);
    assert.equal((await forgot(client, b)).status, 202);
  });

  test("the e-mail is compared after normalization, so changing the case or adding spaces gives no new budget", async () => {
    const client = newClient();
    const address = email();
    await forgot(client, address);
    await forgot(client, address.toUpperCase());
    assert.equal((await forgot(client, `  ${address} `)).status, 429);
  });

  test("another client asking for the same e-mail has its own budget (one attacker cannot lock out the owner)", async () => {
    const address = email();
    const attacker = newClient();
    for (let i = 0; i < LIMIT + 1; i += 1) await forgot(attacker, address);
    assert.equal((await forgot(attacker, address)).status, 429);
    assert.equal((await forgot(newClient(), address)).status, 202, "the owner, from elsewhere, is not affected");
  });

  test("one client flooding with DIFFERENT addresses is stopped after 3 x the limit (exactly)", async () => {
    const client = newClient();
    const statuses = [];
    for (let i = 0; i < LIMIT * 3 + 2; i += 1) statuses.push((await forgot(client, email())).status);
    assert.deepEqual(statuses, [...Array(LIMIT * 3).fill(202), 429, 429]);
  });

  test("reset-password attempts are limited per client address (4 x the limit, exactly)", async () => {
    const client = newClient();
    const statuses = [];
    for (let i = 0; i < LIMIT * 4 + 2; i += 1) statuses.push((await resetAttempt(client)).status);
    assert.deepEqual(statuses, [...Array(LIMIT * 4).fill(400), 429, 429]);
    const refused = await resetAttempt(client);
    assert.equal(refused.body.error.code, "TOO_MANY_REQUESTS");
    assert.ok(Number(refused.headers["retry-after"]) >= 1);
  });

  test("requests that fail validation still count (an attacker cannot probe for free)", async () => {
    const client = newClient();
    const statuses = [];
    for (let i = 0; i < LIMIT * 4 + 1; i += 1) statuses.push((await resetAttempt(client, { token: "short", password: "x" })).status);
    assert.equal(statuses.at(-1), 429);
    assert.ok(statuses.slice(0, -1).every((status) => status === 400));
  });

  test("the two endpoints do not share a budget (exhausting reset-password leaves forgot-password usable)", async () => {
    const client = newClient();
    for (let i = 0; i < LIMIT * 4 + 1; i += 1) await resetAttempt(client);
    assert.equal((await forgot(client, email())).status, 202);
  });

  test("the limits do not apply to anything else (login keeps its own limiter)", async () => {
    const client = newClient();
    for (let i = 0; i < LIMIT * 4 + 1; i += 1) await resetAttempt(client);
    const login = await h.ctx.api.post("/api/auth/login").set("X-Forwarded-For", client).send({ email: email(), password: "Passw0rd-1" });
    assert.equal(login.status, 401, "answered by the login logic, not by the recovery limiter");
  });
});
