const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig } = require("../support/process");

// The configuration of the medium-severity remediation (SEC-2, SEC-3, SEC-6, OPS-2/3/4, DB-6, BIZ-2, PERF-1) is parsed and
// validated in src/config/env.js. A wrong value must stop the startup with a message that names the variable, and the
// production-only requirements must not be skipped silently. Each case runs in a child process with a clean environment
// (so a developer's real .env is never read).
const PRODUCTION = { NODE_ENV: "production", PUBLIC_HOST: "hr.example.com", RATE_LIMIT_STORE: "memory" };

const refuses = (vars, pattern, label) => {
  const { ok, stderr } = loadConfig(vars);
  assert.equal(ok, false, `${label ?? JSON.stringify(vars)} should stop the startup`);
  assert.match(stderr, pattern, label);
};
const accepts = (vars) => {
  const result = loadConfig(vars);
  assert.equal(result.ok, true, result.stderr);
  return result.config;
};

describe("configuration: defaults", () => {
  test("a development environment needs nothing beyond the three required variables", () => {
    const config = accepts({ JWT_ISSUER: "", JWT_AUDIENCE: "" });
    assert.deepEqual(config.jwt, { issuer: "hrms", audience: "hrms-api", previousSecrets: [] });
    assert.equal(config.companyTimezone, "UTC");
    assert.equal(config.orgTreeCacheSeconds, 30);
    assert.equal(config.server.keepAliveTimeout, 65_000);
    assert.equal(config.server.shutdownTimeout, 15_000);
    assert.equal(config.server.hstsMaxAgeSeconds, 15_552_000);
    assert.equal(config.passwordReset.mailTransport, "none", "no mail is sent unless a provider is connected");
    assert.equal(config.passwordReset.ttlMinutes, 30);
    assert.equal(config.metricsToken, null, "metrics are off unless a token is configured");
    assert.equal(config.passwordHashing.log2N, 12, "the test environment uses the cheap cost (default is 16)");
  });

  test("the default scrypt cost is 2^16 (64 MiB) when nothing is set", () => {
    assert.equal(accepts({ PASSWORD_SCRYPT_LOG2_N: "" }).passwordHashing.log2N, 16);
  });

  test("a blank value means the default, like every other setting", () => {
    const config = accepts({ MAIL_TRANSPORT: "", LOG_LEVEL: "", COMPANY_TIMEZONE: "", METRICS_TOKEN: "", JWT_PREVIOUS_SECRETS: "" });
    assert.equal(config.passwordReset.mailTransport, "none");
    assert.equal(config.companyTimezone, "UTC");
    assert.equal(config.metricsToken, null);
  });
});

describe("configuration: invalid values stop the startup and name the variable", () => {
  for (const [name, value, pattern] of [
    ["PASSWORD_SCRYPT_LOG2_N", "9", /PASSWORD_SCRYPT_LOG2_N must be between 10 and 17/],
    ["PASSWORD_SCRYPT_LOG2_N", "18", /PASSWORD_SCRYPT_LOG2_N/],
    ["PASSWORD_SCRYPT_LOG2_N", "abc", /PASSWORD_SCRYPT_LOG2_N/],
    ["PASSWORD_HASH_CONCURRENCY", "0", /PASSWORD_HASH_CONCURRENCY/],
    ["PASSWORD_HASH_QUEUE_LIMIT", "-1", /PASSWORD_HASH_QUEUE_LIMIT/],
    ["PASSWORD_RESET_TTL_MINUTES", "0", /PASSWORD_RESET_TTL_MINUTES/],
    ["PASSWORD_RESET_TTL_MINUTES", "100000", /PASSWORD_RESET_TTL_MINUTES/],
    ["PASSWORD_RESET_URL", "not a url", /PASSWORD_RESET_URL/],
    ["PASSWORD_RESET_URL", "javascript:alert(1)", /PASSWORD_RESET_URL/],
    ["MAIL_TRANSPORT", "smtp", /MAIL_TRANSPORT must be "none" or "console"/],
    ["KEEP_ALIVE_TIMEOUT", "abc", /KEEP_ALIVE_TIMEOUT/],
    ["KEEP_ALIVE_TIMEOUT", "0", /KEEP_ALIVE_TIMEOUT/],
    ["SHUTDOWN_TIMEOUT", "-5", /SHUTDOWN_TIMEOUT/],
    ["HSTS_MAX_AGE_SECONDS", "forever", /HSTS_MAX_AGE_SECONDS/],
    ["LOG_LEVEL", "verbose", /LOG_LEVEL must be one of/],
    ["METRICS_TOKEN", "short", /METRICS_TOKEN must be at least 24 characters/],
    ["COMPANY_TIMEZONE", "Mars/Olympus_Mons", /COMPANY_TIMEZONE must be an IANA time zone/],
    ["COMPANY_TIMEZONE", "+03:00", /COMPANY_TIMEZONE must be an IANA time zone/],
    ["COMPANY_TIMEZONE", "'; DROP TABLE \"User\"; --", /COMPANY_TIMEZONE/],
    ["ORG_TREE_CACHE_SECONDS", "-1", /ORG_TREE_CACHE_SECONDS/],
    ["JWT_PREVIOUS_SECRETS", "too-short", /every secret in JWT_PREVIOUS_SECRETS must be at least 32 characters/],
    ["DATABASE_ALLOW_NO_TLS", "yes", /DATABASE_ALLOW_NO_TLS must be "true" or "false"/],
  ]) {
    test(`${name}=${JSON.stringify(value)}`, () => refuses({ [name]: value }, pattern));
  }

  test("the previous secrets must not repeat the current one (that would never rotate anything)", () => {
    refuses({ JWT_SECRET: "s".repeat(40), JWT_PREVIOUS_SECRETS: "s".repeat(40) }, /must not repeat the current JWT_SECRET/);
  });

  test("an accepted value is used as given", () => {
    const config = accepts({
      PASSWORD_SCRYPT_LOG2_N: "14",
      PASSWORD_HASH_CONCURRENCY: "3",
      PASSWORD_RESET_TTL_MINUTES: "45",
      KEEP_ALIVE_TIMEOUT: "70_000",
      SHUTDOWN_TIMEOUT: "9_000",
      LOG_LEVEL: "debug",
      COMPANY_TIMEZONE: "Asia/Riyadh",
      ORG_TREE_CACHE_SECONDS: "0",
      METRICS_TOKEN: "m".repeat(30),
      JWT_PREVIOUS_SECRETS: `${"a".repeat(32)}, ${"b".repeat(32)}`,
    });
    assert.equal(config.passwordHashing.log2N, 14);
    assert.equal(config.passwordHashing.concurrency, 3);
    assert.equal(config.passwordReset.ttlMinutes, 45);
    assert.equal(config.server.keepAliveTimeout, 70_000);
    assert.equal(config.server.shutdownTimeout, 9_000);
    assert.equal(config.logLevel, "debug");
    assert.equal(config.companyTimezone, "Asia/Riyadh");
    assert.equal(config.orgTreeCacheSeconds, 0, "0 disables the cache");
    assert.equal(config.metricsToken, "m".repeat(30));
    assert.deepEqual(config.jwt.previousSecrets, ["a".repeat(32), "b".repeat(32)]);
  });
});

describe("configuration: production requirements", () => {
  test("the production baseline of these tests is valid", () => {
    assert.equal(accepts(PRODUCTION).isProduction, true);
  });

  test("JWT_ISSUER and JWT_AUDIENCE are required: a token must be bound to its environment", () => {
    refuses({ ...PRODUCTION, JWT_ISSUER: "" }, /JWT_ISSUER is required when NODE_ENV=production/);
    refuses({ ...PRODUCTION, JWT_AUDIENCE: "" }, /JWT_AUDIENCE is required when NODE_ENV=production/);
  });

  test("DB-6: DATABASE_URL must use TLS", () => {
    refuses({ ...PRODUCTION, DATABASE_URL: "postgresql://hr_app:CHANGE_ME_APP_PASSWORD@db.example.com:5432/hr_system" }, /must use TLS in production/, "no sslmode");
    refuses({ ...PRODUCTION, DATABASE_URL: "postgresql://hr_app:CHANGE_ME_APP_PASSWORD@db.example.com:5432/hr_system?sslmode=disable" }, /must use TLS in production/, "sslmode=disable");
    refuses({ ...PRODUCTION, DATABASE_URL: "postgresql://hr_app:CHANGE_ME_APP_PASSWORD@db.example.com:5432/hr_system?sslmode=prefer" }, /must use TLS in production/, "sslmode=prefer can fall back to plain text");
    for (const mode of ["require", "verify-ca", "verify-full"]) {
      accepts({ ...PRODUCTION, DATABASE_URL: `postgresql://hr_app:CHANGE_ME_APP_PASSWORD@db.example.com:5432/hr_system?sslmode=${mode}` });
    }
  });

  test("DB-6: DATABASE_ALLOW_NO_TLS=true is the explicit escape hatch, and only for production", () => {
    const url = "postgresql://hr_app:CHANGE_ME_APP_PASSWORD@127.0.0.1:5432/hr_system";
    accepts({ ...PRODUCTION, DATABASE_URL: url, DATABASE_ALLOW_NO_TLS: "true" });
    accepts({ DATABASE_URL: url }); // development never needs TLS
  });

  test("the error about TLS never prints the database password", () => {
    const { stderr } = loadConfig({ ...PRODUCTION, DATABASE_URL: "postgresql://hr_app:CHANGE_ME_SuperSecret9@db.example.com:5432/hr_system" });
    assert.ok(!stderr.includes("CHANGE_ME_SuperSecret9"), stderr);
  });

  test("the console mail transport prints reset links, so it is refused in production", () => {
    refuses({ ...PRODUCTION, MAIL_TRANSPORT: "console" }, /refused in production/);
    assert.equal(accepts({ MAIL_TRANSPORT: "console" }).passwordReset.mailTransport, "console");
  });
});
