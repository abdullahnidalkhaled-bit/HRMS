const { after, afterEach, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const h = require("../support/db");

// The project's .env is loaded by @prisma/client whenever it is required; what these tests assume is therefore defined first.
const HERMETIC = { env: { LOG_LEVEL: "silent", COMPANY_TIMEZONE: "UTC" } };

const lifecycle = require(path.resolve(__dirname, "..", "..", "src/utils/lifecycle"));

// OPS-3 on the real app with a real PostgreSQL: the liveness and readiness probes. (Production-only behavior - the HTTPS
// enforcement that must not apply to the probes, the 426 answer - needs NODE_ENV=production and is in
// health.server.unit.test.js.)
describe("health probes", () => {
  before(() => h.start(HERMETIC));
  after(h.stop);
  afterEach(() => {
    lifecycle.shuttingDown = false;
  });

  test("GET /health/live answers 200 {status:ok} without authentication, and so does the legacy /health", async () => {
    for (const route of ["/health/live", "/health"]) {
      const res = await h.req(null, "get", route);
      assert.equal(res.status, 200, route);
      assert.deepEqual(res.body, { status: "ok" }, route);
    }
  });

  test("GET /health/ready answers 200 {status:ready} when PostgreSQL answers, and says nothing else", async () => {
    const res = await h.req(null, "get", "/health/ready");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: "ready" });
  });

  test("the probes need no token, and a bad token does not matter (they are not behind authentication)", async () => {
    for (const route of ["/health/live", "/health/ready"]) {
      const res = await h.call("not.a.token", "get", route);
      assert.equal(res.status, 200, route);
    }
  });

  test("only GET is a probe", async () => {
    for (const route of ["/health/live", "/health/ready"]) {
      assert.equal((await h.req(null, "post", route)).status, 404, `POST ${route}`);
      assert.equal((await h.req(null, "delete", route)).status, 404, `DELETE ${route}`);
    }
  });

  test("while the process shuts down, readiness is 503 {status:shutting_down} (the balancer stops sending traffic) and liveness stays 200", async () => {
    lifecycle.shuttingDown = true;

    const ready = await h.req(null, "get", "/health/ready");
    assert.equal(ready.status, 503);
    assert.deepEqual(ready.body, { status: "shutting_down" });

    const live = await h.req(null, "get", "/health/live");
    assert.equal(live.status, 200, "the process is alive: an orchestrator must not kill it before it has drained");
  });

  test("while the process shuts down every response says Connection: close, so keep-alive connections are not reused", async () => {
    // the client asks for keep-alive (supertest asks for close by default, which would hide the difference)
    const keepAlive = (route) => h.ctx.api.get(route).set("Connection", "keep-alive");

    const normal = await keepAlive("/health/live");
    assert.equal(normal.headers.connection, "keep-alive", "normal operation keeps the connection");

    lifecycle.shuttingDown = true;
    for (const route of ["/health/live", "/health/ready", "/api/auth/me", "/nowhere"]) {
      const res = await keepAlive(route);
      assert.equal(res.headers.connection, "close", route);
    }
  });

  test("readiness returns to 200 if the flag is cleared (no hidden state)", async () => {
    lifecycle.shuttingDown = true;
    assert.equal((await h.req(null, "get", "/health/ready")).status, 503);
    lifecycle.shuttingDown = false;
    assert.equal((await h.req(null, "get", "/health/ready")).status, 200);
  });

  test("readiness is a real database check: it runs one trivial query and reports 503 when that query fails", async () => {
    const original = h.ctx.prisma.$queryRaw;
    let calls = 0;
    try {
      h.ctx.prisma.$queryRaw = async () => {
        calls += 1;
        throw Object.assign(new Error("connection to ada@example.com's database lost"), { code: "P1001" });
      };
      const res = await h.req(null, "get", "/health/ready");
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { status: "database_unavailable" }, "no cause, no host, no message in the response");
      assert.equal(calls, 1);
    } finally {
      h.ctx.prisma.$queryRaw = original;
    }
    assert.equal((await h.req(null, "get", "/health/ready")).status, 200);
  });

  test("a database that hangs makes readiness answer 503 within a few seconds instead of hanging the probe", async () => {
    const original = h.ctx.prisma.$queryRaw;
    try {
      h.ctx.prisma.$queryRaw = () => new Promise(() => {}); // never answers
      const startedAt = Date.now();
      const res = await h.req(null, "get", "/health/ready");
      assert.equal(res.status, 503);
      assert.ok(Date.now() - startedAt < 5000, `answered after ${Date.now() - startedAt} ms`);
    } finally {
      h.ctx.prisma.$queryRaw = original;
    }
  });
});
