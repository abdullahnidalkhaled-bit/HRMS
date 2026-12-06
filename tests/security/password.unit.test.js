const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { runInChild } = require("../support/process");

// SEC-3: password hashing (src/utils/password.js). In-process tests use a cheap cost (2^12); the cost, the
// concurrency and the queue are also checked through the environment in child processes.
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-password-")));
Object.assign(process.env, {
  NODE_ENV: "test",
  JWT_SECRET: "t".repeat(48),
  DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none_test",
  PASSWORD_SCRYPT_LOG2_N: "12",
});
const ROOT = path.resolve(__dirname, "..", "..");
const { hashPassword, verifyPassword, needsRehash, createLimiter } = require(path.join(ROOT, "src/utils/password"));

const PASSWORD = "Correct-horse-battery-1";
const FORMAT = /^scrypt\$4096\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/;

// What the project stored before SEC-3: "<salt hex>:<hash hex>", scrypt defaults, the password exactly as typed.
function legacyHash(password) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString("hex")}:${crypto.scryptSync(password, salt, 64).toString("hex")}`;
}

// The current format with explicit parameters, for hashes "made with another cost".
function versionedHash(password, { N, r = 8, p = 1 }) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password.normalize("NFKC"), salt, 64, { N, r, p, maxmem: 256 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString("hex")}$${key.toString("hex")}`;
}

describe("SEC-3 versioned hash format", () => {
  test("a new hash is scrypt$N$r$p$salt$hash with the configured cost", async () => {
    assert.match(await hashPassword(PASSWORD), FORMAT);
  });

  test("the same password gets a different salt and hash every time, and both verify", async () => {
    const [a, b] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
    assert.notEqual(a, b);
    assert.notEqual(a.split("$")[4], b.split("$")[4], "random salt");
    assert.equal(await verifyPassword(PASSWORD, a), true);
    assert.equal(await verifyPassword(PASSWORD, b), true);
  });

  test("a wrong password, a prefix and a changed case are refused", async () => {
    const hash = await hashPassword(PASSWORD);
    for (const wrong of ["", "x", PASSWORD.slice(0, -1), `${PASSWORD} `, PASSWORD.toUpperCase(), "Correct-horse-battery-2"]) {
      assert.equal(await verifyPassword(wrong, hash), false, JSON.stringify(wrong));
    }
  });

  test("the password itself never appears in the hash", async () => {
    assert.ok(!(await hashPassword(PASSWORD)).includes(PASSWORD));
  });

  test("a hash carries ITS OWN cost: it is verified with the parameters it was made with", async () => {
    for (const N of [1024, 2048, 8192]) {
      const hash = versionedHash(PASSWORD, { N });
      assert.equal(await verifyPassword(PASSWORD, hash), true, `N=${N}`);
      assert.equal(await verifyPassword("wrong", hash), false, `N=${N} wrong password`);
    }
  });
});

describe("SEC-3 legacy hashes", () => {
  test("a first-format hash (salt:hash) still verifies, and a wrong password does not", async () => {
    const stored = legacyHash(PASSWORD);
    assert.equal(await verifyPassword(PASSWORD, stored), true);
    assert.equal(await verifyPassword("Wrong-password-1", stored), false);
  });

  test("a legacy hash of a non-ASCII password verifies with the password exactly as it was typed", async () => {
    const stored = legacyHash("pässwörd-Ünï-1");
    assert.equal(await verifyPassword("pässwörd-Ünï-1", stored), true);
  });

  test("needsRehash: legacy and cheaper hashes yes, current and stronger ones no, garbage no", async () => {
    assert.equal(needsRehash(legacyHash(PASSWORD)), true, "legacy format");
    assert.equal(needsRehash(versionedHash(PASSWORD, { N: 1024 })), true, "cheaper than N=4096");
    assert.equal(needsRehash(versionedHash(PASSWORD, { N: 4096 })), false, "exactly today's cost");
    assert.equal(needsRehash(versionedHash(PASSWORD, { N: 16384 })), false, "stronger than today's cost");
    assert.equal(needsRehash(await hashPassword(PASSWORD)), false, "a hash made now");
    for (const junk of ["", "x", null, undefined, 5, "scrypt$1$2$3"]) assert.equal(needsRehash(junk), false, String(junk));
  });
});

describe("SEC-3 malformed stored hashes", () => {
  const good = versionedHash("x", { N: 4096 });
  const [, , , , saltHex, hashHex] = good.split("$");
  const bad = {
    "empty string": "",
    "null": null,
    "undefined": undefined,
    "a number": 42,
    "an object": {},
    "an array": ["scrypt"],
    "no separators": "notahash",
    "the old placeholder": "not-a-real-hash",
    "only the prefix": "scrypt$",
    "too few fields": "scrypt$4096$8$1$ab",
    "too many fields": `${good}$extra`,
    "another algorithm": good.replace("scrypt", "bcrypt"),
    "N not a power of two": `scrypt$4097$8$1$${saltHex}$${hashHex}`,
    "N = 0": `scrypt$0$8$1$${saltHex}$${hashHex}`,
    "N below the minimum": `scrypt$512$8$1$${saltHex}$${hashHex}`,
    "N above the maximum (2^18)": `scrypt$262144$8$1$${saltHex}$${hashHex}`,
    "N astronomically large": `scrypt$${"9".repeat(40)}$8$1$${saltHex}$${hashHex}`,
    "N in exponent notation": `scrypt$1e4$8$1$${saltHex}$${hashHex}`,
    "N with a sign": `scrypt$+4096$8$1$${saltHex}$${hashHex}`,
    "N with a leading zero": `scrypt$04096$8$1$${saltHex}$${hashHex}`,
    "N with a space": `scrypt$ 4096$8$1$${saltHex}$${hashHex}`,
    "r = 0": `scrypt$4096$0$1$${saltHex}$${hashHex}`,
    "r too large": `scrypt$4096$1000$1$${saltHex}$${hashHex}`,
    "p = 0": `scrypt$4096$8$0$${saltHex}$${hashHex}`,
    "p too large": `scrypt$4096$8$99$${saltHex}$${hashHex}`,
    "needs more memory than allowed (N=2^17, r=16)": `scrypt$131072$16$1$${saltHex}$${hashHex}`,
    "salt too short": `scrypt$4096$8$1$ab$${hashHex}`,
    "salt of odd length": `scrypt$4096$8$1$${saltHex}a$${hashHex}`,
    "salt not hex": `scrypt$4096$8$1$${"z".repeat(32)}$${hashHex}`,
    "hash too short": `scrypt$4096$8$1$${saltHex}$${hashHex.slice(2)}`,
    "hash too long": `scrypt$4096$8$1$${saltHex}$${hashHex}00`,
    "hash not hex": `scrypt$4096$8$1$${saltHex}$${"g".repeat(128)}`,
    "uppercase hex": `scrypt$4096$8$1$${saltHex.toUpperCase()}$${hashHex}`,
    "empty salt and hash": "scrypt$4096$8$1$$",
    "legacy with a short hash": `${saltHex}:${hashHex.slice(0, 64)}`,
    "legacy with a short salt": `${saltHex.slice(0, 16)}:${hashHex}`,
    "legacy with uppercase hex": `${saltHex.toUpperCase()}:${hashHex.toUpperCase()}`,
    "legacy with a colon too many": `${saltHex}:${hashHex}:`,
    "a NUL byte": `${good}\u0000`,
    "a newline": `${good}\n`,
    "a huge string": "scrypt$".repeat(200_000),
  };

  for (const [label, stored] of Object.entries(bad)) {
    test(`${label}: verifyPassword is false (no exception), needsRehash is false`, async () => {
      assert.equal(await verifyPassword("anything", stored), false);
      assert.equal(await verifyPassword("", stored), false);
      assert.equal(needsRehash(stored), false);
    });
  }

  test("a refused hash costs no scrypt work (the answer is immediate, even for a 2^40 cost)", async () => {
    const startedAt = process.hrtime.bigint();
    for (let i = 0; i < 50; i += 1) await verifyPassword("x", `scrypt$${2 ** 40}$8$1$${saltHex}$${hashHex}`);
    assert.ok(Number(process.hrtime.bigint() - startedAt) / 1e6 < 200, "50 refusals took more than 200 ms");
  });

  test("the unmodified good hash in this block does verify (the fixtures are not all garbage)", async () => {
    assert.equal(await verifyPassword("x", good), true);
  });
});

describe("SEC-3 Unicode normalization (NFKC)", () => {
  const composed = "pässwörd-1"; // "ä" and "ö" as single characters
  const decomposed = composed.normalize("NFD"); // "a" + combining diaeresis...

  test("the same password typed composed or decomposed is one password", async () => {
    assert.notEqual(composed, decomposed);
    const hash = await hashPassword(composed);
    assert.equal(await verifyPassword(decomposed, hash), true);
    assert.equal(await verifyPassword(composed, await hashPassword(decomposed)), true);
  });

  test("compatibility forms collapse too (full-width letters, ligature, circled digit)", async () => {
    const hash = await hashPassword("Password-1");
    assert.equal(await verifyPassword("Ｐassword-1", hash), true, "full-width P");
    const ligature = await hashPassword("ﬁnance-1"); // "fi" ligature
    assert.equal(await verifyPassword("finance-1", ligature), true);
  });

  test("different passwords stay different", async () => {
    const hash = await hashPassword(composed);
    assert.equal(await verifyPassword("passwörd-1", hash), false, "ö vs ä");
    assert.equal(await verifyPassword(`${composed}x`, hash), false);
  });

  test("an old (legacy) hash is NOT normalized: it only matches what was typed when it was made", async () => {
    const stored = legacyHash(composed);
    assert.equal(await verifyPassword(composed, stored), true);
    assert.equal(await verifyPassword(decomposed, stored), false, "documented: normalization starts with the first rehash");
  });
});

describe("SEC-3 bounded concurrency (createLimiter)", () => {
  // tasks that finish only when the test says so
  const gate = () => {
    let release;
    const promise = new Promise((resolve) => (release = resolve));
    return { promise, release };
  };
  const settled = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

  test("at most `concurrency` run, at most `queueLimit` wait, the rest is refused at once with 503", async () => {
    const limiter = createLimiter({ concurrency: 2, queueLimit: 3 });
    const gates = Array.from({ length: 10 }, gate);
    const started = [];
    const runs = gates.map((g, i) =>
      settled(
        limiter.run(async () => {
          started.push(i);
          await g.promise;
          return i;
        }),
      ),
    );

    // nothing has been awaited yet: 2 started, 3 queued, 5 already refused
    assert.deepEqual(started, [0, 1], "only two tasks started");
    assert.equal(limiter.stats.active, 2);
    assert.equal(limiter.stats.queued, 3);
    assert.equal(limiter.stats.rejected, 5);

    const refused = await Promise.all(runs.slice(5));
    for (const outcome of refused) {
      assert.equal(outcome.error.status, 503);
      assert.equal(outcome.error.code, "SERVICE_BUSY");
      assert.ok(outcome.error.retryAfterSeconds >= 1, "tells the client when to retry");
    }

    gates.forEach((g) => g.release());
    const accepted = await Promise.all(runs.slice(0, 5));
    assert.deepEqual(accepted.map((o) => o.value), [0, 1, 2, 3, 4], "everything accepted completes, in order");
    assert.deepEqual(started, [0, 1, 2, 3, 4], "the refused tasks never started");
    assert.equal(limiter.stats.maxActive, 2, "never more than the concurrency at once");
    assert.equal(limiter.stats.maxQueued, 3);
    assert.equal(limiter.stats.active, 0);
    assert.equal(limiter.stats.queued, 0);
  });

  test("a task that throws frees its slot (no leak, the queue keeps moving)", async () => {
    const limiter = createLimiter({ concurrency: 1, queueLimit: 5 });
    const results = await Promise.all([
      settled(limiter.run(async () => Promise.reject(new Error("boom")))),
      settled(limiter.run(async () => "after the failure")),
      settled(limiter.run(async () => "and again")),
    ]);
    assert.equal(results[0].error.message, "boom");
    assert.equal(results[1].value, "after the failure");
    assert.equal(results[2].value, "and again");
    assert.equal(limiter.stats.active, 0);
  });

  test("once the queue drains, new work is accepted again (the overload is temporary)", async () => {
    const limiter = createLimiter({ concurrency: 1, queueLimit: 0 });
    const g = gate();
    const first = settled(limiter.run(() => g.promise));
    assert.equal((await settled(limiter.run(async () => 1))).error.code, "SERVICE_BUSY");
    g.release();
    await first;
    assert.equal((await settled(limiter.run(async () => 2))).value, 2);
  });

  test("with the real hashing: concurrency 1 + queue 1 means 1 runs, 1 waits and 4 of 6 get 503", () => {
    const code = `
      const { hashPassword, hashingStats } = require(${JSON.stringify(path.join(ROOT, "src/utils/password"))});
      (async () => {
        const runs = Array.from({ length: 6 }, () => hashPassword("Passw0rd-1").then(() => "ok", (e) => e.code + ":" + e.status));
        const results = await Promise.all(runs);
        console.log("RESULT " + JSON.stringify({ results, maxActive: hashingStats.maxActive, rejected: hashingStats.rejected }));
      })();`;
    const { status, stdout, stderr } = runInChild(code, { PASSWORD_HASH_CONCURRENCY: "1", PASSWORD_HASH_QUEUE_LIMIT: "1" });
    assert.equal(status, 0, stderr);
    const out = JSON.parse(stdout.split("\n").find((l) => l.startsWith("RESULT ")).slice(7));
    assert.equal(out.results.filter((r) => r === "ok").length, 2);
    assert.equal(out.results.filter((r) => r === "SERVICE_BUSY:503").length, 4);
    assert.equal(out.maxActive, 1);
    assert.equal(out.rejected, 4);
  });
});

describe("SEC-3 configuration", () => {
  const hashWith = (vars) => {
    const code = `require(${JSON.stringify(path.join(ROOT, "src/utils/password"))}).hashPassword("Passw0rd-1").then((h) => console.log("HASH " + h));`;
    return runInChild(code, vars);
  };

  test("the cost comes from PASSWORD_SCRYPT_LOG2_N and defaults to 2^16", () => {
    const custom = hashWith({ PASSWORD_SCRYPT_LOG2_N: "11" });
    assert.match(custom.stdout, /^HASH scrypt\$2048\$8\$1\$/m);
    const defaulted = hashWith({ PASSWORD_SCRYPT_LOG2_N: "" });
    assert.equal(defaulted.status, 0, defaulted.stderr);
    assert.match(defaulted.stdout, /^HASH scrypt\$65536\$8\$1\$/m, "production default cost");
  });

  test("an out-of-range cost stops the process instead of silently weakening (or exploding) the hashes", () => {
    for (const value of ["9", "18", "abc", "-1", "1.5"]) {
      const res = hashWith({ PASSWORD_SCRYPT_LOG2_N: value });
      assert.notEqual(res.status, 0, `PASSWORD_SCRYPT_LOG2_N=${value}`);
      assert.match(res.stderr, /PASSWORD_SCRYPT_LOG2_N/);
    }
  });

  test("an invalid concurrency or queue limit stops the process", () => {
    for (const vars of [{ PASSWORD_HASH_CONCURRENCY: "0" }, { PASSWORD_HASH_CONCURRENCY: "abc" }, { PASSWORD_HASH_QUEUE_LIMIT: "-5" }]) {
      const res = hashWith(vars);
      assert.notEqual(res.status, 0, JSON.stringify(vars));
      assert.match(res.stderr, /PASSWORD_HASH_/);
    }
  });
});
