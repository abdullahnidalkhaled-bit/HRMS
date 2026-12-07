const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Prisma } = require("@prisma/client");

// src/config/env.js reads ".env" from the working directory: work from an empty one, and give it what it requires.
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-pipeline-")));
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: "p".repeat(48),
  DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none",
});
const ROOT = path.resolve(__dirname, "..", "..");
const express = require(path.join(ROOT, "node_modules", "express"));
const { createLogger } = require(path.join(ROOT, "src/config/logger"));
const AppError = require(path.join(ROOT, "src/utils/AppError"));
const asyncHandler = require(path.join(ROOT, "src/utils/asyncHandler"));
const validate = require(path.join(ROOT, "src/middlewares/validate"));
const { errorHandler, notFound } = require(path.join(ROOT, "src/middlewares/errorHandler"));

// The error pipeline as the application wires it (asyncHandler -> error handler), with a REAL pino logger writing to a
// buffer (createLogger({ destination })), so what the client receives and what is logged can both be inspected.
const LEAK = "LEAK-d41f7e02";
const VERSION = "6.19.3";

let server;
let base;
let lines;
let counter = 0;

const prismaKnown = (code) => new Prisma.PrismaClientKnownRequestError(`Invalid invocation ${LEAK}@example.com`, { code, clientVersion: VERSION });

function buildApp() {
  const app = express();
  app.use((req, res, next) => {
    counter += 1;
    req.id = `pipeline-request-${String(counter).padStart(6, "0")}`;
    res.setHeader("x-request-id", req.id);
    // what pino-http gives the real app: a logger of this request
    req.log = createLogger({ level: "info", destination: { write: (text) => lines.push({ ...JSON.parse(text), requestId: req.id }) } });
    next();
  });
  app.use(express.json({ limit: "10kb" }));

  // ---- failures of every origin; every message carries the LEAK marker ----
  const fail = (name, make) => app.get(`/fail/${name}`, asyncHandler(async () => { throw make(); }));
  fail("plain", () => new Error(`select * from "User" where email = '${LEAK}@example.com'`));
  fail("type-error", () => new TypeError(`Cannot read properties of undefined (reading '${LEAK}')`));
  fail("string", () => `a string with ${LEAK}`);
  fail("number", () => 42);
  fail("object", () => ({ message: LEAK, password: LEAK }));
  fail("app-4xx", () => new AppError(409, "ALREADY_CHECKED_IN", "You are already checked in", { checkInAt: "2026-01-01T00:00:00.000Z" }));
  fail("app-5xx", () => new AppError(503, "SERVICE_UNAVAILABLE", "Service temporarily unavailable"));
  fail("p2002", () => prismaKnown("P2002"));
  fail("p2003", () => prismaKnown("P2003"));
  fail("p2025", () => prismaKnown("P2025"));
  fail("p2034", () => prismaKnown("P2034"));
  fail("p2024", () => prismaKnown("P2024"));
  fail("p2010", () => prismaKnown("P2010"));
  fail("init", () => new Prisma.PrismaClientInitializationError(`Can't reach database server at db.internal:5432 ${LEAK}`, VERSION, "P1001"));
  fail("validation", () => new Prisma.PrismaClientValidationError(`Invalid \`prisma.user.findMany()\` invocation ${LEAK}`, { clientVersion: VERSION }));
  fail("restrict", () => new Error(`update or delete violates RESTRICT setting of foreign key constraint ${LEAK}`));
  fail("library-4xx", () => Object.assign(new Error(`library said ${LEAK}`), { status: 415 }));
  fail("library-5xx", () => Object.assign(new Error(`library said ${LEAK}`), { status: 503 }));
  fail("secret-in-error-fields", () => Object.assign(new Error("x"), { config: { headers: { authorization: `Bearer ${LEAK}` } }, password: LEAK, token: LEAK }));

  // a request body validated like the real routes (zod -> AppError 400 VALIDATION_ERROR with details)
  const { z } = require(path.join(ROOT, "node_modules", "zod"));
  app.post("/validated", validate(z.object({ email: z.string().email() }).strict()), (req, res) => res.json({ ok: true }));
  app.post("/echo", (req, res) => res.json({ ok: true }));
  app.get("/param/:id", (req, res) => res.json({ id: req.params.id })); // Express decodes the parameter: a bad escape is its error

  // ---- an error AFTER the response started ----
  app.get("/late/throw", (req, res) => {
    res.write("partial");
    throw new Error(`late failure ${LEAK}`);
  });
  app.get("/late/next", (req, res, next) => {
    res.send("complete");
    next(new Error(`late failure ${LEAK}`));
  });
  app.get("/late/async", asyncHandler(async (req, res) => {
    res.status(200).send("complete");
    throw new AppError(409, "CONFLICT", "after the answer");
  }));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

before(async () => {
  lines = [];
  server = await new Promise((resolve) => {
    const s = buildApp().listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
});

async function call(route, init = {}) {
  const before = lines.length;
  const res = await fetch(`${base}${route}`, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const id = res.headers.get("x-request-id");
  return { status: res.status, headers: res.headers, text, body, id, log: lines.slice(before).filter((l) => l.requestId === id) };
}

describe("every kind of failure ends in the same answer", () => {
  const CASES = [
    // name, status, code
    ["plain", 500, "INTERNAL_ERROR"],
    ["type-error", 500, "INTERNAL_ERROR"],
    ["string", 500, "INTERNAL_ERROR"],
    ["number", 500, "INTERNAL_ERROR"],
    ["object", 500, "INTERNAL_ERROR"],
    ["app-4xx", 409, "ALREADY_CHECKED_IN"],
    ["app-5xx", 503, "SERVICE_UNAVAILABLE"],
    ["p2002", 409, "CONFLICT"],
    ["p2003", 409, "CONFLICT"],
    ["p2025", 404, "NOT_FOUND"],
    ["p2034", 409, "CONFLICT"],
    ["p2024", 503, "SERVICE_UNAVAILABLE"],
    ["p2010", 500, "INTERNAL_ERROR"],
    ["init", 503, "SERVICE_UNAVAILABLE"],
    ["validation", 500, "INTERNAL_ERROR"],
    ["restrict", 409, "CONFLICT"],
    ["library-4xx", 415, "BAD_REQUEST"],
    ["library-5xx", 500, "INTERNAL_ERROR"],
    ["secret-in-error-fields", 500, "INTERNAL_ERROR"],
  ];

  for (const [name, status, code] of CASES) {
    test(`/fail/${name} -> ${status} ${code}: the standard body with the request id; nothing of the error is in the response or the log`, async () => {
      const res = await call(`/fail/${name}`);
      assert.equal(res.status, status);
      assert.match(res.headers.get("content-type"), /application\/json/);
      assert.equal(res.body.error.code, code);
      assert.equal(typeof res.body.error.message, "string");
      assert.equal(res.body.error.requestId, res.id, "the request id of the body is the one of the x-request-id header");
      assert.deepEqual(Object.keys(res.body), ["error"]);
      assert.ok(!res.text.includes(LEAK), "the client never sees the message of the error");
      assert.ok(!/at .*\.js|prisma|select \*|stack/i.test(res.text), "no stack frame, SQL or library name in the response");
      assert.ok(!JSON.stringify(res.log).includes(LEAK), "the log never has the message or a secret of the error");
    });
  }

  test("a 5xx is logged exactly once, at error level, with its errorClass; a 4xx adds no line", async () => {
    for (const [name, status, code] of CASES) {
      const res = await call(`/fail/${name}`);
      if (status >= 500) {
        assert.equal(res.log.length, 1, `${name}: logged once`);
        assert.equal(res.log[0].level, 50, "error level");
        assert.equal(res.log[0].errorClass, code);
        assert.equal(typeof res.log[0].err.type, "string");
      } else {
        assert.equal(res.log.length, 0, `${name}: a ${status} adds no log line`);
      }
    }
  });

  test("the AppError details survive for the client; the details of nothing else do", async () => {
    assert.deepEqual((await call("/fail/app-4xx")).body.error.details, { checkInAt: "2026-01-01T00:00:00.000Z" });
    assert.deepEqual((await call("/fail/p2034")).body.error.details, { retryable: true });
    for (const name of ["plain", "p2002", "init", "validation", "library-4xx"]) assert.ok(!("details" in (await call(`/fail/${name}`)).body.error), name);
  });

  test("the error object's own secrets (headers, password, token) are redacted or absent from the log", async () => {
    const res = await call("/fail/secret-in-error-fields");
    assert.ok(!JSON.stringify(res.log).includes(LEAK));
  });
});

describe("the errors of the middleware in front of the routes", () => {
  test("malformed JSON -> 400 INVALID_JSON without quoting the body", async () => {
    const res = await call("/echo", { method: "POST", headers: { "content-type": "application/json" }, body: `{"email": "${LEAK}` });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "INVALID_JSON");
    assert.equal(res.body.error.requestId, res.id);
    assert.ok(!res.text.includes(LEAK));
    assert.equal(res.log.length, 0);
  });

  test("a body over 10 kb -> 413 PAYLOAD_TOO_LARGE", async () => {
    const res = await call("/echo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ filler: "x".repeat(12_000) }) });
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, "PAYLOAD_TOO_LARGE");
    assert.equal(res.body.error.requestId, res.id);
  });

  test("a request that fails validation -> 400 VALIDATION_ERROR with details [{ field, message }]", async () => {
    const res = await call("/validated", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "not-an-email", extra: LEAK }) });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "VALIDATION_ERROR");
    assert.ok(Array.isArray(res.body.error.details) && res.body.error.details.length > 0);
    for (const detail of res.body.error.details) assert.deepEqual(Object.keys(detail).sort(), ["field", "message"]);
    assert.equal(res.body.error.requestId, res.id);
  });

  test("a malformed URL and an unknown route are 4xx in the standard shape", async () => {
    const unknown = await call("/no/such/route");
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, "NOT_FOUND");
    assert.equal(unknown.body.error.requestId, unknown.id);
    assert.equal(unknown.log.length, 0);

    const malformedUrl = await call("/param/%E0%A4%A");
    assert.equal(malformedUrl.status, 400, "Express cannot decode the path: a 4xx of the client's making");
    assert.equal(malformedUrl.body.error.code, "BAD_REQUEST");
    assert.equal(malformedUrl.body.error.requestId, malformedUrl.id);
  });
});

describe("a handler that rejects with something that is not an error (asyncHandler)", () => {
  // Express reads a falsy value passed to next() as "no error" and the strings "route" / "router" as routing commands: without
  // the guard these would answer 404 "Route not found" for a server failure.
  const app = express();
  let local;
  let localBase;
  let localLines;

  before(async () => {
    localLines = [];
    const route = (name, make, wrap = true) => {
      const handler = wrap ? asyncHandler(async () => { throw make(); }) : asyncHandler(() => { throw make(); }); // async and plain function
      app.get(`/wrapped/${name}`, handler);
    };
    const values = { null: null, undefined: undefined, zero: 0, empty: "", false: false, nan: NaN, route: "route", router: "router", text: "text", number: 42 };
    for (const [name, value] of Object.entries(values)) {
      route(name, () => value, true);
      route(`sync-${name}`, () => value, false);
    }
    app.use((req, res) => res.status(404).json({ fellThrough: true })); // what the bug used to answer
    app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
      req.log = createLogger({ level: "info", destination: { write: (text) => localLines.push(JSON.parse(text)) } });
      errorHandler(err, req, res, next);
    });
    local = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    localBase = `http://127.0.0.1:${local.address().port}`;
  });
  after(() => {
    local.closeAllConnections();
    return new Promise((resolve) => local.close(resolve));
  });

  for (const name of ["null", "undefined", "zero", "empty", "false", "nan", "route", "router", "text", "number"]) {
    for (const prefix of ["", "sync-"]) {
      test(`${prefix ? "a plain function" : "an async function"} throwing ${name} -> a 500 from the error handler, never the 404 fall-through`, async () => {
        const before = localLines.length;
        const res = await fetch(`${localBase}/wrapped/${prefix}${name}`);
        const body = await res.json();
        assert.equal(res.status, 500);
        assert.equal(body.error.code, "INTERNAL_ERROR");
        assert.ok(!("fellThrough" in body));
        assert.equal(localLines.length - before, 1, "logged once by the handler");
      });
    }
  }
});

describe("an error after the response has started", () => {
  test("a write followed by a throw: no second error, no crash, one log line; the server keeps serving", async () => {
    const outcome = await call("/late/throw").catch((error) => ({ failed: error, log: lines.filter((l) => l.headersSent) }));
    // the connection is closed on purpose (the answer is incomplete): either the client sees the cut, or the partial body
    if (outcome.failed) assert.match(String(outcome.failed.message ?? outcome.failed), /terminated|fetch failed|aborted/i);
    else assert.ok(!outcome.text.includes(LEAK));

    await new Promise((resolve) => setTimeout(resolve, 50));
    const logged = lines.filter((l) => l.headersSent === true && l.errorClass === "INTERNAL_ERROR");
    assert.ok(logged.length >= 1, "the late error was logged");
    assert.ok(!JSON.stringify(lines).includes(LEAK));

    const alive = await call("/fail/app-4xx");
    assert.equal(alive.status, 409, "the process and the server are still fine");
  });

  test("a complete answer followed by next(err): the client got its answer, the error is logged once, and nothing is written again", async () => {
    const before = lines.length;
    const res = await fetch(`${base}/late/next`);
    assert.equal(await res.text(), "complete", "no JSON error appended to the answer");
    assert.equal(res.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const mine = lines.slice(before).filter((l) => l.requestId === res.headers.get("x-request-id"));
    assert.equal(mine.length, 1);
    assert.equal(mine[0].headersSent, true);
    assert.equal(mine[0].errorClass, "INTERNAL_ERROR");
    assert.ok(!JSON.stringify(mine).includes(LEAK));
  });

  test("an AppError thrown after the answer is classified by its code and logged once", async () => {
    const before = lines.length;
    const res = await fetch(`${base}/late/async`);
    assert.equal(await res.text(), "complete");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const mine = lines.slice(before).filter((l) => l.requestId === res.headers.get("x-request-id"));
    assert.equal(mine.length, 1);
    assert.equal(mine[0].errorClass, "CONFLICT");
  });
});
