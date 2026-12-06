const rateLimit = require("express-rate-limit");
const { KvRateLimitStore } = require("../utils/rateLimitStore");

const { ipKeyGenerator } = rateLimit;

// Limits for the rest of the API (login has its own layers, see loginRateLimit.js).
//   ipLimiter    a coarse flood guard per address, mounted before authentication
//   userLimiter  the precise limit per authenticated user, mounted right after authenticate:
//                colleagues behind one office NAT do not share a budget
// If the store is unreachable these two let requests through (and log it): an outage of the
// counters must not take the whole API down. Login fails closed instead, see loginRateLimit.js.
function createGeneralRateLimit({ kv, config, log = console }) {
  const common = {
    windowMs: 60 * 1000,
    standardHeaders: true,
    legacyHeaders: false,
    passOnStoreError: true,
    message: { error: { code: "TOO_MANY_REQUESTS", message: "Too many requests, try again later" } },
  };

  const ipLimiter = rateLimit({
    ...common,
    limit: config.ipPerMinute,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? "unknown"),
    skip: (req) => req.method === "POST" && req.path === "/api/auth/login",
    store: new KvRateLimitStore({ kv, prefix: "rl:ip:", log }),
  });

  const userLimiter = rateLimit({
    ...common,
    limit: config.userPerMinute,
    keyGenerator: (req) => req.user.id,
    store: new KvRateLimitStore({ kv, prefix: "rl:user:", log }),
  });

  return { ipLimiter, userLimiter };
}

const { kv, config } = require("../config/rateLimit");

module.exports = { createGeneralRateLimit, ...createGeneralRateLimit({ kv, config }) };
