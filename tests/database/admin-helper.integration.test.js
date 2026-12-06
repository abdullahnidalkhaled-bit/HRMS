const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const adminDb = require("../support/admin");

// tests/support/admin.js against a real PostgreSQL: the setup validation and, above all, the teardown. A test that creates
// databases and roles must remove exactly those, in every case, and must say so when it cannot.
describe("administrative test helper (real PostgreSQL)", () => {
  let setup;
  const suffix = adminDb.uniqueSuffix();
  const names = (kind) => ({ db: `hr_tmp_${kind}_${suffix}_test`, role: `hr_tmp_${kind}_${suffix}` });
  const exists = {
    database: (name) => setup.admin.value(`SELECT count(*) FROM pg_database WHERE datname = '${name}'`) === "1",
    role: (name) => setup.admin.value(`SELECT count(*) FROM pg_roles WHERE rolname = '${name}'`) === "1",
  };
  const bystanders = []; // things this FILE creates by hand (not through scratch) and removes itself

  before(() => {
    setup = adminDb.setupAdmin();
  });
  after(() => {
    for (const statement of bystanders.reverse()) setup.admin.sql(statement); // best effort: the tests below assert the real thing
    setup.scratch.cleanup();
  });

  test("the administrator is a superuser of a local, non-production server and psql runs without a shell", () => {
    assert.equal(setup.admin.value("SELECT rolsuper::text FROM pg_roles WHERE rolname = current_user"), "true");
    assert.ok(setup.psqlBin);
  });

  test("inherited PG* variables (a developer's own settings) do not redirect the connection", () => {
    const saved = { PGDATABASE: process.env.PGDATABASE, PGUSER: process.env.PGUSER, PGPASSWORD: process.env.PGPASSWORD, PGHOST: process.env.PGHOST };
    try {
      Object.assign(process.env, { PGDATABASE: "no_such_database", PGUSER: "no_such_user", PGPASSWORD: "wrong-password", PGHOST: "203.0.113.1" });
      assert.equal(setup.admin.value("SELECT current_user::text"), setup.target.user);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("temporary roles are created without any dangerous attribute and with a SCRAM password", () => {
    const { role } = names("attr");
    const password = "temporary-pw-for-this-test";
    setup.scratch.createRole(role, { login: true, password });
    assert.equal(
      setup.admin.value(`SELECT rolcanlogin::text || ',' || rolsuper::text || ',' || rolcreatedb::text || ',' || rolcreaterole::text || ',' || rolreplication::text || ',' || rolbypassrls::text FROM pg_roles WHERE rolname = '${role}'`),
      "true,false,false,false,false,false",
    );
    const stored = setup.admin.value(`SELECT rolpassword FROM pg_authid WHERE rolname = '${role}'`);
    assert.match(stored, /^SCRAM-SHA-256\$/);
    assert.ok(!stored.includes(password));
    setup.scratch.cleanup();
    assert.equal(exists.role(role), false);
  });

  test("a created role can log in with its password and only with it", () => {
    const { role } = names("login");
    setup.scratch.createRole(role, { login: true, password: "right-password-123" });
    const connect = (password) => setup.as({ user: role, password, database: setup.target.database }).exec(["-c", "SELECT 1"]);
    assert.equal(connect("right-password-123").status, 0);
    assert.notEqual(connect("wrong-password").status, 0);
    setup.scratch.cleanup();
  });

  test("cleanup removes what was created, is repeatable, and leaves nothing behind", () => {
    const { db, role } = names("clean");
    setup.scratch.createDatabase(db);
    setup.scratch.createRole(role);
    assert.ok(exists.database(db) && exists.role(role));
    setup.scratch.cleanup();
    assert.ok(!exists.database(db) && !exists.role(role));
    setup.scratch.cleanup(); // nothing left to do: no error
  });

  test("cleanup works after a failure half way through the setup (the database exists, the role was never created)", () => {
    const { db, role } = names("half");
    const failing = () => {
      setup.scratch.createDatabase(db);
      setup.scratch.adopt(role); // registered before it exists, like an object the script is about to create
      throw new Error("setup step failed");
    };
    assert.throws(failing, /setup step failed/);
    assert.ok(exists.database(db));
    setup.scratch.cleanup(); // DROP ROLE IF EXISTS: the missing role is not a problem
    assert.ok(!exists.database(db));
  });

  test("a session still connected to the temporary database does not block its removal (DROP DATABASE ... WITH (FORCE))", () => {
    const { db } = names("busy");
    setup.scratch.createDatabase(db);
    const { spawn } = require("node:child_process");
    const holder = spawn(
      setup.psqlBin,
      ["-X", "-q", "-w", "-h", setup.target.host.replace(/^\[|\]$/g, ""), "-p", String(setup.target.port), "-U", setup.target.user, "-d", db, "-c", "SELECT pg_sleep(30)"],
      { env: { ...process.env, PGPASSWORD: setup.target.password }, stdio: "ignore" },
    );
    try {
      const deadline = Date.now() + 10_000;
      while (setup.admin.value(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${db}'`) === "0") {
        assert.ok(Date.now() < deadline, "the holding session never connected");
      }
      setup.scratch.cleanup();
      assert.ok(!exists.database(db));
    } finally {
      holder.kill();
    }
  });

  test("it only drops what it created: a database and a role with a similar name that it did not create survive", () => {
    const { db, role } = names("bystander");
    setup.admin.value(`CREATE DATABASE "${db}"`);
    bystanders.push(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    setup.admin.value(`CREATE ROLE "${role}" NOLOGIN`);
    bystanders.push(`DROP ROLE IF EXISTS "${role}"`);

    const own = names("own");
    setup.scratch.createDatabase(own.db);
    setup.scratch.createRole(own.role);
    setup.scratch.cleanup();

    assert.ok(!exists.database(own.db) && !exists.role(own.role));
    assert.ok(exists.database(db) && exists.role(role), "objects created outside the helper are not touched");
  });

  test("it refuses to create or drop anything that is not a temporary object, and runs no statement for it", () => {
    for (const name of ["hr_system", "hr_test", "postgres", "hr_tmp_no_suffix"]) {
      assert.throws(() => setup.scratch.createDatabase(name), /not a temporary test database/, name);
    }
    for (const name of ["hr_app", "postgres", "hr_test"]) {
      assert.throws(() => setup.scratch.createRole(name), /not a temporary test role/, name);
      assert.throws(() => setup.scratch.adopt(name), /not a temporary test role/, name);
    }
    assert.equal(setup.admin.value("SELECT count(*) FROM pg_database WHERE datname IN ('hr_system', 'hr_tmp_no_suffix')"), "0");
  });

  test("when something cannot be removed it says so (and still removes everything else), instead of failing silently", () => {
    const { db, role } = names("stuck");
    const other = `hr_tmp_other_${suffix}_test`;
    setup.scratch.createRole(role);
    setup.admin.value(`CREATE DATABASE "${other}"`); // not registered: the helper does not know it
    bystanders.push(`DROP DATABASE IF EXISTS "${other}" WITH (FORCE)`);
    // the role owns a table in a database the helper does not clean (no privilegeDatabases given)
    setup.as({ database: other }).value(`CREATE TABLE "Owned" (id int); ALTER TABLE "Owned" OWNER TO "${role}"`);
    setup.scratch.createDatabase(db);

    assert.throws(() => setup.scratch.cleanup(), /NOT all removed[\s\S]*drop role/);
    assert.ok(!exists.database(db), "the database it did create was still dropped");
    assert.ok(exists.role(role), "the role could not be dropped: reported, not hidden");

    // and with the database listed, the same cleanup succeeds
    setup.scratch.adopt(role);
    setup.scratch.cleanup({ privilegeDatabases: [other] });
    assert.ok(!exists.role(role));
  });
});
