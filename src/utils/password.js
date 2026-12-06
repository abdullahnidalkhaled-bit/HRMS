const crypto = require("node:crypto");
const { passwordHashing } = require("../config/env");
const AppError = require("./AppError");

// Password hashes are stored as   scrypt$N$r$p$<salt hex>$<hash hex>
// The cost parameters travel WITH the hash, so the cost can be raised later without invalidating anybody:
// an old hash is verified with its own parameters and replaced by a stronger one at the next successful login.
//
// The first format of this project was   <salt hex>:<hash hex>   (scrypt defaults N=16384 r=8 p=1, the password
// as typed). It is still verified (never silently invalidated) and reported by needsRehash().
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
const R = 8;
const P = 1;
const MAXMEM = 256 * 1024 * 1024; // scrypt needs 128 * N * r bytes: this allows N up to 2^17 with r = 8
const MIN_LOG2N = 10;
const MAX_LOG2N = 17;

const LEGACY_PARAMS = { N: 16384, r: 8, p: 1 };
const LEGACY_FORMAT = /^([0-9a-f]{32}):([0-9a-f]{128})$/;

const current = () => ({ N: 2 ** passwordHashing.log2N, r: R, p: P });

// ---- bounded concurrency ------------------------------------------------------------------------
// scrypt runs on the libuv thread pool (4 threads shared with files and DNS) and needs tens of MiB each. An
// unbounded flood of logins would queue without limit and starve the whole process. So: at most `concurrency`
// hashes at once, at most `queueLimit` waiting, and everything beyond that is refused at once with 503.
function createLimiter({ concurrency, queueLimit }) {
  const waiting = [];
  const stats = { active: 0, maxActive: 0, queued: 0, maxQueued: 0, completed: 0, rejected: 0 };

  const start = (task, resolve, reject) => {
    stats.active += 1;
    stats.maxActive = Math.max(stats.maxActive, stats.active);
    task().then(resolve, reject).finally(() => {
      stats.active -= 1;
      stats.completed += 1;
      const next = waiting.shift();
      stats.queued = waiting.length;
      if (next) start(next.task, next.resolve, next.reject);
    });
  };

  function run(task) {
    return new Promise((resolve, reject) => {
      if (stats.active < concurrency) return start(task, resolve, reject);
      if (waiting.length >= queueLimit) {
        stats.rejected += 1;
        const busy = new AppError(503, "SERVICE_BUSY", "The server is busy, try again in a moment");
        busy.retryAfterSeconds = 2;
        return reject(busy);
      }
      waiting.push({ task, resolve, reject });
      stats.queued = waiting.length;
      stats.maxQueued = Math.max(stats.maxQueued, stats.queued);
    });
  }

  return { run, stats };
}

const limiter = createLimiter(passwordHashing);

const scrypt = (password, salt, { N, r, p }) =>
  limiter.run(
    () =>
      new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, KEY_LENGTH, { N, r, p, maxmem: MAXMEM }, (err, key) => (err ? reject(err) : resolve(key)));
      }),
  );

// ---- parsing --------------------------------------------------------------------------------------
// Returns { N, r, p, salt, hash, normalize } or null. It never throws: a stored value that cannot be understood
// means "wrong password", not a 500.
function parse(stored) {
  if (typeof stored !== "string") return null;

  const legacy = LEGACY_FORMAT.exec(stored);
  if (legacy) {
    return { ...LEGACY_PARAMS, salt: Buffer.from(legacy[1], "hex"), hash: Buffer.from(legacy[2], "hex"), normalize: false, legacy: true };
  }

  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const [, rawN, rawR, rawP, saltHex, hashHex] = parts;
  if (![rawN, rawR, rawP].every((value) => /^[1-9][0-9]{0,9}$/.test(value))) return null;

  const N = Number(rawN);
  const r = Number(rawR);
  const p = Number(rawP);
  const log2N = Math.log2(N);
  if (!Number.isInteger(log2N) || log2N < MIN_LOG2N || log2N > MAX_LOG2N) return null;
  if (r < 1 || r > 16 || p < 1 || p > 4) return null;
  if (128 * r * (N + p + 2) > MAXMEM) return null; // what OpenSSL really needs (V and B arrays); exceeding it throws
  if (!/^(?:[0-9a-f]{2}){8,64}$/.test(saltHex)) return null;
  if (!new RegExp(`^[0-9a-f]{${KEY_LENGTH * 2}}$`).test(hashHex)) return null;

  return { N, r, p, salt: Buffer.from(saltHex, "hex"), hash: Buffer.from(hashHex, "hex"), normalize: true, legacy: false };
}

// Passwords are compared in NFKC form so that the same password typed on different keyboards or devices
// ("é" as one character or as e + accent) is one password. Hashes of the first format were made without it.
const prepare = (password, normalize) => (normalize ? password.normalize("NFKC") : password);

// ---- public API ---------------------------------------------------------------------------------
async function hashPassword(password) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const params = current();
  const key = await scrypt(prepare(password, true), salt, params);
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString("hex")}$${key.toString("hex")}`;
}

// true / false. Throws ONLY the 503 AppError of an overloaded server; a malformed or unsupported stored hash is false.
async function verifyPassword(password, stored) {
  const parsed = parse(stored);
  if (!parsed) return false;

  const actual = await scrypt(prepare(password, parsed.normalize), parsed.salt, parsed);
  return actual.length === parsed.hash.length && crypto.timingSafeEqual(actual, parsed.hash);
}

// True when the stored hash is in the first format or was made with a cheaper cost than today's setting.
function needsRehash(stored) {
  const parsed = parse(stored);
  if (!parsed) return false;
  const wanted = current();
  return parsed.legacy || parsed.N < wanted.N || parsed.r < wanted.r || parsed.p < wanted.p;
}

module.exports = { hashPassword, verifyPassword, needsRehash, createLimiter, hashingStats: limiter.stats };
