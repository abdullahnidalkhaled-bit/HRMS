const lifecycle = require("./lifecycle");
const { describeError } = require("./safeError");

// Graceful shutdown (OPS-2).
//
//   SIGTERM / SIGINT  -> stop accepting connections, let the requests in flight finish, close idle keep-alive
//                        connections, disconnect Prisma (exactly once), exit 0
//   uncaughtException / unhandledRejection
//                     -> the process state is unknown: do the same, but with a shorter deadline, and exit 1.
//                        Never keep serving traffic from a process in an unknown state.
//   deadline          -> if draining takes longer than `timeoutMs`, every remaining connection is cut and the
//                        process exits 1: a deploy is never blocked by one hung request.
//
// A second signal (or an error during the shutdown) does not start a second shutdown.
const SWEEP_INTERVAL_MS = 100;

function createShutdown({ server, disconnect, logger, timeoutMs, exit = process.exit, fatalTimeoutMs = Math.min(timeoutMs, 5000) }) {
  let running = null;
  let exited = false;
  let disconnecting = null;

  const finish = (code) => {
    if (exited) return;
    exited = true;
    exit(code);
  };

  // Prisma is disconnected at most once, however many paths reach this point.
  const disconnectOnce = () => (disconnecting ??= Promise.resolve().then(disconnect));

  function begin(reason, { exitCode = 0, fatal = false } = {}) {
    const deadlineMs = fatal ? fatalTimeoutMs : timeoutMs;
    if (running) {
      logger.warn({ reason }, "shutdown already in progress");
      return running;
    }

    lifecycle.shuttingDown = true;
    logger.info({ reason, deadlineMs }, "shutting down: no new connections, finishing the requests in flight");

    running = new Promise((resolve) => {
      // A keep-alive connection that is busy now becomes idle when its request ends, and an idle one is only closed by
      // Node after KEEP_ALIVE_TIMEOUT (65 s by default): sweep them until the server has drained.
      const sweep = setInterval(() => server.closeIdleConnections(), SWEEP_INTERVAL_MS);
      sweep.unref?.();

      const deadline = setTimeout(async () => {
        clearInterval(sweep);
        logger.error({ reason }, "shutdown deadline reached: closing the remaining connections");
        server.closeAllConnections();
        try {
          await disconnectOnce();
        } catch (err) {
          logger.error({ type: err?.constructor?.name }, "database disconnect failed");
        }
        finish(1);
        resolve();
      }, deadlineMs);

      server.close(async () => {
        // every connection has ended
        clearInterval(sweep);
        clearTimeout(deadline);
        let code = exitCode;
        try {
          await disconnectOnce();
        } catch (err) {
          logger.error({ type: err?.constructor?.name }, "database disconnect failed");
          code = 1;
        }
        logger.info({ reason, exitCode: code }, "shutdown complete");
        finish(code);
        resolve();
      });
      server.closeIdleConnections(); // keep-alive connections that wait for a next request that will never come
    });
    return running;
  }

  return { begin, isShuttingDown: () => lifecycle.shuttingDown };
}

function installSignalHandlers(proc, shutdown, logger) {
  proc.on("SIGTERM", () => shutdown.begin("SIGTERM"));
  proc.on("SIGINT", () => shutdown.begin("SIGINT"));
  proc.on("uncaughtException", (err) => {
    // type, code and stack frames of the error (where it came from), never its message: describeError is the one place that decides
    logger.fatal({ err: describeError(err) }, "uncaught exception: shutting down");
    shutdown.begin("uncaughtException", { exitCode: 1, fatal: true });
  });
  proc.on("unhandledRejection", (reason) => {
    logger.fatal({ err: describeError(reason) }, "unhandled promise rejection: shutting down");
    shutdown.begin("unhandledRejection", { exitCode: 1, fatal: true });
  });
}

module.exports = { createShutdown, installSignalHandlers };
