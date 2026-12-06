// A minimal in-memory stand-in for the ioredis calls that createRedisKv uses. It follows Redis
// semantics (string values, SET PX/NX/XX/KEEPTTL, PTTL -2/-1, MULTI/EXEC) and many clients can
// share one "server", which is how the tests model several application instances.
// It is NOT a Redis server: the same contract tests also run against a real Redis when
// TEST_REDIS_URL is set (see kv.contract.test.js).
function createFakeRedis({ now = Date.now } = {}) {
  const data = new Map(); // key -> { value: string, expiresAt: number | null }

  const live = (key) => {
    const entry = data.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= now()) {
      data.delete(key);
      return undefined;
    }
    return entry;
  };

  const step = (key, delta) => {
    const entry = live(key);
    const next = (entry ? Number(entry.value) : 0) + delta;
    data.set(key, { value: String(next), expiresAt: entry ? entry.expiresAt : null });
    return next;
  };

  const commands = {
    get: (key) => live(key)?.value ?? null,
    set: (key, value, ...options) => {
      let px = null;
      let nx = false;
      let xx = false;
      let keepTtl = false;
      for (let i = 0; i < options.length; i++) {
        const option = String(options[i]).toUpperCase();
        if (option === "PX") px = Number(options[++i]);
        else if (option === "NX") nx = true;
        else if (option === "XX") xx = true;
        else if (option === "KEEPTTL") keepTtl = true;
        else throw new Error(`fake redis: unsupported SET option ${option}`);
      }
      const existing = live(key);
      if ((nx && existing) || (xx && !existing)) return null;
      let expiresAt = null;
      if (px !== null) expiresAt = now() + px;
      else if (keepTtl && existing) expiresAt = existing.expiresAt;
      data.set(key, { value: String(value), expiresAt });
      return "OK";
    },
    incr: (key) => step(key, 1),
    decr: (key) => step(key, -1),
    pexpire: (key, ms) => {
      const entry = live(key);
      if (!entry) return 0;
      entry.expiresAt = now() + Number(ms);
      return 1;
    },
    pttl: (key) => {
      const entry = live(key);
      if (!entry) return -2;
      return entry.expiresAt === null ? -1 : entry.expiresAt - now();
    },
    del: (...keys) => keys.filter((key) => live(key) && data.delete(key)).length,
  };

  function createClient() {
    const client = { quit: async () => "OK" };
    for (const [name, run] of Object.entries(commands)) {
      client[name] = async (...args) => run(...args);
    }
    client.multi = () => {
      const queue = [];
      const transaction = {
        exec: async () =>
          queue.map(([name, args]) => {
            try {
              return [null, commands[name](...args)];
            } catch (error) {
              return [error, null];
            }
          }),
      };
      for (const name of Object.keys(commands)) {
        transaction[name] = (...args) => {
          queue.push([name, args]);
          return transaction;
        };
      }
      return transaction;
    };
    return client;
  }

  return { createClient, size: () => data.size };
}

module.exports = { createFakeRedis };
