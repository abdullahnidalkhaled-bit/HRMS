// A tiny key/value layer with expiry, kept in the memory of this process. Everything the rate limiters need goes through it.
// All methods are async, all TTLs are in milliseconds.
//
//   incr(key, ttlMs, { refresh })  -> { count, ttlMs }   TTL set on creation, or reset when refresh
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

// Adapter so express-rate-limit can count in the KV layer. localKeys is false and every limiter must use its own prefix.
class KvRateLimitStore {
  constructor({ kv, prefix }) {
    this.kv = kv;
    this.prefix = prefix;
    this.localKeys = false;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  async increment(key) {
    const { count, ttlMs } = await this.kv.incr(this.prefix + key, this.windowMs);
    return { totalHits: count, resetTime: new Date(Date.now() + ttlMs) };
  }

  async decrement(key) {
    await this.kv.decr(this.prefix + key, this.windowMs);
  }

  async resetKey(key) {
    await this.kv.del(this.prefix + key);
  }
}

module.exports = { createMemoryKv, KvRateLimitStore };
