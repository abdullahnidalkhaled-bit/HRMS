const AppError = require("./AppError");

// The `handler` of every express-rate-limit limiter of the project. A refused request is answered by the ERROR HANDLER like any
// other error (one body shape with the request id, errorClass for the request log line) instead of by an ad-hoc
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

module.exports = { tooManyRequests };
