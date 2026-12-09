// The safety rules of the test harness (tests/support/db.js), WITHOUT a database: the tests apply migrations and empty tables, so
// a wrong TEST_DATABASE_URL must be refused before anything connects, and the refusal must never print the URL (it has a password).
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { resolveBaseUrl, sameTarget } = require("../support/db");

const url = (text) => new URL(text);
// resolveBaseUrl(env, applicationTargets): the second argument is what the application itself uses.
const APPLICATION = [url("postgresql://hr_app:app-secret@127.0.0.1:5433/hr_system"), url("postgresql://postgres:owner-secret@127.0.0.1:5433/hr_system")];

const resolve = (value, env = {}, applications = APPLICATION) => resolveBaseUrl({ ...(value === undefined ? {} : { TEST_DATABASE_URL: value }), ...env }, applications);

describe("test harness safety rules", () => {
  test("a missing TEST_DATABASE_URL is an error with instructions, never a silent default", () => {
    assert.throws(() => resolve(undefined), /TEST_DATABASE_URL is not set[\s\S]*never fall back/);
  });

  test("an invalid or non-PostgreSQL URL is refused", () => {
    assert.throws(() => resolve("not a url"), /not a valid PostgreSQL URL/);
    assert.throws(() => resolve("mysql://u:p@127.0.0.1:3306/x_test"), /must be a postgresql:\/\/ URL/);
  });

  test("the database name must end with _test", () => {
    assert.throws(() => resolve("postgresql://u:p@127.0.0.1:5433/hr_system"), /must end with "_test" \(got "hr_system"\)/);
    assert.throws(() => resolve("postgresql://u:p@127.0.0.1:5433/hr_test_data"), /must end with "_test"/);
    assert.doesNotThrow(() => resolve("postgresql://u:p@127.0.0.1:5433/hr_test"));
  });

  test("the host must be local unless a throw-away remote database is explicitly allowed", () => {
    assert.throws(() => resolve("postgresql://u:p@db.example.com:5432/hr_test"), /not a local host/);
    assert.doesNotThrow(() => resolve("postgresql://u:p@db.example.com:5432/hr_test", { ALLOW_REMOTE_TEST_DB: "true" }));
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) assert.doesNotThrow(() => resolve(`postgresql://u:p@${host}:5433/hr_test`), host);
  });

  test("it can never be the database of the application, whatever spelling of the local host is used", () => {
    // a test database is named *_test, so the application's own database is compared by host, port AND name
    const sameAsApplication = [url("postgresql://hr_app:x@localhost:5433/hr_test")];
    assert.throws(() => resolve("postgresql://other:y@127.0.0.1:5433/hr_test", {}, sameAsApplication), /is the database the application itself uses/);
    // another database on the same server is fine; so is the same name on another port
    assert.doesNotThrow(() => resolve("postgresql://other:y@127.0.0.1:5433/hr_test", {}, APPLICATION));
    assert.doesNotThrow(() => resolve("postgresql://other:y@127.0.0.1:5434/hr_test", {}, sameAsApplication));
  });

  test("the comparison treats every spelling of the local machine as one host and the default port as 5432", () => {
    assert.equal(sameTarget(url("postgresql://a:b@localhost/x_test"), url("postgresql://c:d@127.0.0.1:5432/x_test")), true);
    assert.equal(sameTarget(url("postgresql://a:b@localhost/x_test"), url("postgresql://c:d@[::1]:5432/x_test")), true);
    assert.equal(sameTarget(url("postgresql://a:b@localhost:5433/x_test"), url("postgresql://c:d@127.0.0.1:5432/x_test")), false);
    assert.equal(sameTarget(url("postgresql://a:b@localhost/x_test"), url("postgresql://c:d@127.0.0.1/y_test")), false);
  });

  test("a refusal never prints the URL, and so never the password", () => {
    const secret = "very-secret-password";
    const attempts = [
      () => resolve(`postgresql://u:${secret}@127.0.0.1:5433/hr_system`),
      () => resolve(`postgresql://u:${secret}@db.example.com:5432/hr_test`),
      () => resolve(`postgresql://u:${secret}@127.0.0.1:5433/hr_test`, {}, [url(`postgresql://u:${secret}@127.0.0.1:5433/hr_test`)]),
      () => resolve(`mysql://u:${secret}@127.0.0.1/x`),
    ];
    for (const attempt of attempts) assert.throws(attempt, (err) => !String(err.message).includes(secret));
  });

  test("on Windows the name localhost becomes 127.0.0.1 (a new connection through it costs about 2 s)", () => {
    const resolved = resolve("postgresql://u:p@localhost:5433/hr_test");
    assert.equal(resolved.hostname, process.platform === "win32" ? "127.0.0.1" : "localhost");
  });
});
