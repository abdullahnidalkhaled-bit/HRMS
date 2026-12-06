const AppError = require("../utils/AppError");
const { logger } = require("../config/logger");
const { describeError } = require("../utils/safeError");

function notFound(req, res, next) {
  next(new AppError(404, "NOT_FOUND", "Route not found"));
}

// Maps known Prisma error codes to clean HTTP errors.
function fromPrismaError(err) {
  switch (err.code) {
    case "P2002":
      return new AppError(
        409,
        "CONFLICT",
        "A record with the same unique value already exists",
      );
    case "P2003":
      return new AppError(
        409,
        "CONFLICT",
        "Operation violates a relation with other records",
      );
    case "P2025":
      return new AppError(404, "NOT_FOUND", "Record not found");
    default:
      // PostgreSQL reports ON DELETE RESTRICT as 23001 (restrict_violation), which Prisma does not map to P2003.
      if (typeof err.message === "string" && /violates RESTRICT setting of foreign key/.test(err.message)) {
        return new AppError(409, "CONFLICT", "Operation violates a relation with other records");
      }
      return null;
  }
}

// Single error format: { error: { code, message, details } }
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const known = err instanceof AppError ? err : fromPrismaError(err);
  if (known) {
    res.locals.errorClass = known.code;
    if (known.retryAfterSeconds) res.set("Retry-After", String(known.retryAfterSeconds));
    return res.status(known.status).json({
      error: {
        code: known.code,
        message: known.message,
        details: known.details,
      },
    });
  }

  if (err.type === "entity.parse.failed") {
    res.locals.errorClass = "INVALID_JSON";
    return res
      .status(400)
      .json({
        error: { code: "INVALID_JSON", message: "Malformed JSON body" },
      });
  }
  if (err.type === "entity.too.large") {
    res.locals.errorClass = "PAYLOAD_TOO_LARGE";
    return res
      .status(413)
      .json({
        error: { code: "PAYLOAD_TOO_LARGE", message: "Body too large" },
      });
  }

  // Express and its middleware report their own client errors (a malformed URL, an unsupported encoding...) with a
  // 4xx status: those are the client's fault, not ours.
  const status = err.status ?? err.statusCode;
  if (status >= 400 && status < 500) {
    res.locals.errorClass = "BAD_REQUEST";
    return res.status(status).json({ error: { code: "BAD_REQUEST", message: "Bad request" } });
  }

  // Never leak internals to the client, and never write the error's MESSAGE to the log: a Prisma message contains the
  // failing query with its arguments (e-mail addresses, names). Type, code and stack frames are enough to find the bug.
  res.locals.errorClass = "INTERNAL_ERROR";
  (req.log ?? logger).error({ err: describeError(err), errorClass: "INTERNAL_ERROR" }, "unhandled error");
  res
    .status(500)
    .json({
      error: { code: "INTERNAL_ERROR", message: "Something went wrong" },
    });
}

module.exports = { notFound, errorHandler };
