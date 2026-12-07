const { afterEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const http = require("node:http");
const path = require("node:path");
const { ROOT } = require("./appProcess");

const lifecycle = require(path.join(ROOT, "src/utils/lifecycle"));
const { createShutdown, installSignalHandlers } = require(path.join(ROOT, "src/utils/shutdown"));

// OPS-2: graceful shutdown. Everything is injected (server, disconnect, logger, exit), so the whole state machine is
// tested in-process without killing the test runner; the real wiring in src/server.js is tested in
// shutdown.server.unit.test.js.
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeServer({ closesAfterMs = 0, neverCloses = false } = {}) {
  const server = {
    calls: [],
    lateClose: null,
    close(callback) {
      server.calls.push("close");
      if (neverCloses) server.lateClose = callback;
      else setTimeout(callback, closesAfterMs);
    },
    closeIdleConnections: () => server.calls.push("closeIdleConnections"),
    closeAllConnections: () => server.calls.push("closeAllConnections"),
  };
  return server;
}

function setup({ server = fakeServer(), timeoutMs = 1000, disconnect, fatalTimeoutMs } = {}) {
  const exits = [];
  const logs = [];
  const log = (level) => (fields, message) => logs.push({ level, fields, message });
  const logger = { info: log("info"), warn: log("warn"), error: log("error"), fatal: log("fatal") };
  const state = { disconnects: 0 };
  const shutdown = createShutdown({
    server,
    disconnect:
      disconnect ??
      (async () => {
        state.disconnects += 1;
      }),
    logger,
    timeoutMs,
    fatalTimeoutMs,
    exit: (code) => exits.push(code),
  });
  return { server, shutdown, exits, logs, state };
}

afterEach(() => {
  lifecycle.shuttingDown = false; // module state shared by the tests of this file
});

describe("graceful shutdown (src/utils/shutdown.js)", () => {
  test("SIGTERM path: stops accepting, closes idle connections, disconnects the database once and exits 0", async () => {
    const { server, shutdown, exits, state, logs } = setup();
    assert.equal(lifecycle.shuttingDown, false);

    await shutdown.begin("SIGTERM");

    assert.deepEqual(server.calls, ["close", "closeIdleConnections"], "close() first (no new connections), then the idle ones");
    assert.equal(state.disconnects, 1);
    assert.deepEqual(exits, [0]);
    assert.equal(lifecycle.shuttingDown, true, "the readiness probe and the response headers see it");
    assert.ok(logs.some((l) => l.message === "shutdown complete" && l.fields.exitCode === 0));
  });

  test("it WAITS for the requests in flight: nothing is disconnected or exited before the server has drained", async () => {
    const { shutdown, exits, state } = setup({ server: fakeServer({ closesAfterMs: 200 }) });

    const done = shutdown.begin("SIGTERM");
    await wait(80);
    assert.deepEqual(exits, [], "a request is still running");
    assert.equal(state.disconnects, 0, "the database stays connected while requests can still use it");

    await done;
    assert.deepEqual(exits, [0]);
    assert.equal(state.disconnects, 1);
  });

  test("a second signal (SIGINT after SIGTERM, or a repeated one) does not start a second shutdown", async () => {
    const { server, shutdown, exits, state, logs } = setup({ server: fakeServer({ closesAfterMs: 50 }) });

    const first = shutdown.begin("SIGTERM");
    const second = shutdown.begin("SIGINT");
    const third = shutdown.begin("SIGTERM");
    await Promise.all([first, second, third]);

    assert.equal(second, first, "the same promise: one shutdown");
    assert.equal(server.calls.filter((call) => call === "close").length, 1);
    assert.equal(state.disconnects, 1, "Prisma is disconnected exactly once");
    assert.deepEqual(exits, [0], "exit is called exactly once");
    assert.equal(logs.filter((l) => l.message === "shutdown already in progress").length, 2);
  });

  test("DEADLINE path: a request that never ends is cut at SHUTDOWN_TIMEOUT, the database is disconnected, exit code 1", async () => {
    const { server, shutdown, exits, state, logs } = setup({ server: fakeServer({ neverCloses: true }), timeoutMs: 60 });

    const startedAt = Date.now();
    await shutdown.begin("SIGTERM");

    assert.ok(Date.now() - startedAt >= 55, "it waited for the deadline");
    assert.ok(server.calls.includes("closeAllConnections"), "the remaining connections were cut");
    assert.equal(state.disconnects, 1);
    assert.deepEqual(exits, [1]);
    assert.ok(logs.some((l) => l.level === "error" && /deadline/.test(l.message)));
  });

  test("when the drain finishes AFTER the deadline nothing runs twice (one exit, one disconnect)", async () => {
    const { server, shutdown, exits, state } = setup({ server: fakeServer({ neverCloses: true }), timeoutMs: 40 });
    await shutdown.begin("SIGTERM");

    server.lateClose(); // the server reports "closed" after we already gave up
    await wait(30);

    assert.deepEqual(exits, [1]);
    assert.equal(state.disconnects, 1);
  });

  test("a clean drain cancels the deadline timer (the process is not kept alive by it)", async () => {
    const { shutdown, exits } = setup({ server: fakeServer({ closesAfterMs: 10 }), timeoutMs: 80 });
    await shutdown.begin("SIGTERM");
    await wait(150); // longer than the deadline would have been
    assert.deepEqual(exits, [0], "the deadline did not fire after the clean exit");
  });

  test("a failing database disconnect is reported (type only) and turns the exit code into 1", async () => {
    const { shutdown, exits, logs } = setup({
      disconnect: async () => {
        throw Object.assign(new Error("password authentication failed for ada@example.com"), { code: "P1000" });
      },
    });
    await shutdown.begin("SIGTERM");

    assert.deepEqual(exits, [1]);
    const failure = logs.find((l) => l.message === "database disconnect failed");
    assert.ok(failure);
    assert.ok(!JSON.stringify(logs).includes("ada@example.com"), "the error message is never logged");
  });

  test("the fatal path uses the shorter of SHUTDOWN_TIMEOUT and 5 s as its deadline", async () => {
    const { shutdown, exits } = setup({ server: fakeServer({ neverCloses: true }), timeoutMs: 90_000, fatalTimeoutMs: 40 });
    const startedAt = Date.now();
    await shutdown.begin("uncaughtException", { exitCode: 1, fatal: true });
    assert.ok(Date.now() - startedAt < 1000, "it did not wait for the 90 s of a normal shutdown");
    assert.deepEqual(exits, [1]);

    // and with the real defaults the fatal deadline is min(timeoutMs, 5000)
    const small = setup({ server: fakeServer({ neverCloses: true }), timeoutMs: 50 });
    const t0 = Date.now();
    await small.shutdown.begin("unhandledRejection", { exitCode: 1, fatal: true });
    assert.ok(Date.now() - t0 < 1000, "a SHUTDOWN_TIMEOUT below 5 s also bounds the fatal path");
  });
});

describe("signal and fatal error handlers (installSignalHandlers)", () => {
  function install(options) {
    const proc = new EventEmitter();
    const harness = setup(options);
    installSignalHandlers(proc, harness.shutdown, {
      info() {},
      warn: (fields, message) => harness.logs.push({ level: "warn", fields, message }),
      fatal: (fields, message) => harness.logs.push({ level: "fatal", fields, message }),
      error() {},
    });
    return { proc, ...harness };
  }

  test("SIGTERM and SIGINT start the graceful shutdown", async () => {
    for (const signal of ["SIGTERM", "SIGINT"]) {
      const { proc, exits, state } = install({ server: fakeServer({ closesAfterMs: 10 }) });
      proc.emit(signal);
      await wait(60);
      assert.deepEqual(exits, [0], signal);
      assert.equal(state.disconnects, 1, signal);
      lifecycle.shuttingDown = false;
    }
  });

  test("SIGINT right after SIGTERM is ignored", async () => {
    const { proc, server, exits } = install({ server: fakeServer({ closesAfterMs: 30 }) });
    proc.emit("SIGTERM");
    proc.emit("SIGINT");
    await wait(80);
    assert.equal(server.calls.filter((call) => call === "close").length, 1);
    assert.deepEqual(exits, [0]);
  });

  test("uncaughtException: the process stops accepting traffic and exits with 1, logging the type but not the message", async () => {
    const { proc, server, exits, logs, state } = install({ server: fakeServer({ closesAfterMs: 10 }) });
    proc.emit("uncaughtException", Object.assign(new TypeError("cannot read ada@example.com"), { code: "E_BOOM" }));
    await wait(60);

    assert.ok(server.calls.includes("close"));
    assert.deepEqual(exits, [1], "never exit 0 after an error: the orchestrator must see the failure");
    assert.equal(state.disconnects, 1);
    const entry = logs.find((l) => l.level === "fatal");
    // describeError(err): the type, the code and the stack frames (where it came from), under `err`; never the message
    assert.deepEqual(Object.keys(entry.fields), ["err"]);
    assert.equal(entry.fields.err.type, "TypeError");
    assert.equal(entry.fields.err.code, "E_BOOM");
    assert.ok(Array.isArray(entry.fields.err.frames) && entry.fields.err.frames.length > 0, "the frames say where it came from");
    assert.equal(entry.fields.err.message, undefined);
    assert.ok(!JSON.stringify(logs).includes("ada@example.com"));
  });

  test("unhandledRejection (an Error, a string, undefined) exits with 1 and logs only a type", async () => {
    for (const reason of [new RangeError("secret ada@example.com"), "plain string with ada@example.com", undefined]) {
      const { proc, exits, logs } = install({ server: fakeServer({ closesAfterMs: 5 }) });
      proc.emit("unhandledRejection", reason);
      await wait(50);
      assert.deepEqual(exits, [1]);
      assert.ok(!JSON.stringify(logs).includes("ada@example.com"));
      assert.ok(logs.some((l) => l.level === "fatal" && typeof l.fields.err.type === "string"), "the type of whatever was thrown is logged");
      lifecycle.shuttingDown = false;
    }
  });
});

describe("with a real http.Server", () => {
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

  test("a request in flight completes with its response, new connections are refused, then exit 0", async () => {
    let running;
    const handlerStarted = new Promise((resolve) => (running = resolve));
    const server = http.createServer((req, res) => {
      running();
      setTimeout(() => res.end("finished"), 300);
    });
    const port = await listen(server);
    const { shutdown, exits } = setup({ server });

    const inFlight = fetch(`http://127.0.0.1:${port}/`, { headers: { connection: "close" } }).then((r) => r.text());
    await handlerStarted; // the request has reached the handler: it is "in flight" for the server
    const done = shutdown.begin("SIGTERM");
    await wait(30);

    await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "a new connection after the shutdown began is refused");
    assert.equal(await inFlight, "finished", "the request that was running is answered, not reset");
    await done;
    assert.deepEqual(exits, [0]);
  });

  test("a keep-alive connection that is BUSY when the shutdown begins and idle afterwards does not delay the exit either", async () => {
    let running;
    const handlerStarted = new Promise((resolve) => (running = resolve));
    const server = http.createServer((req, res) => {
      running();
      setTimeout(() => res.end("done"), 250);
    });
    server.keepAliveTimeout = 60_000; // like production: Node alone would wait a minute for this connection
    const port = await listen(server);
    const agent = new http.Agent({ keepAlive: true });
    const { shutdown, exits } = setup({ server, timeoutMs: 10_000 });

    const answer = new Promise((resolve, reject) =>
      http.get({ port, host: "127.0.0.1", agent }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk)).on("end", () => resolve(text));
      }).on("error", reject),
    );
    await handlerStarted; // the request is running (a request still on the wire is not yet "in flight" for the server)
    const startedAt = Date.now();
    const done = shutdown.begin("SIGTERM");

    assert.equal(await answer, "done", "the running request was answered");
    await done;
    assert.ok(Date.now() - startedAt < 2000, `exit after ${Date.now() - startedAt} ms, not after the keep-alive timeout`);
    assert.deepEqual(exits, [0]);
    agent.destroy();
  });

  test("an idle keep-alive connection does not hold the shutdown back", async () => {
    const server = http.createServer((req, res) => res.end("ok"));
    const port = await listen(server);
    const agent = new http.Agent({ keepAlive: true });
    const { shutdown, exits } = setup({ server, timeoutMs: 5000 });

    await new Promise((resolve, reject) =>
      http.get({ port, host: "127.0.0.1", agent }, (res) => res.resume().on("end", resolve)).on("error", reject),
    );
    assert.equal(Object.keys(agent.freeSockets).length, 1, "the connection is idle but still open");

    const startedAt = Date.now();
    await shutdown.begin("SIGTERM");
    assert.ok(Date.now() - startedAt < 1500, "closeIdleConnections() ended it (keepAliveTimeout was not waited for)");
    assert.deepEqual(exits, [0]);
    agent.destroy();
  });
});
