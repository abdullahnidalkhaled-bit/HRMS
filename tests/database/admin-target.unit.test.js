const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("../support/admin");
const { DEFAULT_TEST_URL } = require("../support/db");

// tests/support/admin.js decides which PostgreSQL the role/database tests may touch and how psql is started.
// None of this needs a database: it is the safety net that runs BEFORE anything is created or dropped.
const SECRET = "Sup3rSecret-Pw";
const url = (database, host = "127.0.0.1", user = "postgres") => admin.buildUrl({ user, password: SECRET, host, port: 5432, database });
const resolve = (env) => admin.resolveAdminTarget(env);
const refuses = (env, pattern) => {
  assert.throws(
    () => resolve(env),
    (err) => {
      assert.match(err.message, pattern);
      assert.ok(!err.message.includes(SECRET), "an error never contains the password");
      return true;
    },
  );
};

describe("TEST_ADMIN_DATABASE_URL: what is accepted", () => {
  test("a maintenance database or a *_test database on a local host", () => {
    for (const database of ["postgres", "template1", "hr_test", "anything_test"]) {
      for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
        const target = resolve({ TEST_ADMIN_DATABASE_URL: url(database, host) });
        assert.equal(target.database, database);
        assert.equal(target.user, "postgres");
        assert.equal(target.password, SECRET);
      }
    }
  });

  test("a URL without a database name means the maintenance database postgres", () => {
    assert.equal(resolve({ TEST_ADMIN_DATABASE_URL: `postgresql://postgres:${SECRET}@127.0.0.1:5432` }).database, "postgres");
  });

  test("credentials with special characters survive (percent-encoding)", () => {
    const target = resolve({ TEST_ADMIN_DATABASE_URL: "postgresql://adm%40in:p%40ss%2Fw%3Ard@127.0.0.1:5439/postgres" });
    assert.deepEqual([target.user, target.password, target.port], ["adm@in", "p@ss/w:rd", 5439]);
  });

  test("a remote host only with the explicit throw-away switch", () => {
    refuses({ TEST_ADMIN_DATABASE_URL: url("postgres", "db.example.com") }, /not local/);
    assert.equal(resolve({ TEST_ADMIN_DATABASE_URL: url("postgres", "db.example.com"), ALLOW_REMOTE_TEST_DB: "true" }).host, "db.example.com");
  });
});

describe("TEST_ADMIN_DATABASE_URL: what is refused", () => {
  test("hr_system, the application's database, in any spelling", () => {
    for (const database of ["hr_system", "HR_SYSTEM", "hr_system_test", "old_hr_system"]) {
      refuses({ TEST_ADMIN_DATABASE_URL: url(database) }, /hr_system/);
    }
  });

  test("anything that looks like production", () => {
    refuses({ TEST_ADMIN_DATABASE_URL: url("hr_prod_test") }, /production/);
    refuses({ TEST_ADMIN_DATABASE_URL: url("production_test") }, /production/);
    refuses({ TEST_ADMIN_DATABASE_URL: url("postgres", "db.prod.example.com"), ALLOW_REMOTE_TEST_DB: "true" }, /production/);
    // "prod" inside a longer word is not production
    assert.equal(resolve({ TEST_ADMIN_DATABASE_URL: url("reproduction_test") }).database, "reproduction_test");
  });

  test("a database that is neither a maintenance database nor named *_test", () => {
    for (const database of ["hr", "mydb", "test", "hr_test_backup", "postgres2"]) {
      refuses({ TEST_ADMIN_DATABASE_URL: url(database) }, /neither a maintenance database .* nor named \*_test/);
    }
  });

  test("the very database the application is configured with (DATABASE_URL / MIGRATE_DATABASE_URL)", () => {
    refuses({ TEST_ADMIN_DATABASE_URL: url("postgres"), DATABASE_URL: url("postgres", "localhost") }, /same database as DATABASE_URL/);
    refuses({ TEST_ADMIN_DATABASE_URL: url("data_test"), MIGRATE_DATABASE_URL: url("data_test") }, /same database as MIGRATE_DATABASE_URL/);
    // a different database on the same server is fine
    assert.equal(resolve({ TEST_ADMIN_DATABASE_URL: url("postgres"), DATABASE_URL: url("hr_dev") }).database, "postgres");
  });

  test("an invalid URL or a different protocol, without echoing the URL", () => {
    refuses({ TEST_ADMIN_DATABASE_URL: `not a url ${SECRET}` }, /not a valid PostgreSQL URL/);
    refuses({ TEST_ADMIN_DATABASE_URL: `mysql://root:${SECRET}@127.0.0.1/postgres` }, /must be a postgresql:\/\/ URL/);
  });
});

describe("TEST_ADMIN_DATABASE_URL: missing", () => {
  test("fails with instructions when TEST_DATABASE_URL points somewhere else (never silently reuses the restricted role)", () => {
    refuses({ TEST_DATABASE_URL: url("hr_test", "127.0.0.1", "hr_test") }, /TEST_ADMIN_DATABASE_URL is not set[\s\S]*SUPERUSER[\s\S]*never skips silently/);
  });

  test("only the project's own Docker instance (nothing configured at all) is used by default, as its SUPERUSER postgres", () => {
    const target = resolve({});
    assert.deepEqual([target.host, target.port, target.user, target.database], ["127.0.0.1", 54329, "postgres", "postgres"]);
    assert.notEqual(target.user, new URL(DEFAULT_TEST_URL).username, "the ordinary test role (restricted) is never the default administrator");
  });
});

describe("administrative and ordinary connection: the same server", () => {
  const target = (host, port) => admin.describeTarget(new URL(admin.buildUrl({ user: "postgres", password: SECRET, host, port, database: "postgres" })));
  const ordinary = (host, port) => admin.buildUrl({ user: "hr_test", password: SECRET, host, port, database: "hr_test" });

  test("same port on a local host, however the local host is spelled", () => {
    for (const [a, b] of [["127.0.0.1", "127.0.0.1"], ["localhost", "127.0.0.1"], ["[::1]", "localhost"]]) {
      admin.assertSameServer(target(a, 54329), ordinary(b, 54329));
    }
  });

  test("a different port, or a different remote host, is a different server: refused without echoing a password", () => {
    for (const [a, b] of [[target("127.0.0.1", 5432), ordinary("127.0.0.1", 54329)], [target("db1.example.com", 5432), ordinary("db2.example.com", 5432)]]) {
      assert.throws(
        () => admin.assertSameServer(a, b),
        (err) => {
          assert.match(err.message, /must point to the same PostgreSQL server/);
          assert.ok(!err.message.includes(SECRET));
          return true;
        },
      );
    }
  });

  test("the default ordinary test connection (nothing configured) is the restricted hr_test on the Docker port", () => {
    const ordinaryDefault = admin.describeTarget(new URL(DEFAULT_TEST_URL));
    assert.deepEqual([ordinaryDefault.user, ordinaryDefault.database, ordinaryDefault.port], ["hr_test", "hr_test", 54329]);
    admin.assertSameServer(resolve({}), DEFAULT_TEST_URL); // the two Docker defaults agree
  });
});

describe("names and quoting", () => {
  test("generated names are valid, unique and temporary", () => {
    const a = admin.uniqueSuffix();
    const b = admin.uniqueSuffix();
    assert.notEqual(a, b);
    admin.assertTemporaryDatabaseName(`hr_tmp_roles_${a}_test`);
    admin.assertTemporaryRoleName(`hr_tmp_app_${a}`);
  });

  test("real objects and malformed names are never accepted for creation or dropping", () => {
    for (const name of ["hr_system", "hr_test", "postgres", "template0", "template1", "hr_app", "public", "hr_tmp_x", "HR_TMP_X_TEST", 'hr_tmp_x"_test', "hr_tmp_x_test; DROP DATABASE hr_system", `hr_tmp_${"a".repeat(60)}_test`, "", undefined, null]) {
      assert.throws(() => admin.assertTemporaryDatabaseName(name), /not a temporary test database/, String(name));
    }
    for (const name of ["hr_app", "hr_test", "postgres", "hr_tmp", 'hr_tmp_a"b', "hr_tmp_a b", "HR_TMP_A", `hr_tmp_${"a".repeat(60)}`, "", undefined]) {
      assert.throws(() => admin.assertTemporaryRoleName(name), /not a temporary test role/, String(name));
    }
  });

  test("quoteIdent doubles the quote and refuses what cannot be an identifier", () => {
    assert.equal(admin.quoteIdent("hr_tmp_app"), '"hr_tmp_app"');
    assert.equal(admin.quoteIdent('a"b'), '"a""b"');
    const hostile = 'x"; DROP DATABASE hr_system; --';
    const quoted = admin.quoteIdent(hostile);
    assert.equal(quoted, '"x""; DROP DATABASE hr_system; --"');
    assert.equal(quoted.slice(1, -1).replace(/""/g, "").includes('"'), false, "no quote can end the identifier early");
    for (const bad of ["", "a\0b", undefined, null, 42]) assert.throws(() => admin.quoteIdent(bad), /invalid SQL identifier/);
  });

  test("quoteLiteral doubles single quotes, keeps backslashes literal and refuses NUL", () => {
    assert.equal(admin.quoteLiteral("abc"), "'abc'");
    assert.equal(admin.quoteLiteral("it's"), "'it''s'");
    assert.equal(admin.quoteLiteral("'; DROP DATABASE hr_system; --"), "'''; DROP DATABASE hr_system; --'");
    assert.equal(admin.quoteLiteral("a\\b"), "E'a\\\\b'");
    assert.throws(() => admin.quoteLiteral("a\0b"), /invalid SQL literal/);
    assert.throws(() => admin.quoteLiteral(5), /invalid SQL literal/);
  });
});

describe("psql discovery", () => {
  test("PSQL set to something that cannot run is an error that names the variable, even if psql is on the PATH", () => {
    assert.throws(() => admin.findPsql({ PSQL: path.join(os.tmpdir(), "no-such-dir", "psql") }), /PSQL environment variable points to .* cannot be run/);
  });

  test("neither PSQL nor a psql on the PATH: an error with instructions", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "hr-nopsql-"));
    const saved = process.env.PATH;
    try {
      process.env.PATH = empty;
      assert.throws(() => admin.findPsql({}), /not found on the PATH[\s\S]*PSQL[\s\S]*never skips silently/);
    } finally {
      process.env.PATH = saved;
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  test("an executable in a directory whose name contains spaces and quotes is started correctly (no shell)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hr psql dir "));
    const fake = path.join(dir, process.platform === "win32" ? "psql.exe" : "psql");
    try {
      fs.copyFileSync(process.execPath, fake); // `node --version` stands in for `psql --version` (exit code 0, a version number)
      fs.chmodSync(fake, 0o755);
      assert.equal(admin.findPsql({ PSQL: fake }), fake.replace(/\\/g, path.sep));
      assert.equal(admin.findPsql({ PSQL: `"${fake}"` }), fake, "surrounding quotes (copied from a shell) are removed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a Git Bash style path (/c/Program Files/...) becomes a Windows path on Windows and is left alone elsewhere", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      assert.equal(admin.normalizeExecutable("/c/Program Files/PostgreSQL/18/bin/psql.exe"), "C:/Program Files/PostgreSQL/18/bin/psql.exe");
      assert.equal(admin.normalizeExecutable('  "/d/tools/psql.exe" '), "D:/tools/psql.exe");
      assert.equal(admin.normalizeExecutable("C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe"), "C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe");
      Object.defineProperty(process, "platform", { value: "linux" });
      assert.equal(admin.normalizeExecutable("/usr/bin/psql"), "/usr/bin/psql");
      assert.equal(admin.normalizeExecutable("/c/psql"), "/c/psql");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});
