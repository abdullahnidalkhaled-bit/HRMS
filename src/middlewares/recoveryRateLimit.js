const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const { logger } = require("../config/logger");
const { limiterLogger, tooManyRequests } = require("../utils/rateLimitResponse");
const { KvRateLimitStore } = require("../utils/rateLimitStore");

const { ipKeyGenerator } = rateLimit;

const TOO_MANY_MESSAGE = "Too many requests, try again later";

// Limits for the password-reset endpoints (they are public, and one of them sends e-mail):
//   ipForgot    all "forgot password" requests of one address
//   emailForgot "forgot password" requests for one e-mail address from one address (also counted for addresses
//               that do not exist, so the limiter itself reveals nothing)
//   ipReset     reset attempts of one address (guessing a token is hopeless at 256 bits, this is about load)
// The same store, fail-closed policy and 429 format as the login limiters.
function createRecoveryRateLimit({ kv, config, secret, log = logger }) {
  const fingerprint = (value) => crypto.createHmac("sha256", secret).update(`recovery-rate-limit\0${value}`).digest("base64url");
  const clientIp = (req) => ipKeyGenerator(req.ip ?? "unknown");
  const limiter = (prefix, limit, keyGenerator) =>
    rateLimit({
      windowMs: config.windowSeconds * 1000,
      limit,
      standardHeaders: false,
      legacyHeaders: false,
      keyGenerator,
      handler: tooManyRequests(TOO_MANY_MESSAGE),
      logger: limiterLogger(log),
      store: new KvRateLimitStore({ kv, prefix, log }),
    });

  return {
    ipForgot: limiter("rl:forgot:ip:", config.requestLimit * 3, (req) => clientIp(req)),
    emailForgot: limiter("rl:forgot:email:", config.requestLimit, (req) => `${clientIp(req)}|${fingerprint(req.body.email)}`),
    ipReset: limiter("rl:reset:ip:", config.requestLimit * 4, (req) => clientIp(req)),
  };
}

module.exports = { createRecoveryRateLimit };
