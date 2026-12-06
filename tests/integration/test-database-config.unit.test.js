const fs = require("node:fs");
const path = require("node:path");
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("../support/admin");
const { DEFAULT_TEST_URL } = require("../support/db");

// The disposable PostgreSQL of CI and of docker-compose.test.yml must give the suite TWO different roles on ONE server:
// an ordinary, RESTRICTED test role (TEST_DATABASE_URL) and a SUPERUSER for the few tests that create databases and roles
// (TEST_ADMIN_DATABASE_URL). If both were the same superuser, a permission problem could never show up in CI (that is how a
// failing db-roles test went unnoticed). Nothing here needs a database: it reads the files that configure it.
const ROOT = path.resolve(__dirname, "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
const ci = read(".github/workflows/ci.yml");
const compose = read("docker-compose.test.yml");
const rolesFile = "docker/postgres-test/01-roles.sql";
const rolesSql = read(rolesFile);
const dbRolesSql = read("prisma/db-roles.sql");

const stripSqlComments = (sql) => sql.replace(/--.*$/gm, "");
const envValue = (text, name) => (new RegExp(`^\\s*${name}:\\s*(\\S+)\\s*$`, "m").exec(text) || [])[1];
const parts = (url) => admin.describeTarget(new URL(url));

describe("CI: two roles on one server", () => {
  const ordinary = parts(envValue(ci, "TEST_DATABASE_URL"));
  const administrator = parts(envValue(ci, "TEST_ADMIN_DATABASE_URL"));
  const containerUser = envValue(ci, "POSTGRES_USER");

  test("the container's own user is the superuser 'postgres'; it is NOT the ordinary test role", () => {
    assert.equal(containerUser, "postgres", "POSTGRES_USER becomes a superuser: it must not be hr_test");
    assert.notEqual(containerUser, ordinary.user);
    assert.ok(!/POSTGRES_DB:/.test(ci), "no database is pre-created for the superuser: hr_test's own database is created by the roles file");
  });

  test("TEST_ADMIN_DATABASE_URL is the superuser, TEST_DATABASE_URL the restricted hr_test", () => {
    assert.equal(administrator.user, containerUser, "the administrative URL connects as the container's superuser");
    assert.equal(administrator.database, "postgres");
    assert.equal(ordinary.user, "hr_test");
    assert.equal(ordinary.database, "hr_test");
    assert.notEqual(administrator.user, ordinary.user);
  });

  test("both URLs point to the same server, and it is the service container's published port", () => {
    admin.assertSameServer(administrator, envValue(ci, "TEST_DATABASE_URL"));
    assert.equal(administrator.port, ordinary.port);
    assert.match(ci, new RegExp(`- ${ordinary.port}:5432`));
    assert.equal(administrator.password, "hr_test", "a throw-away password, only valid inside the CI container");
  });

  test("the administrative URL passes the helper's own safety rules (local, maintenance database, not hr_system)", () => {
    const resolved = admin.resolveAdminTarget({ TEST_ADMIN_DATABASE_URL: envValue(ci, "TEST_ADMIN_DATABASE_URL") });
    assert.equal(resolved.database, "postgres");
  });

  test("the Prisma CLI of CI (migrate deploy, drift check) uses the restricted role, which owns its database", () => {
    for (const name of ["DATABASE_URL", "MIGRATE_DATABASE_URL"]) {
      const target = parts(envValue(ci, name));
      assert.equal(target.user, "hr_test", name);
      assert.equal(target.database, "hr_test", name);
    }
  });

  test("a step creates the restricted role from the shared roles file BEFORE the migrations, and fails the job if the roles are wrong", () => {
    const step = ci.indexOf("Create the restricted test role and check both connections");
    assert.ok(step > 0, "the step exists");
    assert.ok(step < ci.indexOf("prisma migrate deploy"), "before anything uses hr_test");
    const body = ci.slice(step, ci.indexOf("# 2. migrate"));
    assert.match(body, /-f docker\/postgres-test\/01-roles\.sql/);
    assert.match(body, /TEST_ADMIN_DATABASE_URL[\s\S]*rolsuper[\s\S]*= "t"/, "the administrator must be a superuser");
    assert.match(body, /TEST_DATABASE_URL[\s\S]*rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls[\s\S]*= "f"/, "the ordinary role must have no administrative attribute");
    assert.match(body, /pg_postmaster_start_time/, "both connections reach the same server");
    assert.ok(!/continue-on-error|\|\|\s*true/.test(body));
  });
});

describe("docker-compose.test.yml: the same two roles", () => {
  test("the container user is the superuser 'postgres'; the restricted hr_test is created by the mounted roles file", () => {
    assert.equal(envValue(compose, "POSTGRES_USER"), "postgres");
    assert.ok(!/POSTGRES_DB:/.test(compose));
    assert.match(compose, /\.\/docker\/postgres-test\/01-roles\.sql:\/docker-entrypoint-initdb\.d\/01-roles\.sql:ro/);
    assert.ok(fs.existsSync(path.join(ROOT, rolesFile)), "the mounted file exists");
  });

  test("it is published on the default port of the tests, on 127.0.0.1 only", () => {
    const ordinary = parts(DEFAULT_TEST_URL);
    assert.match(compose, new RegExp(`"127\\.0\\.0\\.1:${ordinary.port}:5432"`));
    assert.equal(admin.resolveAdminTarget({}).port, ordinary.port, "the default administrative URL targets the same port");
    admin.assertSameServer(admin.resolveAdminTarget({}), DEFAULT_TEST_URL);
  });

  test("the healthcheck connects over TCP as the restricted role: healthy only after the roles file has run", () => {
    assert.match(compose, /healthcheck:[\s\S]*PGPASSWORD=hr_test psql -h 127\.0\.0\.1 -U hr_test -d hr_test/);
  });

  test("the default URLs of the tests match what the compose file and the roles file create", () => {
    const ordinary = parts(DEFAULT_TEST_URL);
    const administrator = admin.resolveAdminTarget({});
    assert.deepEqual([ordinary.user, ordinary.password, ordinary.database], ["hr_test", "hr_test", "hr_test"]);
    assert.deepEqual([administrator.user, administrator.password, administrator.database], ["postgres", envValue(compose, "POSTGRES_PASSWORD"), "postgres"]);
    assert.match(rolesSql, /CREATE ROLE hr_test LOGIN PASSWORD 'hr_test'/);
    assert.match(rolesSql, /CREATE DATABASE hr_test OWNER hr_test/);
  });
});

describe("no configuration elevates the ordinary test role or the application role", () => {
  const dangerous = /(?<![A-Z])(SUPERUSER|CREATEROLE|CREATEDB|REPLICATION|BYPASSRLS)\b/;

  for (const [name, sql] of [[rolesFile, rolesSql], ["prisma/db-roles.sql", dbRolesSql]]) {
    test(`${name}: every administrative attribute appears only as NOSUPERUSER / NOCREATEROLE / NOCREATEDB / NOREPLICATION / NOBYPASSRLS`, () => {
      const statements = stripSqlComments(sql);
      assert.match(statements, /NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
      assert.deepEqual(statements.match(new RegExp(dangerous.source, "g")), null, "no positive administrative attribute");
    });
  }

  test(`${rolesFile} creates exactly one role, hr_test, and one database it owns; it grants no membership in any administrative role`, () => {
    const statements = stripSqlComments(rolesSql);
    assert.equal((statements.match(/CREATE ROLE/g) || []).length, 1);
    assert.equal((statements.match(/CREATE DATABASE/g) || []).length, 1);
    assert.ok(!/\bGRANT\b/i.test(statements), "no GRANT of any kind (no pg_* membership, no SET ROLE rights)");
  });

  test("the test helpers only ever create roles without administrative attributes", () => {
    const helper = read("tests/support/admin.js");
    assert.match(helper, /NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
    assert.ok(!/ALTER ROLE[^`]*\b(?<!NO)(SUPERUSER|CREATEROLE|CREATEDB)\b/.test(helper));
  });
});
