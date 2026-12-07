const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Prisma } = require("@prisma/client");

// src/config/env.js reads ".env" from the working directory: work from an empty one, and give it what it requires.
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-errors-")));
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: "e".repeat(48),
  DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none",
});
const ROOT = path.resolve(__dirname, "..", "..");
const AppError = require(path.join(ROOT, "src/utils/AppError"));
const { errorHandler, notFound } = require(path.join(ROOT, "src/middlewares/errorHandler"));

// The error handler with a fake request/response: what it sends, which headers it sets, what it logs and whether it throws.
const LEAK = "LEAK-secret-123";

function run(err, { req = {}, res: resOptions = {} } = {}) {
  const logged = [];
  const calls = [];
  const nexted = [];
  const request = { id: "req-0001-abcdef", log: { error: (fields, message) => logged.push({ fields, message }) }, ...req };
  const response = {
    locals: {},
    headers: {},
    headersSent: false,
    getHeader: (name) => response.headers[name.toLowerCase()],
    set: (name, value) => {
      calls.push(["set", name]);
      response.headers[name] = value;
      return response;
    },
    status: (code) => {
      calls.push(["status", code]);
      response.statusCode = code;
      return response;
    },
    json: (body) => {
      calls.push(["json"]);
      response.serialized = JSON.stringify(body); // what Express does: it throws for a cycle or a BigInt
      response.body = body;
      return response;
    },
    ...resOptions,
  };
  let thrown;
  try {
    errorHandler(err, request, response, (e) => nexted.push(e));
  } catch (error) {
    thrown = error;
  }
  return { res: response, logged, calls, nexted, thrown, text: () => JSON.stringify({ body: response.body, logged }) };
}

describe("errorHandler: the one response", () => {
  test("an AppError keeps its status, code, message and details, and gets the request id", () => {
    const { res, logged } = run(new AppError(409, "ALREADY_CHECKED_IN", "You are already checked in", { checkInAt: "2026-01-01T00:00:00.000Z" }));
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.body, {
      error: { code: "ALREADY_CHECKED_IN", message: "You are already checked in", details: { checkInAt: "2026-01-01T00:00:00.000Z" }, requestId: "req-0001-abcdef" },
    });
    assert.equal(res.locals.errorClass, "ALREADY_CHECKED_IN");
    assert.equal(logged.length, 0, "a 4xx adds no log line of its own (the request log line is already a warn)");
  });

  test("`details` is only present when there are details (no undefined keys)", () => {
    const { res } = run(new AppError(404, "NOT_FOUND", "Route not found"));
    assert.deepEqual(Object.keys(res.body.error), ["code", "message", "requestId"]);
  });

  test("the request id comes from req.id, else from the x-request-id response header, else it is left out", () => {
    assert.equal(run(new AppError(400, "X", "x")).res.body.error.requestId, "req-0001-abcdef");

    const fromHeader = run(new AppError(400, "X", "x"), { req: { id: undefined }, res: { getHeader: () => "header-id-12345" } });
    assert.equal(fromHeader.res.body.error.requestId, "header-id-12345");

    const none = run(new AppError(400, "X", "x"), { req: { id: undefined }, res: { getHeader: () => undefined } });
    assert.ok(!("requestId" in none.res.body.error));
    const noGetHeader = run(new AppError(400, "X", "x"), { req: { id: undefined }, res: { getHeader: undefined } });
    assert.ok(!("requestId" in noGetHeader.res.body.error), "a response object without getHeader does not break it");
  });

  test("res.locals.errorClass is the code of the answer, on every path", () => {
    const cases = [
      [new AppError(403, "FORBIDDEN", "x"), "FORBIDDEN"],
      [Object.assign(new SyntaxError(LEAK), { type: "entity.parse.failed" }), "INVALID_JSON"],
      [Object.assign(new Error(LEAK), { type: "entity.too.large" }), "PAYLOAD_TOO_LARGE"],
      [Object.assign(new Error(LEAK), { status: 415 }), "BAD_REQUEST"],
      [new Prisma.PrismaClientKnownRequestError(LEAK, { code: "P2002", clientVersion: "6.19.3" }), "CONFLICT"],
      [new Prisma.PrismaClientKnownRequestError(LEAK, { code: "P2024", clientVersion: "6.19.3" }), "SERVICE_UNAVAILABLE"],
      [new Error(LEAK), "INTERNAL_ERROR"],
      ["text", "INTERNAL_ERROR"],
      [null, "INTERNAL_ERROR"],
    ];
    for (const [err, expected] of cases) assert.equal(run(err).res.locals.errorClass, expected, String(expected));
  });

  test("Retry-After is set from retryAfterSeconds, only for a positive integer", () => {
    const withRetry = (value) => {
      const err = new AppError(503, "SERVICE_BUSY", "Busy");
      err.retryAfterSeconds = value;
      return run(err).res.headers["Retry-After"];
    };
    assert.equal(withRetry(2), "2");
    assert.equal(run(new AppError(429, "TOO_MANY_REQUESTS", "x", undefined, { retryAfterSeconds: 30 })).res.headers["Retry-After"], "30", "also through the constructor option");
    for (const bad of [0, -1, 1.5, "2", NaN, null, undefined]) assert.equal(withRetry(bad), undefined, String(bad));
  });
});

describe("errorHandler: the mapped errors", () => {
  const prisma = (code) => new Prisma.PrismaClientKnownRequestError(`message with ${LEAK}`, { code, clientVersion: "6.19.3" });

  test("Prisma P2002 -> 409, P2003 -> 409, P2025 -> 404, P2034 -> 409 retryable, P2024 -> 503, initialization error -> 503", () => {
    for (const [err, status, code] of [
      [prisma("P2002"), 409, "CONFLICT"],
      [prisma("P2003"), 409, "CONFLICT"],
      [prisma("P2025"), 404, "NOT_FOUND"],
      [prisma("P2034"), 409, "CONFLICT"],
      [prisma("P2024"), 503, "SERVICE_UNAVAILABLE"],
      [new Prisma.PrismaClientInitializationError(`cannot reach ${LEAK}`, "6.19.3", "P1001"), 503, "SERVICE_UNAVAILABLE"],
    ]) {
      const { res, text } = run(err);
      assert.equal(res.statusCode, status, err.constructor.name);
      assert.equal(res.body.error.code, code);
      assert.ok(!text().includes(LEAK), "neither the response nor the log has the Prisma message");
    }
    assert.deepEqual(run(prisma("P2034")).res.body.error.details, { retryable: true });
  });

  test("a Prisma validation error is a server bug: a generic 500, logged, its message nowhere", () => {
    const err = new Prisma.PrismaClientValidationError(`Invalid \`prisma.user.findMany()\` invocation ${LEAK}`, { clientVersion: "6.19.3" });
    const { res, logged, text } = run(err);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body.error, { code: "INTERNAL_ERROR", message: "Something went wrong", requestId: "req-0001-abcdef" });
    assert.equal(logged.length, 1);
    assert.equal(logged[0].fields.err.type, "PrismaClientValidationError");
    assert.ok(!text().includes(LEAK));
  });

  test("RESTRICT message -> 409", () => {
    const { res } = run(new Error(`update or delete on table "OrgUnit" violates RESTRICT setting of foreign key constraint ${LEAK}`));
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error.message, "Operation violates a relation with other records");
    assert.ok(!JSON.stringify(res.body).includes(LEAK));
  });

  test("malformed JSON -> 400 INVALID_JSON, too large -> 413 PAYLOAD_TOO_LARGE, neither quotes anything", () => {
    const parse = run(Object.assign(new SyntaxError(`Unexpected token ${LEAK}`), { type: "entity.parse.failed", status: 400 }));
    assert.equal(parse.res.statusCode, 400);
    assert.deepEqual(parse.res.body.error, { code: "INVALID_JSON", message: "Malformed JSON body", requestId: "req-0001-abcdef" });
    const large = run(Object.assign(new Error(LEAK), { type: "entity.too.large", status: 413 }));
    assert.equal(large.res.statusCode, 413);
    assert.equal(large.res.body.error.code, "PAYLOAD_TOO_LARGE");
    assert.equal(parse.logged.length + large.logged.length, 0);
    assert.ok(!parse.text().includes(LEAK) && !large.text().includes(LEAK));
  });

  test("a library error with a 4xx status -> that status with BAD_REQUEST; a non-integer or out-of-range status -> 500", () => {
    for (const status of [400, 404, 415, 431]) {
      const { res, logged } = run(Object.assign(new Error(LEAK), { status }));
      assert.equal(res.statusCode, status);
      assert.deepEqual(res.body.error, { code: "BAD_REQUEST", message: "Bad request", requestId: "req-0001-abcdef" });
      assert.equal(logged.length, 0);
    }
    for (const status of ["404", 404.5, NaN, 99, 399, 500, 503, 600, -1]) {
      const { res } = run(Object.assign(new Error(LEAK), { status }));
      assert.equal(res.statusCode, 500, `status ${status}`);
      assert.equal(res.body.error.code, "INTERNAL_ERROR");
    }
  });

  test("an AppError with a nonsense status answers 500 (and is logged), it does not send that status", () => {
    const { res, logged } = run(new AppError(200, "OK", "this is a bug"));
    assert.equal(res.statusCode, 500);
    assert.equal(logged.length, 1);
  });
});

describe("errorHandler: unexpected errors never leak", () => {
  test("throw new Error('secret-123') -> a generic 500; the response and the log do not contain it", () => {
    const err = Object.assign(new Error(`select * from "User" where password = '${LEAK}'`), { stack: `Error: x\n    at secret (${LEAK}.js:1:1)` });
    const { res, logged, text } = run(err);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: { code: "INTERNAL_ERROR", message: "Something went wrong", requestId: "req-0001-abcdef" } });
    assert.ok(!res.serialized.includes(LEAK));
    assert.equal(logged.length, 1, "logged once");
    assert.equal(logged[0].fields.errorClass, "INTERNAL_ERROR");
    assert.equal(logged[0].message, "unhandled error");
    assert.ok(!text().includes(`password = '${LEAK}'`), "the message of the error is not logged");
  });

  test("throw 'text', null, undefined, 42, a symbol, an object: a 500, and the handler itself does not throw", () => {
    for (const value of ["text", `secret ${LEAK}`, null, undefined, 42, true, Symbol("s"), 10n, {}, [], () => {}]) {
      const { res, logged, thrown, text } = run(value);
      assert.equal(thrown, undefined, `handler threw for ${String(typeof value)}`);
      assert.equal(res.statusCode, 500);
      assert.equal(res.body.error.code, "INTERNAL_ERROR");
      assert.equal(logged.length, 1);
      assert.ok(!text().includes(LEAK));
    }
  });

  test("an error whose properties throw when read is a 500, and the handler does not throw", () => {
    const hostile = new Proxy({}, { get: () => { throw new Error("proxy"); }, has: () => { throw new Error("proxy"); } });
    const { res, thrown, logged } = run(hostile);
    assert.equal(thrown, undefined);
    assert.equal(res.statusCode, 500);
    assert.equal(logged.length, 1);
    assert.deepEqual(logged[0].fields.err, { type: "unknown" }, "it could not even be described: the log says so, and nothing else");
  });

  test("a mapped 5xx is logged once too (the cause is only known here), without its message", () => {
    const { logged, text } = run(new Prisma.PrismaClientKnownRequestError(`timed out ${LEAK}`, { code: "P2024", clientVersion: "6.19.3" }));
    assert.equal(logged.length, 1);
    assert.equal(logged[0].fields.errorClass, "SERVICE_UNAVAILABLE");
    assert.equal(logged[0].fields.err.code, "P2024");
    assert.ok(!text().includes(LEAK));
    assert.equal(run(new AppError(503, "SERVICE_BUSY", "Busy")).logged.length, 1, "a 5xx AppError is logged once");
  });

  test("a 4xx is never logged by the handler", () => {
    for (const err of [new AppError(400, "X", "x"), new AppError(404, "NOT_FOUND", "x"), new AppError(429, "TOO_MANY_REQUESTS", "x"), Object.assign(new Error("x"), { status: 404 })]) {
      assert.equal(run(err).logged.length, 0);
    }
  });
});

describe("errorHandler: after the response has started", () => {
  test("res.headersSent -> next(err) and NOTHING is written (no status, no header, no body)", () => {
    const err = new Error(`late ${LEAK}`);
    const { calls, nexted, thrown, logged, res } = run(err, { res: { headersSent: true } });
    assert.equal(thrown, undefined);
    assert.deepEqual(calls, [], "no status, header or body was touched");
    assert.deepEqual(nexted, [err], "handed to Express' default handler, which closes the connection");
    assert.equal(res.body, undefined);
  });

  test("it is logged once with its class, flagged headersSent, and without its message", () => {
    const { logged, res, text } = run(new Error(`late ${LEAK}`), { res: { headersSent: true } });
    assert.equal(logged.length, 1);
    assert.equal(logged[0].fields.headersSent, true);
    assert.equal(logged[0].fields.errorClass, "INTERNAL_ERROR");
    assert.equal(res.locals.errorClass, "INTERNAL_ERROR", "the request log line can still name the class");
    assert.ok(!text().includes(LEAK));
  });

  test("an AppError after headers were sent is classified by its own code", () => {
    const { logged, res } = run(new AppError(409, "CONFLICT", "x"), { res: { headersSent: true } });
    assert.equal(res.locals.errorClass, "CONFLICT");
    assert.equal(logged.length, 1);
  });

  test("a value that is not an error, thrown late, also goes to next without a crash", () => {
    for (const value of [null, "text", undefined]) {
      const { nexted, thrown } = run(value, { res: { headersSent: true } });
      assert.equal(thrown, undefined);
      assert.deepEqual(nexted, [value]);
    }
  });
});

describe("errorHandler: a body that cannot be serialized", () => {
  test("details with a cycle or a BigInt: the same status and code go out, without details (never Express' default handler)", () => {
    const cycle = {};
    cycle.self = cycle;
    for (const details of [cycle, { big: 10n }]) {
      const { res, thrown } = run(new AppError(400, "VALIDATION_ERROR", "Invalid input", details));
      assert.equal(thrown, undefined);
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.body.error, { code: "VALIDATION_ERROR", message: "Invalid input", requestId: "req-0001-abcdef" });
    }
  });
});

describe("errorHandler: logger selection and notFound", () => {
  test("the request's own logger (with the request id bound) is used, not the global one", () => {
    const { logged } = run(new Error("x"));
    assert.equal(logged.length, 1);
  });

  test("without req.log the shared logger is used (it does not throw)", () => {
    assert.doesNotThrow(() => run(new Error("x"), { req: { log: undefined } }));
  });

  test("notFound hands an AppError 404 NOT_FOUND to the handler", () => {
    const nexted = [];
    notFound({}, {}, (e) => nexted.push(e));
    assert.equal(nexted.length, 1);
    assert.ok(nexted[0] instanceof AppError);
    assert.deepEqual([nexted[0].status, nexted[0].code, nexted[0].message], [404, "NOT_FOUND", "Route not found"]);
  });
});
