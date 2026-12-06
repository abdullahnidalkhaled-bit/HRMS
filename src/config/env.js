require("dotenv").config();

const net = require("node:net");

const {
  JWT_SECRET,
  PORT,
  TOKEN_TTL_SECONDS,
  NODE_ENV,
  PUBLIC_HOST,
  CORS_ORIGINS,
  REDIS_URL,
  DATABASE_URL,
} = process.env;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET is required and must be at least 32 characters");
}

// Prisma would only complain at the first query, long after the server started listening.
if (!DATABASE_URL || !/^postgres(?:ql)?:[/][/]/.test(DATABASE_URL)) {
  throw new Error("DATABASE_URL is required and must be a postgresql:// URL (see .env.example)");
}

// Node truncates server timeouts to 32 bits (2**32 + 1000 silently becomes 1000).
const MAX_INT = 2 ** 31 - 1;

// Reads a positive integer from the environment: digits with optional single underscores
// between groups ("30_000"). Anything else stops the startup, because Node silently ignores a
// non-numeric server timeout, which leaves the server without any Slowloris protection.
function parsePositiveInt(name, fallback, unit, max = MAX_INT) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;

  const value = /^\d+(_\d+)*$/.test(raw) ? Number(raw.replace(/_/g, "")) : NaN;
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new Error(
      `${name} must be a positive integer${unit ? ` (${unit})` : ""} up to ${max}, got "${raw}"`,
    );
  }
  return value;
}

const parseMs = (name, fallback) => parsePositiveInt(name, fallback, "ms");

function parseBoolean(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be "true" or "false", got "${raw}"`);
}

const isProduction = NODE_ENV === "production";

// The value shipped in .env.example is public: a production server must never run with it.
if (isProduction && /^change-?me/i.test(JWT_SECRET)) {
  throw new Error("JWT_SECRET still has the placeholder value from .env.example: generate a real secret");
}

// Needed to build the HTTPS redirect target safely (never trust the Host header for it).
if (isProduction && !PUBLIC_HOST) {
  throw new Error("PUBLIC_HOST is required when NODE_ENV=production");
}

// ---- Trusted proxies ------------------------------------------------------------------------
// Decides what req.ip is, and req.ip is the key of every IP based rate limit.
//   TRUST_PROXY=1            one reverse proxy in front (Caddy, Nginx, one load balancer)  <- default in production
//   TRUST_PROXY=2            two proxies in a row (e.g. CDN -> load balancer -> app)
//   TRUST_PROXY=10.0.0.0/8   only these proxy addresses are trusted (list, CIDR, loopback, linklocal, uniquelocal)
//   TRUST_PROXY=false        no proxy: req.ip is the TCP peer (default outside production)
// "true" is refused on purpose: it trusts every X-Forwarded-For entry, so any client could pick its own IP.
const PROXY_KEYWORDS = new Set(["loopback", "linklocal", "uniquelocal"]);

function isProxyEntry(entry) {
  if (PROXY_KEYWORDS.has(entry)) return true;
  const [address, prefix, ...rest] = entry.split("/");
  const family = net.isIP(address);
  if (rest.length || !family) return false;
  return prefix === undefined || (/^\d+$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128));
}

function parseTrustProxy(fallback) {
  const raw = (process.env.TRUST_PROXY ?? "").trim();
  if (raw === "") return fallback;
  if (raw === "false") return false;
  if (/^\d+$/.test(raw)) return Number(raw) === 0 ? false : Number(raw);

  const entries = raw.split(",").map((entry) => entry.trim());
  if (!entries.every(isProxyEntry)) {
    throw new Error(
      `TRUST_PROXY must be a proxy hop count (e.g. 1), "false", or a comma separated list of proxy ` +
        `IPs/CIDRs (loopback, linklocal and uniquelocal also work), got "${raw}"`,
    );
  }
  return entries.join(",");
}

// ---- Rate limit storage ---------------------------------------------------------------------
// Counters must be shared by every instance, so production needs Redis (REDIS_URL). Per-process
// memory is only used when it is chosen explicitly (RATE_LIMIT_STORE=memory, single instance).
function parseRateLimitStore() {
  const chosen = (process.env.RATE_LIMIT_STORE ?? "").trim();
  if (chosen !== "" && chosen !== "memory" && chosen !== "redis") {
    throw new Error(`RATE_LIMIT_STORE must be "redis" or "memory", got "${chosen}"`);
  }

  const store = chosen || (REDIS_URL ? "redis" : isProduction ? "" : "memory");
  if (store === "") {
    throw new Error(
      "Rate limiting needs a shared store in production: set REDIS_URL (recommended), " +
        "or RATE_LIMIT_STORE=memory to accept per-process counters (safe for a single instance only)",
    );
  }
  if (store === "redis") {
    let protocol;
    try {
      protocol = new URL(REDIS_URL).protocol;
    } catch {
      protocol = null;
    }
    if (protocol !== "redis:" && protocol !== "rediss:") {
      throw new Error("REDIS_URL must be a redis:// or rediss:// URL when the Redis rate limit store is used");
    }
  }
  return store;
}

const loginRateLimit = {
  // Layer 1: every login request per IP. Generous on purpose, an office shares one address.
  ipLimit: parsePositiveInt("LOGIN_IP_LIMIT", 120),
  ipWindowSeconds: parsePositiveInt("LOGIN_IP_WINDOW_SECONDS", 60),
  // Layer 2: FAILED logins per IP + email. Successful logins do not consume it.
  failureLimit: parsePositiveInt("LOGIN_FAILURE_LIMIT", 5),
  failureWindowSeconds: parsePositiveInt("LOGIN_FAILURE_WINDOW_SECONDS", 900),
  // Layer 3: attempts per account from ANY address. After the threshold only one attempt is
  // admitted per cooldown; the cooldown doubles from base up to max. Never a permanent lockout.
  accountThreshold: parsePositiveInt("LOGIN_ACCOUNT_THRESHOLD", 10),
  accountBackoffBaseSeconds: parsePositiveInt("LOGIN_ACCOUNT_BACKOFF_BASE_SECONDS", 30),
  accountBackoffMaxSeconds: parsePositiveInt("LOGIN_ACCOUNT_BACKOFF_MAX_SECONDS", 900),
  // An address that logged in successfully is not subject to layer 3 for this long, so an
  // attacker cannot lock a legitimate employee out of their usual network.
  trustedIpDays: parsePositiveInt("LOGIN_TRUSTED_IP_DAYS", 30),
  // What to do when the store is unreachable: false = refuse logins with 503 (secure default).
  failOpen: parseBoolean("LOGIN_RATE_LIMIT_FAIL_OPEN", false),
};

if (loginRateLimit.accountBackoffBaseSeconds > loginRateLimit.accountBackoffMaxSeconds) {
  throw new Error("LOGIN_ACCOUNT_BACKOFF_BASE_SECONDS must not be larger than LOGIN_ACCOUNT_BACKOFF_MAX_SECONDS");
}

// ---- Attendance policy ----------------------------------------------------------------------
// The project has no shift or working-hours rules, so these two numbers ARE the policy. The defaults
// are the audit's example (BIZ-1) and need a business decision:
//   an open session older than STALE_AFTER hours is considered forgotten (it stops blocking check-in);
//   when the system closes it, the check-out is set to check-in + AUTO_CLOSE_AFTER hours.
const MAX_POLICY_HOURS = 24 * 30;
const HOUR_MS = 60 * 60 * 1000;
const staleAfterHours = parsePositiveInt("ATTENDANCE_STALE_AFTER_HOURS", 16, "hours", MAX_POLICY_HOURS);
const autoCloseAfterHours = parsePositiveInt("ATTENDANCE_AUTO_CLOSE_AFTER_HOURS", 8, "hours", MAX_POLICY_HOURS);
if (autoCloseAfterHours > staleAfterHours) {
  throw new Error("ATTENDANCE_AUTO_CLOSE_AFTER_HOURS must not be larger than ATTENDANCE_STALE_AFTER_HOURS");
}

module.exports = {
  port: Number(PORT) || 3000,
  jwtSecret: JWT_SECRET,
  tokenTtlSeconds: Number(TOKEN_TTL_SECONDS) || 3600,
  isProduction,
  HEADER_TIMEOUT: parseMs("HEADER_TIMEOUT", 20_000),
  REQUEST_TIMEOUT: parseMs("REQUEST_TIMEOUT", 30_000),
  publicHost: PUBLIC_HOST,
  corsOrigins: (CORS_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean),
  attendance: {
    staleAfterMs: staleAfterHours * HOUR_MS,
    autoCloseAfterMs: autoCloseAfterHours * HOUR_MS,
  },
  trustProxy: parseTrustProxy(isProduction ? 1 : false),
  rateLimit: {
    store: parseRateLimitStore(),
    redisUrl: REDIS_URL,
    // Coarse flood guard per address for the rest of the API (login has its own layers).
    ipPerMinute: parsePositiveInt("RATE_LIMIT_IP_PER_MINUTE", 1000),
    // Precise limit per authenticated user, so colleagues behind one NAT do not share a budget.
    userPerMinute: parsePositiveInt("RATE_LIMIT_USER_PER_MINUTE", 300),
    login: loginRateLimit,
  },
};
