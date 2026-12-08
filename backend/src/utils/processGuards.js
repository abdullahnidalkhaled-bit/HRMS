const fs = require("node:fs");
const { describeError } = require("./safeError");

// What happens when something escapes every try/catch and every error handler of the process: an exception thrown from a timer or
// an event callback (uncaughtException), a promise that was rejected and that nobody awaited (unhandledRejection).
//
// The policy is the one Node applies by itself: the process ENDS, with exit code 1. A handler that logs and carries on is a bug of
// its own, because the state of the process after such an error is unknown (a counter that was never decremented, a cache half
// updated, a connection pool in an unknown state), so it must never keep serving requests.
//
// What this module adds is HOW it ends:
//   - ONE structured line, shaped like the lines of logger.js (level 60), written synchronously before the exit;
//   - the error is described by describeError(): the message of a database error (the failing query and its arguments) never
//     reaches the output, while Node's own dump of an uncaught exception prints it;
//   - nothing asynchronous runs on a state that is no longer trusted: no $disconnect(), no server.close(), no timers. Open
//     transactions are rolled back by PostgreSQL when the connection closes.
//
// It depends on safeError.js ONLY, never on env.js or logger.js: a configuration error is thrown while env.js loads, so the
// handlers must already be installed by then. Install it as the FIRST statement of an entry point (server.js, a job), never in
// app.js or in a library module: a library must not set the policy of the process it happens to be loaded into.

// fs.writeSync and not process.stdout.write: it is synchronous on every platform and kind of stream, so the line is out before
// the process ends. A full non-blocking pipe answers EAGAIN: try again (bounded) instead of losing the line.
function writeAll(fd, text) {
  const bytes = Buffer.from(text);
  let written = 0;
  let retries = 0;
  while (written < bytes.length) {
    try {
      written += fs.writeSync(fd, bytes, written);
    } catch (err) {
      if (err.code !== "EAGAIN" || ++retries > 10_000) throw err;
    }
  }
}

function createFatalHandler({ fd, service, write = writeAll, exit = process.exit }) {
  let started = false;

  return function fatal(origin, err) {
    // A second failure while the first is being reported (an 'exit' listener that throws, for instance): no second line, only end.
    if (started) return exit(1);
    started = true;

    try {
      let description;
      try {
        description = describeError(err);
      } catch {
        description = { type: "unknown" }; // a value whose properties cannot even be read
      }
      const line = { level: 60, time: new Date().toISOString(), service, origin, msg: "process terminating", err: description };
      write(fd, `${JSON.stringify(line)}\n`);
    } catch {
      // The stream is closed or full: there is nowhere left to report to. Ending is what matters.
    }
    exit(1);
  };
}

let installed = false;

// fd: where the line goes (1 = stdout, where the pino lines of the server are; 2 = stderr, for a job whose output is a result).
function installProcessGuards({ fd = 1, service = "hrms" } = {}) {
  if (installed) return; // two entry points that load each other must not report the same failure twice
  installed = true;

  const fatal = createFatalHandler({ fd, service });
  // `origin` is "uncaughtException", or "unhandledRejection" when Node itself turned a rejection into an uncaught exception.
  process.on("uncaughtException", (err, origin) => fatal(origin, err));
  // Node only does that conversion in its default mode: with --unhandled-rejections=warn or none (NODE_OPTIONS) a rejection would
  // be swallowed and the process would carry on. Handling the event explicitly makes the policy independent of those flags.
  process.on("unhandledRejection", (reason) => fatal("unhandledRejection", reason));
}

module.exports = { installProcessGuards, createFatalHandler };
