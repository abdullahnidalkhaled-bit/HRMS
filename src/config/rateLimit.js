const { isProduction, rateLimit: config } = require("./env");
const { createMemoryKv, createRedisKv } = require("../utils/rateLimitStore");
const { describeError } = require("../utils/safeError");
const { logger } = require("./logger");

// The one store behind every rate limiter of this process (see README, "Rate limiting").
function createKv() {
  if (config.store === "redis") {
    const Redis = require("ioredis");
    const client = new Redis(config.redisUrl, {
      connectTimeout: 3000,
      commandTimeout: 1000, // a hung Redis must fail the request (see LOGIN_RATE_LIMIT_FAIL_OPEN), not stall it
      maxRetriesPerRequest: 1,
    });
    // Without a listener an ioredis connection error would crash the process.
    client.on("error", (err) => logger.error({ err: describeError(err) }, "[rate-limit] redis connection error"));
    return createRedisKv(client);
  }

  if (isProduction) {
    console.warn(
      "[rate-limit] RATE_LIMIT_STORE=memory in production: counters are per process and reset on restart. " +
        "Use REDIS_URL as soon as more than one instance runs.",
    );
  }
  return createMemoryKv();
}

module.exports = { kv: createKv(), config };
