// Acceptance tests of utils/processGuards.js: what the process does when something escapes every error handler.
//
//   npm test        (node --test: no dependency, no database)
//
// Each case runs in a CHILD process (a guard ends the process it is installed in) started from a temporary directory, so the .env
// of whoever runs the tests cannot change the result: everything the child needs is passed in its environment.
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const BACKEND = path.resolve(__dirname, "..");
const GUARDS = path.join(BACKEND, "src", "utils", "processGuards.js");
const SERVER = path.join(BACKEND, "src", "server.js");
const JOB = path.join(BACKEND, "src", "jobs", "closeStaleAttendance.js");

// Stands for the message of a database error: the failing query, with its arguments.
const SECRET = "Invalid `prisma.user.create()` invocation: SECRET-ARGS victim@example.com";
const UNREACHABLE_DB = "postgresql://u:p@127.0.0.1:1/x";

function run(args, env = {}) {
  return spawnSync(process.execPath, args, {
    encoding: "utf8",
    cwd: os.tmpdir(),
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
}

// `code` runs in a process whose FIRST statement installs the guards.
function runGuarded(code, { fd = 1, nodeArgs = [], env } = {}) {
  const prelude = `require(${JSON.stringify(GUARDS)}).installProcessGuards({ fd: ${fd} });`;
  return run([...nodeArgs, "-e", prelude + code], env);
}

const jsonLines = (text) => text.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
const fatalLines = (text) => jsonLines(text).filter((line) => line.level === 60);
const hasRawStack = (text) => /^\s+at /m.test(text); // Node's own dump of an uncaught exception

test("a rejected promise: one structured line, exit 1, the message never printed", () => {
  const p = runGuarded(`Promise.reject(Object.assign(new Error(${JSON.stringify(SECRET)}), { code: "P2002" }));`);
  const [line, ...more] = fatalLines(p.stdout);

  assert.equal(p.status, 1);
  assert.equal(more.length, 0);
  assert.equal(line.origin, "unhandledRejection");
  assert.equal(line.service, "hrms");
  assert.equal(line.msg, "process terminating");
  assert.deepEqual([line.err.type, line.err.code], ["Error", "P2002"]);
  assert.ok(!("message" in line.err), "the message of a non-AppError is not logged");
  assert.ok(Array.isArray(line.err.frames) && line.err.frames.length > 0);
  assert.ok(!/SECRET-ARGS|victim@example/.test(p.stdout + p.stderr), "nothing of the message reaches the output");
  assert.ok(!hasRawStack(p.stderr), "no raw dump of Node on stderr");
});

test("a rejection whose reason is not an Error: one line, none of the reason's text", () => {
  const p = runGuarded(`Promise.reject(${JSON.stringify(SECRET)});`);
  const lines = fatalLines(p.stdout);

  assert.equal(p.status, 1);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].err, { type: "string" });
  assert.ok(!/SECRET-ARGS|victim@example/.test(p.stdout + p.stderr));
});

test("an exception thrown in a timer: origin uncaughtException", () => {
  const p = runGuarded(`setTimeout(() => { throw new Error("boom"); }, 5);`);
  const lines = fatalLines(p.stdout);

  assert.equal(p.status, 1);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].origin, "uncaughtException");
  assert.ok(!hasRawStack(p.stderr));
});

test("a Prisma-style error whose message holds the query: the planted text appears nowhere", () => {
  const p = runGuarded(`
    class PrismaClientKnownRequestError extends Error {}
    const err = new PrismaClientKnownRequestError(${JSON.stringify(SECRET)});
    err.code = "P2002";
    err.meta = { target: ["email"] };
    Promise.reject(err);
  `);
  const [line] = fatalLines(p.stdout);

  assert.equal(p.status, 1);
  assert.deepEqual([line.err.type, line.err.code, line.err.target], ["PrismaClientKnownRequestError", "P2002", ["email"]]);
  assert.ok(!/SECRET-ARGS|victim@example/.test(p.stdout + p.stderr));
});

test("a configuration error at startup: one line WITH its message, exit 1, no stack", () => {
  const p = run([SERVER], { JWT_SECRET: "short", DATABASE_URL: UNREACHABLE_DB });
  const lines = fatalLines(p.stdout);

  assert.equal(p.status, 1);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].err.type, "AppError");
  assert.equal(lines[0].err.code, "CONFIG_ERROR");
  assert.match(lines[0].err.message, /JWT_SECRET is required/);
  assert.ok(!hasRawStack(p.stderr), "the guard is installed before env.js loads, so Node's dump never appears");
});

test("a configuration error never echoes a secret", () => {
  const secret = "Z".repeat(40);
  const p = run([SERVER], { JWT_SECRET: secret, JWT_PREVIOUS_SECRETS: secret, DATABASE_URL: UNREACHABLE_DB });
  const [line] = fatalLines(p.stdout);

  assert.equal(p.status, 1);
  assert.match(line.err.message, /JWT_PREVIOUS_SECRETS must not repeat the current JWT_SECRET/);
  assert.ok(!(p.stdout + p.stderr).includes(secret));
});

test("the job reports the same line on stderr", () => {
  const p = run([JOB], { JWT_SECRET: "short", DATABASE_URL: UNREACHABLE_DB });
  const lines = fatalLines(p.stderr);

  assert.equal(p.status, 1);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].err.code, "CONFIG_ERROR");
  assert.equal(fatalLines(p.stdout).length, 0, "stdout is the job's result, not its failure");
  assert.ok(!hasRawStack(p.stderr));
});

test("if the line cannot be written the process still exits 1 (not 7)", () => {
  const p = runGuarded(`setTimeout(() => { throw new Error("boom"); }, 5);`, { fd: 99 }); // not an open descriptor

  assert.equal(p.status, 1);
});

test("a second failure while the first is reported: one line, still ends", () => {
  const { createFatalHandler } = require(GUARDS);
  const written = [];
  const exits = [];
  const fatal = createFatalHandler({ fd: 1, service: "hrms", write: (fd, text) => written.push(text), exit: (code) => exits.push(code) });

  fatal("uncaughtException", new Error("first"));
  fatal("uncaughtException", new Error("second"));

  assert.equal(written.length, 1);
  assert.deepEqual(exits, [1, 1]);
});

test("a description that cannot be built does not stop the exit", () => {
  const { createFatalHandler } = require(GUARDS);
  const written = [];
  const exits = [];
  const hostile = new Proxy({}, { get() { throw new Error("trap"); }, getPrototypeOf() { throw new Error("trap"); } });
  const fatal = createFatalHandler({ fd: 1, service: "hrms", write: (fd, text) => written.push(JSON.parse(text)), exit: (code) => exits.push(code) });

  fatal("unhandledRejection", hostile);

  assert.deepEqual(written[0].err, { type: "unknown" });
  assert.deepEqual(exits, [1]);
});

for (const mode of ["throw", "strict", "warn", "none", "warn-with-error-code"]) {
  test(`--unhandled-rejections=${mode}: the policy does not depend on the flag`, () => {
    const p = runGuarded(`Promise.reject(new Error("boom")); setTimeout(() => console.log("SURVIVED"), 300);`, {
      nodeArgs: [`--unhandled-rejections=${mode}`],
    });
    const lines = fatalLines(p.stdout);

    assert.equal(p.status, 1);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].origin, "unhandledRejection");
    assert.ok(!p.stdout.includes("SURVIVED"));
  });
}

test("installing twice does not report twice", () => {
  const p = runGuarded(`
    const guards = require(${JSON.stringify(GUARDS)});
    guards.installProcessGuards({ fd: 1 });
    guards.installProcessGuards({ fd: 1 });
    Promise.reject(new Error("boom"));
  `);

  assert.equal(fatalLines(p.stdout).length, 1);
});

test("the guard does not load env.js or logger.js (it must work when they fail)", () => {
  const p = run([
    "-e",
    `require(${JSON.stringify(GUARDS)});
     console.log(JSON.stringify(Object.keys(require.cache).filter((file) => /config[\\\\/](env|logger)\\.js$/.test(file))));`,
  ]);

  assert.equal(p.status, 0);
  assert.equal(p.stdout.trim(), "[]");
});

test("a request error is still answered by the error handler and the process stays up", () => {
  const p = run(
    [
      "-e",
      `
      require(${JSON.stringify(GUARDS)}).installProcessGuards({ fd: 1 });
      const load = require("node:module").createRequire(${JSON.stringify(path.join(BACKEND, "x.js"))});
      const express = load("express");
      const { requestId, httpLogger } = load("./src/middlewares/observability");
      const { notFound, errorHandler } = load("./src/middlewares/errorHandler");

      const app = express();
      app.use(requestId);
      app.use(httpLogger);
      app.get("/boom", () => { throw new Error(${JSON.stringify(SECRET)}); });
      app.use(notFound);
      app.use(errorHandler);

      const server = app.listen(0, async () => {
        const response = await fetch("http://127.0.0.1:" + server.address().port + "/boom");
        console.log("@@" + JSON.stringify({ status: response.status, body: await response.json() }));
        server.close();
      });
      `,
    ],
    { JWT_SECRET: "a".repeat(40), DATABASE_URL: UNREACHABLE_DB, LOG_LEVEL: "silent" },
  );
  const result = JSON.parse(p.stdout.split("\n").find((line) => line.startsWith("@@")).slice(2));

  assert.equal(p.status, 0, "the guard did not end a process that had no uncaught failure");
  assert.equal(result.status, 500);
  assert.equal(result.body.error.code, "INTERNAL_ERROR");
  assert.ok(!JSON.stringify(result).includes("SECRET-ARGS"));
  assert.equal(fatalLines(p.stdout).length, 0);
});

test("a transaction in flight when the process ends is rolled back, its locks released, and the job can run again", {
  todo: "needs a test database (PostgreSQL does the rollback; it cannot be checked without one)",
}, () => {});
