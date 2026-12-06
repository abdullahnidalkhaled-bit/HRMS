// Starts the REAL application (src/server.js) in a child process with an explicit, minimal environment, and captures
// what it writes: the structured log lines (pino writes one JSON object per line to stdout) and stderr.
//
// Why a child process: pino writes to file descriptor 1 directly, so the logs of an in-process app cannot be captured,
// and the production-only code paths (HTTPS enforcement, TLS checks) are decided when src/config/env.js is loaded.
// The child runs in an empty directory so a developer's real .env is never read.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const SERVER_JS = path.join(ROOT, "src", "server.js");

const EMPTY_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "hr-ops-"));
process.on("exit", () => fs.rmSync(EMPTY_CWD, { recursive: true, force: true }));

// Everything the application reads from the environment is removed first, so a test starts from a known state.
const APP_VARIABLES =
  /^(JWT_|PASSWORD_|LOG_|METRICS_|COMPANY_|ORG_|DATABASE_|MIGRATE_|REDIS_|RATE_|TRUST_|LOGIN_|ATTENDANCE_|MAIL_|KEEP_|SHUTDOWN_|HSTS_|HEADER_|REQUEST_|PUBLIC_|CORS_|TOKEN_|SEED_|PORT$|NODE_ENV$)/;

// @prisma/client loads the project's ".env" whenever it is required - wherever the process runs - but only fills in
// variables that are NOT defined yet. Defining every documented variable (as blank = "use the default") keeps a developer's
// real .env out of these tests.
const DOCUMENTED = [
  ...new Set(
    [...fs.readFileSync(path.join(ROOT, ".env.example"), "utf8").matchAll(/^#?([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]),
  ),
];

function childEnv(vars = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (APP_VARIABLES.test(name)) delete env[name];
  return {
    ...env,
    ...Object.fromEntries(DOCUMENTED.map((name) => [name, ""])),
    NODE_ENV: "development",
    MAIL_TRANSPORT: "none", // a blank value is not accepted for this one
    JWT_SECRET: "o".repeat(48),
    // unreachable on purpose unless a test passes a real database: the probes must answer without one
    DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:1/none?sslmode=require",
    JWT_ISSUER: "hrms-ops-test",
    JWT_AUDIENCE: "hrms-api-ops-test",
    PASSWORD_SCRYPT_LOG2_N: "12",
    ...vars,
  };
}

// The settings production needs (see src/config/env.js): public host, a shared rate limit store, TLS to the database.
const PRODUCTION = {
  NODE_ENV: "production",
  PUBLIC_HOST: "hr.example.com",
  RATE_LIMIT_STORE: "memory",
};

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// The child grabs the http.Server that Express creates (server.js does not export it), reports what Node ended up
// with, and can be told through stdin to raise the events a real deployment raises (real signals are unusable on
// Windows: process.kill(pid, "SIGTERM") terminates the process without running any handler).
const CHILD = `
const http = require("node:http");
let srv;
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) { srv = this; return listen.apply(this, args); };
require(${JSON.stringify(SERVER_JS)});
srv.on("listening", () => console.log("READY " + JSON.stringify({
  port: srv.address().port,
  keepAliveTimeout: srv.keepAliveTimeout,
  headersTimeout: srv.headersTimeout,
  requestTimeout: srv.requestTimeout,
})));
process.stdin.setEncoding("utf8");
process.stdin.on("data", (text) => {
  for (const command of text.split("\\n").filter(Boolean)) {
    if (command === "uncaught") setImmediate(() => { throw new Error("boom for ada@example.com"); });
    else if (command === "unhandled") Promise.reject(new Error("rejected for ada@example.com"));
    else process.emit(command); // "SIGTERM", "SIGINT"
  }
});
`;

async function startApp(vars = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ["-e", CHILD], {
    cwd: EMPTY_CWD,
    env: childEnv({ PORT: String(port), ...vars }),
    stdio: ["pipe", "pipe", "pipe"],
  });

  const app = { stdout: "", stderr: "", logs: [], exited: null };
  const exit = new Promise((resolve) =>
    child.once("exit", (code, signal) => {
      app.exited = { code, signal };
      resolve(app.exited);
    }),
  );
  app.exit = exit;

  let pending = "";
  child.stdout.on("data", (chunk) => {
    app.stdout += chunk;
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      try {
        app.logs.push(JSON.parse(line));
      } catch {
        // not a log line
      }
    }
  });
  child.stderr.on("data", (chunk) => (app.stderr += chunk));

  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server not ready: ${app.stderr}\n${app.stdout}`)), 15000);
    const look = () => {
      const match = app.stdout.match(/^READY (.*)$/m);
      if (match) {
        clearTimeout(timer);
        resolve(JSON.parse(match[1]));
      }
    };
    child.stdout.on("data", look);
    exit.then(({ code }) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}): ${app.stderr}`));
    });
  });

  Object.assign(app, info, {
    url: `http://127.0.0.1:${info.port}`,
    send: (command) => child.stdin.write(`${command}\n`),
    // Waits until a log line matching the predicate was written.
    async waitForLog(predicate, ms = 5000) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const found = app.logs.find(predicate);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`no matching log line within ${ms} ms. Logs: ${JSON.stringify(app.logs.map((l) => l.msg))}`);
    },
    stop() {
      if (app.exited) return Promise.resolve(app.exited);
      child.stdin.destroy();
      child.kill();
      return exit;
    },
  });
  return app;
}

module.exports = { ROOT, EMPTY_CWD, PRODUCTION, childEnv, freePort, startApp };
