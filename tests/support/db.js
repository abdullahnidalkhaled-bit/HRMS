// Harness for the integration tests: the REAL Express app (called through supertest, no port is opened),
// the REAL Prisma client and a REAL PostgreSQL database with the REAL migrations applied.
//
// Which database: TEST_DATABASE_URL, or the one in docker-compose.test.yml (npm run db:test:up):
//   postgresql://hr_test:hr_test@127.0.0.1:54329/hr_test
//
// Safety rules (the tests apply migrations and empty tables, so a wrong URL would be a disaster):
//   - the database name must end with "_test";
//   - the host must be local, unless ALLOW_REMOTE_TEST_DB=true (e.g. a CI service container is "localhost");
//   - every test FILE works in its own PostgreSQL schema (created by the migrations, dropped at the end),
//     so integration test files can run in parallel without touching each other's data.
// If PostgreSQL cannot be reached the tests FAIL with instructions, they are never silently skipped.
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_TEST_URL = "postgresql://hr_test:hr_test@127.0.0.1:54329/hr_test";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const HOUR = 60 * 60 * 1000;
const JWT_SECRET = "integration-test-secret-integration-test-secret";

const ctx = {};
let counter = 0;

function resolveBaseUrl() {
  const raw = process.env.TEST_DATABASE_URL || DEFAULT_TEST_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("TEST_DATABASE_URL is not a valid PostgreSQL URL");
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!/_test$/.test(database)) {
    throw new Error(
      `Refusing to run: the test database name must end with "_test" (got "${database}"). The tests apply migrations and empty tables.`,
    );
  }
  if (!LOCAL_HOSTS.has(url.hostname) && process.env.ALLOW_REMOTE_TEST_DB !== "true") {
    throw new Error(
      `Refusing to run: "${url.hostname}" is not a local host. Set ALLOW_REMOTE_TEST_DB=true only for a throw-away database.`,
    );
  }
  // On Windows every NEW connection through the name "localhost" costs about 2 s (measured: 4.3 s for the first three pool
  // connections of Prisma, against 0.14 s for 127.0.0.1), which makes the tests that stagger two requests by a few hundred
  // milliseconds flaky. A local PostgreSQL listens on 127.0.0.1, so the address is used; elsewhere the URL is used as given.
  if (process.platform === "win32" && url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

function assertReachable(url) {
  const port = Number(url.port) || 5432;
  return new Promise((resolve, reject) => {
    const fail = () =>
      reject(
        new Error(
          [
            `The PostgreSQL test database is not reachable at ${url.hostname}:${port}.`,
            "",
            "  Start the project's test database:   npm run db:test:up     (needs Docker)",
            '  or set TEST_DATABASE_URL to any PostgreSQL you can throw away (its name must end with "_test").',
            "",
            "Integration tests never skip silently: a missing database is a failure.",
          ].join("\n"),
        ),
      );
    const socket = net.connect(port, url.hostname.replace(/^\[|\]$/g, ""));
    socket.setTimeout(3000, () => {
      socket.destroy();
      fail();
    });
    socket.on("error", fail);
    socket.on("connect", () => {
      socket.destroy();
      resolve();
    });
  });
}

async function prepare(options = {}) {
  const base = resolveBaseUrl();
  await assertReachable(base);

  // One schema per test file (= per process).
  ctx.schema = `t${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
  const url = new URL(base);
  url.searchParams.set("schema", ctx.schema);
  url.searchParams.set("connection_limit", "10");

  // dotenv reads ".env" from the cwd: run from an empty directory so a developer's real .env is never used.
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hr-it-")));
  for (const name of ["REDIS_URL", "TRUST_PROXY", "ATTENDANCE_STALE_AFTER_HOURS", "ATTENDANCE_AUTO_CLOSE_AFTER_HOURS"]) {
    delete process.env[name];
  }
  // @prisma/client also loads the project's .env when it is first required, but only fills in variables that
  // are not set yet, so everything that matters is set here first.
  Object.assign(process.env, {
    NODE_ENV: "test",
    JWT_SECRET,
    RATE_LIMIT_STORE: "memory",
    RATE_LIMIT_IP_PER_MINUTE: "100000", // the tests are not about throttling (tests/security covers that)
    RATE_LIMIT_USER_PER_MINUTE: "100000",
    // Real scrypt at the production cost takes 200 ms per hash: the integration tests use a cheap cost so that creating
    // a few users does not take seconds. The default cost, the format and the limits are tested by tests/security/password.*.
    PASSWORD_SCRYPT_LOG2_N: "12",
    DATABASE_URL: url.href,
    MIGRATE_DATABASE_URL: url.href,
    ...options.env,
  });
  ctx.databaseUrl = url.href;
  ctx.baseDatabaseUrl = base.href;

  // The real migrations, applied to the empty schema. This is also what proves they work from scratch.
  const migrate = spawnSync(process.execPath, [path.join(ROOT, "node_modules/prisma/build/index.js"), "migrate", "deploy"], {
    cwd: ROOT,
    env: process.env,
    encoding: "utf8",
  });
  if (migrate.status !== 0) {
    throw new Error(
      [
        "Could not prepare the PostgreSQL test database (applying the migrations failed).",
        "Check the credentials in TEST_DATABASE_URL, or use the project's disposable database:  npm run db:test:up",
        "",
        migrate.stdout,
        migrate.stderr,
      ].join("\n"),
    );
  }

  ctx.prisma = require(path.join(ROOT, "src/config/db"));
  ctx.service = require(path.join(ROOT, "src/modules/attendance/attendance.service"));
  ctx.createToken = require(path.join(ROOT, "src/utils/token")).createToken;
  ctx.hashPassword = require(path.join(ROOT, "src/utils/password")).hashPassword;
  ctx.api = require("supertest")(require(path.join(ROOT, "src/app")));
}

// If preparing fails half way (migration error, client not generated...), the schema that was already created is
// removed, so a broken setup cannot leave debris in the test database.
async function start(options) {
  try {
    await prepare(options);
  } catch (err) {
    await dropSchemaQuietly();
    throw err;
  }
}

async function dropSchemaQuietly() {
  if (!ctx.schema) return;
  try {
    if (ctx.prisma) {
      await ctx.prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${ctx.schema}" CASCADE`);
      await ctx.prisma.$disconnect();
      return;
    }
    // The Prisma client could not even be loaded: the Prisma CLI can still run the statement.
    spawnSync(
      process.execPath,
      [path.join(ROOT, "node_modules/prisma/build/index.js"), "db", "execute", "--stdin", "--schema", path.join(ROOT, "prisma", "schema.prisma")],
      { cwd: ROOT, env: process.env, input: `DROP SCHEMA IF EXISTS "${ctx.schema}" CASCADE;`, encoding: "utf8" },
    );
  } catch {
    // best effort: the original error is the one that matters
  }
}

async function stop() {
  if (!ctx.prisma) return dropSchemaQuietly();
  await ctx.prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${ctx.schema}" CASCADE`);
  await ctx.prisma.$disconnect();
}

async function reset() {
  await ctx.prisma.$executeRawUnsafe('TRUNCATE "AuditLog", "Attendance", "User", "OrgUnit" RESTART IDENTITY CASCADE');
}

// Creates a user and a valid token for it. With `password` the user can really log in.
async function createUser(role = "EMPLOYEE", orgUnitId = null, { password, isActive = true, name } = {}) {
  counter += 1;
  const user = await ctx.prisma.user.create({
    data: {
      name: name ?? `${role} ${counter}`,
      email: `${role.toLowerCase()}${counter}@hr.test`,
      passwordHash: password ? await ctx.hashPassword(password) : "not-a-real-hash",
      role,
      orgUnitId,
      isActive,
    },
  });
  return { ...user, password, token: ctx.createToken(user) };
}

const startOfUtcDay = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

// Inserts a session directly. Times are relative to now: `checkedInHoursAgo`, and `workedHours` when it is closed.
async function seedSession(user, { checkedInHoursAgo, workedHours = null, autoClosed = false, now = Date.now() }) {
  const checkInAt = new Date(Math.floor(now - checkedInHoursAgo * HOUR));
  return ctx.prisma.attendance.create({
    data: {
      userId: user.id,
      workDate: startOfUtcDay(checkInAt),
      checkInAt,
      checkOutAt: workedHours === null ? null : new Date(checkInAt.getTime() + workedHours * HOUR),
      autoClosed,
    },
  });
}

// One request through the real app. `user` may be null (anonymous). Returns the supertest response.
function req(user, method, route, body) {
  let r = ctx.api[method.toLowerCase()](route);
  if (user) r = r.set("Authorization", `Bearer ${user.token}`);
  if (body !== undefined) r = r.send(body);
  return r;
}

// Same, with a raw token, returning { status, body }.
async function call(token, method, route, body) {
  let r = ctx.api[method.toLowerCase()](route);
  if (token) r = r.set("Authorization", `Bearer ${token}`);
  if (body !== undefined) r = r.send(body);
  const res = await r;
  return { status: res.status, body: res.body };
}

// A token for the user as the database knows them NOW (after a password change, a role change... the version moved on).
async function freshToken(user) {
  return ctx.createToken(await ctx.prisma.user.findUnique({ where: { id: user.id } }));
}

const rows = (userId) => ctx.prisma.attendance.findMany({ where: { userId }, orderBy: { checkInAt: "asc" } });

// Everything the API can change, as one string: compare before/after to prove a refused request changed nothing.
async function snapshot() {
  const { prisma } = ctx;
  return JSON.stringify({
    users: await prisma.user.findMany({ orderBy: { id: "asc" } }),
    units: await prisma.orgUnit.findMany({ orderBy: { id: "asc" } }),
    attendance: await prisma.attendance.findMany({ orderBy: { id: "asc" } }),
    audit: await prisma.auditLog.findMany({ orderBy: { id: "asc" } }),
  });
}

module.exports = {
  DEFAULT_TEST_URL,
  ctx,
  HOUR,
  JWT_SECRET,
  start,
  stop,
  reset,
  createUser,
  freshToken,
  seedSession,
  req,
  call,
  rows,
  snapshot,
};
