const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { PRODUCTION, startApp } = require("./appProcess");

// OPS-3 with NODE_ENV=production on the real entry point. The database is unreachable on purpose (127.0.0.1:1): the
// probes must answer without it, and readiness must report it.
const plain = (app, route, options = {}) => fetch(`${app.url}${route}`, { redirect: "manual", ...options });
const post = (app, route, body = {}, headers = {}) =>
  plain(app, route, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("production: the probes and the HTTPS enforcement", () => {
  test("the probes are answered over plain HTTP, BEFORE the HTTPS enforcement: never redirected, never 426", async () => {
    const app = await startApp(PRODUCTION);
    try {
      for (const route of ["/health", "/health/live"]) {
        const res = await plain(app, route);
        assert.equal(res.status, 200, route);
        assert.deepEqual(await res.json(), { status: "ok" }, route);
        assert.equal(res.headers.get("location"), null, `${route} was not redirected`);
      }

      const ready = await plain(app, "/health/ready");
      assert.equal(ready.status, 503, "the database is unreachable: not ready, and NOT a 308 to https");
      assert.deepEqual(await ready.json(), { status: "database_unavailable" }, "no host, port or driver message in the body");
    } finally {
      await app.stop();
    }
  });

  test("an API request over plain HTTP is REFUSED with 426 (not redirected: the credentials were already sent in the clear)", async () => {
    const app = await startApp(PRODUCTION);
    try {
      const requests = [
        post(app, "/api/auth/login", { email: "a@b.co", password: "Whatever-pass-1" }),
        plain(app, "/api/users"),
        plain(app, "/api/auth/me", { headers: { authorization: "Bearer x.y.z" } }),
        plain(app, "/api/attendance/check-in", { method: "POST" }),
        plain(app, "/api/users/3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b", { method: "PATCH" }),
        plain(app, "/api/org-units/3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b", { method: "DELETE" }),
        plain(app, "/api/does-not-exist"),
      ];
      for (const res of await Promise.all(requests)) {
        assert.equal(res.status, 426, `${res.url}`);
        assert.equal(res.headers.get("location"), null, "no redirect target for the credentials");
        assert.match(res.headers.get("upgrade") ?? "", /TLS/);
        assert.deepEqual(await res.json(), { error: { code: "HTTPS_REQUIRED", message: "This API is only available over HTTPS", requestId: res.headers.get("x-request-id") } });
      }
    } finally {
      await app.stop();
    }
  });

  test("a plain-HTTP page load (GET/HEAD outside /api) is redirected with 308 to the PUBLIC host, never to the Host header", async () => {
    const app = await startApp(PRODUCTION);
    try {
      const get = await plain(app, "/docs/start?x=1", { headers: { host: "evil.example.net" } });
      assert.equal(get.status, 308);
      assert.equal(get.headers.get("location"), "https://hr.example.com/docs/start?x=1");

      const head = await plain(app, "/", { method: "HEAD" });
      assert.equal(head.status, 308);
      assert.equal(head.headers.get("location"), "https://hr.example.com/");

      // a non-GET outside /api carries a body that must not be sent again to an unknown target
      const posted = await post(app, "/somewhere", { a: 1 });
      assert.equal(posted.status, 426);
    } finally {
      await app.stop();
    }
  });

  test("behind the TLS proxy (X-Forwarded-Proto: https, TRUST_PROXY=1 by default) requests pass the enforcement", async () => {
    const app = await startApp(PRODUCTION);
    try {
      const login = await post(app, "/api/auth/login", {}, { "x-forwarded-proto": "https" });
      assert.equal(login.status, 400, "it reached the validation of the login route");
      assert.equal((await login.json()).error.code, "VALIDATION_ERROR");

      const unknown = await plain(app, "/nowhere", { headers: { "x-forwarded-proto": "https" } });
      assert.equal(unknown.status, 404);
    } finally {
      await app.stop();
    }
  });

  test("without a trusted proxy (TRUST_PROXY=false) a client cannot claim HTTPS by sending X-Forwarded-Proto", async () => {
    const app = await startApp({ ...PRODUCTION, TRUST_PROXY: "false" });
    try {
      const res = await post(app, "/api/auth/login", {}, { "x-forwarded-proto": "https" });
      assert.equal(res.status, 426, "the header of an untrusted peer is ignored");
    } finally {
      await app.stop();
    }
  });

  test("HSTS: the header is sent in production with the configured max-age and includeSubDomains", async () => {
    const app = await startApp({ ...PRODUCTION, HSTS_MAX_AGE_SECONDS: "1234" });
    const defaults = await startApp(PRODUCTION);
    try {
      const secure = { "x-forwarded-proto": "https" };
      const res = await plain(app, "/nowhere", { headers: secure });
      assert.equal(res.headers.get("strict-transport-security"), "max-age=1234; includeSubDomains");

      const standard = await plain(defaults, "/nowhere", { headers: secure });
      assert.equal(standard.headers.get("strict-transport-security"), "max-age=15552000; includeSubDomains", "default: 180 days");
    } finally {
      await Promise.all([app.stop(), defaults.stop()]);
    }
  });

  test("HSTS is absent outside production (a development server on http://localhost must not teach the browser HTTPS-only)", async () => {
    const app = await startApp({ HSTS_MAX_AGE_SECONDS: "1234" });
    try {
      const res = await plain(app, "/nowhere");
      assert.equal(res.status, 404, "no HTTPS enforcement in development");
      assert.equal(res.headers.get("strict-transport-security"), null);

      const login = await post(app, "/api/auth/login", {});
      assert.equal(login.status, 400);
    } finally {
      await app.stop();
    }
  });
});

describe("the probes are not rate limited and do not use the budget of the API", () => {
  test("dozens of probes do not produce a single 429, and the API budget of the same address is untouched", async () => {
    const app = await startApp({ RATE_LIMIT_IP_PER_MINUTE: "3" });
    try {
      const statuses = new Set();
      for (const res of await Promise.all(Array.from({ length: 60 }, () => plain(app, "/health/live")))) statuses.add(res.status);
      for (let i = 0; i < 4; i++) statuses.add((await plain(app, "/health/ready")).status); // 503: the database is down
      assert.deepEqual([...statuses].sort(), [200, 503], "only the probe answers, never 429");

      // the global per-IP limit (3 per minute here) still has its whole budget for the API
      const api = [];
      for (let i = 0; i < 4; i++) api.push((await plain(app, "/api/nope")).status);
      assert.deepEqual(api, [404, 404, 404, 429]);
    } finally {
      await app.stop();
    }
  });
});
