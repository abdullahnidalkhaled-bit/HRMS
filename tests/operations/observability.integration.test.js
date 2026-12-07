const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");

// The project's .env is loaded by @prisma/client whenever it is required; what these tests assume is therefore defined first.
const HERMETIC = { env: { LOG_LEVEL: "silent", COMPANY_TIMEZONE: "UTC" } };
const { runServerEntry } = require("../support/process");
const { startApp } = require("./appProcess");

// OPS-4 end to end: the REAL server in a child process (so its stdout, where pino writes, can be captured) working on
// the real PostgreSQL schema of this test file.
const METRICS_TOKEN = "m".repeat(32);
const PASSWORD = "Passw0rd-1";
const UUID = "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b";

let app;
let admin;
let employee;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(route, { method = "GET", token, body, headers = {} } = {}) {
  const res = await fetch(`${app.url}${route}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

// The log line the app wrote for one request: found by the request id that is in the response header.
async function requestLog(res) {
  const id = res.headers.get("x-request-id");
  return app.waitForLog((l) => l.req?.id === id && l.msg === "request completed");
}

async function metrics() {
  const res = await api("/metrics", { token: METRICS_TOKEN });
  assert.equal(res.status, 200);
  return res.text;
}
const counter = (text, labels) => {
  const line = text.split("\n").find((l) => l.startsWith("http_requests_total{") && labels.every((part) => l.includes(part)));
  return line ? Number(line.split(" ").pop()) : 0;
};

describe("observability of the running server", () => {
  before(async () => {
    await h.start(HERMETIC);
    admin = await h.createUser("ADMIN", null, { password: PASSWORD });
    employee = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
    app = await startApp({
      LOG_LEVEL: "info",
      DATABASE_URL: h.ctx.databaseUrl,
      JWT_SECRET: h.JWT_SECRET,
      JWT_ISSUER: "hrms",
      JWT_AUDIENCE: "hrms-api",
      METRICS_TOKEN,
      RATE_LIMIT_IP_PER_MINUTE: "100000",
      RATE_LIMIT_USER_PER_MINUTE: "100000",
      LOGIN_IP_LIMIT: "100000",
    });
  });
  after(async () => {
    await app?.stop();
    await h.stop();
  });

  describe("one structured log line per request", () => {
    test("a successful request: JSON with the request id, method, path, route pattern, status, duration and the actor", async () => {
      const res = await api("/api/auth/me", { token: employee.token });
      assert.equal(res.status, 200);
      const log = await requestLog(res);

      assert.equal(log.level, 30, "info");
      assert.equal(log.service, "hrms");
      assert.equal(log.req.method, "GET");
      assert.equal(log.req.path, "/api/auth/me");
      assert.equal(log.res.statusCode, 200);
      assert.equal(log.route, "/api/auth/me");
      assert.equal(typeof log.responseTime, "number");
      assert.ok(log.responseTime >= 0 && log.responseTime < 5000);
      assert.equal(log.actorId, employee.id, "who did it");
    });

    test("exactly ONE line per request, and no key appears twice in it", async () => {
      const res = await api("/api/auth/me", { token: employee.token });
      const id = res.headers.get("x-request-id");
      await requestLog(res);
      await wait(100);
      assert.equal(app.logs.filter((l) => l.req?.id === id).length, 1);

      const raw = app.stdout.split("\n").find((line) => line.includes(`"id":"${id}"`));
      for (const key of ["route", "actorId", "level", "msg", "responseTime"]) {
        assert.equal(raw.split(`"${key}":`).length - 1, 1, `"${key}" is written once in ${raw}`);
      }
    });

    test("the path is the full path even for a request refused inside a router", async () => {
      const res = await api(`/api/users/${admin.id}?x=1`, { token: employee.token }); // 403: not their own record
      assert.equal(res.status, 403);
      const log = await requestLog(res);
      assert.equal(log.req.path, `/api/users/${admin.id}`);
      assert.equal(log.route, "/api/users/:id");
    });

    test("the level follows the outcome: 4xx is a warning, 5xx an error (the 5xx case is at the end of this file)", async () => {
      const unauthorized = await api("/api/auth/me");
      assert.equal(unauthorized.status, 401);
      assert.equal((await requestLog(unauthorized)).level, 40);

      const missing = await api("/api/nothing/here");
      assert.equal(missing.status, 404);
      assert.equal((await requestLog(missing)).level, 40);
    });

    test("the log carries the error CLASS of a failed request (a code, not the message)", async () => {
      const res = await api("/api/auth/me");
      const log = await requestLog(res);
      assert.equal(log.errorClass, "UNAUTHENTICATED");
    });

    test("the health probes are not logged (they would drown the log), everything else is", async () => {
      await api("/health/live");
      await api("/health/ready");
      const marker = await api("/api/auth/me", { token: employee.token });
      await requestLog(marker);
      assert.equal(app.logs.filter((l) => l.req?.path === "/health/live" || l.req?.path === "/health/ready").length, 0);
    });

    test("the query string, the headers and the body are not in the line (only the path)", async () => {
      const res = await api(`/api/users?search=${"SECRETQUERY"}`, { token: admin.token, headers: { "x-custom-secret": "SECRETHEADER" } });
      const log = await requestLog(res);
      assert.equal(log.req.path, "/api/users");
      assert.equal(log.req.headers, undefined);
      assert.ok(!JSON.stringify(log).includes("SECRETQUERY"));
      assert.ok(!JSON.stringify(log).includes("SECRETHEADER"));
    });
  });

  describe("request id", () => {
    test("a well-formed X-Request-Id from the caller is kept: same value in the response header and in the log", async () => {
      const id = "gateway-1234.abcd_EF";
      const res = await api("/api/auth/me", { token: employee.token, headers: { "x-request-id": id } });
      assert.equal(res.headers.get("x-request-id"), id);
      assert.equal((await requestLog(res)).req.id, id);
    });

    test("without one a random UUID is generated, different for every request", async () => {
      const ids = new Set();
      for (let i = 0; i < 5; i++) {
        const res = await api("/api/auth/me", { token: employee.token });
        const id = res.headers.get("x-request-id");
        assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        ids.add(id);
      }
      assert.equal(ids.size, 5);
    });

    test("a malformed id (too short, too long, spaces, quotes, braces, other characters) is replaced and never reaches the log", async () => {
      const malformed = ["short", "x".repeat(129), "has space in it", 'quote"inside-id', "{brace-id-1234}", "semi;colon-1234", "<script>-12345", "slash/in/the-id-1"];
      for (const id of malformed) {
        const res = await api("/api/auth/me", { token: employee.token, headers: { "x-request-id": id } });
        const used = res.headers.get("x-request-id");
        assert.notEqual(used, id, `replaced: ${id.slice(0, 20)}`);
        assert.match(used, /^[0-9a-f-]{36}$/);
      }
      await wait(150);
      for (const id of malformed) assert.ok(!app.stdout.includes(`"${id}"`), `${id.slice(0, 20)} was logged`);
    });

    test("the request id is also in the audit trail row of a change made by that request", async () => {
      const id = "audit-correlation-0001";
      const res = await api("/api/users", {
        method: "POST",
        token: admin.token,
        headers: { "x-request-id": id },
        body: { name: "Correlated", email: "correlated@example.com", password: "Passw0rd-123", role: "EMPLOYEE" },
      });
      assert.equal(res.status, 201, res.text);
      const rows = await h.ctx.prisma.auditLog.findMany({ where: { requestId: id } });
      assert.ok(rows.length >= 1, "an audit row carries the request id of the request that caused it");
    });
  });

  describe("secrets never reach the log", () => {
    test("neither the password, the token, the Authorization header nor the request body appear anywhere in the output", async () => {
      const login = await api("/api/auth/login", { method: "POST", body: { email: employee.email, password: PASSWORD } });
      assert.equal(login.status, 200);
      const token = JSON.parse(login.text).token;
      await api("/api/auth/me", { token });
      await api("/api/auth/login", { method: "POST", body: { email: employee.email, password: "Wrong-Password-LEAKCHECK" } });
      await api("/api/auth/forgot-password", { method: "POST", body: { email: "somebody-LEAKCHECK@example.com" } });
      await api("/api/auth/reset-password", { method: "POST", body: { token: "reset-token-LEAKCHECK-0123456789", password: "Brand-new-LEAKCHECK-1" } });
      await requestLog({ headers: { get: () => app.logs.at(-1)?.req?.id } }).catch(() => {});
      await wait(300);

      for (const secret of [PASSWORD, token, "Wrong-Password-LEAKCHECK", "somebody-LEAKCHECK", "reset-token-LEAKCHECK", "Brand-new-LEAKCHECK", "Bearer "]) {
        assert.ok(!app.stdout.includes(secret), `"${secret.slice(0, 18)}" is in the log`);
        assert.ok(!app.stderr.includes(secret), `"${secret.slice(0, 18)}" is on stderr`);
      }
    });

    test("a malformed JSON body is answered 400 and its text is not logged", async () => {
      const res = await api("/api/auth/login", { method: "POST", body: '{"email":"MALFORMEDBODY@example.com", "password": ' });
      assert.equal(res.status, 400);
      assert.equal(JSON.parse(res.text).error.code, "INVALID_JSON");
      await wait(200);
      assert.ok(!app.stdout.includes("MALFORMEDBODY"));
    });
  });

  describe("/metrics", () => {
    test("without the bearer token: 401 with WWW-Authenticate; a wrong token, another scheme and a query-string token are refused too", async () => {
      const none = await api("/metrics");
      assert.equal(none.status, 401);
      assert.equal(none.headers.get("www-authenticate"), "Bearer");
      assert.ok(!none.text.includes("http_requests_total"), "no metric leaks into the refusal");

      for (const [label, route, headers] of [
        ["wrong token", "/metrics", { authorization: `Bearer ${"x".repeat(32)}` }],
        ["almost right", "/metrics", { authorization: `Bearer ${METRICS_TOKEN}x` }],
        ["prefix of the right one", "/metrics", { authorization: `Bearer ${METRICS_TOKEN.slice(0, 31)}` }],
        ["Basic scheme", "/metrics", { authorization: `Basic ${Buffer.from(`u:${METRICS_TOKEN}`).toString("base64")}` }],
        ["token in the query string", `/metrics?token=${METRICS_TOKEN}`, {}],
        ["a user's JWT", "/metrics", { authorization: `Bearer ${admin.token}` }],
      ]) {
        const res = await api(route, { headers });
        assert.equal(res.status, 401, label);
      }
    });

    test("with the token: 200 in the Prometheus text format with the HTTP, process, event loop and application metrics", async () => {
      await api("/api/auth/me", { token: employee.token });
      const res = await api("/metrics", { token: METRICS_TOKEN });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /^text\/plain; version=0\.0\.4/);
      for (const name of [
        "http_requests_total",
        "http_request_duration_seconds_bucket",
        "http_errors_total",
        "process_cpu_user_seconds_total",
        "process_resident_memory_bytes",
        "nodejs_eventloop_lag_seconds",
        "nodejs_heap_size_used_bytes",
        "hr_password_hash_active",
        "hr_password_hash_queued",
        "hr_password_hash_rejected",
      ]) {
        assert.ok(res.text.includes(name), `${name} missing`);
      }
      assert.match(res.text, /^hr_database_up 1$/m, "the database answers");
      assert.match(res.text, /^hr_shutting_down 0$/m);
    });

    test("requests are counted by method, route PATTERN and status, and the counters move", async () => {
      const labels = ['method="GET"', 'route="/api/auth/me"', 'status="200"'];
      const before = counter(await metrics(), labels);
      for (let i = 0; i < 3; i++) await api("/api/auth/me", { token: employee.token });
      const after = counter(await metrics(), labels);
      assert.equal(after - before, 3);

      const errorsBefore = (await metrics()).match(/http_errors_total\{route="\/api\/auth\/me",status_class="4xx"\} (\d+)/)?.[1] ?? "0";
      await api("/api/auth/me");
      const errorsAfter = (await metrics()).match(/http_errors_total\{route="\/api\/auth\/me",status_class="4xx"\} (\d+)/)?.[1];
      assert.equal(Number(errorsAfter) - Number(errorsBefore), 1);
    });

    test("labels are route PATTERNS: no user id, token or random path ever becomes a label (bounded cardinality)", async () => {
      const randomPath = `/api/random-${crypto.randomUUID()}/${crypto.randomBytes(8).toString("hex")}`;
      await api(`/api/users/${UUID}`, { token: employee.token }); // 403 inside a router
      await api(`/api/users/${admin.id}`, { token: admin.token }); // 200
      await api(`/api/org-units/${UUID}`, { token: admin.token }); // 404 inside a router
      await api(randomPath, { token: admin.token });
      await api(`/api/users/${UUID}`, { headers: { authorization: "Bearer secret.token.value" } });

      const text = await metrics();
      for (const forbidden of [UUID, admin.id, employee.id, "secret.token.value", randomPath, "random-"]) {
        assert.ok(!text.includes(forbidden), `${forbidden} became part of the metrics`);
      }
      assert.ok(/route="\/api\/users\/:id"/.test(text), "the pattern of the matched route, including its mount path");
      assert.ok(/route="\/api\/org-units\/:id"/.test(text));
      assert.ok(/route="\/api\/users\/\*"/.test(text), "a request refused before its route matched (401) is labeled with its router");
      assert.ok(/route="unmatched"/.test(text), "everything that matches no route shares ONE label");

      const labels = new Set([...text.matchAll(/route="([^"]*)"/g)].map((m) => m[1]));
      for (const label of labels) assert.ok(/^(\/[a-z-]*(?:\/(?::[a-zA-Z]+|[a-z-]+|\*))*|unmatched|\/)$/.test(label), `unexpected label ${label}`);
    });
  });
});

describe("/metrics when it is not configured, and bad configuration", () => {
  test("without METRICS_TOKEN the endpoint does not exist: 404 in the API's error format, even if a token is sent", async () => {
    const plain = await startApp({ LOG_LEVEL: "silent" });
    try {
      for (const headers of [{}, { authorization: `Bearer ${"m".repeat(32)}` }]) {
        const res = await fetch(`${plain.url}/metrics`, { headers });
        assert.equal(res.status, 404);
        assert.equal((await res.json()).error.code, "NOT_FOUND");
      }
    } finally {
      await plain.stop();
    }
  });

  test("a METRICS_TOKEN shorter than 24 characters stops the startup", () => {
    const { status, stderr } = runServerEntry({ METRICS_TOKEN: "too-short" });
    assert.notEqual(status, 0);
    assert.match(stderr, /METRICS_TOKEN must be at least 24 characters/);
  });

  test("an unknown LOG_LEVEL stops the startup", () => {
    const { status, stderr } = runServerEntry({ LOG_LEVEL: "verbose" });
    assert.notEqual(status, 0);
    assert.match(stderr, /LOG_LEVEL must be one of/);
  });

  test("the metrics keep working when the database is down: hr_database_up is 0 and the scrape is still a 200", async () => {
    const down = await startApp({ METRICS_TOKEN, LOG_LEVEL: "silent" }); // DATABASE_URL points at nothing
    try {
      const res = await fetch(`${down.url}/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
      assert.equal(res.status, 200);
      assert.match(await res.text(), /^hr_database_up 0$/m);
    } finally {
      await down.stop();
    }
  });
});

// LAST on purpose: it breaks the database schema of this file.
describe("an unexpected server error (5xx)", () => {
  let broken;
  before(async () => {
    await h.start(HERMETIC);
    const user = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
    broken = await startApp({
      LOG_LEVEL: "info",
      DATABASE_URL: h.ctx.databaseUrl,
      JWT_SECRET: h.JWT_SECRET,
      JWT_ISSUER: "hrms",
      JWT_AUDIENCE: "hrms-api",
      LOGIN_IP_LIMIT: "100000",
    });
    await h.ctx.prisma.$executeRawUnsafe('DROP TABLE "User" CASCADE'); // the next query that touches users fails inside Prisma
    void user;
  });
  after(async () => {
    await broken?.stop();
    await h.stop();
  });

  test("the response is the fixed generic 500 (no stack, table, schema, e-mail or Prisma text) and the log has the class, not the message", async () => {
    const res = await fetch(`${broken.url}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "pii-victim@example.com", password: PASSWORD }),
    });
    const text = await res.text();
    assert.equal(res.status, 500);
    assert.deepEqual(JSON.parse(text), { error: { code: "INTERNAL_ERROR", message: "Something went wrong", requestId: res.headers.get("x-request-id") } });
    for (const leak of ["pii-victim", "Prisma", "prisma", '"User"', "table", "stack", " at ", h.ctx.schema]) {
      assert.ok(!text.includes(leak), `the response contains "${leak}"`);
    }

    const id = res.headers.get("x-request-id");
    // for a 5xx pino-http writes "request errored" instead of "request completed"
    const requestLine = await broken.waitForLog((l) => l.req?.id === id && /^request (completed|errored)$/.test(l.msg));
    assert.equal(requestLine.level, 50, "a 5xx request is logged at error level");
    assert.equal(requestLine.res.statusCode, 500);
    assert.equal(requestLine.errorClass, "INTERNAL_ERROR");

    const errorLine = await broken.waitForLog((l) => l.msg === "unhandled error");
    assert.equal(errorLine.level, 50);
    assert.equal(errorLine.err.type, "PrismaClientKnownRequestError");
    assert.equal(errorLine.err.code, "P2021", "the Prisma error code identifies the problem");
    assert.ok(Array.isArray(errorLine.err.frames) && errorLine.err.frames.length > 0, "stack frames are there to find the bug");
    assert.equal(errorLine.err.message, undefined);

    await wait(200);
    assert.ok(!broken.stdout.includes("pii-victim"), "the e-mail address that was in the failing query is nowhere in the log");
    assert.ok(!broken.stderr.includes("pii-victim"));
  });
});
