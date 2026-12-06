// Helpers for the timeout regression tests.
// Every scenario runs in a child process with a controlled environment and an empty working
// directory: dotenv reads ".env" from the cwd, so a developer's real .env can never leak in.
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const ENV_JS = path.join(ROOT, "src", "config", "env.js");
const SERVER_JS = path.join(ROOT, "src", "server.js");

const EMPTY_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "hr-test-"));
process.on("exit", () => fs.rmSync(EMPTY_CWD, { recursive: true, force: true }));

// Variables the app reads; removed from the inherited environment so tests start from a known state.
const APP_VARS = [
  "HEADER_TIMEOUT",
  "REQUEST_TIMEOUT",
  "NODE_ENV",
  "PUBLIC_HOST",
  "CORS_ORIGINS",
  "PORT",
  "TOKEN_TTL_SECONDS",
  "DATABASE_URL",
  "MIGRATE_DATABASE_URL",
  "REDIS_URL",
  "RATE_LIMIT_STORE",
  "RATE_LIMIT_IP_PER_MINUTE",
  "RATE_LIMIT_USER_PER_MINUTE",
  "TRUST_PROXY",
  "LOGIN_IP_LIMIT",
  "LOGIN_IP_WINDOW_SECONDS",
  "LOGIN_FAILURE_LIMIT",
  "LOGIN_FAILURE_WINDOW_SECONDS",
  "LOGIN_ACCOUNT_THRESHOLD",
  "LOGIN_ACCOUNT_BACKOFF_BASE_SECONDS",
  "LOGIN_ACCOUNT_BACKOFF_MAX_SECONDS",
  "LOGIN_TRUSTED_IP_DAYS",
  "LOGIN_RATE_LIMIT_FAIL_OPEN",
  "ATTENDANCE_STALE_AFTER_HOURS",
  "ATTENDANCE_AUTO_CLOSE_AFTER_HOURS",
  "JWT_ISSUER",
  "JWT_AUDIENCE",
  "JWT_PREVIOUS_SECRETS",
  "PASSWORD_SCRYPT_LOG2_N",
  "PASSWORD_HASH_CONCURRENCY",
  "PASSWORD_HASH_QUEUE_LIMIT",
  "PASSWORD_RESET_TTL_MINUTES",
  "PASSWORD_RESET_URL",
  "PASSWORD_RESET_MIN_RESPONSE_MS",
  "PASSWORD_RESET_LIMIT",
  "PASSWORD_RESET_WINDOW_SECONDS",
  "MAIL_TRANSPORT",
  "KEEP_ALIVE_TIMEOUT",
  "SHUTDOWN_TIMEOUT",
  "HSTS_MAX_AGE_SECONDS",
  "LOG_LEVEL",
  "METRICS_TOKEN",
  "COMPANY_TIMEZONE",
  "ORG_TREE_CACHE_SECONDS",
  "DATABASE_ALLOW_NO_TLS",
];

function childEnv(vars = {}) {
  const env = { ...process.env };
  for (const name of APP_VARS) delete env[name];
  return {
    ...env,
    JWT_SECRET: "t".repeat(48),
    // never connected to in these tests; sslmode and the issuer/audience satisfy the production-only checks
    DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none?sslmode=require",
    JWT_ISSUER: "hrms-test",
    JWT_AUDIENCE: "hrms-api-test",
    PASSWORD_SCRYPT_LOG2_N: "12",
    ...vars,
  };
}

// Loads src/config/env.js exactly as the app does and returns what it exports.
function loadConfig(vars) {
  const code = `console.log("CONFIG " + JSON.stringify(require(${JSON.stringify(ENV_JS)})))`;
  const res = spawnSync(process.execPath, ["-e", code], {
    cwd: EMPTY_CWD,
    env: childEnv(vars),
    encoding: "utf8",
  });
  const line = res.stdout.split("\n").find((l) => l.startsWith("CONFIG "));
  return {
    ok: res.status === 0,
    stderr: res.stderr,
    config: line ? JSON.parse(line.slice("CONFIG ".length)) : null,
  };
}

// Runs a snippet in a child process with the same clean environment (used to load other src modules).
function runInChild(code, vars, timeout = 15000) {
  const res = spawnSync(process.execPath, ["-e", code], {
    cwd: EMPTY_CWD,
    env: childEnv(vars),
    encoding: "utf8",
    timeout,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

// Runs the real "node src/server.js" entry point. Used to prove invalid config stops the startup.
function runServerEntry(vars) {
  const res = spawnSync(process.execPath, [SERVER_JS], {
    cwd: EMPTY_CWD,
    env: childEnv({ PORT: "0", ...vars }),
    encoding: "utf8",
    timeout: 8000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

// Starts the REAL src/server.js in a child process and reports the timeouts that Node ended up with.
// The child grabs the http.Server that Express creates (server.js does not export it) and only
// shortens Node's connection checker (30s by default) so the timing tests don't take half a minute.
const SERVER_CHILD = `
const http = require("node:http");
let srv;
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) { srv = this; return listen.apply(this, args); };
require(${JSON.stringify(SERVER_JS)});
srv.connectionsCheckingInterval = 200;
srv.on("listening", () => console.log("READY " + JSON.stringify({
  port: srv.address().port,
  headersTimeout: srv.headersTimeout,
  requestTimeout: srv.requestTimeout,
  headersTimeoutType: typeof srv.headersTimeout,
  requestTimeoutType: typeof srv.requestTimeout,
})));
`;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startServer(vars = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ["-e", SERVER_CHILD], {
    cwd: EMPTY_CWD,
    env: childEnv({ PORT: String(port), ...vars }),
  });

  let stdout = "";
  let stderr = "";
  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server not ready: ${stderr}`)), 10000);
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (d) => {
      stdout += d;
      const match = stdout.match(/^READY (.*)$/m);
      if (match) {
        clearTimeout(timer);
        resolve(JSON.parse(match[1]));
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}): ${stderr}`));
    });
  });

  return {
    ...info,
    url: `http://127.0.0.1:${info.port}`,
    stop: () =>
      new Promise((resolve) => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.once("exit", resolve);
        child.kill();
      }),
  };
}

// Opens a raw TCP connection, writes the given chunks and reports when the server closes it.
function timeUntilClosed(port, chunks, maxMs) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let response = "";
    let timedOut = false;
    const socket = net.connect(port, "127.0.0.1", () => chunks.forEach((c) => socket.write(c)));
    const timer = setTimeout(() => {
      timedOut = true;
      socket.destroy();
    }, maxMs);
    socket.on("data", (d) => (response += d));
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(timer);
      resolve({ closedAfter: timedOut ? null : Date.now() - startedAt, response });
    });
  });
}

module.exports = { ROOT, loadConfig, runInChild, runServerEntry, startServer, timeUntilClosed };
