const AppError = require("./AppError");
const { describeError } = require("./safeError");

// The `handler` of every express-rate-limit limiter of the project. A refused request is answered by the ERROR HANDLER like any
// other error (one body shape with the request id, errorClass for the logs and the metrics) instead of by an ad-hoc
// res.status(429).json(...) of the limiter. Retry-After says when the window resets (at least one second).
//
// The wording is the caller's: the login limiters say "attempts", the others "requests"; neither says which counter was hit nor
// how many attempts are left.
function tooManyRequests(message) {
  return (req, res, next) => {
    const resetTime = req.rateLimit?.resetTime;
    const seconds = resetTime ? Math.ceil((resetTime.getTime() - Date.now()) / 1000) : 1;
    next(new AppError(429, "TOO_MANY_REQUESTS", message, undefined, { retryAfterSeconds: Math.max(1, seconds) }));
  };
}

// The `logger` option of express-rate-limit. Without it the library writes to console.error, with the error and its stack, when
// it lets a request through because the store failed (fail-open) or when a decrement fails. Here those lines go through the
// project's logger as a structured entry that carries describeError(err) (type, code, frames) and never a message.
function limiterLogger(log) {
  return {
    error: (err, message) => log.error({ err: describeError(err) }, message),
    warn: (err, message) => (log.warn ?? log.error).call(log, { err: describeError(err) }, message),
  };
}

module.exports = { tooManyRequests, limiterLogger };
