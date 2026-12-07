const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

// The project's .env is loaded by @prisma/client whenever it is required; what these tests assume is therefore defined first.
const HERMETIC = { env: { LOG_LEVEL: "silent", COMPANY_TIMEZONE: "UTC" } };
const { startApp } = require("../operations/appProcess");

// Every source of error of the running server, end to end: the REAL server in a child process on the real PostgreSQL schema of
// this file. For each one: the status, the standard body { error: { code, message, details?, requestId } } with the request id
// of the x-request-id header, and the class of the error in the request log line (that is what the logs and the metrics use).
const PASSWORD = "Passw0rd-1";
const UUID = "3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b";
const BASE_ENV = {
  LOG_LEVEL: "info",
  JWT_ISSUER: "hrms",
  JWT_AUDIENCE: "hrms-api",
  RATE_LIMIT_IP_PER_MINUTE: "100000",
  RATE_LIMIT_USER_PER_MINUTE: "100000",
  LOGIN_IP_LIMIT: "100000",
};

let app;
let admin;
let employee;

async function api(route, { method = "GET", token, body, headers = {}, target = app } = {}) {
  const res = await fetch(`${target.url}${route}`, {
    method,
    redirect: "manual",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, body: json, id: res.headers.get("x-request-id") };
}

const requestLog = (res, target = app) => target.waitForLog((l) => l.req?.id === res.id && /^request (completed|errored)$/.test(l.msg));

// The checks every error answer must pass.
async function assertErrorAnswer(res, { status, code, target = app }) {
  assert.equal(res.status, status, res.text);
  assert.match(res.headers.get("content-type"), /application\/json/);
  assert.deepEqual(Object.keys(res.body), ["error"], "the body is { error }");
  assert.equal(res.body.error.code, code);
  assert.equal(typeof res.body.error.message, "string");
  assert.match(res.id, /^[A-Za-z0-9._-]{8,128}$/, "the response carries a request id");
  assert.equal(res.body.error.requestId, res.id, "the id in the body is the one of the x-request-id header");
  for (const key of Object.keys(res.body.error)) assert.ok(["code", "message", "details", "requestId"].includes(key), `unexpected key ${key}`);
  assert.ok(!/\sat\s.*\.js|prisma|postgres|select |stack/i.test(res.text), "no stack frame, SQL or library name");

  const line = await requestLog(res, target);
  assert.equal(line.errorClass, code, "the request log line names the class of the error");
  assert.equal(line.res.statusCode, status);
  assert.equal(line.level, status >= 500 ? 50 : 40, "5xx is logged at error, 4xx at warn");
  return line;
}

describe("every error source of the running server", () => {
  before(async () => {
    await h.start(HERMETIC);
    admin = await h.createUser("ADMIN", null, { password: PASSWORD });
    employee = await h.createUser("EMPLOYEE", null, { password: PASSWORD });
    app = await startApp({ ...BASE_ENV, DATABASE_URL: h.ctx.databaseUrl, JWT_SECRET: h.JWT_SECRET });
  });
  after(async () => {
    await app?.stop();
    await h.stop();
  });

  describe("routing and body parsing", () => {
    test("an unknown route -> 404 NOT_FOUND (API and non-API paths)", async () => {
      for (const route of ["/api/nope", "/api/nope/deeper/path", "/nope", "/"]) {
        await assertErrorAnswer(await api(route), { status: 404, code: "NOT_FOUND" });
      }
    });

    test("a malformed JSON body -> 400 INVALID_JSON, the parser's quote of the body is not echoed", async () => {
      const res = await api("/api/auth/login", { method: "POST", body: '{"email": "secret-victim@example.com", ' });
      await assertErrorAnswer(res, { status: 400, code: "INVALID_JSON" });
      assert.ok(!res.text.includes("secret-victim"));
    });

    test("a body over 10 kb -> 413 PAYLOAD_TOO_LARGE", async () => {
      await assertErrorAnswer(await api("/api/auth/login", { method: "POST", body: { email: "a@b.co", password: "x".repeat(12_000) } }), { status: 413, code: "PAYLOAD_TOO_LARGE" });
    });

    test("a zod validation failure -> 400 VALIDATION_ERROR with details [{ field, message }]", async () => {
      const res = await api("/api/auth/login", { method: "POST", body: { email: "not-an-email" } });
      await assertErrorAnswer(res, { status: 400, code: "VALIDATION_ERROR" });
      assert.ok(Array.isArray(res.body.error.details) && res.body.error.details.length >= 1);
      for (const detail of res.body.error.details) assert.deepEqual(Object.keys(detail).sort(), ["field", "message"]);
    });

    test("an unknown field (mass assignment) and a malformed id are validation errors too", async () => {
      await assertErrorAnswer(await api("/api/users", { method: "POST", token: admin.token, body: { name: "Eve", isAdmin: true } }), { status: 400, code: "VALIDATION_ERROR" });
      await assertErrorAnswer(await api("/api/users/not-a-uuid", { token: admin.token }), { status: 400, code: "VALIDATION_ERROR" });
    });

    test("a path parameter with a broken escape is the client's mistake: 4xx in the standard shape, never a 500", async () => {
      const res = await api("/api/users/%E0%A4%A", { token: admin.token });
      assert.ok(res.status >= 400 && res.status < 500, `status ${res.status}`);
      await assertErrorAnswer(res, { status: res.status, code: res.body.error.code });
    });
  });

  describe("authentication and authorization", () => {
    test("no token, a garbage token and a token of another scheme -> 401 UNAUTHENTICATED", async () => {
      await assertErrorAnswer(await api("/api/auth/me"), { status: 401, code: "UNAUTHENTICATED" });
      await assertErrorAnswer(await api("/api/auth/me", { token: "garbage" }), { status: 401, code: "UNAUTHENTICATED" });
      await assertErrorAnswer(await api("/api/auth/me", { headers: { authorization: "Basic dTpw" } }), { status: 401, code: "UNAUTHENTICATED" });
    });

    test("wrong credentials -> 401 INVALID_CREDENTIALS", async () => {
      await assertErrorAnswer(await api("/api/auth/login", { method: "POST", body: { email: employee.email, password: "Wrong-pass-9" } }), { status: 401, code: "INVALID_CREDENTIALS" });
    });

    test("the wrong role -> 403 FORBIDDEN", async () => {
      await assertErrorAnswer(await api("/api/users", { token: employee.token }), { status: 403, code: "FORBIDDEN" });
      await assertErrorAnswer(await api("/api/attendance", { token: employee.token }), { status: 403, code: "FORBIDDEN" });
    });
  });

  describe("errors of the data layer", () => {
    test("a record that does not exist -> 404 NOT_FOUND", async () => {
      await assertErrorAnswer(await api(`/api/users/${UUID}`, { token: admin.token }), { status: 404, code: "NOT_FOUND" });
      await assertErrorAnswer(await api(`/api/org-units/${UUID}`, { token: admin.token }), { status: 404, code: "NOT_FOUND" });
    });

    test("a duplicate (unique constraint) -> 409 CONFLICT without the value", async () => {
      const email = "conflict-case@hr.test";
      const body = { name: "Conflict Case", email, password: "Passw0rd-1", role: "EMPLOYEE" };
      assert.equal((await api("/api/users", { method: "POST", token: admin.token, body })).status, 201);
      const res = await api("/api/users", { method: "POST", token: admin.token, body });
      await assertErrorAnswer(res, { status: 409, code: "CONFLICT" });
      assert.ok(!res.text.includes(email), "the duplicated value is not in the answer");
    });

    test("a business rule -> its own 4xx code (409 ALREADY_CHECKED_IN, 400 INVALID_ATTENDANCE_INTERVAL ...)", async () => {
      assert.equal((await api("/api/attendance/check-in", { method: "POST", token: employee.token })).status, 201);
      const res = await api("/api/attendance/check-in", { method: "POST", token: employee.token });
      await assertErrorAnswer(res, { status: 409, code: "ALREADY_CHECKED_IN" });
      assert.ok(res.body.error.details?.checkInAt, "the details of an AppError reach the client");
    });
  });

  describe("request ids", () => {
    test("a well-formed incoming x-request-id is echoed in the header, in the error body and in the log", async () => {
      const res = await api("/api/nope", { headers: { "x-request-id": "gateway-req-4242" } });
      assert.equal(res.id, "gateway-req-4242");
      assert.equal(res.body.error.requestId, "gateway-req-4242");
      assert.equal((await requestLog(res)).req.id, "gateway-req-4242");
    });

    test("a malformed one (too short, spaces, too long, odd characters) is replaced by a generated id", async () => {
      for (const forged of ["short", "has a space 123456", "a".repeat(200), "semi;colon-123456", "ünï-123456789"]) {
        const res = await api("/api/nope", { headers: { "x-request-id": forged } });
        assert.notEqual(res.id, forged);
        await assertErrorAnswer(res, { status: 404, code: "NOT_FOUND" });
      }
    });

    test("every error answer of this file had a different id (ids are per request)", async () => {
      const ids = new Set();
      for (let i = 0; i < 5; i += 1) ids.add((await api("/api/nope")).id);
      assert.equal(ids.size, 5);
    });
  });

  describe("rate limits are errors like any other", () => {
    test("the login and general limiters answer 429 through the handler: standard body, Retry-After, errorClass", async () => {
      const limited = await startApp({ ...BASE_ENV, DATABASE_URL: h.ctx.databaseUrl, JWT_SECRET: h.JWT_SECRET, LOGIN_IP_LIMIT: "1", RATE_LIMIT_IP_PER_MINUTE: "3" });
      try {
        const first = await api("/api/auth/login", { method: "POST", body: {}, target: limited });
        assert.equal(first.status, 400, "the first attempt is only invalid");
        const second = await api("/api/auth/login", { method: "POST", body: {}, target: limited });
        await assertErrorAnswer(second, { status: 429, code: "TOO_MANY_REQUESTS", target: limited });
        assert.equal(second.body.error.message, "Too many attempts, try again later");
        assert.ok(Number(second.headers.get("retry-after")) >= 1);

        // the general per-IP guard (3 per minute here) counts everything except the login route
        const statuses = [];
        let last;
        for (let i = 0; i < 5; i += 1) {
          last = await api("/api/nope", { target: limited });
          statuses.push(last.status);
        }
        assert.ok(statuses.includes(429), `statuses ${statuses}`);
        const refused = await api("/api/nope", { target: limited });
        await assertErrorAnswer(refused, { status: 429, code: "TOO_MANY_REQUESTS", target: limited });
        assert.equal(refused.body.error.message, "Too many requests, try again later");
        assert.ok(Number(refused.headers.get("retry-after")) >= 1);
      } finally {
        await limited.stop();
      }
    });
  });

  // LAST: it breaks the database for this file's server.
  describe("a failure nobody classified", () => {
    test("a database error that is not mapped -> a generic 500, logged ONCE by the handler with its class and no message, the response has no SQL or table name", async () => {
      await h.ctx.prisma.$executeRawUnsafe('DROP TABLE "User" CASCADE');
      const res = await api("/api/auth/login", { method: "POST", body: { email: "pii-victim@example.com", password: PASSWORD } });
      assert.deepEqual(res.body.error, { code: "INTERNAL_ERROR", message: "Something went wrong", requestId: res.id });
      assert.ok(!/pii-victim|User|relation|does not exist|table/i.test(res.text));
      const line = await assertErrorAnswer(res, { status: 500, code: "INTERNAL_ERROR" });
      assert.equal(line.level, 50);

      const handlerLines = app.logs.filter((l) => l.req?.id === res.id && l.msg === "unhandled error");
      assert.equal(handlerLines.length, 1, "the handler logs an unexpected error exactly once");
      assert.equal(handlerLines[0].errorClass, "INTERNAL_ERROR");
      assert.equal(typeof handlerLines[0].err.type, "string");
      assert.ok(Array.isArray(handlerLines[0].err.frames));
      assert.ok(!JSON.stringify(app.logs.filter((l) => l.req?.id === res.id)).includes("pii-victim"), "the e-mail of the failed query is not in any line of this request");
    });
  });
});
