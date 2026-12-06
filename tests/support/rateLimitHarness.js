// In-process harness for the login rate limit tests: the REAL auth routes, validation, controller,
// service and error handler, with a fake Prisma (no database needed) and an injectable store/clock.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");

// dotenv reads ".env" from the cwd: run from an empty directory so a developer's real .env never leaks in.
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-ratelimit-")));
for (const name of ["NODE_ENV", "REDIS_URL", "TRUST_PROXY", "RATE_LIMIT_STORE"]) delete process.env[name];
Object.assign(process.env, {
  JWT_SECRET: "t".repeat(48),
  RATE_LIMIT_STORE: "memory",
  DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none_test", // never connected to: the database module is replaced below
  PASSWORD_SCRYPT_LOG2_N: "12",
});

const express = require(path.join(ROOT, "node_modules", "express"));
const { hashPassword } = require(path.join(ROOT, "src/utils/password"));

const PASSWORD = "Passw0rd1";
const users = new Map();
const fakePrisma = { user: { findUnique: async ({ where }) => users.get(where.email) ?? null } };
const dbPath = require.resolve(path.join(ROOT, "src/config/db"));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePrisma, children: [], paths: [] };

const { createAuthRouter } = require(path.join(ROOT, "src/modules/auth/auth.routes"));
const { createLoginRateLimit } = require(path.join(ROOT, "src/middlewares/loginRateLimit"));
const { createGeneralRateLimit } = require(path.join(ROOT, "src/middlewares/rateLimit"));
const { createMemoryKv, createRedisKv } = require(path.join(ROOT, "src/utils/rateLimitStore"));
const { errorHandler } = require(path.join(ROOT, "src/middlewares/errorHandler"));

const SECRET = "t".repeat(48);

// Same meaning as the production defaults (src/config/env.js), spelled out so tests don't depend on them.
const LOGIN_CONFIG = {
  ipLimit: 1000,
  ipWindowSeconds: 60,
  failureLimit: 5,
  failureWindowSeconds: 900,
  accountThreshold: 10,
  accountBackoffBaseSeconds: 30,
  accountBackoffMaxSeconds: 900,
  trustedIpDays: 30,
  failOpen: false,
};

async function seedUsers(emails) {
  const passwordHash = await hashPassword(PASSWORD);
  for (const email of emails) {
    users.set(email, { id: email, name: email, email, role: "EMPLOYEE", isActive: true, passwordHash, tokenVersion: 0, mustChangePassword: false });
  }
}

function createClock(start = 1_000_000) {
  let current = start;
  return { now: () => current, advance: (ms) => (current += ms) };
}

// Everything a test run needs: its own store, clock and servers (nothing is shared between tests).
function createTestBed({ clock = createClock() } = {}) {
  const servers = [];
  const kvs = [];

  const memoryKv = () => {
    const kv = createMemoryKv({ now: clock.now });
    kvs.push(kv);
    return kv;
  };

  // `trustProxy` mirrors the app.set("trust proxy", ...) of src/app.js.
  async function startApp({ kv, config = {}, trustProxy = false, log = { error() {} } }) {
    const app = express();
    if (trustProxy !== false) app.set("trust proxy", trustProxy);
    app.use(express.json());
    const protect = createLoginRateLimit({ kv, config: { ...LOGIN_CONFIG, ...config }, secret: SECRET, log });
    app.use("/api/auth", createAuthRouter(protect));
    app.use(errorHandler);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const url = `http://127.0.0.1:${server.address().port}`;

    // `ip` becomes the entry a trusted proxy appends to X-Forwarded-For; `forwardedFor` is sent verbatim.
    async function login(email, password, { ip, forwardedFor } = {}) {
      const headers = { "content-type": "application/json" };
      if (forwardedFor !== undefined) headers["x-forwarded-for"] = forwardedFor;
      else if (ip !== undefined) headers["x-forwarded-for"] = ip;
      const res = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers,
        body: JSON.stringify({ email, password }),
      });
      const body = await res.json();
      return { status: res.status, body, retryAfter: res.headers.get("retry-after"), headers: res.headers };
    }
    return { url, login };
  }

  async function cleanup() {
    await Promise.all(
      servers.map((s) => {
        s.closeAllConnections();
        return new Promise((resolve) => s.close(resolve));
      }),
    );
    for (const kv of kvs) kv.close();
  }

  return { clock, memoryKv, startApp, cleanup };
}

module.exports = {
  ROOT,
  PASSWORD,
  seedUsers,
  createClock,
  createTestBed,
  createGeneralRateLimit,
  createLoginRateLimit,
  createMemoryKv,
  createRedisKv,
  express,
  errorHandler,
};
