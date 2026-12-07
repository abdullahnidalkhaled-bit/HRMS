const { logger } = require("../config/logger");
const AppError = require("./AppError");
const { describeError } = require("./safeError");

// A tiny key/value layer with expiry. Everything the rate limiters need goes through it, so the
// same logic runs on a per-process Map (development, tests, a single instance) or on Redis
// (shared by every instance). All methods are async, all TTLs are in milliseconds.
//
//   incr(key, ttlMs, { refresh })  -> { count, ttlMs }   atomic; TTL set on creation, or reset when refresh
//   decr(key, ttlMs)                                      never goes below 0
//   get(key) -> string | null      ttl(key) -> ms | null
//   set(key, value, ttlMs)         setIfAbsent(key, value, ttlMs) -> boolean
//   del(...keys)

function createMemoryKv({ now = Date.now, sweepIntervalMs = 60_000 } = {}) {
  const entries = new Map(); // key -> { value, expiresAt }

  const live = (key) => {
    const entry = entries.get(key);
    if (entry && entry.expiresAt <= now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };

  const sweeper = setInterval(() => {
    for (const key of entries.keys()) live(key);
  }, sweepIntervalMs);
  sweeper.unref();

  return {
    async incr(key, ttlMs, { refresh = false } = {}) {
      const entry = live(key);
      if (!entry) {
        entries.set(key, { value: 1, expiresAt: now() + ttlMs });
        return { count: 1, ttlMs };
      }
      entry.value = Number(entry.value) + 1;
      if (refresh) entry.expiresAt = now() + ttlMs;
      return { count: entry.value, ttlMs: entry.expiresAt - now() };
    },

    async decr(key, ttlMs) {
      const entry = live(key);
      if (!entry) entries.set(key, { value: 0, expiresAt: now() + ttlMs });
      else entry.value = Math.max(0, Number(entry.value) - 1);
    },

    async get(key) {
      const entry = live(key);
      return entry ? String(entry.value) : null;
    },

    async ttl(key) {
      const entry = live(key);
      return entry ? entry.expiresAt - now() : null;
    },

    async set(key, value, ttlMs) {
      entries.set(key, { value, expiresAt: now() + ttlMs });
    },

    async setIfAbsent(key, value, ttlMs) {
      if (live(key)) return false;
      entries.set(key, { value, expiresAt: now() + ttlMs });
      return true;
    },

    async del(...keys) {
      for (const key of keys) entries.delete(key);
    },

    close() {
      clearInterval(sweeper);
      entries.clear();
    },
  };
}

// `client` is an ioredis instance (or anything with the same multi/set/get/pttl/del surface).
// Every compound operation runs in MULTI/EXEC, so it is atomic across application instances.
function createRedisKv(client) {
  const exec = async (transaction) => {
    const results = await transaction.exec();
    if (!results) throw new Error("Redis transaction was aborted");
    return results.map(([error, value]) => {
      if (error) throw error;
      return value;
    });
  };

  return {
    async incr(key, ttlMs, { refresh = false } = {}) {
      const out = refresh
        ? await exec(client.multi().incr(key).pexpire(key, ttlMs).pttl(key))
        : await exec(client.multi().set(key, "0", "PX", ttlMs, "NX").incr(key).pttl(key));
      const count = refresh ? out[0] : out[1];
      let remaining = out[2];
      if (remaining < 0) {
        // The key exists without an expiry (it must never happen): give it one so it cannot live forever.
        await client.pexpire(key, ttlMs);
        remaining = ttlMs;
      }
      return { count, ttlMs: remaining };
    },

    async decr(key, ttlMs) {
      const out = await exec(client.multi().set(key, "0", "PX", ttlMs, "NX").decr(key));
      if (out[1] < 0) await client.set(key, "0", "XX", "KEEPTTL");
    },

    async get(key) {
      return client.get(key);
    },

    async ttl(key) {
      const remaining = await client.pttl(key);
      return remaining >= 0 ? remaining : null;
    },

    async set(key, value, ttlMs) {
      await client.set(key, value, "PX", ttlMs);
    },

    async setIfAbsent(key, value, ttlMs) {
      return (await client.set(key, value, "PX", ttlMs, "NX")) === "OK";
    },

    async del(...keys) {
      if (keys.length) await client.del(...keys);
    },

    close() {
      return client.quit();
    },
  };
}

// Adapter so express-rate-limit can count in the KV layer. localKeys is false: the counters live
// outside this process, and every limiter must use its own prefix.
class KvRateLimitStore {
  constructor({ kv, prefix, log = logger }) {
    this.kv = kv;
    this.prefix = prefix;
    this.log = log;
    this.localKeys = false;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  async increment(key) {
    const { count, ttlMs } = await this.guard(() => this.kv.incr(this.prefix + key, this.windowMs));
    return { totalHits: count, resetTime: new Date(Date.now() + ttlMs) };
  }

  async decrement(key) {
    await this.guard(() => this.kv.decr(this.prefix + key, this.windowMs));
  }

  async resetKey(key) {
    await this.guard(() => this.kv.del(this.prefix + key));
  }

  // Store failures are logged with their cause but surface to the client as a generic 503.
  async guard(operation) {
    try {
      return await operation();
    } catch (err) {
      this.log.error({ err: describeError(err), prefix: this.prefix }, "[rate-limit] store error");
      throw new AppError(503, "SERVICE_UNAVAILABLE", "Service temporarily unavailable");
    }
  }
}

module.exports = { createMemoryKv, createRedisKv, KvRateLimitStore };
