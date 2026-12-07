// Express 5 already forwards a promise a handler returns, when it rejects, to the error handler, and a synchronous throw as
// well, so a controller no longer NEEDS this wrapper. It stays because every controller imports it, and because it closes a
// gap Express leaves open:
//
//   next(err) reads a FALSY value (null, undefined, 0, "", false) as "no error" and the strings "route" / "router" as routing
//   commands. A handler that throws or rejects with one of them would therefore fall through to the not-found handler and answer
//   404 "Route not found" for what is a server failure (a bare `.catch(next)` does exactly that, even on Express 5).
//   Here such a value is replaced by a real Error, which the error handler classifies as unexpected: a generic 500, logged.
//
// It also accepts a handler that is not async (a plain function that returns nothing, or throws).
const isRoutingValue = (value) => !value || value === "route" || value === "router";

module.exports = (fn) => (req, res, next) =>
  new Promise((resolve) => resolve(fn(req, res, next))).catch((err) =>
    next(isRoutingValue(err) ? new Error(`a ${err === null ? "null" : typeof err} value was thrown`) : err),
  );
