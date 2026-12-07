const { afterEach, beforeEach, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { PASSWORD, seedUsers, createTestBed, createRedisKv } = require("../support/rateLimitHarness");
const { createFakeRedis } = require("../support/fakeRedis");

const ADA = "ada@hr.test";
const BEN = "ben@hr.test";
const WRONG = "Wrong-pass1";
const NAT_EMPLOYEES = Array.from({ length: 12 }, (_, i) => `emp${i + 1}@hr.test`);

// A distinct client address per call (the entry a trusted proxy would append to X-Forwarded-For).
let counter = 0;
const freshIp = () => {
  counter += 1;
  return `10.20.${Math.floor(counter / 250)}.${(counter % 250) + 1}`;
};

const DOWN = "connect ECONNREFUSED 10.0.0.5:6379";

// A store that fails the operations `shouldFail(op, key)` selects.
const flaky = (kv, shouldFail) =>
  new Proxy(kv, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function" || prop === "close") return value;
      return (...args) =>
        shouldFail(String(prop), String(args[0])) ? Promise.reject(Object.assign(new Error(DOWN), { code: "ECONNREFUSED" })) : value.apply(target, args);
    },
  });

const TOO_MANY = { error: { code: "TOO_MANY_REQUESTS", message: "Too many attempts, try again later" } };

before(() => seedUsers([ADA, BEN, "carol@hr.test", ...NAT_EMPLOYEES]));

// The two stores the limiters can run on. Each returns a function that hands out a store for one
// "application instance": the in-memory one shares a single Map, the Redis one gives every instance
// its own client talking to the same (fake) server, which is how real instances share Redis.
const SHARED_STORES = [
  {
    label: "in-memory store",
    create: (bed) => {
      const kv = bed.memoryKv();
      return () => kv;
    },
  },
  {
    label: "Redis store (separate clients, one server)",
    create: (bed) => {
      const redis = createFakeRedis({ now: bed.clock.now });
      return () => createRedisKv(redis.createClient());
    },
  },
];

describe("login rate limiting (routes -> validation -> three layers -> controller)", () => {
  let bed;
  beforeEach(() => {
    bed = createTestBed();
  });
  afterEach(() => bed.cleanup());

  describe("legitimate users are not blocked", () => {
    test("1. ten or more successful logins from one IP are never throttled and keep the failure allowance intact", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv() });
      for (let i = 0; i < 15; i++) {
        assert.equal((await app.login(ADA, PASSWORD)).status, 200, `login ${i + 1}`);
      }
      // The 15 successes consumed nothing: five wrong passwords are still answered, the sixth is throttled.
      for (let i = 0; i < 5; i++) assert.equal((await app.login(ADA, WRONG)).status, 401);
      assert.equal((await app.login(ADA, WRONG)).status, 429);
    });

    test("1b. successful logins hand their hit back even when the explicit reset cannot run (skipSuccessfulRequests)", async () => {
      // make ONLY the reset of the IP + email counter fail, so the library's own decrement is what protects the allowance
      const kv = flaky(bed.memoryKv(), (op, key) => op === "del" && key.startsWith("rl:login:fail:"));
      const app = await bed.startApp({ kv, log: { error() {} } });
      for (let i = 0; i < 15; i++) assert.equal((await app.login(ADA, PASSWORD)).status, 200, `login ${i + 1}`);
    });

    test("2. many employees behind the same NAT address can all log in", async () => {
      for (const trustProxy of [false, 1]) {
        const app = await bed.startApp({ kv: bed.memoryKv(), trustProxy });
        for (const email of NAT_EMPLOYEES) {
          const res = await app.login(email, PASSWORD, trustProxy ? { ip: "203.0.113.7" } : {});
          assert.equal(res.status, 200, `${email} (trustProxy=${trustProxy})`);
        }
        // a typo followed by the right password is normal and harmless
        assert.equal((await app.login(NAT_EMPLOYEES[0], WRONG)).status, 401);
        assert.equal((await app.login(NAT_EMPLOYEES[0], PASSWORD)).status, 200);
      }
    });
  });

  describe("failed attempts are throttled", () => {
    test("3. repeated failures from one IP + email end in 429 with Retry-After, even for the right password", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv() });
      for (let i = 0; i < 5; i++) assert.equal((await app.login(ADA, WRONG)).status, 401);

      const blocked = await app.login(ADA, WRONG);
      assert.equal(blocked.status, 429);
      assert.deepEqual(blocked.body, TOO_MANY);
      const retryAfter = Number(blocked.retryAfter);
      assert.ok(retryAfter >= 1 && retryAfter <= 900, `Retry-After ${blocked.retryAfter}`);

      assert.equal((await app.login(ADA, PASSWORD)).status, 429, "the allowance is spent, even the right password waits");
      assert.equal((await app.login(BEN, WRONG)).status, 401, "another account from the same IP is unaffected");
    });

    test("4. distributed attempts on ONE account from many IPs are throttled, with a progressive, capped backoff", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv(), trustProxy: 1 });
      // ten attempts from ten different addresses: each address only fails once, the account threshold is 10
      for (let i = 0; i < 10; i++) assert.equal((await app.login(ADA, WRONG, { ip: freshIp() })).status, 401);
      // the 11th is the probe that starts the first cooldown
      assert.equal((await app.login(ADA, WRONG, { ip: freshIp() })).status, 401);

      const blocked = await app.login(ADA, WRONG, { ip: freshIp() });
      assert.equal(blocked.status, 429);
      assert.deepEqual(blocked.body, TOO_MANY);
      assert.equal(blocked.retryAfter, "30", "the first cooldown is the base backoff (the test clock is frozen, so exact)");
      // the right password from an address that never logged in does not skip the cooldown
      assert.equal((await app.login(ADA, PASSWORD, { ip: freshIp() })).status, 429);

      // cooldowns double and stop at the maximum: 30, 60, 120, 240, 480, 900, 900 ...
      const cooldowns = [Number(blocked.retryAfter)];
      for (let round = 0; round < 7; round++) {
        bed.clock.advance(cooldowns.at(-1) * 1000 + 1000);
        assert.equal((await app.login(ADA, WRONG, { ip: freshIp() })).status, 401, "one probe per cooldown");
        const next = await app.login(ADA, WRONG, { ip: freshIp() });
        assert.equal(next.status, 429);
        cooldowns.push(Number(next.retryAfter));
      }
      assert.deepEqual(cooldowns, [30, 60, 120, 240, 480, 900, 900, 900], "doubles, then stays at the cap");

      // never permanent: once the attacker stops, the counters are forgotten and the account is open again
      bed.clock.advance((900 + 900 + 5) * 1000);
      for (let i = 0; i < 10; i++) assert.equal((await app.login(ADA, WRONG, { ip: freshIp() })).status, 401);
    });

    test("4b. requests rejected during a cooldown do not escalate it", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv(), trustProxy: 1 });
      for (let i = 0; i < 11; i++) await app.login(ADA, WRONG, { ip: freshIp() });
      for (let i = 0; i < 40; i++) assert.equal((await app.login(ADA, WRONG, { ip: freshIp() })).status, 429);

      bed.clock.advance(31_000);
      assert.equal((await app.login(ADA, WRONG, { ip: freshIp() })).status, 401);
      const next = await app.login(ADA, WRONG, { ip: freshIp() });
      assert.equal(next.status, 429);
      assert.equal(next.retryAfter, "60", "second cooldown is 60s: the 40 rejected calls did not escalate it");
    });

    test("5. different accounts never share account-level counters", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv(), trustProxy: 1 });
      for (let i = 0; i < 11; i++) await app.login(ADA, WRONG, { ip: freshIp() });
      assert.equal((await app.login(ADA, WRONG, { ip: freshIp() })).status, 429, "ada is throttled");

      assert.equal((await app.login(BEN, PASSWORD, { ip: freshIp() })).status, 200, "ben logs in");
      for (let i = 0; i < 10; i++) assert.equal((await app.login("carol@hr.test", WRONG, { ip: freshIp() })).status, 401);
    });

    test("6. email normalization (case, surrounding spaces) cannot be used to dodge the counters", async () => {
      const variants = ["ADA@hr.test", " ada@hr.test ", "Ada@HR.TEST", "ada@hr.test", "  ADA@hr.test"];

      const sameIp = await bed.startApp({ kv: bed.memoryKv() });
      for (const email of variants) assert.equal((await sameIp.login(email, WRONG)).status, 401);
      assert.equal((await sameIp.login(ADA, WRONG)).status, 429, "five variants spent the allowance of the canonical email");

      const distributed = await bed.startApp({ kv: bed.memoryKv(), trustProxy: 1 });
      for (let i = 0; i < 11; i++) {
        await distributed.login(variants[i % variants.length], WRONG, { ip: freshIp() });
      }
      assert.equal((await distributed.login(ADA, WRONG, { ip: freshIp() })).status, 429);
    });
  });

  describe("recovery", () => {
    test("7. a successful login clears the failure state of the IP + email and of the account", async () => {
      // IP + email layer
      const single = await bed.startApp({ kv: bed.memoryKv() });
      for (let i = 0; i < 4; i++) assert.equal((await single.login(ADA, WRONG)).status, 401);
      assert.equal((await single.login(ADA, PASSWORD)).status, 200);
      for (let i = 0; i < 5; i++) assert.equal((await single.login(ADA, WRONG)).status, 401, `fresh allowance ${i + 1}`);
      assert.equal((await single.login(ADA, WRONG)).status, 429);

      // account layer: 9 distributed failures, a success, then the account has its full threshold again
      const app = await bed.startApp({ kv: bed.memoryKv(), trustProxy: 1 });
      for (let i = 0; i < 9; i++) await app.login(BEN, WRONG, { ip: freshIp() });
      assert.equal((await app.login(BEN, PASSWORD, { ip: freshIp() })).status, 200);
      for (let i = 0; i < 11; i++) assert.equal((await app.login(BEN, WRONG, { ip: freshIp() })).status, 401);
      assert.equal((await app.login(BEN, WRONG, { ip: freshIp() })).status, 429);
    });

    test("7b. the owner keeps logging in from the network they used before, while an attack throttles everyone else", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv(), trustProxy: 1 });
      const office = "203.0.113.50";
      assert.equal((await app.login(ADA, PASSWORD, { ip: office })).status, 200, "first login from the office");

      for (let i = 0; i < 11; i++) await app.login(ADA, WRONG, { ip: freshIp() });
      assert.equal((await app.login(ADA, WRONG, { ip: freshIp() })).status, 429, "the account is under attack");
      assert.equal((await app.login(ADA, PASSWORD, { ip: freshIp() })).status, 429, "an unknown address waits");
      assert.equal((await app.login(ADA, PASSWORD, { ip: office })).status, 200, "the office address is not locked out");
    });

    test("8. expired windows allow attempts again", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv() });
      for (let i = 0; i < 5; i++) await app.login(ADA, WRONG);
      assert.equal((await app.login(ADA, WRONG)).status, 429);
      bed.clock.advance(15 * 60 * 1000 + 1000);
      assert.equal((await app.login(ADA, WRONG)).status, 401, "IP + email window over");

      const perIp = await bed.startApp({ kv: bed.memoryKv(), config: { ipLimit: 3, ipWindowSeconds: 60 } });
      for (let i = 0; i < 3; i++) assert.equal((await perIp.login(ADA, PASSWORD)).status, 200);
      assert.equal((await perIp.login(ADA, PASSWORD)).status, 429, "per-IP flood guard");
      bed.clock.advance(61 * 1000);
      assert.equal((await perIp.login(ADA, PASSWORD)).status, 200, "per-IP window over");
    });
  });

  describe("shared store", () => {
    // Two application instances in front of the same store: what a Redis deployment gives you.
    const twoInstances = async (kvA, kvB, options = {}) => [
      await bed.startApp({ kv: kvA, ...options }),
      await bed.startApp({ kv: kvB, ...options }),
    ];

    for (const { label, create } of SHARED_STORES) {
      test(`9. counters are shared across instances: ${label}`, async () => {
        const kvFor = create(bed);

        // IP + email layer: 3 failures on instance 1, 2 on instance 2 -> the next one on EITHER is throttled
        const [one, two] = await twoInstances(kvFor(), kvFor());
        for (let i = 0; i < 3; i++) assert.equal((await one.login(ADA, WRONG)).status, 401);
        for (let i = 0; i < 2; i++) assert.equal((await two.login(ADA, WRONG)).status, 401);
        assert.equal((await one.login(ADA, WRONG)).status, 429);
        assert.equal((await two.login(ADA, WRONG)).status, 429);

        // account layer: 5 distributed failures per instance, the 11th attempt is the probe, the 12th is refused
        const [three, four] = await twoInstances(kvFor(), kvFor(), { trustProxy: 1 });
        for (let i = 0; i < 5; i++) await three.login(BEN, WRONG, { ip: freshIp() });
        for (let i = 0; i < 5; i++) await four.login(BEN, WRONG, { ip: freshIp() });
        assert.equal((await three.login(BEN, WRONG, { ip: freshIp() })).status, 401, "the probe");
        assert.equal((await four.login(BEN, WRONG, { ip: freshIp() })).status, 429, "seen by the other instance");

        // a restarted instance (new process, same store) still knows
        const [restarted] = await twoInstances(kvFor(), kvFor());
        assert.equal((await restarted.login(ADA, WRONG)).status, 429);
      });
    }

    test("9b. per-process memory stores do NOT share state (why production needs REDIS_URL)", async () => {
      const [one, two] = await twoInstances(bed.memoryKv(), bed.memoryKv());
      for (let i = 0; i < 5; i++) assert.equal((await one.login(ADA, WRONG)).status, 401);
      for (let i = 0; i < 5; i++) assert.equal((await two.login(ADA, WRONG)).status, 401);
      assert.equal((await one.login(ADA, WRONG)).status, 429, "each instance only knows its own 5");
      const [restarted] = await twoInstances(bed.memoryKv(), bed.memoryKv());
      assert.equal((await restarted.login(ADA, WRONG)).status, 401, "and a restart forgets everything");
    });
  });

  describe("no account enumeration", () => {
    test("10. unknown and known accounts get the same answers and are throttled alike", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv() });
      const known = await app.login(ADA, WRONG);
      const unknown = await app.login("nobody@hr.test", WRONG);
      assert.equal(known.status, 401);
      assert.equal(unknown.status, 401);
      assert.deepEqual(known.body, unknown.body);
      assert.deepEqual(known.body, { error: { code: "INVALID_CREDENTIALS", message: "Invalid email or password" } });

      // both run into the same wall after the same number of attempts, with identical bodies
      for (let i = 1; i < 5; i++) {
        await app.login(ADA, WRONG);
        await app.login("nobody@hr.test", WRONG);
      }
      const knownBlocked = await app.login(ADA, WRONG);
      const unknownBlocked = await app.login("nobody@hr.test", WRONG);
      assert.equal(knownBlocked.status, 429);
      assert.equal(unknownBlocked.status, 429);
      assert.deepEqual(knownBlocked.body, unknownBlocked.body);
      assert.deepEqual(Object.keys(knownBlocked.body), ["error"]);
      assert.deepEqual(Object.keys(knownBlocked.body.error), ["code", "message"]);

      // distributed layer: an unknown email is throttled exactly like a real one
      const distributed = await bed.startApp({ kv: bed.memoryKv(), trustProxy: 1 });
      for (let i = 0; i < 11; i++) {
        await distributed.login("ghost@hr.test", WRONG, { ip: freshIp() });
        await distributed.login(BEN, WRONG, { ip: freshIp() });
      }
      const a = await distributed.login("ghost@hr.test", WRONG, { ip: freshIp() });
      const b = await distributed.login(BEN, WRONG, { ip: freshIp() });
      assert.equal(a.status, 429);
      assert.equal(b.status, 429);
      assert.deepEqual(a.body, b.body);
    });
  });

  describe("client IP cannot be spoofed", () => {
    test("11a. without a trusted proxy, X-Forwarded-For is ignored", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv(), trustProxy: false });
      for (let i = 0; i < 5; i++) {
        assert.equal((await app.login(ADA, WRONG, { forwardedFor: freshIp() })).status, 401);
      }
      assert.equal((await app.login(ADA, WRONG, { forwardedFor: freshIp() })).status, 429, "six different claimed IPs, one real client");
    });

    test("11b. with one trusted proxy, only the address the proxy appended counts", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv(), trustProxy: 1 });
      // the client forges the left side of the header; the proxy appended the real address 203.0.113.9
      for (let i = 0; i < 5; i++) {
        const res = await app.login(ADA, WRONG, { forwardedFor: `${freshIp()}, 203.0.113.9` });
        assert.equal(res.status, 401);
      }
      assert.equal((await app.login(ADA, WRONG, { forwardedFor: `${freshIp()}, 203.0.113.9` })).status, 429);
      // a genuinely different client (another appended address) has its own allowance
      assert.equal((await app.login(ADA, WRONG, { forwardedFor: `${freshIp()}, 203.0.113.10` })).status, 401);
    });

    test("11c. IPv6 addresses of the same /56 are one client (rotating the host part does not help)", async () => {
      const app = await bed.startApp({ kv: bed.memoryKv(), trustProxy: 1 });
      const hosts = ["2001:db8:abcd:1200::1", "2001:db8:abcd:1200::2", "2001:db8:abcd:12ff::7", "2001:db8:abcd:1234::9", "2001:db8:abcd:1200:1::1"];
      for (const ip of hosts) assert.equal((await app.login(ADA, WRONG, { ip })).status, 401);
      assert.equal((await app.login(ADA, WRONG, { ip: "2001:db8:abcd:12aa::5" })).status, 429);
    });
  });

  describe("store failures", () => {
    const LAYERS = [
      ["per-IP layer", (op, key) => key.startsWith("rl:login:ip:")],
      ["IP + email layer", (op, key) => key.startsWith("rl:login:fail:")],
      ["account layer", (op, key) => key.startsWith("lt:")],
    ];

    for (const [layer, fails] of LAYERS) {
      test(`12. fail closed (default): ${layer} down -> 503, generic body, nothing leaked, logged`, async () => {
        const logged = [];
        const app = await bed.startApp({ kv: flaky(bed.memoryKv(), fails), log: { error: (fields, message) => logged.push({ ...fields, message }) } });
        const res = await app.login(ADA, PASSWORD);
        assert.equal(res.status, 503);
        assert.deepEqual(res.body, { error: { code: "SERVICE_UNAVAILABLE", message: "Service temporarily unavailable" } });
        assert.ok(!JSON.stringify(res.body).includes("ECONNREFUSED"));
        assert.ok(logged.some((entry) => entry.err?.code === "ECONNREFUSED"), "the cause (type and code) is logged for operators");
        assert.ok(!JSON.stringify(logged).includes("10.0.0.5"), "but never the message of the driver error: it names an internal host and port");
      });

      test(`12. fail open (LOGIN_RATE_LIMIT_FAIL_OPEN=true): ${layer} down -> login still works`, async () => {
        const app = await bed.startApp({
          kv: flaky(bed.memoryKv(), fails),
          config: { failOpen: true },
          log: { error() {} },
        });
        assert.equal((await app.login(ADA, WRONG)).status, 401);
        assert.equal((await app.login(ADA, PASSWORD)).status, 200);
      });
    }

    test("12. a store failure while clearing counters after a successful login does not fail the login", async () => {
      const logged = [];
      const kv = flaky(bed.memoryKv(), (op) => op === "del" || op === "set");
      const app = await bed.startApp({ kv, log: { error: (fields, message) => logged.push({ ...fields, message }) } });
      assert.equal((await app.login(ADA, PASSWORD)).status, 200);
      assert.ok(logged.some((entry) => entry.message.includes("could not reset login counters")));
      assert.ok(!JSON.stringify(logged).includes("10.0.0.5"), "no driver message in the log");
    });
  });
});
