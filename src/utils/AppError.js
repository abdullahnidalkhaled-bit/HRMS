// An error whose text WE wrote, so it is safe to send to the client and to log: status = the HTTP status, code = a stable
// machine-readable identifier, message = the human-readable explanation, details = optional structured information
// (e.g. validation issues). The error handler (middlewares/errorHandler.js) turns it into the one error response of the
// system. `options.retryAfterSeconds` becomes the Retry-After header (429 and 503 answers).
class AppError extends Error {
  constructor(status, code, message, details, options = {}) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = details;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

module.exports = AppError;
