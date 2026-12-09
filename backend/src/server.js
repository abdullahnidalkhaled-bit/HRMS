// First, before anything that can fail while loading (the configuration, the logger, the app): see utils/processGuards.js.
require("./utils/processGuards").installProcessGuards({ fd: 1 }); // stdout, where the log lines of the server go

const { port } = require("./config/env");
const { logger } = require("./config/logger");
const { describeError } = require("./utils/safeError");
const app = require("./app");

function startupFailed(err) {
  logger.fatal({ err: describeError(err) }, "server failed to start");
  process.exit(1);
}

// The business time zone moved into the database (SystemConfiguration, which this role can only read). A variable that is still set
// would silently do nothing, which is worse than being told.
if ((process.env.COMPANY_TIMEZONE ?? "").trim() !== "") {
  logger.warn("COMPANY_TIMEZONE is no longer read: the business time zone is the row of the database table SystemConfiguration. Remove the variable.");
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
