const { describe, test, after } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryKv, createRedisKv } = require("../../src/utils/rateLimitStore");
const { createFakeRedis } = require("../support/fakeRedis");

// One set of expectations, three stores:
//   - the in-memory store (fake clock),
//   - the Redis store on top of a Redis stand-in (fake clock),
//   - the Redis store on a REAL Redis, only when TEST_REDIS_URL is set (real clock, short TTLs).
//     TEST_REDIS_URL=redis://127.0.0.1:6379 npm test
// `advance(ms)` moves the fake clock or really waits, so the same assertions work everywhere.
const TTL = 200;

function fakeClock() {
  let current = 1_000_000;
  return { now: () => current, advance: async (ms) => void (current += ms) };
}

const SUBJECTS = [
  {
    label: "in-memory store",
    create: () => {
      const clock = fakeClock();
      return { kv: createMemoryKv({ now: clock.now }), advance: clock.advance, done: () => {} };
    },
  },
  {
    label: "Redis store (stand-in server)",
    create: () => {
      const clock = fakeClock();
      return { kv: createRedisKv(createFakeRedis({ now: clock.now }).createClient()), advance: clock.advance, done: () => {} };
    },
  },
];

if (process.env.TEST_REDIS_URL) {
  SUBJECTS.push({
    label: "Redis store (REAL Redis from TEST_REDIS_URL)",
    create: () => {
      const Redis = require("ioredis");
      const client = new Redis(process.env.TEST_REDIS_URL);
      return {
        kv: createRedisKv(client),
        advance: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        done: () => client.quit(),
      };
    },
  });
}

let keyCounter = 0;
const uniqueKey = () => `contract:${process.pid}:${Date.now()}:${(keyCounter += 1)}`;

for (const { label, create } of SUBJECTS) {
  describe(`key/value contract: ${label}`, () => {
    const subject = create();
    const { kv, advance } = subject;
    after(() => (kv.close ? kv.close() : undefined) && subject.done());

    test("incr counts up, sets the TTL once and does not refresh it by default", async () => {
      const key = uniqueKey();
      const first = await kv.incr(key, TTL);
      assert.equal(first.count, 1);
      assert.ok(first.ttlMs > 0 && first.ttlMs <= TTL);

      await advance(120);
      const second = await kv.incr(key, TTL);
      assert.equal(second.count, 2);
      assert.ok(second.ttlMs < first.ttlMs, "the window keeps running");

      await advance(120); // 240ms after the first hit: the original window is over
      assert.equal((await kv.incr(key, TTL)).count, 1, "a new window starts");
    });

    test("incr with refresh extends the TTL on every call", async () => {
      const key = uniqueKey();
      await kv.incr(key, TTL, { refresh: true });
      await advance(150);
      const again = await kv.incr(key, TTL, { refresh: true });
      assert.equal(again.count, 2);
      assert.ok(again.ttlMs > 100, `ttl was refreshed (${again.ttlMs}ms left)`);
      await advance(150);
      assert.equal((await kv.incr(key, TTL, { refresh: true })).count, 3, "still alive: 150ms after the refresh");
    });

    test("incr is atomic: concurrent calls get distinct counts", async () => {
      const key = uniqueKey();
      const results = await Promise.all(Array.from({ length: 25 }, () => kv.incr(key, 5000)));
      assert.deepEqual(results.map((r) => r.count).sort((a, b) => a - b), Array.from({ length: 25 }, (_, i) => i + 1));
    });

    test("decr lowers the count but never below zero, and never leaves a key without an expiry", async () => {
      const key = uniqueKey();
      await kv.incr(key, 5000);
      await kv.incr(key, 5000);
      await kv.decr(key, 5000);
      assert.equal(await kv.get(key), "1");
      await kv.decr(key, 5000);
      await kv.decr(key, 5000);
      assert.equal(await kv.get(key), "0", "clamped at zero");

      const absent = uniqueKey();
      await kv.decr(absent, 5000);
      assert.equal(await kv.get(absent), "0");
      assert.ok((await kv.ttl(absent)) > 0, "a key created by decr still expires");
      assert.equal((await kv.incr(absent, 5000)).count, 1, "so the next hit counts as the first");
    });

    test("set / get / ttl / del", async () => {
      const key = uniqueKey();
      assert.equal(await kv.get(key), null);
      assert.equal(await kv.ttl(key), null);

      await kv.set(key, "1", TTL);
      assert.equal(await kv.get(key), "1");
      const left = await kv.ttl(key);
      assert.ok(left > 0 && left <= TTL);

      await advance(250);
      assert.equal(await kv.get(key), null, "expired");

      await kv.set(key, "1", 5000);
      await kv.del(key);
      assert.equal(await kv.get(key), null);
      await kv.del(); // no keys: a no-op
    });

    test("setIfAbsent lets exactly one concurrent caller win", async () => {
      const key = uniqueKey();
      const results = await Promise.all(Array.from({ length: 12 }, () => kv.setIfAbsent(key, "1", 5000)));
      assert.equal(results.filter(Boolean).length, 1);

      await kv.del(key);
      assert.equal(await kv.setIfAbsent(key, "1", TTL), true);
      assert.equal(await kv.setIfAbsent(key, "1", TTL), false);
      await advance(250);
      assert.equal(await kv.setIfAbsent(key, "1", TTL), true, "free again after the TTL");
    });
  });
}
