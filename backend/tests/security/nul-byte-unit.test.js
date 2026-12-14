// NUL BYTES, the unit level: no database, no HTTP.
//   1. middlewares/rejectNulBytes.js - what it looks at (path, query, body; keys and values; any shape), what it answers, what it never does (echo the value, refuse anything but U+0000).
//   2. utils/toAppError.js - the backstop: a database refusal of TEXT (SQLSTATE 22021, 22P05) is the validation 400; every other database error is NOT turned into a client error.
// The integration side (the real app, every endpoint, no mutation) is tests/security/nul-byte-input.integration.test.js.
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const rejectNulBytes = require("../../src/middlewares/rejectNulBytes");
const AppError = require("../../src/utils/AppError");
const { toAppError } = require("../../src/utils/toAppError");

const NUL = "\u0000";
const MESSAGE = "must not contain a NUL (U+0000) character";

// Runs the middleware once and reports how it ended: { passed: true } when next() was called with NO argument, otherwise the error it passed on.
function run({ path = "/api/users", query = {}, body } = {}) {
  const calls = [];
  rejectNulBytes({ path, query, body }, {}, (...args) => calls.push(args));
  assert.equal(calls.length, 1, "next is called exactly once");
  const [args] = calls;
  if (args.length === 0) return { passed: true };
  assert.equal(args.length, 1);
  return { passed: false, error: args[0] };
}
const fieldsOf = (result) => result.error.details.map((d) => d.field);

describe("rejectNulBytes: input that passes", () => {
  test("clean input of every shape reaches the next middleware without an error", () => {
    assert.deepEqual(run({ path: "/api/users", query: { search: "ali", page: "2" }, body: { name: "Ali", nested: { a: ["x", "y"], n: 1 } } }), { passed: true });
    assert.deepEqual(run({}), { passed: true }, "no query content and no body at all");
    assert.deepEqual(run({ body: {} }), { passed: true });
    assert.deepEqual(run({ body: [] }), { passed: true });
  });

  test("an undefined or null body, a string-less body and non-string values pass: numbers, booleans, null, nested nulls", () => {
    assert.deepEqual(run({ body: undefined }), { passed: true });
    assert.deepEqual(run({ body: null }), { passed: true });
    assert.deepEqual(run({ body: { n: 0, f: 1.5, t: true, no: false, nothing: null, list: [1, true, null], deep: { x: null } } }), { passed: true });
  });

  test("valid Unicode passes: Arabic, Hebrew (right-to-left), CJK, emoji, combining marks, zero-width joiner, U+FFFD", () => {
    const text = {
      arabic: "مرحبا بالعالم - محمد أحمد",
      hebrew: "שלום עולם",
      cjk: "日本語 中文 한국어",
      emoji: "😀🎉 👨‍👩‍👧",
      combining: "Zoé ä",
      zwj: "a‍b",
      replacement: "�",
      accents: "Zoë Müller Ångström",
      astral: "𝔘𝔫𝔦𝔠𝔬𝔡𝔢 \u{1F680}",
    };
    assert.deepEqual(run({ query: { search: text.arabic }, body: text }), { passed: true });
  });

  test("only U+0000 is refused: the other control characters (U+0001.., newline, tab, DEL, C1) and a lone surrogate are not the guard's business", () => {
    const controls = Array.from({ length: 31 }, (_, i) => String.fromCharCode(i + 1)).join("") + "\u007f\u0085  ";
    assert.deepEqual(run({ body: { text: `a${controls}b`, lone: "\ud800" } }), { passed: true });
    assert.deepEqual(run({ body: { text: "line one\nline two\r\n\ttabbed" } }), { passed: true });
  });

  test("the SEQUENCE of characters 'backslash u 0 0 0 0' typed as text is not a NUL; neither is a percent-encoded '%2500' (a literal percent sign and '00') in the path", () => {
    assert.deepEqual(run({ body: { reason: "\\u0000", other: "\\\\u0000", hex: "0x00", pct: "%00" } }), { passed: true }, "the body carries the text, not the character");
    assert.deepEqual(run({ path: "/api/users/%2500" }), { passed: true });
    assert.deepEqual(run({ path: "/api/users/%25%30%30" }), { passed: true });
    assert.deepEqual(run({ path: "/api/users/100%25" }), { passed: true });
  });

  test("a hostile req.query getter that throws does not crash the middleware (the framework's own error handling answers)", () => {
    const req = { path: "/api/users", body: { name: "Ali" } };
    Object.defineProperty(req, "query", {
      get() {
        throw new Error("the query string could not be parsed");
      },
    });
    const calls = [];
    assert.doesNotThrow(() => rejectNulBytes(req, {}, (...args) => calls.push(args)));
    assert.deepEqual(calls, [[]], "no verdict about the query: the request goes on");
    // ...and the body is still judged
    const bad = { path: "/api/users", body: { name: `a${NUL}` } };
    Object.defineProperty(bad, "query", {
      get() {
        throw new Error("boom");
      },
    });
    const badCalls = [];
    rejectNulBytes(bad, {}, (...args) => badCalls.push(args));
    assert.equal(badCalls[0][0].status, 400);
  });

  test("a missing path does not crash it", () => {
    const calls = [];
    assert.doesNotThrow(() => rejectNulBytes({ query: {}, body: {} }, {}, (...args) => calls.push(args)));
    assert.deepEqual(calls, [[]]);
  });
});

describe("rejectNulBytes: input that is refused", () => {
  test("a NUL in a string: at the top level of the body, as the only character, at the start, in the middle, at the end, repeated", () => {
    for (const value of [NUL, `${NUL}abc`, `ab${NUL}cd`, `abc${NUL}`, `${NUL}${NUL}${NUL}`, `a${NUL}b${NUL}c`]) {
      const result = run({ body: { name: value } });
      assert.equal(result.passed, false, JSON.stringify(value));
      assert.deepEqual(result.error.details, [{ field: "name", message: MESSAGE }]);
    }
  });

  test("nested objects and arrays: the field is the dotted path, as the schemas name it", () => {
    assert.deepEqual(fieldsOf(run({ body: { admin: { name: `a${NUL}`, email: "ok@example.com" } } })), ["admin.name"]);
    assert.deepEqual(fieldsOf(run({ body: { a: { b: { c: { d: `x${NUL}` } } } } })), ["a.b.c.d"]);
    assert.deepEqual(fieldsOf(run({ body: { moduleCodes: ["ATTENDANCE", `B${NUL}`, "C"] } })), ["moduleCodes.1"]);
    assert.deepEqual(fieldsOf(run({ body: [`a${NUL}`] })), ["0"], "a top-level array");
    assert.deepEqual(fieldsOf(run({ body: { rows: [{ x: 1 }, { x: [`n${NUL}`] }] } })), ["rows.1.x.0"]);
  });

  test("a NUL in a KEY is reported by its parent - '<key>' - and the key itself is never echoed", () => {
    const top = run({ body: { [`SECRETKEY${NUL}`]: 1 } });
    assert.deepEqual(top.error.details, [{ field: "<key>", message: MESSAGE }]);
    const nested = run({ body: { address: { [`${NUL}SECRETKEY`]: "x" } } });
    assert.deepEqual(nested.error.details, [{ field: "address.<key>", message: MESSAGE }]);
    assert.ok(!JSON.stringify(top.error).includes("SECRETKEY") && !JSON.stringify(nested.error).includes("SECRETKEY"));
    // a key with a NUL whose value is itself clean or a nested object: still refused, and its subtree is not walked (one finding, not a cascade)
    assert.deepEqual(fieldsOf(run({ body: { [`k${NUL}`]: { inner: `v${NUL}` } } })), ["<key>"]);
  });

  test("the QUERY: keys and values, repeated keys (arrays), nested objects", () => {
    assert.deepEqual(fieldsOf(run({ query: { search: `a${NUL}b` } })), ["search"]);
    assert.deepEqual(fieldsOf(run({ query: { from: NUL, to: "2026-01-01" } })), ["from"]);
    assert.deepEqual(fieldsOf(run({ query: { userId: ["ok", `bad${NUL}`] } })), ["userId.1"], "a repeated key arrives as an array");
    assert.deepEqual(fieldsOf(run({ query: { [`k${NUL}`]: "1" } })), ["<key>"]);
    assert.deepEqual(fieldsOf(run({ query: { filter: { role: `x${NUL}` } } })), ["filter.role"], "an extended parser's nested object");
  });

  test("the PATH: a percent-encoded NUL, in lower and upper case, at the end, in the middle, repeated; the field is 'path'", () => {
    for (const path of ["/api/users/%00", "/api/users/abc%00def", "/api/users/%00%00", "/%00/api", "/api/users/%00/transfer", "/API/%00", "/api/users/a%00"]) {
      assert.deepEqual(run({ path }).error.details, [{ field: "path", message: MESSAGE }], path);
    }
    // percent escapes are case-insensitive hex, and '%00' has no letters: the case only matters for the surrounding text
    assert.equal(run({ path: "/api/users/%00" }).passed, false);
  });

  test("several invalid fields are reported together, in the order path, query, body (document order inside each)", () => {
    const result = run({ path: "/api/users/%00", query: { search: NUL, page: "1" }, body: { name: NUL, email: "ok@example.com", reason: NUL, nested: { x: NUL } } });
    assert.deepEqual(fieldsOf(result), ["path", "search", "name", "reason", "nested.x"]);
    assert.ok(result.error.details.every((d) => d.message === MESSAGE));
  });

  test("at most 20 fields are listed, the first 20 in order, and the walk stops there", () => {
    const body = {};
    for (let i = 0; i < 30; i++) body[`f${String(i).padStart(2, "0")}`] = `v${NUL}`;
    const result = run({ body });
    assert.equal(result.error.details.length, 20);
    assert.deepEqual(fieldsOf(result), Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, "0")}`));
    const list = run({ body: { items: Array.from({ length: 50 }, () => NUL) } });
    assert.equal(list.error.details.length, 20);
  });

  test("the answer is the validation error of the system: AppError, 400, VALIDATION_ERROR, 'Invalid input', details [{field, message}] - and the offending value is never echoed", () => {
    const secret = `zq9-secret-value${NUL}zq9-end`;
    const { error } = run({ query: { q: secret }, body: { name: secret, [`zq9-secret-key${NUL}`]: secret } });
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 400);
    assert.equal(error.code, "VALIDATION_ERROR");
    assert.equal(error.message, "Invalid input");
    for (const detail of error.details) assert.deepEqual(Object.keys(detail).sort(), ["field", "message"]);
    const everything = JSON.stringify({ message: error.message, details: error.details, code: error.code });
    assert.ok(!/zq9/.test(everything), everything);
    assert.ok(!everything.includes("\\u0000") && !everything.includes(NUL), "not even the NUL itself");
  });

  test("the same input gives the same answer every time (no state between calls)", () => {
    const a = run({ body: { name: NUL } });
    const b = run({ body: { name: NUL } });
    assert.deepEqual(a.error.details, b.error.details);
    assert.deepEqual(run({ body: { name: "fine" } }), { passed: true }, "and a clean request after a refused one passes");
  });
});

describe("rejectNulBytes: hostile shapes do not blow the stack or hang", () => {
  const nested = (levels, leaf) => {
    let value = leaf;
    for (let i = 0; i < levels; i++) value = { a: value };
    return value;
  };
  const nestedArrays = (levels, leaf) => {
    let value = leaf;
    for (let i = 0; i < levels; i++) value = [value];
    return value;
  };

  test("a NUL a few levels down is found; a 100-level object and a 100-level array come back at once, without an exception", () => {
    assert.deepEqual(fieldsOf(run({ body: nested(10, NUL) })), ["a.a.a.a.a.a.a.a.a.a"]);
    for (const body of [nested(100, NUL), nestedArrays(100, NUL), nested(5000, NUL)]) {
      const started = process.hrtime.bigint();
      let result;
      assert.doesNotThrow(() => {
        result = run({ body });
      });
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(ms < 1000, `took ${ms} ms`);
      // What lies beyond the depth bound is not walked (the bound is 32); the strict schemas refuse such shapes, and the integration test proves a deep body never ends in a 500.
      assert.ok(result.passed === true || result.error.status === 400);
    }
  });

  test("a very wide body (thousands of clean keys) and a very long clean string are processed", () => {
    const wide = {};
    for (let i = 0; i < 5000; i++) wide[`k${i}`] = "value";
    assert.deepEqual(run({ body: wide }), { passed: true });
    assert.deepEqual(run({ body: { text: "x".repeat(1_000_000) } }), { passed: true });
    assert.equal(run({ body: { text: `${"x".repeat(1_000_000)}${NUL}` } }).passed, false);
  });

  test("objects with unusual keys are fine: '__proto__' as own key, numeric keys, empty key", () => {
    const body = JSON.parse('{"__proto__": {"x": 1}, "1": "a", "": "b"}');
    assert.deepEqual(run({ body }), { passed: true });
    const withNul = JSON.parse(`{"__proto__": {"x": "a\\u0000"}}`);
    assert.equal(run({ body: withNul }).passed, false);
  });

  test("nested offending fields are listed in document order, by their dotted path (the cap is asserted above)", () => {
    assert.deepEqual(fieldsOf(run({ body: { a: NUL, b: { c: NUL } } })), ["a", "b.c"]);
  });
});

describe("toAppError: the database refusing TEXT is a 400; no other database error becomes one", () => {
  const rawQuery = (sqlstate, message = "text the database wrote") =>
    Object.assign(new Error(`Raw query failed. Code: \`${sqlstate}\`. Message: \`${message}\``), { name: "PrismaClientKnownRequestError", code: "P2010", meta: { code: sqlstate, message } });
  const wrapped = (sqlstate, message) =>
    Object.assign(
      new Error(
        `\nInvalid \`prisma.user.create()\` invocation:\n\nUnknown error: PostgresError { code: "${sqlstate}", message: "${message}", severity: "ERROR", detail: None, column: None, hint: None }`,
      ),
      { name: "PrismaClientUnknownRequestError", clientVersion: "6.19.0" },
    );
  const noDatabaseText = (mapped) => {
    const everything = JSON.stringify({ status: mapped.status, code: mapped.code, message: mapped.message, details: mapped.details });
    assert.ok(!/byte sequence|UTF8|0x00|prisma|postgres|invocation|Raw query|unsupported Unicode|jsonb|22021|22P05/i.test(everything), everything);
  };

  test("a raw query (P2010) whose SQLSTATE is 22021 or 22P05 is the validation answer, with none of the database's words", () => {
    for (const [sqlstate, message] of [
      ["22021", 'invalid byte sequence for encoding "UTF8": 0x00'],
      ["22P05", "unsupported Unicode escape sequence \\u0000 cannot be converted to text"],
    ]) {
      const mapped = toAppError(rawQuery(sqlstate, message));
      assert.ok(mapped instanceof AppError);
      assert.deepEqual([mapped.status, mapped.code, mapped.message, mapped.details], [400, "VALIDATION_ERROR", "Invalid input", undefined], sqlstate);
      noDatabaseText(mapped);
    }
  });

  test("a model call's unknown-request error that carries the SQLSTATE in its message (PostgresError { code: \"22021\" }) is the same answer", () => {
    for (const [sqlstate, message] of [
      ["22021", 'invalid byte sequence for encoding \\"UTF8\\": 0x00'],
      ["22P05", "unsupported Unicode escape sequence"],
    ]) {
      const mapped = toAppError(wrapped(sqlstate, message));
      assert.ok(mapped instanceof AppError);
      assert.deepEqual([mapped.status, mapped.code, mapped.message], [400, "VALIDATION_ERROR", "Invalid input"], sqlstate);
      noDatabaseText(mapped);
    }
  });

  test("other SQLSTATEs are NOT turned into a client error by this rule: 22001, 22003, 22007, 23505 (raw), 23514, 42P01, 42501, 53300, XX000 stay unclassified (null: a generic 500) or keep their own mapping", () => {
    for (const sqlstate of ["22001", "22003", "22007", "23514", "42P01", "42501", "53300", "XX000", "22022", "22023"]) {
      assert.equal(toAppError(rawQuery(sqlstate)), null, `raw ${sqlstate}`);
      assert.equal(toAppError(wrapped(sqlstate, "whatever")), null, `wrapped ${sqlstate}`);
    }
    // a SQLSTATE that already has its own mapping keeps it (this change did not touch the others)
    assert.equal(toAppError(rawQuery("23P01")).status, 409);
    assert.equal(toAppError(rawQuery("40P01")).status, 409);
    assert.equal(toAppError(rawQuery("55P03")).status, 503);
  });

  test("a similar-looking but different code does not match: '220210', '122021', '22021x' in the code position", () => {
    for (const code of ["220210", "122021", "22 021"]) assert.equal(toAppError(wrapped(code, "m")), null, code);
  });

  test("the mapping never throws, whatever it is given", () => {
    for (const value of [null, undefined, 42, "22021", {}, { code: "P2010" }, { code: "P2010", meta: null }, { code: "P2010", meta: { code: 22021 } }, { message: { toString: () => "PostgresError { code: \"22021\"" } }]) {
      assert.doesNotThrow(() => toAppError(value));
    }
  });

  test("an AppError passes through untouched; the validation error of the guard is itself a valid answer for the error handler", () => {
    const own = run({ body: { name: NUL } }).error;
    assert.equal(toAppError(own), own);
  });
});
