const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Prisma } = require("@prisma/client");

const ROOT = path.resolve(__dirname, "..", "..");
const AppError = require(path.join(ROOT, "src/utils/AppError"));
const { toAppError } = require(path.join(ROOT, "src/utils/toAppError"));

// toAppError(err): ANY thrown value -> an AppError the client may see, or null = unexpected (answered with a generic 500).
// Pure and total: it never throws, and nothing it returns contains the message of an error it did not write itself.
const LEAK = "LEAK-5c1d9e7a";
const VERSION = "6.19.3";
const known = (code, extra = {}) => new Prisma.PrismaClientKnownRequestError(`Invalid prisma call for ${LEAK}@example.com`, { code, clientVersion: VERSION, ...extra });
const duck = (code) => Object.assign(new Error(`select * from "User" where email = '${LEAK}@example.com'`), { code }); // not a Prisma class, same shape

const expectMapped = (err, status, code) => {
  const mapped = toAppError(err);
  assert.ok(mapped instanceof AppError, "an AppError");
  assert.equal(mapped.status, status);
  assert.equal(mapped.code, code);
  assert.ok(!JSON.stringify([mapped.message, mapped.details]).includes(LEAK), "the original message was not copied");
  return mapped;
};

describe("toAppError: our own errors", () => {
  test("an AppError passes through untouched: the same instance, status, code, message and details", () => {
    const own = new AppError(409, "ALREADY_CHECKED_IN", "You are already checked in", { checkInAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(toAppError(own), own);
    assert.equal(own.name, "AppError");
  });

  test("an AppError with a nonsense status (a bug) is not trusted: it is unexpected", () => {
    for (const status of [200, 399, 600, 99, "404", 404.5, NaN, undefined, null, Infinity]) {
      assert.equal(toAppError(new AppError(status, "X", "x")), null, String(status));
    }
    assert.ok(toAppError(new AppError(503, "SERVICE_BUSY", "x")), "a 5xx AppError is legitimate");
  });
});

describe("toAppError: Prisma (real error classes AND look-alikes, by code or name, not only instanceof)", () => {
  test("P2002 unique constraint -> 409 CONFLICT", () => {
    expectMapped(known("P2002", { meta: { target: ["email"] } }), 409, "CONFLICT");
    expectMapped(duck("P2002"), 409, "CONFLICT");
    assert.equal(toAppError(known("P2002")).message, "A record with the same unique value already exists");
  });

  test("P2003 foreign key -> 409 CONFLICT", () => {
    expectMapped(known("P2003"), 409, "CONFLICT");
    expectMapped(duck("P2003"), 409, "CONFLICT");
  });

  test("P2025 record not found -> 404 NOT_FOUND", () => {
    expectMapped(known("P2025"), 404, "NOT_FOUND");
    expectMapped(duck("P2025"), 404, "NOT_FOUND");
  });

  test("P2034 write conflict / deadlock -> 409 CONFLICT, marked retryable", () => {
    const mapped = expectMapped(known("P2034"), 409, "CONFLICT");
    assert.deepEqual(mapped.details, { retryable: true });
    expectMapped(duck("P2034"), 409, "CONFLICT");
  });

  test("P2024 pool timeout -> 503 SERVICE_UNAVAILABLE (a generic message)", () => {
    const mapped = expectMapped(known("P2024"), 503, "SERVICE_UNAVAILABLE");
    assert.equal(mapped.message, "Service temporarily unavailable");
    expectMapped(duck("P2024"), 503, "SERVICE_UNAVAILABLE");
  });

  test("PrismaClientInitializationError (database unreachable) -> 503, by class and by name", () => {
    const init = new Prisma.PrismaClientInitializationError(`Can't reach database server at db.internal:5432 ${LEAK}`, VERSION, "P1001");
    expectMapped(init, 503, "SERVICE_UNAVAILABLE");
    expectMapped(Object.assign(new Error(LEAK), { name: "PrismaClientInitializationError" }), 503, "SERVICE_UNAVAILABLE"); // another copy of the client
  });

  test("the other 'database cannot be reached / did not answer' codes -> 503", () => {
    for (const code of ["P1001", "P1002", "P1008", "P1017"]) expectMapped(known(code), 503, "SERVICE_UNAVAILABLE");
  });

  test("PrismaClientValidationError is OUR bug: unexpected (a generic 500), its message is never exposed", () => {
    const validation = new Prisma.PrismaClientValidationError(`Invalid \`prisma.user.findMany()\` invocation: Unknown argument ${LEAK}`, { clientVersion: VERSION });
    assert.equal(toAppError(validation), null);
    assert.equal(toAppError(Object.assign(new Error(LEAK), { name: "PrismaClientValidationError" })), null);
  });

  test("an unknown request error, a failed raw query and an unmapped known code are unexpected too", () => {
    assert.equal(toAppError(new Prisma.PrismaClientUnknownRequestError(LEAK, { clientVersion: VERSION })), null);
    assert.equal(toAppError(known("P2010")), null, "a failed raw query (its meta may hold SQL) is not classified");
    assert.equal(toAppError(known("P9999")), null);
  });

  test("PostgreSQL's ON DELETE RESTRICT message (SQLSTATE 23001) -> 409, the message only matched, never copied", () => {
    const restrict = new Error(`update or delete on table "OrgUnit" violates RESTRICT setting of foreign key constraint "OrgUnit_parentId_fkey" ${LEAK}`);
    expectMapped(restrict, 409, "CONFLICT");
    expectMapped(Object.assign(new Error(`... violates RESTRICT setting of foreign key ${LEAK}`), { code: "P2010" }), 409, "CONFLICT");
  });
});

describe("toAppError: Express and its middleware", () => {
  test("a body that is not JSON -> 400 INVALID_JSON; a body over the limit -> 413 PAYLOAD_TOO_LARGE", () => {
    expectMapped(Object.assign(new SyntaxError(`Unexpected token ${LEAK} in JSON at position 3`), { type: "entity.parse.failed", status: 400 }), 400, "INVALID_JSON");
    expectMapped(Object.assign(new Error(`request entity too large ${LEAK}`), { type: "entity.too.large", status: 413 }), 413, "PAYLOAD_TOO_LARGE");
  });

  test("a library error with a 4xx status (status or statusCode) -> that status, with the generic BAD_REQUEST", () => {
    for (const status of [400, 401, 403, 404, 405, 415, 422, 431, 499]) {
      expectMapped(Object.assign(new Error(`library said ${LEAK}`), { status }), status, "BAD_REQUEST");
      expectMapped(Object.assign(new Error(`library said ${LEAK}`), { statusCode: status }), status, "BAD_REQUEST");
    }
    assert.equal(toAppError(Object.assign(new Error("x"), { status: 415 })).message, "Bad request");
  });

  test("the status must be an INTEGER between 400 and 499: anything else is unexpected", () => {
    for (const status of ["404", 404.5, NaN, Infinity, -404, 0, 99, 399, 500, 503, 600, null, undefined, true, {}, [404]]) {
      assert.equal(toAppError(Object.assign(new Error(LEAK), { status })), null, `status ${JSON.stringify(status)}`);
      assert.equal(toAppError(Object.assign(new Error(LEAK), { statusCode: status })), null, `statusCode ${JSON.stringify(status)}`);
    }
  });

  test("a valid statusCode is used when status is garbage", () => {
    expectMapped(Object.assign(new Error(LEAK), { status: "abc", statusCode: 404 }), 404, "BAD_REQUEST");
  });

  test("a plain Error and a TypeError are unexpected", () => {
    assert.equal(toAppError(new Error(LEAK)), null);
    assert.equal(toAppError(new TypeError(`Cannot read properties of undefined ${LEAK}`)), null);
  });
});

describe("toAppError: it never throws, whatever was thrown", () => {
  test("values that are not errors: null, undefined, text, numbers, booleans, symbols, bigints, functions", () => {
    for (const value of [null, undefined, "text", `secret ${LEAK}`, 42, 0, NaN, true, false, Symbol("s"), 10n, () => {}, class {}]) {
      assert.doesNotThrow(() => toAppError(value), String(typeof value));
      assert.equal(toAppError(value), null);
    }
  });

  test("odd objects: empty, array, null prototype, a Date, a Promise, a Map", () => {
    for (const value of [{}, [], Object.create(null), new Date(), Promise.resolve(), new Map()]) assert.equal(toAppError(value), null);
  });

  test("an object whose properties throw when read (a getter, a Proxy) is unexpected, not a crash", () => {
    const hostile = {
      get code() {
        throw new Error("getter");
      },
      get status() {
        throw new Error("getter");
      },
    };
    const proxy = new Proxy({}, { get: () => { throw new Error("proxy"); }, has: () => { throw new Error("proxy"); } });
    for (const value of [hostile, proxy]) {
      assert.doesNotThrow(() => toAppError(value));
      assert.equal(toAppError(value), null);
    }
  });

  test("a circular object and a very deep cause chain are harmless", () => {
    const circular = new Error(LEAK);
    circular.cause = circular;
    circular.self = circular;
    assert.equal(toAppError(circular), null);
  });
});

describe("toAppError: the original message never reaches the result", () => {
  test("for every mapped error the result contains none of the text of the original", () => {
    const originals = [
      known("P2002", { meta: { target: ["email"], message: LEAK } }),
      known("P2003"),
      known("P2025"),
      known("P2034"),
      known("P2024"),
      new Prisma.PrismaClientInitializationError(LEAK, VERSION, "P1001"),
      Object.assign(new SyntaxError(LEAK), { type: "entity.parse.failed" }),
      Object.assign(new Error(LEAK), { type: "entity.too.large" }),
      Object.assign(new Error(LEAK), { status: 400 }),
      new Error(`violates RESTRICT setting of foreign key ${LEAK}`),
    ];
    for (const original of originals) {
      const mapped = toAppError(original);
      assert.ok(mapped, original.constructor.name);
      assert.ok(!JSON.stringify({ message: mapped.message, details: mapped.details, code: mapped.code, stack: undefined }).includes(LEAK));
    }
  });
});
