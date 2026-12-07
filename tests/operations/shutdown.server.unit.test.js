const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { runServerEntry } = require("../support/process");
const { startApp } = require("./appProcess");

// OPS-2 on the REAL entry point (src/server.js): the signal handlers are wired to the real http.Server and the real
// Prisma client. Real OS signals cannot be used on Windows (process.kill terminates the process without running a
// handler), so the child raises the same events the handlers listen to (process.emit("SIGTERM"), a thrown error, a
// rejected promise) when the test writes a command to its stdin. The shutdown logic itself is the code under test,
// not the delivery of the signal by the operating system (that part is NOT verified here).
const LOGGING = { LOG_LEVEL: "info" };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A request that has arrived (headers complete) but whose body is still being sent: a request in flight.
function openSlowRequest(port) {
  const socket = net.connect(port, "127.0.0.1");
  let response = "";
  socket.on("data", (chunk) => (response += chunk));
  socket.on("error", () => {});
  const body = '{"email":"in-flight@example.com","password":"Whatever-pass-1"}';
  socket.write(
    `POST /api/auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 10)}`,
  );
  return {
    finish: () => socket.write(body.slice(10)),
    response: () => response,
    closed: new Promise((resolve) => socket.on("close", resolve)),
  };
}

describe("shutdown through the real server (src/server.js)", () => {
  test("SIGTERM: the process drains, logs the steps and exits with code 0", async () => {
    const app = await startApp(LOGGING);
    try {
      app.send("SIGTERM");
      const { code } = await app.exit;
      assert.equal(code, 0);
      const messages = app.logs.map((l) => l.msg);
      assert.ok(messages.some((m) => /shutting down/.test(m)), messages.join(" | "));
      const complete = app.logs.find((l) => l.msg === "shutdown complete");
      assert.ok(complete, "the completion is logged");
      assert.equal(complete.exitCode, 0);
      assert.equal(complete.reason, "SIGTERM");
    } finally {
      await app.stop();
    }
  });

  test("SIGINT behaves the same, and the port is released", async () => {
    const app = await startApp(LOGGING);
    try {
      app.send("SIGINT");
      assert.equal((await app.exit).code, 0);
      await assert.rejects(fetch(`${app.url}/health/live`), "nothing listens any more");
    } finally {
      await app.stop();
    }
  });

  test("a request in flight when SIGTERM arrives is still answered (it is not reset), then the process exits 0", async () => {
    const app = await startApp({ ...LOGGING, SHUTDOWN_TIMEOUT: "10_000" });
    try {
      const request = openSlowRequest(app.port);
      await wait(300); // the server has the headers
      app.send("SIGTERM");
      await app.waitForLog((l) => /shutting down/.test(l.msg));
      await wait(200);
      assert.equal(app.exited, null, "the process waits for the request that is running");

      request.finish();
      await request.closed;
      assert.match(request.response(), /^HTTP\/1\.1 \d{3}/, "a real HTTP response arrived: the request was not cut");
      assert.equal((await app.exit).code, 0);
    } finally {
      await app.stop();
    }
  });

  test("DEADLINE: a request that never ends is cut at SHUTDOWN_TIMEOUT and the exit code is 1", async () => {
    const app = await startApp({ ...LOGGING, SHUTDOWN_TIMEOUT: "700" });
    try {
      const request = openSlowRequest(app.port); // the body never completes
      await wait(300);

      const startedAt = Date.now();
      app.send("SIGTERM");
      const { code } = await app.exit;
      const took = Date.now() - startedAt;

      assert.equal(code, 1, "a forced shutdown is reported as a failure");
      assert.ok(took >= 600 && took < 4000, `waited for the deadline, not forever (${took} ms)`);
      assert.ok(app.logs.some((l) => /deadline reached/.test(l.msg)));
      await request.closed; // the connection was cut by the server
    } finally {
      await app.stop();
    }
  });

  test("an uncaught exception exits with 1 and the log has the error TYPE, never the message", async () => {
    const app = await startApp(LOGGING);
    try {
      app.send("uncaught");
      assert.equal((await app.exit).code, 1);
      const entry = app.logs.find((l) => /uncaught exception/.test(l.msg));
      assert.ok(entry, "logged at fatal level");
      assert.equal(entry.level, 60);
      assert.equal(entry.err.type, "Error");
      assert.ok(entry.err.frames.length > 0, "the stack frames are logged (where it came from)");
      assert.equal(entry.err.message, undefined);
      assert.ok(!app.stdout.includes("ada@example.com") && !app.stderr.includes("ada@example.com"), "the message (it may hold personal data) is not logged");
    } finally {
      await app.stop();
    }
  });

  test("an unhandled promise rejection exits with 1 the same way", async () => {
    const app = await startApp(LOGGING);
    try {
      app.send("unhandled");
      assert.equal((await app.exit).code, 1);
      assert.ok(app.logs.some((l) => /unhandled promise rejection/.test(l.msg)));
      assert.ok(!app.stdout.includes("ada@example.com"));
    } finally {
      await app.stop();
    }
  });

  test("after an uncaught exception a hung connection cannot delay the exit beyond min(SHUTDOWN_TIMEOUT, 5 s)", async () => {
    const app = await startApp({ ...LOGGING, SHUTDOWN_TIMEOUT: "800" });
    try {
      openSlowRequest(app.port);
      await wait(300);
      const startedAt = Date.now();
      app.send("uncaught");
      assert.equal((await app.exit).code, 1);
      assert.ok(Date.now() - startedAt < 4000);
    } finally {
      await app.stop();
    }
  });
});

describe("keep-alive timeout (KEEP_ALIVE_TIMEOUT)", () => {
  test("default 65 s (above the 60 s idle timeout of common load balancers); the variable overrides it, underscores allowed", async () => {
    const defaults = await startApp();
    const custom = await startApp({ KEEP_ALIVE_TIMEOUT: "70_000" });
    try {
      assert.equal(defaults.keepAliveTimeout, 65_000);
      assert.equal(custom.keepAliveTimeout, 70_000);
    } finally {
      await Promise.all([defaults.stop(), custom.stop()]);
    }
  });

  for (const value of ["abc", "0", "-5", "1.5", "5s", "99999999999"]) {
    test(`KEEP_ALIVE_TIMEOUT=${value} stops the startup with a clear message`, () => {
      const { status, stdout, stderr } = runServerEntry({ KEEP_ALIVE_TIMEOUT: value });
      assert.notEqual(status, 0);
      assert.doesNotMatch(stdout, /Server running/);
      assert.match(stderr, /KEEP_ALIVE_TIMEOUT must be a positive integer \(ms\)/);
    });
  }

  for (const name of ["SHUTDOWN_TIMEOUT", "HSTS_MAX_AGE_SECONDS"]) {
    test(`an invalid ${name} stops the startup`, () => {
      const { status, stderr } = runServerEntry({ [name]: "soon" });
      assert.notEqual(status, 0);
      assert.match(stderr, new RegExp(`${name} must be a positive integer`));
    });
  }

  test("an idle keep-alive connection is kept for KEEP_ALIVE_TIMEOUT (even beyond HEADER_TIMEOUT) and then closed", async () => {
    const app = await startApp({ KEEP_ALIVE_TIMEOUT: "3_000", HEADER_TIMEOUT: "1_000", REQUEST_TIMEOUT: "5_000" });
    try {
      assert.equal(app.keepAliveTimeout, 3000);
      const socket = net.connect(app.port, "127.0.0.1");
      let closedAt = null;
      let responses = 0;
      socket.on("data", (chunk) => (responses += String(chunk).match(/HTTP\/1\.1 200/g)?.length ?? 0));
      socket.on("close", () => (closedAt = Date.now()));
      socket.on("error", () => {});
      const get = () => socket.write("GET /health/live HTTP/1.1\r\nHost: localhost\r\n\r\n");

      get();
      await wait(1800); // idle for longer than HEADER_TIMEOUT, shorter than KEEP_ALIVE_TIMEOUT
      assert.equal(closedAt, null, "the server did not drop the idle connection after HEADER_TIMEOUT");
      get();
      await wait(300);
      assert.equal(responses, 2, "the same connection served both requests");

      const idleSince = Date.now();
      await wait(4500);
      assert.notEqual(closedAt, null, "closed after KEEP_ALIVE_TIMEOUT");
      assert.ok(closedAt - idleSince < 4500, "within the configured time of the last response");
    } finally {
      await app.stop();
    }
  });
});
