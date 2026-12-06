const crypto = require("node:crypto");
const pinoHttp = require("pino-http");
const { logger } = require("../config/logger");
const { routeLabel } = require("../config/metrics");
const lifecycle = require("../utils/lifecycle");
const requestContext = require("../utils/requestContext");

// Correlation id of one request: the same value is in the response header, in every log line of the request, in
// the audit rows it writes, and in the error responses a client can quote to support.
// An id sent by a caller (a gateway, a load balancer) is kept when it is well-formed (short, no whitespace or control
// characters, so it cannot forge or break a log line); otherwise a random one is generated.
const WELL_FORMED_ID = /^[A-Za-z0-9._-]{8,128}$/;

function requestId(req, res, next) {
  const incoming = req.get("x-request-id");
  const id = incoming && WELL_FORMED_ID.test(incoming) ? incoming : crypto.randomUUID();
  req.id = id;
  res.setHeader("x-request-id", id);
  requestContext.run({ requestId: id, actorId: null }, next);
}

// One structured line per request, written when the response ends: method, route pattern, status, duration
// (responseTime, ms), request id, the authenticated actor, and the class of the error if there was one.
// The query string, the headers and the body are NOT logged (only the path), so a password or a token in any of them
// cannot reach the log; the logger redacts the usual secret fields as a second layer.
const httpLogger = pinoHttp({
  logger,
  genReqId: (req) => req.id,
  autoLogging: { ignore: (req) => req.url === "/health/live" || req.url === "/health/ready" },
  customLogLevel: (req, res, err) => (err || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info"),
  serializers: {
    req: (req) => ({ id: req.id, method: req.method, path: (req.originalUrl ?? req.url).split("?")[0] }),
    res: (res) => ({ statusCode: res.statusCode }),
  },
  // pino-http calls this when the request STARTS (to bind the properties to req.log) and again when the response ends;
  // only the second call has the route, the actor and the error class, and calling it twice would write every key twice.
  customProps: (req, res) =>
    res.writableEnded
      ? {
          route: routeLabel(req),
          actorId: req.user?.id ?? requestContext.actorId() ?? undefined,
          errorClass: res.locals?.errorClass,
        }
      : {},
});

// While the process shuts down, tell clients not to reuse their connection.
function closeConnectionsWhenShuttingDown(req, res, next) {
  if (lifecycle.shuttingDown) res.setHeader("Connection", "close");
  next();
}

module.exports = { requestId, httpLogger, closeConnectionsWhenShuttingDown };
