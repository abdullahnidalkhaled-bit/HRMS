const { HEADER_TIMEOUT, REQUEST_TIMEOUT, port, server: serverSettings } = require("./config/env");
const { logger } = require("./config/logger");
const prisma = require("./config/db");
const app = require("./app");
const { createShutdown, installSignalHandlers } = require("./utils/shutdown");

const server = app.listen(port, () => logger.info({ port }, `Server running on port ${port}`));
server.headersTimeout = HEADER_TIMEOUT;
server.requestTimeout = REQUEST_TIMEOUT;
// Longer than the idle timeout of the load balancer in front (an AWS ALB closes idle connections after 60 s), so the
// balancer never reuses a connection that Node has just closed. See KEEP_ALIVE_TIMEOUT in .env.example.
server.keepAliveTimeout = serverSettings.keepAliveTimeout;

const shutdown = createShutdown({
  server,
  disconnect: () => prisma.$disconnect(),
  logger,
  timeoutMs: serverSettings.shutdownTimeout,
});
installSignalHandlers(process, shutdown, logger);
