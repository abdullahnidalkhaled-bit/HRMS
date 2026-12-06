// Process-wide state shared by the shutdown code (src/utils/shutdown.js), the readiness probe and the response
// middleware: once the process is shutting down, /health/ready answers 503 so the load balancer stops sending
// traffic, and every response carries "Connection: close" so keep-alive connections are not reused.
module.exports = { shuttingDown: false };
