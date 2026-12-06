// Administrative PostgreSQL access for the few tests that must create DATABASES or ROLES (prisma/db-roles.sql, the
// append-only audit trail).
//
// Why a second connection: TEST_DATABASE_URL is the ordinary, restricted test connection (a role that may use ONE test
// database). Creating a database or a role needs CREATEDB / CREATEROLE, and reading the stored password hash
// (pg_authid) needs a superuser. The tests never silently elevate that role: they use TEST_ADMIN_DATABASE_URL, which
// must be a superuser of a DISPOSABLE PostgreSQL instance, and only for the purposes listed in README ("Testing"):
//   1. creating and dropping the temporary databases and roles of one test run (names generated here, never reused);
//   2. acting as the "database owner / migration account" inside the temporary database (prisma/db-roles.sql must be
//      run by a superuser: since PostgreSQL 16 even `ALTER ROLE ... NOSUPERUSER` is refused to a role that is not one);
//   3. reading catalogs that only a superuser can read (pg_authid).
// Everything that checks what the APPLICATION may do runs through the restricted role the test created.
//
// psql is started with an argument array (never through a shell), so paths with spaces work on Windows and nothing
// can be injected through a value. Passwords travel in the PGPASSWORD environment variable of the child process,
// never in its command line, and every inherited PG* variable is removed so a developer's own settings cannot leak in.
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { DEFAULT_TEST_URL } = require("./db");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
// docker-compose.test.yml (npm run db:test:up): the container's own user "postgres" is the superuser, and the ordinary test
// role hr_test (DEFAULT_TEST_URL of tests/support/db.js) is created RESTRICTED by docker/postgres-test/01-roles.sql.
const DOCKER_DEFAULT_URL = "postgresql://postgres:hr_test@127.0.0.1:54329/postgres";
const MAINTENANCE_DATABASES = new Set(["postgres", "template1"]);
// Names that must never be created, dropped or used as a target by these tests.
const FORBIDDEN_NAMES = new Set(["postgres", "template0", "template1", "public", "hr_system", "hr_app", "hr_test"]);
const TEMP_DATABASE = /^hr_tmp_[a-z0-9_]{1,40}_test$/;
const TEMP_ROLE = /^hr_tmp_[a-z0-9_]{1,50}$/;

// ---- quoting: nothing is ever spliced into SQL without one of these --------------------------------------
function quoteIdent(name) {
  if (typeof name !== "string" || name === "" || name.includes("\0")) throw new Error("invalid SQL identifier");
  return `"${name.replace(/"/g, '""')}"`;
}
function quoteLiteral(value) {
  if (typeof value !== "string" || value.includes("\0")) throw new Error("invalid SQL literal");
  const escaped = value.replace(/'/g, "''");
  return escaped.includes("\\") ? `E'${escaped.replace(/\\/g, "\\\\")}'` : `'${escaped}'`;
}

// ---- the administrative target ---------------------------------------------------------------------------
function parseUrl(raw, variable) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${variable} is not a valid PostgreSQL URL (postgresql://user:password@host:port/database)`);
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error(`${variable} must be a postgresql:// URL`);
  }
  return url;
}

function describeTarget(url) {
  return {
    host: url.hostname,
    port: Number(url.port) || 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)) || "postgres",
  };
}

// A connection URL from its parts (the URL class does the percent-encoding; nothing is concatenated by hand).
function buildUrl({ user, password, host, port, database }) {
  const url = new URL("postgresql://localhost");
  url.username = user;
  url.password = password;
  url.hostname = host;
  url.port = String(port);
  url.pathname = `/${database}`;
  return url.href;
}

const isLocal = (host) => LOCAL_HOSTS.has(host);
const sameServer = (a, b) => a.port === b.port && (a.host === b.host || (isLocal(a.host) && isLocal(b.host)));
const looksLikeProduction = (text) => /(^|[^a-z])prod(uction)?([^a-z]|$)/i.test(text);

// Why this target must not be used, or null. Never echoes the URL (it contains a password).
function unsafeReason(target, env = process.env) {
  if (!isLocal(target.host) && env.ALLOW_REMOTE_TEST_DB !== "true") {
    return `the host "${target.host}" is not local (ALLOW_REMOTE_TEST_DB=true allows a remote THROW-AWAY instance)`;
  }
  if (/hr_system/i.test(target.database)) return "the database name contains hr_system, the application's database";
  if (looksLikeProduction(target.database) || looksLikeProduction(target.host)) {
    return "the host or the database name looks like production";
  }
  if (!MAINTENANCE_DATABASES.has(target.database) && !/_test$/.test(target.database)) {
    return `the database "${target.database}" is neither a maintenance database (postgres, template1) nor named *_test`;
  }
  for (const variable of ["DATABASE_URL", "MIGRATE_DATABASE_URL"]) {
    if (!env[variable]) continue;
    try {
      const other = describeTarget(parseUrl(env[variable], variable));
      if (sameServer(target, other) && target.database === other.database) {
        return `it is the same database as ${variable}, which the application uses`;
      }
    } catch {
      // an unparsable application URL cannot be the same target
    }
  }
  return null;
}

// TEST_ADMIN_DATABASE_URL, validated. Without it the project's own Docker instance (npm run db:test:up) is used, and
// only when TEST_DATABASE_URL is not set either: that instance's "postgres" is a superuser by construction, and the ordinary
// role it pairs with is restricted. The ordinary test role is never used as the administrator by default.
function resolveAdminTarget(env = process.env) {
  let raw = env.TEST_ADMIN_DATABASE_URL;
  if (!raw && !env.TEST_DATABASE_URL) raw = DOCKER_DEFAULT_URL;
  if (!raw) {
    throw new Error(
      [
        "TEST_ADMIN_DATABASE_URL is not set, and this test needs administrative PostgreSQL rights.",
        "  It creates (and drops) a temporary database and temporary roles, and reads the stored password hash,",
        "  which the ordinary TEST_DATABASE_URL role must not be allowed to do.",
        "  Set it to a SUPERUSER of a disposable PostgreSQL instance, for example (Git Bash):",
        "    export TEST_ADMIN_DATABASE_URL='postgresql://postgres:<password>@127.0.0.1:5432/postgres'",
        "  (a maintenance database such as postgres, or a database whose name ends with _test). See README, \"Testing\".",
        "  This test never skips silently.",
      ].join("\n"),
    );
  }
  const target = describeTarget(parseUrl(raw, "TEST_ADMIN_DATABASE_URL"));
  const reason = unsafeReason(target, env);
  if (reason) throw new Error(`Refusing to use TEST_ADMIN_DATABASE_URL: ${reason}.`);
  return target;
}

// ---- psql ----------------------------------------------------------------------------------------------
// "/c/Program Files/..." (Git Bash) is not a path a native Windows program can start: turn it into "C:/Program Files/...".
function normalizeExecutable(value) {
  let path = String(value).trim().replace(/^"(.*)"$/, "$1");
  if (process.platform === "win32") {
    const posix = /^\/([a-zA-Z])\/(.*)$/.exec(path);
    if (posix) path = `${posix[1].toUpperCase()}:/${posix[2]}`;
  }
  return path;
}

// $PSQL when it is set (an explicit setting is never second-guessed), otherwise psql from the PATH.
function findPsql(env = process.env) {
  const explicit = env.PSQL && env.PSQL.trim() !== "";
  const candidate = explicit ? normalizeExecutable(env.PSQL) : "psql";
  const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
  if (probe.status === 0) {
    const match = /(\d+)\.\d+/.exec(probe.stdout);
    const major = match ? Number(match[1]) : 0;
    if (major < 13) throw new Error(`psql ${major || "?"} is too old: prisma/db-roles.sql needs the client of PostgreSQL 13 or newer.`);
    return candidate;
  }
  throw new Error(
    [
      explicit
        ? `The PSQL environment variable points to "${candidate}", which cannot be run.`
        : "psql (the PostgreSQL command line client) was not found on the PATH, and the PSQL environment variable is not set.",
      "  prisma/db-roles.sql cannot be tested without it. Install the PostgreSQL client tools and put psql on the PATH,",
      "  or set PSQL to its full path (Git Bash: export PSQL='/c/Program Files/PostgreSQL/18/bin/psql.exe').",
      "  GitHub Actions' ubuntu runners have psql already. This test never skips silently.",
    ].join("\n"),
  );
}

const childEnv = () => {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^pg/i.test(key)) env[key] = value;
  env.PGCONNECT_TIMEOUT = "10";
  return env;
};

// A psql runner for one server. `credentials` = { user, password, database }.
function createRunner(psqlBin, target) {
  // On Windows libpq needs about 2 s to connect to "localhost" (measured: 2136 ms, against 69 ms for 127.0.0.1), and this test
  // opens a few hundred connections. Local PostgreSQL servers listen on 127.0.0.1, so that address is used instead; elsewhere
  // the host is used exactly as configured.
  const bare = target.host.replace(/^\[|\]$/g, "");
  const host = process.platform === "win32" && bare === "localhost" ? "127.0.0.1" : bare;
  return function run(credentials, args = [], input) {
    const env = childEnv();
    if (credentials.password) env.PGPASSWORD = credentials.password;
    const res = spawnSync(
      psqlBin,
      ["-X", "-q", "-A", "-t", "-w", "-h", host, "-p", String(target.port), "-U", credentials.user, "-d", credentials.database, ...args],
      { encoding: "utf8", input, env, timeout: 90_000 },
    );
    if (res.error) return { status: null, out: "", err: res.error.message };
    return { status: res.status, out: res.stdout.trim(), err: res.stderr.trim() };
  };
}

// ---- names ---------------------------------------------------------------------------------------------
// A unique suffix per test run: names cannot collide with a previous run, another test file or a real object.
const uniqueSuffix = () => `${process.pid}_${crypto.randomBytes(4).toString("hex")}`;

function assertTemporaryDatabaseName(name) {
  if (!TEMP_DATABASE.test(name) || FORBIDDEN_NAMES.has(name)) throw new Error(`refusing to touch the database "${name}": not a temporary test database`);
}
function assertTemporaryRoleName(name) {
  if (!TEMP_ROLE.test(name) || FORBIDDEN_NAMES.has(name)) throw new Error(`refusing to touch the role "${name}": not a temporary test role`);
}

// The administrative and the ordinary connection must point to the SAME server: roles are cluster-wide and the ordinary
// test database lives on it. `ordinaryUrl` is TEST_DATABASE_URL, or the Docker default when that is not set.
function assertSameServer(target, ordinaryUrl) {
  const ordinary = describeTarget(parseUrl(ordinaryUrl, "TEST_DATABASE_URL"));
  if (!sameServer(target, ordinary)) {
    throw new Error(
      `TEST_ADMIN_DATABASE_URL (${target.host}:${target.port}) and TEST_DATABASE_URL (${ordinary.host}:${ordinary.port}) must point to the same ` +
        "PostgreSQL server (roles are cluster-wide, and the ordinary test database lives on that server). TEST_DATABASE_URL defaults to the " +
        "Docker instance (127.0.0.1:54329) when it is not set.",
    );
  }
}

// ---- the whole setup ---------------------------------------------------------------------------------------
// Validates everything and returns { target, psqlBin, as, admin, scratch }. Throws an Error with instructions when the
// environment is not suitable; never returns a half-working object. `sameServerAs` overrides the ordinary URL that the
// administrative one is compared with (default: TEST_DATABASE_URL, or the Docker default).
function setupAdmin({ env = process.env, sameServerAs } = {}) {
  const target = resolveAdminTarget(env);
  const psqlBin = findPsql(env);
  assertSameServer(target, sameServerAs ?? (env.TEST_DATABASE_URL || DEFAULT_TEST_URL));
  const run = createRunner(psqlBin, target);
  const adminCredentials = { user: target.user, password: target.password, database: target.database };

  const probe = run(adminCredentials, ["-v", "ON_ERROR_STOP=1", "-c", "SELECT rolsuper::text || ',' || current_setting('server_version_num') FROM pg_roles WHERE rolname = current_user"]);
  if (probe.status !== 0) {
    throw new Error(
      `Could not connect with TEST_ADMIN_DATABASE_URL (${target.user}@${target.host}:${target.port}/${target.database}):\n  ${probe.err || "psql did not start"}\n` +
        "  Check the URL, that PostgreSQL is running, and that the role may log in (pg_hba.conf).",
    );
  }
  const [isSuper, version] = probe.out.split(",");
  if (isSuper !== "true") {
    throw new Error(
      `TEST_ADMIN_DATABASE_URL connects as "${target.user}", which is not a superuser. The test needs one (of a disposable instance): ` +
        "it creates databases and roles, runs prisma/db-roles.sql (PostgreSQL 16+ lets only a superuser run it) and reads pg_authid.",
    );
  }
  if (Number(version) < 130000) throw new Error("PostgreSQL 13 or newer is required (DROP DATABASE ... WITH (FORCE), psql :{?variable}).");

  // A connection as `credentials` (default: the administrator) to `database` (default: the administrator's database).
  const as = (overrides = {}) => {
    const credentials = { ...adminCredentials, ...overrides };
    const exec = (args, input) => run(credentials, args, input);
    const sql = (statement) => exec(["-v", "ON_ERROR_STOP=1", "-f", "-"], `${statement}\n`); // via stdin: nothing secret in a command line
    const value = (statement) => {
      const res = sql(statement);
      if (res.status !== 0) throw new Error(`${statement}\n${res.err}`);
      return res.out;
    };
    return { exec, sql, value, credentials };
  };
  const admin = as();

  const created = { databases: [], roles: [] };
  const scratch = {
    createDatabase(name) {
      assertTemporaryDatabaseName(name);
      const res = admin.sql(`CREATE DATABASE ${quoteIdent(name)}`);
      if (res.status !== 0) throw new Error(`could not create the temporary database: ${res.err}`);
      created.databases.push(name);
    },
    createRole(name, { login = false, password } = {}) {
      assertTemporaryRoleName(name);
      const attributes = `${login ? "LOGIN" : "NOLOGIN"} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`;
      const res = admin.sql(`CREATE ROLE ${quoteIdent(name)} ${attributes}${password ? ` PASSWORD ${quoteLiteral(password)}` : ""}`);
      if (res.status !== 0) throw new Error(`could not create the temporary role: ${res.err}`);
      created.roles.push(name);
    },
    // A role created by db-roles.sql (not by createRole) must be registered so that it is dropped too.
    adopt(name) {
      assertTemporaryRoleName(name);
      if (!created.roles.includes(name)) created.roles.push(name);
    },
    // Drops ONLY what this object created, whatever happened before. `privilegeDatabases`: databases that survive the
    // run (like the ordinary test database) in which the roles may hold privileges. Throws after trying everything.
    cleanup({ privilegeDatabases = [] } = {}) {
      const problems = [];
      const attempt = (label, statement, database) => {
        const res = as(database ? { database } : {}).sql(statement);
        if (res.status !== 0) problems.push(`${label}: ${res.err}`);
      };
      for (const database of [...created.databases].reverse()) {
        assertTemporaryDatabaseName(database);
        attempt(`drop database ${database}`, `DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`);
      }
      for (const role of [...created.roles].reverse()) {
        assertTemporaryRoleName(role);
        for (const database of privilegeDatabases) attempt(`drop owned by ${role} in ${database}`, `DROP OWNED BY ${quoteIdent(role)}`, database);
        attempt(`drop role ${role}`, `DROP ROLE IF EXISTS ${quoteIdent(role)}`);
      }
      created.databases.length = 0;
      created.roles.length = 0;
      if (problems.length) throw new Error(`the temporary PostgreSQL objects were NOT all removed:\n  ${problems.join("\n  ")}`);
    },
  };

  return { target, psqlBin, as, admin, scratch };
}

module.exports = {
  DOCKER_DEFAULT_URL,
  assertSameServer,
  quoteIdent,
  quoteLiteral,
  describeTarget,
  buildUrl,
  parseUrl,
  sameServer,
  unsafeReason,
  resolveAdminTarget,
  normalizeExecutable,
  findPsql,
  uniqueSuffix,
  assertTemporaryDatabaseName,
  assertTemporaryRoleName,
  setupAdmin,
};
