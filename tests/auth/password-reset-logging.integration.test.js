const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const h = require("../support/db");
const { loadConfig } = require("../support/process");

// SEC-6: a reset token, a password or a JWT must not reach the application log, and the mail boundary is safe by
// default. The application runs in a child process with LOG_LEVEL=debug so the real log output can be read.
const ROOT = path.resolve(__dirname, "..", "..");

describe("password reset and the logs (SEC-6)", () => {
  before(() => h.start({ env: { PASSWORD_RESET_URL: "https://app.example.com/reset-password", PASSWORD_RESET_MIN_RESPONSE_MS: "0" } }));
  after(h.stop);
  beforeEach(h.reset);

  const OLD_PASSWORD = "Old-password-1";
  const NEW_PASSWORD = "Zeta-secret-Pass-71";

  const childScript = (email, jwt) => `
    const path = require("node:path");
    const request = require(path.join(${JSON.stringify(ROOT)}, "node_modules/supertest"));
    const app = require(path.join(${JSON.stringify(ROOT)}, "src/app"));
    const mailer = require(path.join(${JSON.stringify(ROOT)}, "src/utils/mailer"));
    (async () => {
      const api = request(app);
      // 1. the default transport (MAIL_TRANSPORT=none): nothing is sent, and only a warning is logged
      await api.post("/api/auth/forgot-password").send({ email: ${JSON.stringify(email)} });
      // 2. a captured mail, so this script knows the real token
      let mail;
      mailer.setTransport(async (m) => { mail = m; });
      await api.post("/api/auth/forgot-password").send({ email: ${JSON.stringify(email)} });
      const token = new URL(mail.text.match(/https:\\/\\/\\S+/)[0]).searchParams.get("token");
      // 3. the token in a query string AND in the body, a JWT in the Authorization header, passwords everywhere
      await api.get("/api/auth/me").set("Authorization", "Bearer " + ${JSON.stringify(jwt)});
      await api.post("/api/auth/login").send({ email: ${JSON.stringify(email)}, password: "Wrong-password-1" });
      const done = await api.post("/api/auth/reset-password?token=" + token).send({ token, password: ${JSON.stringify(NEW_PASSWORD)} });
      const login = await api.post("/api/auth/login").send({ email: ${JSON.stringify(email)}, password: ${JSON.stringify(NEW_PASSWORD)} });
      await require(path.join(${JSON.stringify(ROOT)}, "src/config/db")).$disconnect();
      console.log("RESULT " + JSON.stringify({ token, reset: done.status, login: login.status, jwt2: login.body.token }));
    })().catch((error) => { console.error(error); process.exit(1); });`;

  test("no reset token, password, JWT or password hash is written to the log, and the log is not empty", async () => {
    const user = await h.createUser("EMPLOYEE", null, { password: OLD_PASSWORD });
    const hashBefore = (await h.ctx.prisma.user.findUnique({ where: { id: user.id } })).passwordHash;

    const res = spawnSync(process.execPath, ["-e", childScript(user.email, user.token)], {
      cwd: os.tmpdir(),
      env: { ...process.env, LOG_LEVEL: "debug", MAIL_TRANSPORT: "none" },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr);

    const lines = res.stdout.split("\n").filter(Boolean);
    const result = JSON.parse(lines.find((line) => line.startsWith("RESULT ")).slice(7));
    assert.equal(result.reset, 200, "the flow itself worked in the child");
    assert.equal(result.login, 200);

    const logLines = lines.filter((line) => line.startsWith("{"));
    const log = logLines.join("\n");
    const hashAfter = (await h.ctx.prisma.user.findUnique({ where: { id: user.id } })).passwordHash;
    assert.ok(logLines.length >= 6, `the child produced ${logLines.length} log lines (the test needs real log output)`);
    assert.match(log, /mail not sent: no mail provider is configured/, "the default transport only warns");
    assert.match(log, /request completed/);

    for (const [label, secret] of [
      ["the reset token", result.token],
      ["the new password", NEW_PASSWORD],
      ["the old password", OLD_PASSWORD],
      ["the wrong password", "Wrong-password-1"],
      ["the JWT that was sent", user.token],
      ["the JWT that was issued", result.jwt2],
      ["the old password hash", hashBefore],
      ["the new password hash", hashAfter],
    ]) {
      assert.ok(secret && secret.length > 8, `${label} is a real value`);
      assert.ok(!log.includes(secret), `${label} must not be in the log`);
    }
    assert.ok(!/Bearer [A-Za-z0-9_-]{10,}/.test(log), "no bearer credential");
    assert.ok(!/token=/.test(log), "the query string is not logged");
    assert.ok(!/[A-Za-z0-9_-]{40,}/.test(log), "no long random-looking value at all (tokens, hashes, keys)");
  });
});

describe("mail boundary configuration (SEC-6)", () => {
  const production = { NODE_ENV: "production", PUBLIC_HOST: "hr.example.com", RATE_LIMIT_STORE: "memory", JWT_ISSUER: "i", JWT_AUDIENCE: "a" };

  test("the default is MAIL_TRANSPORT=none, a 30 minute link and no reset URL", () => {
    const { ok, config } = loadConfig({});
    assert.ok(ok);
    assert.equal(config.passwordReset.mailTransport, "none");
    assert.equal(config.passwordReset.ttlMinutes, 30);
    assert.equal(config.passwordReset.baseUrl, null);
  });

  test("MAIL_TRANSPORT=console prints links to the log: allowed in development, refused in production", () => {
    assert.ok(loadConfig({ MAIL_TRANSPORT: "console" }).ok);
    const refused = loadConfig({ ...production, DATABASE_URL: "postgresql://nobody:nobody@db.example.com/x?sslmode=require", MAIL_TRANSPORT: "console" });
    assert.equal(refused.ok, false);
    assert.match(refused.stderr, /MAIL_TRANSPORT=console prints reset links to the log: it is refused in production/);
  });

  test("an unknown MAIL_TRANSPORT stops the start", () => {
    const res = loadConfig({ MAIL_TRANSPORT: "smtp" });
    assert.equal(res.ok, false);
    assert.match(res.stderr, /MAIL_TRANSPORT must be "none" or "console"/);
  });

  test("PASSWORD_RESET_URL must be an absolute http(s) URL, and https in production", () => {
    assert.equal(loadConfig({ PASSWORD_RESET_URL: "/reset" }).ok, false);
    assert.equal(loadConfig({ PASSWORD_RESET_URL: "javascript:alert(1)" }).ok, false);
    assert.equal(loadConfig({ PASSWORD_RESET_URL: "ftp://example.com/reset" }).ok, false);
    assert.equal(loadConfig({ PASSWORD_RESET_URL: "http://localhost:5173/reset" }).ok, true);
    const insecure = loadConfig({ ...production, DATABASE_URL: "postgresql://nobody:nobody@db.example.com/x?sslmode=require", PASSWORD_RESET_URL: "http://app.example.com/reset" });
    assert.equal(insecure.ok, false);
    assert.match(insecure.stderr, /PASSWORD_RESET_URL must use https in production/);
    assert.ok(loadConfig({ ...production, DATABASE_URL: "postgresql://nobody:nobody@db.example.com/x?sslmode=require", PASSWORD_RESET_URL: "https://app.example.com/reset" }).ok);
  });

  test("the link lifetime is a positive number of minutes, at most one day", () => {
    assert.equal(loadConfig({ PASSWORD_RESET_TTL_MINUTES: "5" }).config.passwordReset.ttlMinutes, 5);
    assert.equal(loadConfig({ PASSWORD_RESET_TTL_MINUTES: "1440" }).ok, true);
    for (const value of ["0", "-5", "1441", "abc", "1.5"]) {
      const res = loadConfig({ PASSWORD_RESET_TTL_MINUTES: value });
      assert.equal(res.ok, false, value);
      assert.match(res.stderr, /PASSWORD_RESET_TTL_MINUTES/);
    }
  });

  test("the minimum response time may be 0 (tests) but not negative or absurd", () => {
    assert.equal(loadConfig({ PASSWORD_RESET_MIN_RESPONSE_MS: "0" }).config.passwordReset.minResponseMs, 0);
    assert.equal(loadConfig({ PASSWORD_RESET_MIN_RESPONSE_MS: "" }).config.passwordReset.minResponseMs, 250);
    assert.equal(loadConfig({ PASSWORD_RESET_MIN_RESPONSE_MS: "-1" }).ok, false);
    assert.equal(loadConfig({ PASSWORD_RESET_MIN_RESPONSE_MS: "60000" }).ok, false);
  });
});
