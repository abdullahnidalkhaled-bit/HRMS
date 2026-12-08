const { port } = require("./config/env");
const { logger } = require("./config/logger");
const { describeError } = require("./utils/safeError");
const app = require("./app");

function startupFailed(err) {
  logger.fatal({ err: describeError(err) }, "server failed to start");
  process.exit(1);
}

// Express 5 hands a failure to listen (EADDRINUSE, EACCES...) to the callback instead of throwing it, while an invalid port is
// thrown at once. Without the checks the first would log "Server running" and the process would end with exit code 0.
try {
  app.listen(port, (err) => {
    if (err) startupFailed(err);
    logger.info({ port }, `Server running on port ${port}`);
  });
} catch (err) {
  startupFailed(err);
}
