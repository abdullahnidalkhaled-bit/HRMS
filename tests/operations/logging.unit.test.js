const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

// src/config/env.js reads ".env" from the working directory: work from an empty one, and give it what it requires.
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-log-")));
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: "l".repeat(48),
  DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none",
});
const ROOT = path.resolve(__dirname, "..", "..");
const { createLogger } = require(path.join(ROOT, "src/config/logger"));
const { describeError } = require(path.join(ROOT, "src/utils/safeError"));
const { errorHandler } = require(path.join(ROOT, "src/middlewares/errorHandler"));
const AppError = require(path.join(ROOT, "src/utils/AppError"));
const { routeLabel, MOUNTS } = require(path.join(ROOT, "src/config/metrics"));

// OPS-4: what the logger and the error handler are allowed to write.
const LEAK = "LEAK-7f3a91c2";

function capture(level = "info") {
  const lines = [];
  const logger = createLogger({ level, destination: { write: (text) => lines.push(JSON.parse(text)) } });
  return { logger, lines, text: () => JSON.stringify(lines) };
}

describe("structured logger (src/config/logger.js)", () => {
  test("every line is one JSON object with a level, an ISO time, the service name and the message", () => {
    const { logger, lines } = capture();
    logger.info({ requestId: "r-1" }, "hello");
    assert.equal(lines.length, 1);
    assert.equal(lines[0].msg, "hello");
    assert.equal(lines[0].level, 30);
    assert.equal(lines[0].service, "hrms");
    assert.match(lines[0].time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(lines[0].requestId, "r-1");
  });

  test("the level is honored (debug is dropped at info) and 'silent' (the default under NODE_ENV=test) writes nothing", () => {
    const info = capture("info");
    info.logger.debug("not written");
    info.logger.info("written");
    assert.deepEqual(info.lines.map((l) => l.msg), ["written"]);

    const silent = capture("silent");
    silent.logger.fatal("nothing at all");
    assert.equal(silent.lines.length, 0);
  });

  test("credentials and tokens are redacted wherever they appear: request headers, top level, nested, deeply nested", () => {
    const { logger, text, lines } = capture();
    logger.info(
      {
        req: { headers: { authorization: `Bearer ${LEAK}`, cookie: `sid=${LEAK}`, "x-api-key": LEAK, accept: "*/*" } },
        res: { headers: { "set-cookie": [`sid=${LEAK}`] } },
        authorization: `Bearer ${LEAK}`,
        password: LEAK,
        token: LEAK,
        resetToken: LEAK,
        passwordHash: LEAK,
        secret: LEAK,
        user: { password: LEAK, passwordHash: LEAK, token: LEAK },
        body: { currentPassword: LEAK, newPassword: LEAK, resetToken: LEAK, password: LEAK },
        error: { config: { headers: { authorization: `Bearer ${LEAK}` } } },
        deep: { a: { b: { password: LEAK, token: LEAK } } },
        keep: "visible",
      },
      "request",
    );
    assert.ok(!text().includes(LEAK), `a secret reached the log: ${text()}`);
    assert.equal(lines[0].keep, "visible", "only the secrets are removed");
    assert.equal(lines[0].req.headers.accept, "*/*", "harmless headers stay");
    assert.equal(lines[0].req.headers.authorization, "[redacted]");
  });

  test("an error object passed as 'err' keeps its type and stack but its secret-named properties are redacted", () => {
    const { logger, text } = capture();
    const err = Object.assign(new Error("failed"), { token: LEAK, config: { password: LEAK } });
    logger.error({ err }, "boom");
    assert.ok(!text().includes(LEAK));
  });
});

describe("describeError (what may be logged about an error)", () => {
  test("a database error is described by type, code, column names and stack frames, never by its message", () => {
    const prismaLike = Object.assign(
      new Error(`Invalid \`prisma.user.create()\` invocation:\nUnique constraint failed on the fields: (\`email\`) for ${LEAK}@example.com`),
      { code: "P2002", meta: { target: ["email"] } },
    );
    prismaLike.constructor = { name: "PrismaClientKnownRequestError" };
    const described = describeError(prismaLike);

    assert.equal(described.code, "P2002");
    assert.deepEqual(described.target, ["email"]);
    assert.ok(Array.isArray(described.frames) && described.frames.length > 0);
    assert.ok(!JSON.stringify(described).includes(LEAK), "the message (with the e-mail address) is not in it");
    assert.equal(described.message, undefined);
  });

  test("an AppError (text we wrote ourselves) keeps its message and status", () => {
    const described = describeError(new AppError(409, "CONFLICT", "Already exists"));
    assert.equal(described.message, "Already exists");
    assert.equal(described.status, 409);
  });

  test("things that are not errors never throw", () => {
    for (const value of [undefined, null, "text", 42, {}]) assert.doesNotThrow(() => describeError(value));
    assert.deepEqual(describeError(null), { type: "object" });
  });
});

describe("the error handler (src/middlewares/errorHandler.js)", () => {
  function run(err) {
    const logged = [];
    const req = { log: { error: (fields, message) => logged.push({ fields, message }) } };
    const res = new EventEmitter();
    res.locals = {};
    res.headers = {};
    res.set = (name, value) => (res.headers[name] = value);
    res.status = (code) => ((res.statusCode = code), res);
    res.json = (body) => ((res.body = body), res);
    errorHandler(err, req, res, () => {});
    return { res, logged };
  }

  test("an unexpected error is a plain 500 with a fixed message: no stack, no message, no class name in the response", () => {
    const secret = Object.assign(new Error(`select * from "User" where email = '${LEAK}@example.com'`), { code: "P2010", stack: `Error: x\n    at secret (${LEAK}.js:1:1)` });
    const { res, logged } = run(secret);

    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: { code: "INTERNAL_ERROR", message: "Something went wrong" } });
    assert.ok(!JSON.stringify(res.body).includes(LEAK));
    assert.equal(res.locals.errorClass, "INTERNAL_ERROR", "the request log line names the class of the error");

    assert.equal(logged.length, 1, "logged once, at error level");
    assert.ok(!JSON.stringify(logged).includes(`${LEAK}@example.com`), "the message of the error is not logged");
    assert.equal(logged[0].fields.err.code, "P2010");
  });

  test("a 5xx status carried by the error does not make it a 503 or leak anything: it stays a generic 500", () => {
    const { res } = run(Object.assign(new Error("db down"), { status: 503 }));
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error.code, "INTERNAL_ERROR");
  });

  test("the client's mistakes are 4xx without detail: malformed JSON, too large, a 4xx from a middleware", () => {
    const json = run(Object.assign(new SyntaxError(`Unexpected token ${LEAK}`), { type: "entity.parse.failed" }));
    assert.equal(json.res.statusCode, 400);
    assert.equal(json.res.body.error.code, "INVALID_JSON");
    assert.ok(!JSON.stringify(json.res.body).includes(LEAK), "the parser's quote of the body is not echoed");

    const large = run(Object.assign(new Error("too big"), { type: "entity.too.large" }));
    assert.equal(large.res.statusCode, 413);

    const other = run(Object.assign(new Error(`bad ${LEAK}`), { status: 415 }));
    assert.equal(other.res.statusCode, 415);
    assert.deepEqual(other.res.body, { error: { code: "BAD_REQUEST", message: "Bad request" } });

    assert.equal(json.logged.length + large.logged.length + other.logged.length, 0, "client errors are not logged as errors");
  });

  test("known errors keep their own status, code and details; Prisma conflicts are mapped; Retry-After is passed on", () => {
    const known = run(new AppError(409, "ALREADY_CHECKED_IN", "You are already checked in", { checkInAt: "2026-01-01T00:00:00.000Z" }));
    assert.equal(known.res.statusCode, 409);
    assert.deepEqual(known.res.body.error.details, { checkInAt: "2026-01-01T00:00:00.000Z" });

    const unique = run(Object.assign(new Error(`Unique constraint failed ${LEAK}`), { code: "P2002" }));
    assert.equal(unique.res.statusCode, 409);
    assert.ok(!JSON.stringify(unique.res.body).includes(LEAK));

    const busy = new AppError(503, "SERVICE_BUSY", "Busy");
    busy.retryAfterSeconds = 2;
    assert.equal(run(busy).res.headers["Retry-After"], "2");
  });
});

describe("metric and log route labels (src/config/metrics.js)", () => {
  const label = (originalUrl, { baseUrl = "", route } = {}) => routeLabel({ originalUrl, baseUrl, route });

  test("the matched route's pattern, with its mount path, whether or not Express still knows the base URL", () => {
    assert.equal(label("/api/users/3f8d9c1e?x=1", { baseUrl: "/api/users", route: { path: "/:id" } }), "/api/users/:id");
    assert.equal(label("/api/users/3f8d9c1e", { baseUrl: "", route: { path: "/:id" } }), "/api/users/:id", "an error left the router: baseUrl is empty");
    assert.equal(label("/api/auth/me", { route: { path: "/me" } }), "/api/auth/me");
    assert.equal(label("/api/users", { route: { path: "/" } }), "/api/users", "the root of a router");
    assert.equal(label("/api/org-units/tree", { route: { path: "/tree" } }), "/api/org-units/tree");
  });

  test("routes of the app itself keep their own path", () => {
    assert.equal(label("/health/live", { route: { path: "/health/live" } }), "/health/live");
    assert.equal(label("/metrics", { route: { path: "/metrics" } }), "/metrics");
  });

  test("a request that matched no route is labeled by its router when it has one, else 'unmatched' (never by its URL)", () => {
    assert.equal(label("/api/users/3f8d9c1e-5b7a-4e2f-9a6b-1c2d3e4f5a6b"), "/api/users/*");
    assert.equal(label("/api/attendance"), "/api/attendance/*");
    assert.equal(label("/api/users-evil/abc"), "unmatched", "a prefix that only starts like a mount is not a mount");
    assert.equal(label("/api/random-3f8d9c1e/abcdef?token=secret"), "unmatched");
    assert.equal(label("/whatever"), "unmatched");
  });

  test("the list of mounts is the list app.js really mounts (the labels would silently degrade otherwise)", () => {
    const app = fs.readFileSync(path.join(ROOT, "src/app.js"), "utf8");
    const mounted = [...app.matchAll(/app\.use\(\s*['"](\/api\/[a-z-]+)['"]/g)].map((m) => m[1]);
    assert.deepEqual([...MOUNTS].sort(), mounted.sort());
  });
});
