const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const { logger } = require("../config/logger");
const AppError = require("../utils/AppError");
const asyncHandler = require("../utils/asyncHandler");
const { limiterLogger, tooManyRequests } = require("../utils/rateLimitResponse");
const { KvRateLimitStore } = require("../utils/rateLimitStore");
const { describeError } = require("../utils/safeError");

const { ipKeyGenerator } = rateLimit;

const TOO_MANY_MESSAGE = "Too many attempts, try again later";

// The three layers that protect POST /api/auth/login. Route order (see auth.routes.js):
//
//   ipLimiter -> validate -> failureLimiter -> accountThrottle -> controller
//
// validate() must come first: it trims and lower-cases the email, so " ADA@HR.test " and
// "ada@hr.test" are one account and cannot be used to dodge a counter.
//
//   1. ipLimiter        every login request per IP. Generous (an office shares one address).
//   2. failureLimiter   FAILED logins per IP + email. A successful login never consumes it.
//   3. accountThrottle  attempts per account from ANY address (distributed attacks): after a
//                       threshold only one attempt per cooldown is admitted, the cooldown doubles
//                       up to a maximum. It is never permanent, and an address that already logged
//                       in successfully is exempt so an attacker cannot lock the owner out.
//
// All three answer an unknown email exactly like a known one: the counters key on the submitted
// string and nothing in the 429 reveals whether the account exists or how many attempts are left.
function createLoginRateLimit({ kv, config, secret, log = logger }) {
  const failOpen = config.failOpen;

  // Keys never contain a raw email: it is hashed (HMAC) before it reaches the store.
  const fingerprint = (value) =>
    crypto.createHmac("sha256", secret).update(`login-rate-limit\0${value}`).digest("base64url");
  const clientIp = (req) => ipKeyGenerator(req.ip ?? "unknown");
  const failureKey = (req) => `${clientIp(req)}|${fingerprint(req.body.email)}`;
  const store = (prefix) => new KvRateLimitStore({ kv, prefix, log });

  // ---- 1. per IP -------------------------------------------------------------------------
  const ipLimiter = rateLimit({
    windowMs: config.ipWindowSeconds * 1000,
    limit: config.ipLimit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: tooManyRequests(TOO_MANY_MESSAGE),
    logger: limiterLogger(log),
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? "unknown"),
    store: store("rl:login:ip:"),
    passOnStoreError: failOpen,
  });

  // ---- 2. failed attempts per IP + email -------------------------------------------------
  const failureLimiter = rateLimit({
    windowMs: config.failureWindowSeconds * 1000,
    limit: config.failureLimit,
    skipSuccessfulRequests: true, // express-rate-limit gives the hit back once the response is a success
    // A 5xx (e.g. 503 SERVICE_BUSY while hashing is saturated) is the server's failure, not the user's wrong password:
    // it must not use up the budget of failed attempts, or an overload would lock legitimate users out.
    requestWasSuccessful: (req, res) => res.statusCode < 400 || res.statusCode >= 500,
    standardHeaders: false, // no RateLimit-* headers: do not publish how many attempts are left
    legacyHeaders: false,
    keyGenerator: failureKey,
    handler: tooManyRequests(TOO_MANY_MESSAGE),
    logger: limiterLogger(log),
    store: store("rl:login:fail:"),
    passOnStoreError: failOpen,
  });

  // ---- 3. per account, across addresses --------------------------------------------------
  const base = config.accountBackoffBaseSeconds * 1000;
  const max = config.accountBackoffMaxSeconds * 1000;
  // The attempt counter outlives the longest cooldown, so a throttled account keeps its history.
  const attemptsTtl = config.failureWindowSeconds * 1000 + max;
  const trustedTtl = config.trustedIpDays * 24 * 60 * 60 * 1000;

  const attemptsKey = (account) => `lt:attempts:${account}`;
  const blockKey = (account) => `lt:block:${account}`;
  const trustedKey = (account, ip) => `lt:trusted:${account}:${ip}`;
  const secondsLeft = (ms) => Math.max(1, Math.ceil((ms ?? 1000) / 1000));

  async function admit(account, ip) {
    if ((await kv.get(trustedKey(account, ip))) !== null) return { allowed: true };

    // A cooldown is running. Rejected requests are not counted, so hammering cannot escalate it.
    const blocked = await kv.ttl(blockKey(account));
    if (blocked !== null) return { allowed: false, retryAfter: secondsLeft(blocked) };

    const { count } = await kv.incr(attemptsKey(account), attemptsTtl, { refresh: true });
    if (count <= config.accountThreshold) return { allowed: true };

    // Over the threshold: this attempt is a probe that starts the next cooldown. SET NX makes
    // concurrent requests race for it, so exactly one passes.
    const cooldown = Math.min(base * 2 ** (count - config.accountThreshold - 1), max);
    if (await kv.setIfAbsent(blockKey(account), "1", cooldown)) return { allowed: true };
    return { allowed: false, retryAfter: secondsLeft(await kv.ttl(blockKey(account))) };
  }

  const accountThrottle = asyncHandler(async (req, res, next) => {
    const account = fingerprint(req.body.email);
    const ip = clientIp(req);

    let decision = { allowed: true };
    try {
      decision = await admit(account, ip);
    } catch (err) {
      // the cause is logged as type / code / frames (never the message: a driver names its host and port); the client gets a generic 503
      log.error({ err: describeError(err) }, "[rate-limit] account throttle store error");
      if (!failOpen) throw new AppError(503, "SERVICE_UNAVAILABLE", "Service temporarily unavailable");
    }

    if (!decision.allowed) {
      throw new AppError(429, "TOO_MANY_REQUESTS", TOO_MANY_MESSAGE, undefined, { retryAfterSeconds: decision.retryAfter });
    }

    // The controller calls this once the password has been verified, before it responds.
    req.loginThrottle = {
      succeeded: async () => {
        try {
          await Promise.all([
            kv.del(attemptsKey(account), blockKey(account)),
            kv.set(trustedKey(account, ip), "1", trustedTtl),
            failureLimiter.resetKey(failureKey(req)),
          ]);
        } catch (err) {
          // The login itself succeeded; failing it because a counter could not be cleared would be wrong.
          log.error({ err: describeError(err) }, "[rate-limit] could not reset login counters");
        }
      },
    };
    next();
  });

  return { ipLimiter, failureLimiter, accountThrottle };
}

module.exports = { createLoginRateLimit };
