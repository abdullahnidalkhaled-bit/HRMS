// Harness of the integration tests: the REAL Express app (called through built-in fetch on an ephemeral port), the REAL Prisma
// client and a REAL PostgreSQL database whose structure is the real one: prisma/schema.sql, a pg_dump snapshot of the database of the application (tables,
// constraints, partial indexes, functions, triggers), applied to a disposable schema by buildSchema().
//
// TWO DATABASE ROLES, as in a real deployment:
//   migration role   TEST_DATABASE_URL. Owns the tables, builds the test schemas from prisma/schema.sql, drops them, and
//                    builds the fixtures (ctx.prisma, h.sql, h.exec: PRIVILEGED).
//   application role a RESTRICTED role that the application itself connects with (DATABASE_URL of the app under test, ctx.appPrisma,
//                    h.runtime()). It is given its privileges by the real prisma/db-roles.sql, like in production. It is either
//                    the role of TEST_APP_DATABASE_URL (an existing restricted role, README "Testing") or, when that is not set,
//                    a TEMPORARY role this harness creates (needs CREATEROLE: the usual development superuser has it), with a
//                    random password that is never printed, valid for two hours, and dropped when the test file ends.
//                    A superuser, or the migration role itself, is never accepted as the application role.
//
// Which database: TEST_DATABASE_URL, always explicit. There is no default, so a forgotten variable can never point the tests at
// something else. Safety rules (the tests create schemas and empty tables, so a wrong URL would be a disaster):
//   - the database name must end with "_test";
//   - the host must be local, unless ALLOW_REMOTE_TEST_DB=true (only for a throw-away database);
//   - it must not be the database of the application: DATABASE_URL / MIGRATE_DATABASE_URL, from the environment or from the
//     project's .env, are compared by host, port and database name;
//   - every test FILE works in its own PostgreSQL schema (built from prisma/schema.sql, dropped at the end), so files can run in
//     parallel without touching each other's data. Nothing outside that schema is ever changed or dropped.
// If PostgreSQL cannot be reached the tests FAIL with instructions: they are never silently skipped. Credentials are never
// printed (error messages name the host and the database, not the URL).
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
// The structure of the database of the application, as a plain SQL snapshot (pg_dump, schema only): what every test schema is built from.
const SCHEMA_SQL = path.join(ROOT, "prisma", "schema.sql");
const PRISMA_CLI = path.join(ROOT, "node_modules", "prisma", "build", "index.js");
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const HOUR = 60 * 60 * 1000;
const JWT_SECRET = "integration-test-secret-integration-test-secret";

const ctx = {};
let counter = 0;

// ---- the target database: validated before anything connects -----------------------------------------------------------
const hostOf = (url) => url.hostname.replace(/^\[|\]$/g, "");
const databaseOf = (url) => decodeURIComponent(url.pathname.slice(1));
const isLocalHost = (url) => LOCAL_HOSTS.has(url.hostname) || LOCAL_HOSTS.has(hostOf(url));

// The "same server": the same port and the same host (all spellings of the local machine are one host).
function sameTarget(a, b) {
  const portA = Number(a.port) || 5432;
  const portB = Number(b.port) || 5432;
  const sameHost = hostOf(a) === hostOf(b) || (isLocalHost(a) && isLocalHost(b));
  return portA === portB && sameHost && databaseOf(a) === databaseOf(b);
}

// The databases the application itself uses: from the environment and from the project's .env (read, never loaded into the process).
function applicationTargets(env = process.env) {
  const values = [env.DATABASE_URL, env.MIGRATE_DATABASE_URL];
  try {
    const parsed = require("dotenv").parse(fs.readFileSync(path.join(ROOT, ".env")));
    values.push(parsed.DATABASE_URL, parsed.MIGRATE_DATABASE_URL);
  } catch {
    // no .env: only the environment counts
  }
  const targets = [];
  for (const value of values) {
    try {
      if (value) targets.push(new URL(value));
    } catch {
      // an unparsable application URL cannot be the same target
    }
  }
  return targets;
}

// Returns the validated base URL (a URL object) or throws an Error that never contains the URL itself.
function resolveBaseUrl(env = process.env, applications = applicationTargets(env)) {
  const raw = env.TEST_DATABASE_URL;
  if (!raw) {
    throw new Error(
      [
        "TEST_DATABASE_URL is not set. The integration tests need a PostgreSQL database that may be thrown away.",
        '  Set it to a database whose name ends with "_test", on a local server (see README, "Testing"), for example:',
        "    export TEST_DATABASE_URL='postgresql://<user>:<password>@127.0.0.1:5432/<name>_test'",
        "  The tests never skip silently, and they never fall back to another database.",
      ].join("\n"),
    );
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("TEST_DATABASE_URL is not a valid PostgreSQL URL (postgresql://user:password@host:port/database)");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw new Error("TEST_DATABASE_URL must be a postgresql:// URL");

  const database = databaseOf(url);
  if (!/_test$/.test(database)) {
    throw new Error(`Refusing to run: the test database name must end with "_test" (got "${database}"). The tests create schemas and empty tables.`);
  }
  if (!isLocalHost(url) && env.ALLOW_REMOTE_TEST_DB !== "true") {
    throw new Error(`Refusing to run: "${hostOf(url)}" is not a local host. Set ALLOW_REMOTE_TEST_DB=true only for a throw-away database.`);
  }
  if (applications.some((application) => sameTarget(url, application))) {
    throw new Error(`Refusing to run: the test database "${database}" is the database the application itself uses (DATABASE_URL / MIGRATE_DATABASE_URL).`);
  }
  // On Windows every NEW connection through the name "localhost" costs about 2 s (measured), which makes timing-sensitive tests
  // flaky. A local PostgreSQL listens on 127.0.0.1, so the address is used; elsewhere the URL is used as given.
  if (process.platform === "win32" && url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

// The OPTIONAL existing application role of the tests: TEST_APP_DATABASE_URL. It must name the very same test database as
// TEST_DATABASE_URL (so every safety rule above already holds for it), a DIFFERENT user, and carry a password. Returns the URL, or
// null when the harness has to create a temporary role. The error never contains the URL.
function resolveRuntimeUrl(env, base) {
  const raw = env.TEST_APP_DATABASE_URL;
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("TEST_APP_DATABASE_URL is not a valid PostgreSQL URL (postgresql://user:password@host:port/database)");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw new Error("TEST_APP_DATABASE_URL must be a postgresql:// URL");
  if (!sameTarget(url, base)) {
    throw new Error("Refusing to run: TEST_APP_DATABASE_URL must point at the same test database as TEST_DATABASE_URL (same host, port and database).");
  }
  if (decodeURIComponent(url.username) === decodeURIComponent(base.username)) {
    throw new Error("Refusing to run: TEST_APP_DATABASE_URL uses the same role as TEST_DATABASE_URL. The application role must be a different, restricted role.");
  }
  if (!url.username || !url.password) throw new Error("TEST_APP_DATABASE_URL needs a user and a password.");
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
            `The PostgreSQL test database is not reachable at ${hostOf(url)}:${port}.`,
            "  Start PostgreSQL, or point TEST_DATABASE_URL at a database you can throw away (its name must end with _test).",
            "  Integration tests never skip silently: a missing database is a failure.",
          ].join("\n"),
        ),
      );
    const socket = net.connect(port, hostOf(url));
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

// ---- the structure of the database -----------------------------------------------------------------------------------------
function runPrisma(args, { cwd = ROOT, env = process.env } = {}) {
  const result = spawnSync(process.execPath, [PRISMA_CLI, ...args], { cwd, env, encoding: "utf8", timeout: 180_000 });
  if (result.status !== 0) {
    const error = new Error(["`prisma " + args.join(" ") + "` failed.", result.stdout, result.stderr].join("\n"));
    error.stdout = result.stdout;
    error.stderr = result.stderr;
    throw error;
  }
  return result;
}

// Splits a pg_dump style script into its statements: a semicolon ends a statement unless it is inside a '...' string, a "..." identifier, a comment or a
// dollar-quoted body ($$...$$, $fn$...$fn$). The script is machine-generated, so these are all the quoting forms it has.
function splitStatements(text) {
  const statements = [];
  let current = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const two = text.slice(i, i + 2);
    if (two === "--") {
      const eol = text.indexOf("\n", i);
      i = eol < 0 ? n : eol; // a comment line: dropped
      continue;
    }
    if (two === "/*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n) {
        if (text[j] === c) {
          if (text[j + 1] === c) j += 2; // doubled quote: an escaped one
          else break;
        } else j += 1;
      }
      current += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "$") {
      const tag = text.slice(i, i + 64).match(/^\$[A-Za-z_]*\$/);
      if (tag) {
        const close = text.indexOf(tag[0], i + tag[0].length);
        if (close < 0) throw new Error("schema.sql: an unterminated dollar-quoted body");
        current += text.slice(i, close + tag[0].length);
        i = close + tag[0].length;
        continue;
      }
    }
    if (c === ";") {
      if (current.trim()) statements.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += c;
    i += 1;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

// Builds the structure in the schema of this test file (the one the connection's search_path points at). The schema itself is created first; the extension
// that the trigram indexes need lives in "public" (created once, by this very statement, when it is missing).
// ONE transaction (so one connection, and all or nothing): pg_dump orders the functions before the tables that an SQL function refers to, which PostgreSQL accepts only
// with check_function_bodies off for the transaction (what a restore of the dump does too).
async function buildSchema(client) {
  const all = splitStatements(fs.readFileSync(SCHEMA_SQL, "utf8"));
  // An extension lives in the DATABASE, not in the schema of this file: creating it is a change of a shared catalog (pg_extension) that the test files, which run in parallel,
  // would race for ("duplicate key" on the first run against a database that lacks it). So it takes the same cross-process lock as the roles do.
  const extensions = all.filter((statement) => /^CREATE EXTENSION\b/i.test(statement));
  const statements = all.filter((statement) => !/^CREATE EXTENSION\b/i.test(statement));
  if (extensions.length > 0) {
    await exclusiveRoleWork(async (tx) => {
      for (const statement of extensions) await tx.$executeRawUnsafe(statement);
    }, client);
  }
  await client.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`CREATE SCHEMA "${ctx.schema.replace(/"/g, '""')}"`);
      await tx.$executeRawUnsafe("SET LOCAL check_function_bodies = false");
      for (const statement of statements) await tx.$executeRawUnsafe(statement);
    },
    { timeout: 60_000, maxWait: 30_000 },
  );
}

// ---- lifecycle -------------------------------------------------------------------------------------------------------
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
  for (const name of ["COMPANY_TIMEZONE", "TOKEN_TTL_SECONDS"]) {
    delete process.env[name];
  }
  // The attendance policy is set to "" (= "use the default of the code": 16 h and 8 h), NOT deleted: @prisma/client re-reads the project's .env when the client is created and fills a
  // variable that is missing from it, so the tests would silently run with a developer's own numbers - and could not notice a change of the defaults themselves (found by the Phase 5 mutation check).
  for (const name of ["ATTENDANCE_STALE_AFTER_HOURS", "ATTENDANCE_AUTO_CLOSE_AFTER_HOURS"]) {
    process.env[name] = "";
  }
  // @prisma/client also loads the project's .env when it is first required, but only fills in variables that are not set yet,
  // so everything that matters is set here first.
  Object.assign(process.env, {
    NODE_ENV: "test",
    JWT_SECRET,
    LOG_LEVEL: "silent",
    MAIL_TRANSPORT: "none",
    RATE_LIMIT_IP_PER_MINUTE: "100000", // the tests are not about throttling
    RATE_LIMIT_USER_PER_MINUTE: "100000",
    // Real scrypt at the production cost takes 200 ms per hash: the tests use a cheap cost so that creating users stays fast.
    PASSWORD_SCRYPT_LOG2_N: "12",
    // Until the schema is migrated, both are the migration role. Once the application role exists, DATABASE_URL (the connection
    // of everything that runs the application: the app under test, the seed script in a child process) becomes the
    // RESTRICTED role; MIGRATE_DATABASE_URL stays the migration role, exactly as in a deployment.
    DATABASE_URL: url.href,
    MIGRATE_DATABASE_URL: url.href,
    ...options.env,
  });
  ctx.adminUrl = url.href;
  ctx.baseDatabaseUrl = base.href;

  // PRIVILEGED client: fixtures and assertions. It is NOT the application's client (that one is ctx.appPrisma, restricted).
  const { PrismaClient } = require("@prisma/client");
  ctx.prisma = new PrismaClient({ datasources: { db: { url: ctx.adminUrl } } });
  await buildSchema(ctx.prisma); // the real structure, from prisma/schema.sql (also what proves the snapshot works from scratch)

  await provisionApplicationRole(base);

  if (options.app !== false) {
    process.env.DATABASE_URL = ctx.runtimeUrl; // BEFORE the application loads its client
    ctx.appPrisma = require(path.join(ROOT, "src/config/db"));
    ctx.createToken = require(path.join(ROOT, "src/utils/token")).createToken;
    ctx.hashPassword = require(path.join(ROOT, "src/utils/password")).hashPassword;
    ctx.app = require(path.join(ROOT, "src/app"));
    ctx.server = http.createServer(ctx.app);
    await new Promise((resolve) => ctx.server.listen(0, "127.0.0.1", resolve));
    ctx.baseUrl = `http://127.0.0.1:${ctx.server.address().port}`;
  } else if (ctx.runtimeUrl) {
    process.env.DATABASE_URL = ctx.runtimeUrl; // nothing of the application runs, but a child process must still not get more
  }
}

// Roles and the privileges on the DATABASE (GRANT CONNECT) live in SHARED catalogs (pg_authid, pg_database) that every test file -
// a separate process, running in parallel - updates. PostgreSQL does not serialize two updates of the same catalog row: one of them
// fails with "tuple concurrently updated". Seen for real: a temporary role was left behind because its DROP failed that way. So all
// of that work (creating and dropping roles, running the grants script) takes ONE advisory lock of the test database.
const ROLE_WORK_LOCK = 4170217;
function exclusiveRoleWork(fn, client = ctx.prisma) {
  return client.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ROLE_WORK_LOCK})`;
      return fn(tx);
    },
    { timeout: 60_000, maxWait: 60_000 },
  );
}

// Gives the application a RESTRICTED role with exactly the privileges of prisma/db-roles.sql (the script of the deployment, run
// by the migration role on this test schema). Fails closed: a role that is a superuser, or the migration role, is refused.
async function provisionApplicationRole(base) {
  const external = resolveRuntimeUrl(process.env, base);
  let role;
  let password;
  if (external) {
    role = decodeURIComponent(external.username);
    password = decodeURIComponent(external.password);
  } else {
    role = `hr_it_${crypto.randomBytes(5).toString("hex")}`;
    password = crypto.randomBytes(24).toString("base64url"); // URL-safe: no quote, no character that needs escaping
  }

  // The deployment's own script, for THIS role, in THIS schema. It verifies the privileges it grants and fails if they differ.
  const script = fs.readFileSync(path.join(ROOT, "prisma", "db-roles.sql"), "utf8");
  const expires = new Date(Date.now() + 2 * HOUR).toISOString(); // a role left behind by a crash cannot be used for long
  // ONE transaction: the role (when temporary), the check that it is restricted, and its privileges. If anything fails, nothing is left.
  await exclusiveRoleWork(async (tx) => {
    if (!external) {
      try {
        await tx.$executeRawUnsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS VALID UNTIL '${expires}'`);
      } catch {
        throw new Error(
          [
            "The integration tests need a RESTRICTED application role and could not create a temporary one:",
            "  the role of TEST_DATABASE_URL lacks CREATEROLE. Either use a role that has it for TEST_DATABASE_URL (the usual development",
            "  superuser does), or create a restricted role once and give its URL in TEST_APP_DATABASE_URL (README, \"Testing\").",
            "  The tests never fall back to running the application as the migration role or as a superuser.",
          ].join("\n"),
        );
      }
    }
    const [{ powerful }] = await tx.$queryRaw`
      SELECT coalesce(bool_or(rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls), false) AS powerful
        FROM pg_roles WHERE rolname = ${role}`;
    if (powerful) throw new Error("Refusing to run: the application role of the tests has superuser, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS.");
    await tx.$queryRaw`SELECT set_config('hr.app_role', ${role}, true)`;
    await tx.$executeRawUnsafe(script);
  });
  if (!external) ctx.temporaryRole = role; // it exists only now that the transaction committed

  const runtime = new URL(base);
  runtime.username = role;
  runtime.password = password;
  runtime.searchParams.set("schema", ctx.schema);
  runtime.searchParams.set("connection_limit", "10");
  ctx.runtimeRole = role;
  ctx.runtimeUrl = runtime.href;
}

// The INTEGRITY role: a second TEMPORARY role for the tests of what PostgreSQL itself enforces (the constraint triggers: "an
// Organization keeps a unit", "an active Organization keeps an ACTIVE unit", the move of a unit between Organizations ...). Those
// tests need privileges the application role deliberately lacks - DELETE on "OrgUnit", UPDATE on "Organization" - and they must not
// get them from a superuser: a superuser would also pass for reasons that have nothing to do with the triggers (and would hide a missing
// grant). So this role has exactly SELECT, INSERT, UPDATE and DELETE on the three tables of the hierarchy (and SELECT, INSERT on the append-only
// ManagerAssignmentHistory, which the database writes on its behalf), USAGE on the test schema,
// and NO role attribute (not a superuser, no CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS), no DDL, no ownership: it is "privileged"
// only in the sense of "may write and delete rows of Organization, OrgUnit and User". Created on first use (most test files never
// need it), inside the same role-work lock as every other role, and dropped by stop().
async function provisionIntegrityRole() {
  const role = `hr_it_int_${crypto.randomBytes(5).toString("hex")}`;
  const password = crypto.randomBytes(24).toString("base64url"); // URL-safe: no quote, no character that needs escaping
  const expires = new Date(Date.now() + 2 * HOUR).toISOString(); // a role left behind by a crash cannot be used for long
  const schema = `"${ctx.schema.replace(/"/g, '""')}"`; // generated by this file (t<pid>_<hex>), quoted anyway
  await exclusiveRoleWork(async (tx) => {
    await tx.$executeRawUnsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS VALID UNTIL '${expires}'`);
    const [{ powerful }] = await tx.$queryRaw`
      SELECT coalesce(bool_or(rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls), false) AS powerful
        FROM pg_roles WHERE rolname = ${role}`;
    if (powerful) throw new Error("Refusing to run: the integrity role of the tests has a role attribute it must not have.");
    await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA ${schema} TO "${role}"`);
    await tx.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON "Organization", "OrgUnit", "User" TO "${role}"`);
    // Phase 3: a change of a MANAGER's unit makes PostgreSQL record the assignment, as the invoker: so this role may add to the history (never change or remove a row)
    await tx.$executeRawUnsafe(`GRANT SELECT, INSERT ON "ManagerAssignmentHistory" TO "${role}"`);
    // Phase 4: the same for an EMPLOYEE's unit (the employee unit history)
    await tx.$executeRawUnsafe(`GRANT SELECT, INSERT ON "EmployeeUnitHistory" TO "${role}"`);
  });
  ctx.integrityRole = role; // it exists only now that the transaction committed
  const url = new URL(ctx.baseDatabaseUrl);
  url.username = role;
  url.password = password;
  url.searchParams.set("schema", ctx.schema);
  url.searchParams.set("connection_limit", "10");
  ctx.integrityUrl = url.href;
}

// If preparing fails half way (migration error, client not generated...), the schema that was already created is removed, so a
// broken setup cannot leave debris in the test database.
async function start(options) {
  try {
    await prepare(options);
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}

async function dropSchema() {
  if (!ctx.schema) return;
  const schema = `"${ctx.schema.replace(/"/g, '""')}"`; // generated by this file (t<pid>_<hex>), quoted anyway
  if (ctx.prisma) {
    await ctx.prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    return;
  }
  // The Prisma client could not even be loaded: the Prisma CLI can still run the statement.
  spawnSync(process.execPath, [PRISMA_CLI, "db", "execute", "--stdin", "--schema", path.join(ROOT, "prisma", "schema.prisma")], {
    cwd: ROOT,
    env: process.env,
    input: `DROP SCHEMA IF EXISTS ${schema} CASCADE;`,
    encoding: "utf8",
  });
}

// The temporary roles - the application role (not an existing one from TEST_APP_DATABASE_URL, which is never touched) and the integrity
// role - go away with the test: their privileges in the test database first (DROP OWNED), then the role. Best effort: a leftover
// role expires on its own.
async function dropTemporaryRole() {
  if (!ctx.prisma) return;
  for (const key of ["temporaryRole", "integrityRole"]) {
    if (!ctx[key]) continue;
    const role = `"${ctx[key]}"`;
    try {
      await exclusiveRoleWork(async (tx) => {
        await tx.$executeRawUnsafe(`DROP OWNED BY ${role}`);
        await tx.$executeRawUnsafe(`DROP ROLE IF EXISTS ${role}`);
      });
      ctx[key] = undefined;
    } catch (err) {
      // The role has VALID UNTIL two hours after its creation, so a leftover cannot be used for long - but it is reported, not hidden.
      process.stderr.write(`harness: could not drop the temporary role ${ctx[key]}: ${String(err.meta?.message ?? err.message).split("\n")[0]}\n`);
    }
  }
}

async function stop() {
  if (ctx.server) await new Promise((resolve) => ctx.server.close(resolve));
  ctx.server = undefined;
  try {
    await dropSchema();
  } finally {
    // Every connection of the restricted role is closed before the role is dropped.
    for (const client of [ctx.appPrisma, ...(ctx.extraClients ?? [])]) if (client) await client.$disconnect().catch(() => {});
    ctx.extraClients = [];
    await dropTemporaryRole();
    if (ctx.prisma) await ctx.prisma.$disconnect();
    if (ctx.staged) ctx.staged.dispose();
  }
}

// A NEW client with its own connection pool, connected as the RESTRICTED application role (never the migration role). Tests that
// need real concurrency open several: every client is a separate database connection.
function runtimeClient(label) {
  if (!ctx.runtimeUrl) throw new Error("This test has no application role (staged tests never run the application)");
  return newClient(ctx.runtimeUrl, label);
}

// A NEW client connected as the INTEGRITY role (see provisionIntegrityRole): not a superuser, but allowed to write and DELETE rows of
// Organization, OrgUnit and User. For the tests of what the database itself enforces. Async: the role is created on first use.
async function integrityClient(label) {
  ctx.integrityProvisioning ??= provisionIntegrityRole();
  await ctx.integrityProvisioning;
  return newClient(ctx.integrityUrl, label);
}

// The same for the MIGRATION role (privileged): for what the application role may not do, such as updating an Organization.
function migrationClient(label) {
  return newClient(ctx.adminUrl, label);
}

let clientCounter = 0;
function newClient(urlText, label) {
  const { PrismaClient } = require("@prisma/client");
  const url = new URL(urlText);
  // The name PostgreSQL shows for the connections of this client (pg_stat_activity.application_name): a test can see WHICH of its
  // transactions is waiting, even though other test files use the same database at the same moment.
  const applicationName = `it-${process.pid}-${++clientCounter}${label ? `-${label}` : ""}`;
  url.searchParams.set("application_name", applicationName);
  // A pool of its own is capped like the harness's main clients: Prisma's default is 2 x CPUs + 1 (25 on a 12-core machine), and the test files run in parallel
  // against ONE server (max_connections 100 by default): with several extra clients per file the suite could run out of connection slots at random.
  if (!url.searchParams.has("connection_limit")) url.searchParams.set("connection_limit", "10");
  const client = new PrismaClient({ datasources: { db: { url: url.href } } });
  client.applicationName = applicationName;
  (ctx.extraClients ??= []).push(client);
  return client;
}

// How many backends of these clients are waiting for a lock right now (pg_stat_activity).
async function blockedBackends(clients) {
  const [{ n }] = await ctx.prisma.$queryRaw`
    SELECT count(*)::int AS n FROM pg_stat_activity
     WHERE application_name = ANY(${clients.map((c) => c.applicationName)}::text[]) AND wait_event_type = 'Lock'`;
  return n;
}

// What the test connections really are, asked of PostgreSQL itself (SELECT version(), current_user ...), for the test report.
async function environment() {
  const [admin] = await ctx.prisma.$queryRaw`
    SELECT version() AS version, current_setting('server_version_num')::int AS "versionNum", current_user AS "migrationRole",
           current_database() AS database, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS "migrationRoleIsSuperuser"`;
  const client = runtimeClient();
  const [app] = await client.$queryRaw`
    SELECT current_user AS "applicationRole", current_database() AS database, version() AS version,
           (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS "applicationRoleIsPowerful"`;
  const integrity = await integrityClient("environment");
  const [privileged] = await integrity.$queryRaw`
    SELECT current_user AS "integrityRole",
           (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS "integrityRoleIsSuperuser",
           (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS "integrityRoleIsPowerful"`;
  return { ...admin, ...app, ...privileged, temporaryApplicationRole: Boolean(ctx.temporaryRole) };
}

// The trigger that refuses a TRUNCATE of "AuditLog" - for every role, the owner included (prisma/schema.sql, docs/AUDITLOG-APPLIED-CHANGES.sql).
const AUDIT_TRUNCATE_TRIGGER = "AuditLog_no_truncate";

// TRUNCATE for FIXTURES: empties tables of THIS test's disposable schema (the search_path is the test schema, never another one), the audit trail included - which a cascade from "User",
// "OrgUnit" or "Organization" reaches as well. The trail cannot be truncated in production (the trigger above refuses it for everybody), so a fixture that must start from nothing switches
// that ONE trigger off for its own transaction - the owner may, the application role never could - and turns it back on (ALWAYS, as the schema defines it) before the transaction ends.
// A test that asserts the REFUSAL must not use this: it runs TRUNCATE directly, as the role under test.
async function truncateTables(tableList, { restartIdentity = false, client = ctx.prisma } = {}) {
  await client.$transaction(
    async (tx) => {
      const present = await tx.$queryRawUnsafe(`SELECT 1 FROM pg_trigger WHERE tgrelid = '"AuditLog"'::regclass AND tgname = $1`, AUDIT_TRUNCATE_TRIGGER);
      if (present.length > 0) await tx.$executeRawUnsafe(`ALTER TABLE "AuditLog" DISABLE TRIGGER "${AUDIT_TRUNCATE_TRIGGER}"`);
      await tx.$executeRawUnsafe(`TRUNCATE ${tableList} ${restartIdentity ? "RESTART IDENTITY " : ""}CASCADE`);
      if (present.length > 0) await tx.$executeRawUnsafe(`ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "${AUDIT_TRUNCATE_TRIGGER}"`);
    },
    { timeout: 60_000, maxWait: 30_000 },
  );
}

// Empties every table of this test's schema (never another schema: the connection's search_path is the test schema).
async function reset() {
  await truncateTables('"AuditLog", "PasswordResetToken", "Attendance", "User", "OrgUnit", "Organization"', { restartIdentity: true });
  ctx.organizationId = undefined; // the Organization of the previous test is gone
  ctx.mainUnit = undefined;
}

// A raw statement or query on this test's schema. Parameters are positional ($1, $2 ...).
const sql = (text, ...params) => ctx.prisma.$queryRawUnsafe(text, ...params);
const exec = (text, ...params) => ctx.prisma.$executeRawUnsafe(text, ...params);

// The error PostgreSQL raised - or null when the statement succeeded:
//   code        the SQLSTATE (23505 unique, 23503 foreign key, 23514 check, 23502 not null, 42501 trigger...)
//   constraint  the constraint's name, when PostgreSQL names it in the message (check and foreign-key violations do)
//   key         for a UNIQUE violation, the columns of the index, e.g. '"userId", "workDate"' (Prisma's message carries
//               PostgreSQL's DETAIL line, which has the key but not the index name)
//   message     the text
// Prisma reports a raw-query failure as P2010 with the SQLSTATE in meta, a model-API failure with its own code.
async function failure(promiseOrFn) {
  try {
    await (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn);
    return null;
  } catch (err) {
    const message = String(err.meta?.message ?? err.message ?? "");
    return {
      // raw queries carry the SQLSTATE in meta.code; the model API wraps a trigger's refusal in an "unknown request" error that has it only in its text
      code: err.meta?.code ?? err.code ?? /PostgresError \{ code: "([0-9A-Z]{5})"/.exec(message)?.[1] ?? null,
      prismaCode: err.code ?? null,
      message,
      constraint: /constraint "([^"]+)"/.exec(message)?.[1] ?? null,
      key: /Key \((.+?)\)=\(/.exec(message)?.[1] ?? null,
    };
  }
}

// ---- data builders (model API: the schema of this test must be fully migrated) -------------------------------------------------
// An OPERATIONAL Organization (its setup is complete: setupCompletedAt defaults to now) together with its first unit, in ONE transaction (the database requires a unit at
// commit). Like the Organizations that existed before subscriptions it gets the plan LEGACY_FULL and the ATTENDANCE module ACTIVATED, so that fixtures can record attendance;
// { modules: false } makes one with no plan and nothing activated (what POST /api/organizations creates).
async function createOrganization(name = `Organization ${++counter}`, unitName = "First unit", { modules = true } = {}) {
  return ctx.prisma.$transaction(async (tx) => {
    const organization = await tx.organization.create({ data: { name } });
    const unit = await tx.orgUnit.create({ data: { name: unitName, organizationId: organization.id } });
    if (modules) await grantModules(tx, organization.id);
    return { organization, unit };
  });
}

// The plan LEGACY_FULL and every optional module activated, for one Organization.
async function grantModules(db, organizationId) {
  const plan = await db.subscriptionPlan.findUnique({ where: { code: "LEGACY_FULL" } });
  await db.organizationSubscription.create({ data: { organizationId, planId: plan.id } });
  // only the modules the plan ENTITLES the organization to (an activation of any other is refused by the database: trigger OrganizationModule_activation_requires_entitlement)
  for (const module of await db.module.findMany({ where: { isActive: true, planModules: { some: { planId: plan.id, isActive: true } } } })) {
    await db.organizationModule.create({ data: { organizationId, moduleId: module.id, isEnabled: true, activatedAt: new Date() } });
  }
}

// An Organization still BEING SET UP (what POST /api/organizations creates): no unit, setupCompletedAt NULL, no plan, nothing activated.
async function createPendingOrganization(name = `Organization ${++counter}`) {
  return ctx.prisma.organization.create({ data: { name, setupCompletedAt: null } });
}

async function createOrgUnit({ organizationId, name, parentId = null }) {
  return ctx.prisma.orgUnit.create({ data: { name, parentId, organizationId } });
}

// The one Organization of an installation (Phase 1): created once per test, then reused by createUser / seedWorld.
async function useDefaultOrganization() {
  const { organization, unit } = await createOrganization("Default Organization", "Main Unit");
  ctx.organizationId = organization.id;
  ctx.mainUnit = unit;
  return organization;
}

// The installation's Organization, created on demand (with its first unit, "Main Unit") when the test has not made one.
let creatingDefaultOrganization; // single flight: concurrent createUser() calls must not create several Organizations
async function ensureDefaultOrganization() {
  if (!ctx.organizationId) {
    creatingDefaultOrganization ??= useDefaultOrganization().finally(() => {
      creatingDefaultOrganization = undefined;
    });
    await creatingDefaultOrganization;
  }
  return ctx.organizationId;
}

// Creates a user and a valid token for it. `orgUnitId` is the unit's id; its Organization is taken from the unit (or from
// `organizationId`, or the default one). With `password` the user can really log in.
// The approved rule: an ADMIN has no unit, an ACTIVE MANAGER or EMPLOYEE has one. A test that does not care which unit gets the
// Organization's first unit; to build a legacy account (inactive, no unit) pass { isActive: false }.
async function createUser(role = "EMPLOYEE", orgUnitId = null, { password, isActive = true, name, organizationId } = {}) {
  const n = ++counter; // taken NOW: callers run concurrently, and `counter` has moved on by the time the awaits below finish
  if (!orgUnitId && isActive && (role === "MANAGER" || role === "EMPLOYEE")) {
    await ensureDefaultOrganization();
    orgUnitId = ctx.mainUnit.id;
  }
  let organization = organizationId ?? (role === "SUPER_ADMIN" ? null : await ensureDefaultOrganization());
  if (orgUnitId) organization = (await ctx.prisma.orgUnit.findUnique({ where: { id: orgUnitId }, select: { organizationId: true } })).organizationId;
  const user = await ctx.prisma.user.create({
    data: {
      name: name ?? `${role} ${n}`,
      email: `${role.toLowerCase()}${n}@hr.test`,
      passwordHash: password ? await ctx.hashPassword(password) : "not-a-real-hash",
      role,
      organizationId: role === "SUPER_ADMIN" ? null : organization,
      orgUnitId,
      isActive,
    },
  });
  return { ...user, password, token: ctx.createToken ? ctx.createToken(user) : undefined };
}

const startOfUtcDay = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

// Inserts a session directly. Times are relative to now: `checkedInHoursAgo`, and `workedHours` when it is closed.
// A session written the way the service writes it, with its snapshot (Phase 5: the Organization is mandatory, and so is the unit of a session checked in since the cutover).
//   unit: undefined   the unit the employee belongs to NOW (the snapshot of a live check-in)
//         a unit      `{ id }`: the session was recorded there (a back-dated session of a unit the employee has since left)
//         null        NO unit snapshot: the shape of a session of the history, whose unit was never recorded (it must be back-dated: the database refuses it for a new session)
//   zone: the business zone the session's day is computed in (default UTC, the zone of the test application); the database computes the date, as it does for a live check-in
async function seedSession(user, { checkedInHoursAgo, workedHours = null, autoClosed = false, now = Date.now(), unit, zone = "UTC" } = {}) {
  const checkInAt = new Date(Math.floor(now - checkedInHoursAgo * HOUR));
  const account = await ctx.prisma.user.findUnique({ where: { id: user.id }, select: { organizationId: true, orgUnitId: true } });
  let workDate = startOfUtcDay(checkInAt);
  if (zone !== "UTC") {
    const [{ day }] = await ctx.prisma.$queryRaw`SELECT "hr_work_date"(${checkInAt.toISOString().slice(0, 23)}::timestamp, ${zone}) AS day`;
    workDate = day;
  }
  return ctx.prisma.attendance.create({
    data: {
      userId: user.id,
      organizationId: account.organizationId,
      orgUnitId: unit === undefined ? account.orgUnitId : (unit?.id ?? null),
      workDate,
      timeZoneSnapshot: zone, // "UTC" by default: the test application runs with the default business time zone (COMPANY_TIMEZONE is unset)
      checkInAt,
      checkOutAt: workedHours === null ? null : new Date(checkInAt.getTime() + workedHours * HOUR),
      autoClosed,
    },
  });
}

// ---- HTTP (the real app, through fetch) ---------------------------------------------------------------------------------
// One request. Returns { status, body, headers, get(name) } - the small subset of a Supertest response the tests use.
async function request(token, method, route, body) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(ctx.baseUrl + route, { method: method.toUpperCase(), headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = text === "" ? {} : JSON.parse(text);
  } catch {
    // not JSON: the raw text stays in `body`
  }
  return { status: response.status, body: parsed, headers: response.headers, get: (name) => response.headers.get(name) };
}

// `user` may be null (anonymous).
const req = (user, method, route, body) => request(user ? user.token : undefined, method, route, body);
// Same, with a raw token, returning { status, body }.
async function call(token, method, route, body) {
  const { status, body: parsed } = await request(token, method, route, body);
  return { status, body: parsed };
}

// A token for the user as the database knows them NOW (after a password change, a role change... the version moved on).
async function freshToken(user) {
  return ctx.createToken(await ctx.prisma.user.findUnique({ where: { id: user.id } }));
}

const rows = (userId) => ctx.prisma.attendance.findMany({ where: { userId }, orderBy: { checkInAt: "asc" } });

// Everything the API can change, as one string: compare before/after to prove a refused request changed nothing.
// `ignoreDenials`: the audit rows that RECORD a refusal (action *_DENIED, Phase 2) are left out. A refused privileged operation must change
// nothing - except that it is written to the audit trail; the tests that use this say so, and assert the row they leave out.
async function snapshot({ ignoreDenials = false } = {}) {
  const { prisma } = ctx;
  return JSON.stringify({
    organizations: await prisma.organization.findMany({ orderBy: { id: "asc" } }),
    users: await prisma.user.findMany({ orderBy: { id: "asc" } }),
    units: await prisma.orgUnit.findMany({ orderBy: { id: "asc" } }),
    attendance: await prisma.attendance.findMany({ orderBy: { id: "asc" } }),
    managerHistory: await prisma.managerAssignmentHistory.findMany({ orderBy: { id: "asc" } }), // Phase 3: a refused request leaves no history row either
    employeeHistory: await prisma.employeeUnitHistory.findMany({ orderBy: { id: "asc" } }), // Phase 4: nor a transfer row
    audit: await prisma.auditLog.findMany({
      where: ignoreDenials ? { NOT: { action: { endsWith: "_DENIED" } } } : undefined,
      orderBy: { id: "asc" },
    }),
  });
}

// Phase 4: a unit never changes Organization unless a MAINTENANCE operation declares it (migration orgunit_organization_immutable). The tests that DO move a unit between
// Organizations - as the mechanism with which they exercise the minimum-unit checks - declare it in the same statement, so that the declaration dies with it:
//   UPDATE "OrgUnit" SET "organizationId" = $2 FROM ${h.MAINTENANCE} WHERE "id" = $1
// (the sub-select is evaluated before the first row is updated; its only column is set_config's result, which clashes with no column of OrgUnit).
const MAINTENANCE = "(SELECT set_config('hr.allow_unit_organization_change', 'on', true)) AS maintenance";

module.exports = {
  ROOT,
  MAINTENANCE,
  ctx,
  HOUR,
  JWT_SECRET,
  resolveBaseUrl,
  resolveRuntimeUrl,
  applicationTargets,
  sameTarget,
  SCHEMA_SQL,
  splitStatements,
  buildSchema,
  runPrisma,
  start,
  stop,
  runtimeClient,
  migrationClient,
  integrityClient,
  blockedBackends,
  environment,
  exclusiveRoleWork,
  AUDIT_TRUNCATE_TRIGGER,
  truncateTables,
  reset,
  sql,
  exec,
  failure,
  createOrganization,
  createPendingOrganization,
  grantModules,
  createOrgUnit,
  useDefaultOrganization,
  createUser,
  freshToken,
  seedSession,
  req,
  call,
  rows,
  snapshot,
};
