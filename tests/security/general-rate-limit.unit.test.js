const { afterEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { createClock, createGeneralRateLimit, createMemoryKv, errorHandler, express } = require("../support/rateLimitHarness");

// The limiters of the rest of the API: a coarse per-IP guard before authentication and a per-user
// limit after it (src/middlewares/rateLimit.js).
describe("general rate limits", () => {
  const cleanups = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  async function start({ config, kvWrapper = (kv) => kv, clock = createClock() }) {
    const kv = createMemoryKv({ now: clock.now });
    const { ipLimiter, userLimiter } = createGeneralRateLimit({ kv: kvWrapper(kv), config, log: { error() {} } });

    const app = express();
    app.use(ipLimiter);
    app.post("/api/auth/login", (req, res) => res.json({ ok: true }));
    app.get(
      "/data",
      (req, res, next) => {
        req.user = { id: req.get("x-user") }; // stands in for authenticate()
        next();
      },
      userLimiter,
      (req, res) => res.json({ ok: true }),
    );
    app.use(errorHandler); // a refused request is an error like any other: it is answered by the error handler
    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    cleanups.push(() => {
      server.closeAllConnections();
      kv.close();
      return new Promise((resolve) => server.close(resolve));
    });

    const base = `http://127.0.0.1:${server.address().port}`;
    return {
      clock,
      get: async (user) => (await fetch(`${base}/data`, { headers: { "x-user": user } })).status,
      getFull: (user) => fetch(`${base}/data`, { headers: { "x-user": user } }),
      login: async () => (await fetch(`${base}/api/auth/login`, { method: "POST" })).status,
    };
  }

  test("colleagues behind one IP get separate per-user budgets", async () => {
    const api = await start({ config: { ipPerMinute: 1000, userPerMinute: 3 } });
    for (let i = 0; i < 3; i++) assert.equal(await api.get("ada"), 200);
    assert.equal(await api.get("ada"), 429, "ada used her 3 requests");
    for (let i = 0; i < 3; i++) assert.equal(await api.get("ben"), 200, "ben is not affected by ada");
  });

  test("a refused request is answered by the error handler: the standard 429 body and a Retry-After of at least one second", async () => {
    const api = await start({ config: { ipPerMinute: 1000, userPerMinute: 1 } });
    assert.equal(await api.get("ada"), 200);
    const refused = await api.getFull("ada");
    assert.equal(refused.status, 429);
    assert.deepEqual(await refused.json(), { error: { code: "TOO_MANY_REQUESTS", message: "Too many requests, try again later" } });
    assert.ok(Number(refused.headers.get("retry-after")) >= 1);
  });

  test("the per-IP guard counts the API but leaves the login route to its own layers", async () => {
    const api = await start({ config: { ipPerMinute: 4, userPerMinute: 1000 } });
    for (let i = 0; i < 20; i++) assert.equal(await api.login(), 200, "login is not counted here");
    for (let i = 0; i < 4; i++) assert.equal(await api.get("ada"), 200);
    assert.equal(await api.get("ben"), 429, "the 5th API request from this IP in a minute");
  });

  test("limits reset when the window ends", async () => {
    const api = await start({ config: { ipPerMinute: 1000, userPerMinute: 2 } });
    await api.get("ada");
    await api.get("ada");
    assert.equal(await api.get("ada"), 429);
    api.clock.advance(61_000);
    assert.equal(await api.get("ada"), 200);
  });

  test("if the store is down these limits fail open: the API keeps working", async () => {
    const down = (kv) =>
      new Proxy(kv, {
        get: (target, prop) =>
          typeof target[prop] === "function" && prop !== "close" ? () => Promise.reject(new Error("store down")) : target[prop],
      });
    const api = await start({ config: { ipPerMinute: 1, userPerMinute: 1 }, kvWrapper: down });
    for (let i = 0; i < 5; i++) assert.equal(await api.get("ada"), 200);
  });
});
