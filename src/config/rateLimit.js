const { rateLimit: config } = require("./env");
const { createMemoryKv } = require("../utils/rateLimitStore");

// The one store behind every rate limiter of this process (see README, "Rate limiting"): the counters live in memory, so
// they are forgotten when the process restarts.
module.exports = { kv: createMemoryKv(), config };
