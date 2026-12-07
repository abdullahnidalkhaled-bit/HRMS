// Express 5 already forwards a promise a handler returns, when it rejects, to the error handler, and a synchronous throw as
// well, so a controller no longer NEEDS this wrapper. It stays because every controller imports it, and it adds one thing
// Express does not do: a handler that returns something that is not a promise (a plain function) does not break it.
module.exports = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
