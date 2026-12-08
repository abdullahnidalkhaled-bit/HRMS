const AppError = require("../utils/AppError");
const { logger } = require("../config/logger");
const { describeError } = require("../utils/safeError");
const { toAppError } = require("../utils/toAppError");

function notFound(req, res, next) {
  next(new AppError(404, "NOT_FOUND", "Route not found"));
}

const UNEXPECTED = { status: 500, code: "INTERNAL_ERROR", message: "Something went wrong" };

// What may be logged about the error: its type, code and stack frames (never the message of a non-AppError). A value whose
// properties cannot even be read must not make the handler fail.
function describeSafely(err) {
  try {
    return describeError(err);
  } catch {
    return { type: "unknown" };
  }
}

// The correlation id the client can quote to support: set by middlewares/observability.js (also echoed in x-request-id).
function requestIdOf(req, res) {
  const id = req?.id ?? res.getHeader?.("x-request-id");
  return typeof id === "string" && id !== "" ? id : undefined;
}

// Sends the body. If it cannot be serialized (details with a cycle or a BigInt) the same answer goes out without details:
// the handler never ends in Express' default handler, which prints a stack trace.
function send(res, status, error) {
  try {
    res.status(status).json({ error });
  } catch {
    const { details, ...withoutDetails } = error; // details is dropped on purpose
    res.status(status).json({ error: withoutDetails });
  }
}

// The ONE error response of the system:  { error: { code, message, details?, requestId } }
//
//   toAppError(err) decides what the client is told (an AppError, a mapped Prisma/Express error, or null = unexpected,
//   answered with a generic 500). This function only does the I/O: headers, the body, and at most one log line.
//   - a 5xx (mapped or unexpected) is logged once at "error" with its errorClass; a 4xx adds no line of its own (the request
//     log line written by observability.js already is a "warn");
//   - res.locals.errorClass is set on every path: the request log line reads it.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const mapped = toAppError(err);
  const { status, code, message } = mapped ?? UNEXPECTED;
  const log = req?.log ?? logger;

  res.locals = res.locals ?? {};
  res.locals.errorClass = code;

  // The response has already started: nothing can be written any more (a second write throws). Closing the connection is the
  // only honest way to tell the client that the answer is incomplete. It is done here, as Express' default handler would, because
  // that handler also prints the error's stack, and its message, to stderr.
  if (res.headersSent) {
    log.error({ err: describeSafely(err), errorClass: code, headersSent: true }, "error after the response was started");
    req?.socket?.destroy();
    return;
  }

  // Never leak internals to the client, and never write the error's MESSAGE to the log (see safeError.js).
  if (status >= 500) log.error({ err: describeSafely(err), errorClass: code }, mapped ? "request failed" : "unhandled error");

  const retryAfter = mapped?.retryAfterSeconds;
  if (Number.isInteger(retryAfter) && retryAfter > 0) res.set("Retry-After", String(retryAfter));

  const error = { code, message };
  if (mapped?.details !== undefined) error.details = mapped.details;
  const requestId = requestIdOf(req, res);
  if (requestId) error.requestId = requestId;
  send(res, status, error);
}

module.exports = { notFound, errorHandler, toAppError };
