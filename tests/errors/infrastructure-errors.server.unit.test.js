const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { PRODUCTION, startApp } = require("../operations/appProcess");

// The two answers that used to bypass the error handler (a hand-written res.status(...).json(...) in app.js): the /metrics 401 and
// the HTTPS 426. They are answered by the handler now, with the same headers, status and code as before, the standard body with
// the request id, and the errorClass in the request log line. The real server runs in a child process so its log can be read.
const METRICS_TOKEN = "m".repeat(32);
const api = (app, route, init = {}) => fetch(`${app.url}${route}`, { redirect: "manual", ...init });

// The log line the app wrote for the request whose id is in the response header.
const requestLog = (app, res) => {
  const id = res.headers.get("x-request-id");
  return app.waitForLog((l) => l.req?.id === id && /^request (completed|errored)$/.test(l.msg));
};

describe("/metrics", () => {
  test("a wrong or missing token: 401 UNAUTHENTICATED, WWW-Authenticate: Bearer kept, the standard body, errorClass in the log", async () => {
    const app = await startApp({ METRICS_TOKEN });
    try {
      for (const headers of [{}, { authorization: `Bearer ${"x".repeat(32)}` }, { authorization: `Basic ${Buffer.from(`u:${METRICS_TOKEN}`).toString("base64")}` }]) {
        const res = await api(app, "/metrics", { headers });
        assert.equal(res.status, 401);
        assert.equal(res.headers.get("www-authenticate"), "Bearer", "the header the old inline answer set is still there");
        assert.match(res.headers.get("content-type"), /application\/json/);
        const text = await res.text();
        assert.deepEqual(JSON.parse(text), {
          error: { code: "UNAUTHENTICATED", message: "Invalid or missing metrics token", requestId: res.headers.get("x-request-id") },
        });
        assert.ok(!text.includes("http_requests_total"), "no metric in the refusal");

        const line = await requestLog(app, res);
        assert.equal(line.errorClass, "UNAUTHENTICATED", "the log line (and the metrics) can tell this answer apart");
        assert.equal(line.res.statusCode, 401);
        assert.equal(line.level, 40, "a 4xx is a warn");
        assert.equal(line.route, "/metrics");
      }
    } finally {
      await app.stop();
    }
  });

  test("the right token is still served (nothing changed for the caller that is allowed)", async () => {
    const app = await startApp({ METRICS_TOKEN });
    try {
      const res = await api(app, "/metrics", { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
      assert.equal(res.status, 200);
      assert.match(await res.text(), /http_requests_total/);
    } finally {
      await app.stop();
    }
  });

  test("a valid incoming x-request-id is echoed in the header and in the 401 body", async () => {
    const app = await startApp({ METRICS_TOKEN });
    try {
      const res = await api(app, "/metrics", { headers: { "x-request-id": "gateway-req-12345" } });
      assert.equal(res.headers.get("x-request-id"), "gateway-req-12345");
      assert.equal((await res.json()).error.requestId, "gateway-req-12345");
    } finally {
      await app.stop();
    }
  });

  test("without METRICS_TOKEN the route does not exist: 404 NOT_FOUND in the standard shape", async () => {
    const app = await startApp({});
    try {
      const res = await api(app, "/metrics");
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: { code: "NOT_FOUND", message: "Route not found", requestId: res.headers.get("x-request-id") } });
      assert.equal((await requestLog(app, res)).errorClass, "NOT_FOUND");
    } finally {
      await app.stop();
    }
  });
});

describe("production over plain HTTP", () => {
  test("an API request: 426 HTTPS_REQUIRED, Upgrade and Connection headers kept, the standard body, errorClass in the log", async () => {
    const app = await startApp(PRODUCTION);
    try {
      for (const [method, route] of [["GET", "/api/users"], ["POST", "/api/auth/login"], ["DELETE", "/api/users/3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b"]]) {
        const res = await api(app, route, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
        assert.equal(res.status, 426, `${method} ${route}`);
        assert.match(res.headers.get("upgrade") ?? "", /TLS\/1\.2/);
        assert.equal(res.headers.get("connection"), "Upgrade");
        assert.equal(res.headers.get("location"), null, "no redirect: the credentials were already sent in the clear");
        assert.deepEqual(await res.json(), {
          error: { code: "HTTPS_REQUIRED", message: "This API is only available over HTTPS", requestId: res.headers.get("x-request-id") },
        });

        const line = await requestLog(app, res);
        assert.equal(line.errorClass, "HTTPS_REQUIRED");
        assert.equal(line.res.statusCode, 426);
        assert.equal(line.level, 40);
      }
    } finally {
      await app.stop();
    }
  });

  test("an incoming x-request-id is echoed on the 426; a malformed one is replaced (it cannot forge a log line)", async () => {
    const app = await startApp(PRODUCTION);
    try {
      const ok = await api(app, "/api/users", { headers: { "x-request-id": "gateway-req-98765" } });
      assert.equal(ok.headers.get("x-request-id"), "gateway-req-98765");
      assert.equal((await ok.json()).error.requestId, "gateway-req-98765");

      for (const forged of ["short", "has spaces in it 12345", `${"a".repeat(129)}`, "ünïcode-id-123456"]) {
        const res = await api(app, "/api/users", { headers: { "x-request-id": forged } });
        const id = res.headers.get("x-request-id");
        assert.notEqual(id, forged);
        assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "a generated UUID");
        assert.equal((await res.json()).error.requestId, id);
      }
    } finally {
      await app.stop();
    }
  });

  test("what is not an error is unchanged: a page load is redirected (308), a probe is answered", async () => {
    const app = await startApp(PRODUCTION);
    try {
      const page = await api(app, "/docs");
      assert.equal(page.status, 308);
      assert.equal(page.headers.get("location"), "https://hr.example.com/docs");
      assert.equal((await api(app, "/health/live")).status, 200);
    } finally {
      await app.stop();
    }
  });

  test("the readiness probe keeps its documented contract ({ status }, not the error body): 503 without a database, and no cause in it", async () => {
    const app = await startApp(PRODUCTION);
    try {
      const res = await api(app, "/health/ready");
      assert.equal(res.status, 503);
      const text = await res.text();
      assert.deepEqual(JSON.parse(text), { status: "database_unavailable" });
      assert.ok(!/127\.0\.0\.1|ECONNREFUSED|prisma|nobody/i.test(text), "neither the host, the port nor the driver error");
      assert.ok(res.headers.get("x-request-id"), "it still carries a request id header");
    } finally {
      await app.stop();
    }
  });
});
