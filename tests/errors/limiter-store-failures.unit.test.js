const { afterEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
// The harness sets the environment the source modules need and replaces the database with a fake (nothing here needs PostgreSQL).
const { ROOT, createGeneralRateLimit, createMemoryKv, createTestBed, errorHandler, express, seedUsers, PASSWORD } = require("../support/rateLimitHarness");

const { createRecoveryRateLimit } = require(path.join(ROOT, "src/middlewares/recoveryRateLimit"));

// What the rate limiters do when their store (Redis) fails: every outcome is classified and safe. The POLICY of each limiter is not
// changed here, only checked: login fails closed (503) unless LOGIN_RATE_LIMIT_FAIL_OPEN, the password-recovery limiters fail
// closed, the general limiters fail open. The cause is logged as type / code / frames and NEVER as the driver's message, which
// names the host and the port ("connect ECONNREFUSED 10.0.0.5:6379").
const HOST_MESSAGE = "connect ECONNREFUSED 10.0.0.5:6379";
const driverError = () => Object.assign(new Error(HOST_MESSAGE), { code: "ECONNREFUSED" });

// A store whose operations all fail.
const downKv = (kv) =>
  new Proxy(kv, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function" || prop === "close") return value;
      return () => Promise.reject(driverError());
    },
  });

// The log of the limiters: what they write, with the same (fields, message) signature as pino.
const spyLog = () => {
  const entries = [];
  return { entries, error: (fields, message) => entries.push({ ...fields, message }), warn: (fields, message) => entries.push({ ...fields, message, level: "warn" }) };
};

const assertSafeLog = (entries) => {
  assert.ok(entries.length > 0, "the failure was logged for the operators");
  assert.ok(entries.some((entry) => entry.err?.code === "ECONNREFUSED"), "with its code");
  assert.ok(entries.every((entry) => entry.err && typeof entry.err.type === "string"), "every entry is { err: describeError(err) }");
  assert.ok(!JSON.stringify(entries).includes("10.0.0.5"), "the driver's message (an internal host and port) is not logged");
  assert.ok(!JSON.stringify(entries).includes(HOST_MESSAGE));
};

const servers = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function listen(app) {
  app.use(errorHandler);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

describe("the password-recovery limiters (fail closed)", () => {
  const CONFIG = { windowSeconds: 3600, requestLimit: 5 };

  for (const name of ["ipForgot", "emailForgot", "ipReset"]) {
    test(`${name} with a dead store -> 503 SERVICE_UNAVAILABLE, generic, the cause logged without its message`, async () => {
      const log = spyLog();
      const kv = createMemoryKv();
      const limiters = createRecoveryRateLimit({ kv: downKv(kv), config: CONFIG, secret: "s".repeat(48), log });
      const app = express();
      app.use(express.json());
      app.post("/recovery", limiters[name], (req, res) => res.json({ reached: true }));
      const base = await listen(app);

      const res = await fetch(`${base}/recovery`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "ada@hr.test" }) });
      const text = await res.text();
      assert.equal(res.status, 503);
      assert.deepEqual(JSON.parse(text), { error: { code: "SERVICE_UNAVAILABLE", message: "Service temporarily unavailable" } });
      assert.ok(!text.includes("10.0.0.5") && !text.includes("ECONNREFUSED"));
      assertSafeLog(log.entries);
      kv.close();
    });
  }

  test("a refused request (over the limit) is answered by the handler with Retry-After, as a 429", async () => {
    const kv = createMemoryKv();
    const limiters = createRecoveryRateLimit({ kv, config: { windowSeconds: 3600, requestLimit: 1 }, secret: "s".repeat(48), log: spyLog() });
    const app = express();
    app.use(express.json());
    app.post("/recovery", limiters.emailForgot, (req, res) => res.json({ reached: true }));
    const base = await listen(app);
    const post = () => fetch(`${base}/recovery`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "ada@hr.test" }) });

    assert.equal((await post()).status, 200);
    const refused = await post();
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), { error: { code: "TOO_MANY_REQUESTS", message: "Too many requests, try again later" } });
    assert.ok(Number(refused.headers.get("retry-after")) >= 1);
    kv.close();
  });
});

describe("the general limiters (fail open)", () => {
  for (const [label, route] of [["the per-IP guard", "/open"], ["the per-user limit", "/user"]]) {
    test(`${label} with a dead store lets the request through (policy unchanged) and logs the cause without its message`, async () => {
      const log = spyLog();
      const kv = createMemoryKv();
      const { ipLimiter, userLimiter } = createGeneralRateLimit({ kv: downKv(kv), config: { ipPerMinute: 10, userPerMinute: 10 }, log });
      const app = express();
      app.use(ipLimiter);
      app.get("/open", (req, res) => res.json({ ok: true }));
      app.get("/user", (req, res, next) => { req.user = { id: "u1" }; next(); }, userLimiter, (req, res) => res.json({ ok: true }));
      const base = await listen(app);

      const res = await fetch(`${base}${route}`);
      assert.equal(res.status, 200, "an outage of the counters does not take the API down");
      assertSafeLog(log.entries);
      kv.close();
    });
  }

  test("the library's own message when it lets a request through goes to the project's logger, not to console.error", async () => {
    const log = spyLog();
    const kv = createMemoryKv();
    const { ipLimiter } = createGeneralRateLimit({ kv: downKv(kv), config: { ipPerMinute: 10, userPerMinute: 10 }, log });
    const app = express();
    app.use(ipLimiter);
    app.get("/open", (req, res) => res.json({ ok: true }));
    const base = await listen(app);

    const original = console.error;
    const consoleLines = [];
    console.error = (...args) => consoleLines.push(args);
    try {
      await fetch(`${base}/open`);
    } finally {
      console.error = original;
    }
    assert.deepEqual(consoleLines, [], "nothing was written to console.error");
    assert.ok(log.entries.some((entry) => /express-rate-limit: error from store/.test(entry.message)));
    kv.close();
  });
});

describe("the login limiters", () => {
  const bed = createTestBed();
  afterEach(() => bed.cleanup());

  const login = async (kv, config, log) => {
    await seedUsers(["fail-case@hr.test"]);
    const app = await bed.startApp({ kv, config, log });
    return app.login("fail-case@hr.test", PASSWORD);
  };

  test("fail closed (the default): a dead store -> 503 SERVICE_UNAVAILABLE, no Retry-After, the cause logged without its message", async () => {
    const log = spyLog();
    const res = await login(downKv(bed.memoryKv()), {}, log);
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { error: { code: "SERVICE_UNAVAILABLE", message: "Service temporarily unavailable" } });
    assertSafeLog(log.entries);
  });

  test("LOGIN_RATE_LIMIT_FAIL_OPEN=true: a dead store lets the login through (policy unchanged), the cause is still logged safely", async () => {
    const log = spyLog();
    const res = await login(downKv(bed.memoryKv()), { failOpen: true }, log);
    assert.equal(res.status, 200);
    assertSafeLog(log.entries);
  });

  test("a store that fails only while clearing the counters after a successful login does not fail the login, and logs safely", async () => {
    const log = spyLog();
    const kv = bed.memoryKv();
    const flaky = new Proxy(kv, {
      get(target, prop) {
        const value = target[prop];
        if (typeof value !== "function" || prop === "close") return value;
        return (...args) => (prop === "del" || prop === "set" ? Promise.reject(driverError()) : value.apply(target, args));
      },
    });
    const res = await login(flaky, {}, log);
    assert.equal(res.status, 200);
    assertSafeLog(log.entries);
    assert.ok(log.entries.some((entry) => entry.message === "[rate-limit] could not reset login counters"));
  });
});
