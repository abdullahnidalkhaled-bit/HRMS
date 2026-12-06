const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const { KvRateLimitStore } = require("../utils/rateLimitStore");

const { ipKeyGenerator } = rateLimit;

const TOO_MANY = { error: { code: "TOO_MANY_REQUESTS", message: "Too many requests, try again later" } };

// Limits for the password-reset endpoints (they are public, and one of them sends e-mail):
//   ipForgot    all "forgot password" requests of one address
//   emailForgot "forgot password" requests for one e-mail address from one address (also counted for addresses
//               that do not exist, so the limiter itself reveals nothing)
//   ipReset     reset attempts of one address (guessing a token is hopeless at 256 bits, this is about load)
// The same store, fail-closed policy and 429 format as the login limiters.
function createRecoveryRateLimit({ kv, config, secret, log = console }) {
  const fingerprint = (value) => crypto.createHmac("sha256", secret).update(`recovery-rate-limit\0${value}`).digest("base64url");
  const clientIp = (req) => ipKeyGenerator(req.ip ?? "unknown");
  const limiter = (prefix, limit, keyGenerator) =>
    rateLimit({
      windowMs: config.windowSeconds * 1000,
      limit,
      standardHeaders: false,
      legacyHeaders: false,
      keyGenerator,
      handler: (req, res) => {
        const seconds = Math.ceil((req.rateLimit.resetTime.getTime() - Date.now()) / 1000);
        res.set("Retry-After", String(Math.max(1, seconds)));
        res.status(429).json(TOO_MANY);
      },
      store: new KvRateLimitStore({ kv, prefix, log }),
    });

  return {
    ipForgot: limiter("rl:forgot:ip:", config.requestLimit * 3, (req) => clientIp(req)),
    emailForgot: limiter("rl:forgot:email:", config.requestLimit, (req) => `${clientIp(req)}|${fingerprint(req.body.email)}`),
    ipReset: limiter("rl:reset:ip:", config.requestLimit * 4, (req) => clientIp(req)),
  };
}

module.exports = { createRecoveryRateLimit };
