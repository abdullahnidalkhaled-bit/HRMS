const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { runServerEntry, startServer, timeUntilClosed } = require("../support/process");

// Small values so the tests are fast. The underscore form is what .env uses.
const TIMEOUTS = { HEADER_TIMEOUT: "1_000", REQUEST_TIMEOUT: "3_000" };

describe("HTTP server timeouts (src/server.js)", () => {
  describe("with HEADER_TIMEOUT=1_000 and REQUEST_TIMEOUT=3_000", () => {
    let server;
    before(async () => {
      server = await startServer(TIMEOUTS);
    });
    after(() => server.stop());

    test("Node receives real numbers with the configured values", () => {
      assert.strictEqual(server.headersTimeoutType, "number");
      assert.strictEqual(server.requestTimeoutType, "number");
      assert.strictEqual(server.headersTimeout, 1000);
      assert.strictEqual(server.requestTimeout, 3000);
    });

    test("a connection that never finishes its headers is cut at HEADER_TIMEOUT", async () => {
      const { closedAfter, response } = await timeUntilClosed(
        server.port,
        ["GET /health HTTP/1.1\r\nHost: localhost\r\nX-Slow: "], // headers never complete (Slowloris)
        6000,
      );
      assert.notStrictEqual(closedAfter, null, "the server kept the connection open");
      assert.ok(closedAfter >= 800 && closedAfter < 2500, `closed after ${closedAfter}ms`);
      assert.match(response, /408/);
    });

    test("a request whose body stalls is cut at REQUEST_TIMEOUT, not earlier", async () => {
      const { closedAfter, response } = await timeUntilClosed(
        server.port,
        [
          "POST /api/auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n",
          '{"email":', // headers are complete, the body never is
        ],
        8000,
      );
      assert.notStrictEqual(closedAfter, null, "the server kept the connection open");
      assert.ok(closedAfter >= 2500 && closedAfter < 5500, `closed after ${closedAfter}ms`);
      assert.match(response, /408/);
    });

    test("normal requests and the existing routes are unaffected", async () => {
      const health = await fetch(`${server.url}/health`);
      assert.strictEqual(health.status, 200);
      assert.deepStrictEqual(await health.json(), { status: "ok" });

      const me = await fetch(`${server.url}/api/auth/me`);
      assert.strictEqual(me.status, 401);
      assert.strictEqual((await me.json()).error.code, "UNAUTHENTICATED");

      const login = await fetch(`${server.url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "not-an-email" }),
      });
      assert.strictEqual(login.status, 400);
      assert.strictEqual((await login.json()).error.code, "VALIDATION_ERROR");

      const unknown = await fetch(`${server.url}/nope`);
      assert.strictEqual(unknown.status, 404);
    });
  });

  test("without the variables the server uses the defaults (20s / 30s)", async () => {
    const server = await startServer();
    try {
      assert.strictEqual(server.headersTimeout, 20000);
      assert.strictEqual(server.requestTimeout, 30000);
    } finally {
      await server.stop();
    }
  });

  test("the HTTPS redirect in production is unchanged", async () => {
    const server = await startServer({ NODE_ENV: "production", PUBLIC_HOST: "hr.example.com", RATE_LIMIT_STORE: "memory" });
    try {
      // a plain-HTTP page load is redirected to the public host (the API is refused with 426: tests/operations)
      const plain = await fetch(`${server.url}/docs?a=1`, { redirect: "manual" });
      assert.strictEqual(plain.status, 308);
      assert.strictEqual(plain.headers.get("location"), "https://hr.example.com/docs?a=1");

      const behindProxy = await fetch(`${server.url}/docs`, {
        redirect: "manual",
        headers: { "x-forwarded-proto": "https" },
      });
      assert.strictEqual(behindProxy.status, 404, "an https request is past the redirect (this route does not exist)");

      // the probes of the load balancer are answered over plain HTTP, they are never redirected
      assert.strictEqual((await fetch(`${server.url}/health`, { redirect: "manual" })).status, 200);
    } finally {
      await server.stop();
    }
  });

  for (const name of ["HEADER_TIMEOUT", "REQUEST_TIMEOUT"]) {
    test(`an invalid ${name} stops the process before it listens`, () => {
      const { status, stdout, stderr } = runServerEntry({ [name]: "abc" });
      assert.notStrictEqual(status, 0);
      assert.doesNotMatch(stdout, /Server running/);
      assert.match(stderr, new RegExp(`${name} must be a positive integer \\(ms\\)`));
    });
  }
});
