const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { runServerEntry, startServer } = require("../support/process");

// The real src/server.js -> src/app.js wiring (env parsing, trust proxy, the global limiter and
// the login limiter), in a child process per scenario. A request with an empty JSON body reaches the
// login route's first layer and is answered 400 by validation, so none of this needs a database.
async function postLogin(server, forwardedFor) {
  const headers = { "content-type": "application/json" };
  if (forwardedFor) headers["x-forwarded-for"] = forwardedFor;
  const res = await fetch(`${server.url}/api/auth/login`, { method: "POST", headers, body: "{}" });
  return res.status;
}

describe("rate limits in the real server", () => {
  test("without TRUST_PROXY a client cannot choose its own IP with X-Forwarded-For", async () => {
    const server = await startServer({ LOGIN_IP_LIMIT: "3" });
    try {
      const statuses = [];
      for (let i = 1; i <= 5; i++) statuses.push(await postLogin(server, `198.51.100.${i}`));
      assert.deepStrictEqual(statuses, [400, 400, 400, 429, 429]);
    } finally {
      await server.stop();
    }
  });

  test("with TRUST_PROXY=1 only the address appended by the proxy counts", async () => {
    const server = await startServer({ LOGIN_IP_LIMIT: "3", TRUST_PROXY: "1" });
    try {
      const forged = [];
      for (let i = 1; i <= 4; i++) forged.push(await postLogin(server, `198.51.100.${i}, 203.0.113.9`));
      assert.deepStrictEqual(forged, [400, 400, 400, 429], "forged left-hand entries do not create new clients");
      assert.strictEqual(await postLogin(server, "198.51.100.1, 203.0.113.10"), 400, "a different real client has its own budget");
    } finally {
      await server.stop();
    }
  });

  test("the global per-IP limit counts the API but not the login route", async () => {
    const server = await startServer({ RATE_LIMIT_IP_PER_MINUTE: "4", LOGIN_IP_LIMIT: "100" });
    try {
      for (let i = 0; i < 12; i++) assert.strictEqual(await postLogin(server), 400);
      // an API route that does not exist still counts for the global limit (the health probes do not: tests/operations)
      const api = [];
      for (let i = 0; i < 5; i++) api.push((await fetch(`${server.url}/api/nope`)).status);
      assert.deepStrictEqual(api, [404, 404, 404, 404, 429]);
    } finally {
      await server.stop();
    }
  });

  test("the login limiter answers 429 in the API's error format with a Retry-After header", async () => {
    const server = await startServer({ LOGIN_IP_LIMIT: "1" });
    try {
      await postLogin(server);
      const res = await fetch(`${server.url}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.strictEqual(res.status, 429);
      assert.deepStrictEqual(await res.json(), { error: { code: "TOO_MANY_REQUESTS", message: "Too many attempts, try again later", requestId: res.headers.get("x-request-id") } });
      assert.ok(Number(res.headers.get("retry-after")) >= 1);
    } finally {
      await server.stop();
    }
  });

  test("production without a shared rate limit store does not start", () => {
    const { status, stdout, stderr } = runServerEntry({ NODE_ENV: "production", PUBLIC_HOST: "hr.example.com" });
    assert.notStrictEqual(status, 0);
    assert.doesNotMatch(stdout, /Server running/);
    assert.match(stderr, /needs a shared store in production/);
  });

  test("TRUST_PROXY=true (trust everyone) does not start", () => {
    const { status, stderr } = runServerEntry({ TRUST_PROXY: "true" });
    assert.notStrictEqual(status, 0);
    assert.match(stderr, /TRUST_PROXY must be a proxy hop count/);
  });
});
