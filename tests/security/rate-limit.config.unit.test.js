const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { ROOT, loadConfig, runInChild } = require("../support/process");

const PRODUCTION = { NODE_ENV: "production", PUBLIC_HOST: "hr.example.com" };

describe("rate limit configuration (src/config/env.js)", () => {
  test("defaults outside production: no trusted proxy, in-memory store, documented thresholds", () => {
    const { ok, config } = loadConfig({});
    assert.ok(ok);
    assert.strictEqual(config.trustProxy, false);
    assert.strictEqual(config.rateLimit.store, "memory");
    assert.deepStrictEqual(config.rateLimit.login, {
      ipLimit: 120,
      ipWindowSeconds: 60,
      failureLimit: 5,
      failureWindowSeconds: 900,
      accountThreshold: 10,
      accountBackoffBaseSeconds: 30,
      accountBackoffMaxSeconds: 900,
      trustedIpDays: 30,
      failOpen: false,
    });
    assert.strictEqual(config.rateLimit.ipPerMinute, 1000);
    assert.strictEqual(config.rateLimit.userPerMinute, 300);
  });

  test("numbers accept underscores and reject anything else", () => {
    const { ok, config } = loadConfig({ LOGIN_IP_LIMIT: "1_000", LOGIN_FAILURE_LIMIT: "7", LOGIN_RATE_LIMIT_FAIL_OPEN: "true" });
    assert.ok(ok);
    assert.strictEqual(config.rateLimit.login.ipLimit, 1000);
    assert.strictEqual(config.rateLimit.login.failureLimit, 7);
    assert.strictEqual(config.rateLimit.login.failOpen, true);

    for (const [name, raw] of [
      ["LOGIN_FAILURE_LIMIT", "abc"],
      ["LOGIN_FAILURE_LIMIT", "0"],
      ["LOGIN_ACCOUNT_THRESHOLD", "-3"],
      ["RATE_LIMIT_USER_PER_MINUTE", "1.5"],
      ["RATE_LIMIT_IP_PER_MINUTE", "1e3"],
    ]) {
      const result = loadConfig({ [name]: raw });
      assert.strictEqual(result.ok, false, `${name}=${raw}`);
      assert.match(result.stderr, new RegExp(`${name} must be a positive integer`));
    }
  });

  test("the fail-open switch only accepts true or false", () => {
    const { ok, stderr } = loadConfig({ LOGIN_RATE_LIMIT_FAIL_OPEN: "maybe" });
    assert.strictEqual(ok, false);
    assert.match(stderr, /LOGIN_RATE_LIMIT_FAIL_OPEN must be "true" or "false"/);
  });

  test("a backoff base larger than the maximum is refused", () => {
    const { ok, stderr } = loadConfig({ LOGIN_ACCOUNT_BACKOFF_BASE_SECONDS: "1000", LOGIN_ACCOUNT_BACKOFF_MAX_SECONDS: "900" });
    assert.strictEqual(ok, false);
    assert.match(stderr, /BACKOFF_BASE_SECONDS must not be larger/);
  });

  describe("TRUST_PROXY", () => {
    test("production trusts exactly one proxy by default (the documented Caddy / Nginx setup)", () => {
      const { ok, config } = loadConfig({ ...PRODUCTION, RATE_LIMIT_STORE: "memory" });
      assert.ok(ok);
      assert.strictEqual(config.trustProxy, 1);
    });

    for (const [raw, expected] of [
      ["2", 2],
      ["0", false],
      ["false", false],
      ["loopback", "loopback"],
      ["10.0.0.0/8, 192.168.1.5", "10.0.0.0/8,192.168.1.5"],
      ["2001:db8::/32", "2001:db8::/32"],
    ]) {
      test(`TRUST_PROXY=${JSON.stringify(raw)} is accepted`, () => {
        const { ok, config } = loadConfig({ TRUST_PROXY: raw });
        assert.ok(ok);
        assert.strictEqual(config.trustProxy, expected);
      });
    }

    // "true" would make Express believe every X-Forwarded-For entry, i.e. let any client pick its own IP.
    for (const raw of ["true", "yes", "300.1.1.1", "10.0.0.0/33", "10.0.0.0/8/9", "1,2", "cloudflare"]) {
      test(`TRUST_PROXY=${JSON.stringify(raw)} is refused`, () => {
        const { ok, stderr } = loadConfig({ TRUST_PROXY: raw });
        assert.strictEqual(ok, false);
        assert.match(stderr, /TRUST_PROXY must be a proxy hop count/);
      });
    }
  });

  describe("store selection", () => {
    test("production without a shared store refuses to start (no silent in-memory fallback)", () => {
      const { ok, stderr } = loadConfig(PRODUCTION);
      assert.strictEqual(ok, false);
      assert.match(stderr, /needs a shared store in production/);
    });

    test("production accepts Redis, or in-memory only when it is chosen explicitly", () => {
      const redis = loadConfig({ ...PRODUCTION, REDIS_URL: "rediss://cache.internal:6380" });
      assert.ok(redis.ok);
      assert.strictEqual(redis.config.rateLimit.store, "redis");

      const memory = loadConfig({ ...PRODUCTION, RATE_LIMIT_STORE: "memory" });
      assert.ok(memory.ok);
      assert.strictEqual(memory.config.rateLimit.store, "memory");
    });

    test("RATE_LIMIT_STORE=redis needs a redis:// or rediss:// URL", () => {
      for (const vars of [{ RATE_LIMIT_STORE: "redis" }, { RATE_LIMIT_STORE: "redis", REDIS_URL: "http://cache:6379" }]) {
        const { ok, stderr } = loadConfig(vars);
        assert.strictEqual(ok, false);
        assert.match(stderr, /REDIS_URL must be a redis:\/\/ or rediss:\/\/ URL/);
      }
    });

    test("unknown store names are refused", () => {
      const { ok, stderr } = loadConfig({ RATE_LIMIT_STORE: "sqlite" });
      assert.strictEqual(ok, false);
      assert.match(stderr, /RATE_LIMIT_STORE must be "redis" or "memory"/);
    });
  });
});

describe("rate limit store wiring (src/config/rateLimit.js)", () => {
  const load = `require(${JSON.stringify(`${ROOT}/src/config/rateLimit.js`)})`;

  test("choosing the in-memory store in production is allowed but warned about", () => {
    const { status, stderr } = runInChild(`${load}; process.exit(0)`, { ...PRODUCTION, RATE_LIMIT_STORE: "memory" });
    assert.strictEqual(status, 0);
    assert.match(stderr, /RATE_LIMIT_STORE=memory in production: counters are per process/);
  });

  // The real ioredis client against a Redis that is not there: operations must fail fast (so the
  // documented fail-closed / fail-open policy applies) and a connection error must not crash the process.
  test("an unreachable Redis makes operations fail within seconds and does not crash the process", () => {
    const script = `
      const { kv } = ${load};
      (async () => {
        const startedAt = Date.now();
        const outcome = await kv.incr("k", 1000).then(() => "resolved", (e) => e.constructor.name);
        console.log("RESULT " + JSON.stringify({ outcome, ms: Date.now() - startedAt }));
        setTimeout(() => { console.log("STILL ALIVE"); process.exit(0); }, 1500);
      })();
    `;
    const { status, stdout, stderr } = runInChild(script, { RATE_LIMIT_STORE: "redis", REDIS_URL: "redis://127.0.0.1:1" }, 20000);
    assert.strictEqual(status, 0, stderr);
    const { outcome, ms } = JSON.parse(stdout.match(/^RESULT (.*)$/m)[1]);
    assert.notStrictEqual(outcome, "resolved");
    assert.ok(ms < 3000, `failed after ${ms}ms`);
    assert.match(stdout, /STILL ALIVE/);
    // the connection error is logged as type / code / frames, never as the driver's message (which names the host and port)
    const lines = stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
    const logged = lines.find((line) => line.msg === "[rate-limit] redis connection error");
    assert.ok(logged, "the connection error is logged");
    assert.equal(logged.err.code, "ECONNREFUSED");
    assert.ok(!stdout.includes("connect ECONNREFUSED"), "the message of the driver error is not logged");
  });
});
