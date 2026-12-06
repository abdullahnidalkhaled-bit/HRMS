const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { after, before, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const adminDb = require("../support/admin");

const ROOT = path.resolve(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "prisma", "db-roles.sql");
const PRISMA_CLI = path.join(ROOT, "node_modules", "prisma", "build", "index.js");

// DB-6: prisma/db-roles.sql creates the restricted application role. It is run here against a THROW-AWAY database
// (created and dropped by the test) with TEMPORARY role names; the real application role is never touched.
//
// Two kinds of connection (tests/support/admin.js explains why):
//   - the ADMINISTRATOR (TEST_ADMIN_DATABASE_URL, a superuser of a disposable instance): creates and drops the temporary
//     database and roles, plays the "database owner" that runs the migrations and the script (the script must be run by a
//     superuser), and reads pg_authid. It is NOT used to check what the application may do.
//   - the temporary APPLICATION role and a temporary OTHER role, which log in with their own passwords: every
//     "can it / can it not" assertion runs through them. TEST_DATABASE_URL (the ordinary restricted connection) is not
//     elevated and not used here.
describe("prisma/db-roles.sql (DB-6)", () => {
  const suffix = adminDb.uniqueSuffix();
  const DB = `hr_tmp_roles_${suffix}_test`;
  const APP = `hr_tmp_app_${suffix}`;
  const OTHER = `hr_tmp_other_${suffix}`; // a role that is not the application role: must stay unable to create objects
  const passwordOf = {}; // role -> the password it currently has
  let setup;
  let tmp;

  const password = () => crypto.randomBytes(24).toString("hex");

  // Runs psql as the administrator (default) or as one of the temporary roles, in `database`. Returns { status, out, err }.
  function psql(args, { database = DB, user } = {}) {
    const credentials = { database };
    if (user) Object.assign(credentials, { user, password: passwordOf[user] });
    return setup.as(credentials).exec(args);
  }
  const sql = (statement, options) => psql(["-v", "ON_ERROR_STOP=1", "-c", statement], options);
  const value = (statement, options) => {
    const res = sql(statement, options);
    assert.equal(res.status, 0, `${statement}\n${res.err}`);
    return res.out;
  };
  const runScript = (vars = {}, { database = DB } = {}) => {
    const args = ["-v", "ON_ERROR_STOP=1"];
    for (const [key, val] of Object.entries(vars)) args.push("-v", `${key}=${val}`);
    const res = psql([...args, "-f", SCRIPT], { database });
    if (res.status === 0 && vars.app_role === APP && vars.app_pw) passwordOf[APP] = vars.app_pw; // the password the role has now
    return res;
  };

  // Removes exactly what this run created, in every case; a failure to clean up is reported, never swallowed.
  const cleanup = () => {
    try {
      if (setup) setup.scratch.cleanup();
    } finally {
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  before(() => {
    try {
      setup = adminDb.setupAdmin(); // throws, with instructions, when TEST_ADMIN_DATABASE_URL or psql is missing or unsuitable
      const { scratch, target } = setup;
      scratch.adopt(APP); // created by the script itself, dropped by the cleanup
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hr-roles-"));
      scratch.createDatabase(DB);

      // the same migrations as production, applied to the public schema of the throw-away database
      fs.mkdirSync(path.join(tmp, "prisma"));
      fs.copyFileSync(path.join(ROOT, "prisma", "schema.prisma"), path.join(tmp, "prisma", "schema.prisma"));
      fs.cpSync(path.join(ROOT, "prisma", "migrations"), path.join(tmp, "prisma", "migrations"), { recursive: true });
      const url = adminDb.buildUrl({ ...target, database: DB });
      const deploy = spawnSync(process.execPath, [PRISMA_CLI, "migrate", "deploy", "--schema", path.join(tmp, "prisma", "schema.prisma")], {
        cwd: tmp,
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: url, MIGRATE_DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
      });
      assert.equal(deploy.status, 0, (deploy.stdout + deploy.stderr).replaceAll(target.password || "\0", "***"));

      // PostgreSQL 14 and older let every role create objects in "public": simulate it, so that the script's REVOKE has something to do
      value(`GRANT CREATE ON SCHEMA public TO PUBLIC`);
      passwordOf[OTHER] = password();
      scratch.createRole(OTHER, { login: true, password: passwordOf[OTHER] });
    } catch (err) {
      try {
        cleanup();
      } catch (cleanupError) {
        console.error(cleanupError.message); // the original failure below is the one that matters
      }
      throw err;
    }
  });

  after(cleanup);

  describe("the file", () => {
    const text = fs.readFileSync(SCRIPT, "utf8");

    test("contains no password: the role's password comes from the command line (psql -v app_pw=...)", () => {
      const statements = text.replace(/--.*$/gm, ""); // comments may explain, statements must not contain a secret
      assert.ok(!/PASSWORD\s+'(?!:)/i.test(statements), "no PASSWORD '<literal>' anywhere");
      assert.match(statements, /PASSWORD :'app_pw'/);
      assert.ok(!/CHANGE_ME|changeme|hr_app_password|secret/i.test(statements));
    });

    test("states its requirements: ON_ERROR_STOP, a required app_pw, REVOKE CREATE, role timeouts, default privileges, no grants on the migration table", () => {
      assert.match(text, /\\set ON_ERROR_STOP on/);
      assert.match(text, /app_pw is required/);
      assert.match(text, /REVOKE CREATE ON SCHEMA public FROM PUBLIC/);
      for (const setting of ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"]) assert.match(text, new RegExp(`SET ${setting}`));
      assert.match(text, /ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES/);
      assert.ok(!/_prisma_migrations/.test(text.replace(/--.*$/gm, "")), "the migration history is not granted to the application");
    });
  });

  describe("refuses to run without a password", () => {
    test("missing app_pw: exit code 1 with an explanation, and no role was created", () => {
      const res = runScript({ app_role: APP });
      assert.notEqual(res.status, 0);
      assert.match(res.err + res.out, /app_pw is required/);
      assert.equal(value(`SELECT count(*) FROM pg_roles WHERE rolname = '${APP}'`), "0");
    });
  });

  describe("after a run", () => {
    const first = password();
    let firstHash;

    before(() => {
      const res = runScript({ app_role: APP, app_pw: first, db_name: DB });
      assert.equal(res.status, 0, res.err);
      firstHash = value(`SELECT rolpassword FROM pg_authid WHERE rolname = '${APP}'`);
    });
    const asApp = (statement) => sql(statement, { user: APP });

    test("the role exists, can log in, and has no dangerous attributes", () => {
      assert.equal(
        value(`SELECT rolcanlogin::text || ',' || rolsuper::text || ',' || rolcreatedb::text || ',' || rolcreaterole::text || ',' || rolreplication::text || ',' || rolbypassrls::text FROM pg_roles WHERE rolname = '${APP}'`),
        "true,false,false,false,false,false",
      );
    });

    test("the password was set from the command line, stored hashed (SCRAM), never in clear text", () => {
      assert.match(firstHash, /^SCRAM-SHA-256\$/);
      assert.ok(!firstHash.includes(first));
    });

    test("role-level timeouts apply to every session of the role (and not to the owner)", () => {
      assert.equal(value(`SHOW statement_timeout`, { user: APP }), "5s");
      assert.equal(value(`SHOW lock_timeout`, { user: APP }), "3s");
      assert.equal(value(`SHOW idle_in_transaction_session_timeout`, { user: APP }), "10s");
      assert.equal(value(`SHOW statement_timeout`), "0", "the owner (migrations) has no statement timeout");
    });

    test("a statement longer than 5 s is cancelled by PostgreSQL (SQLSTATE 57014)", () => {
      const started = Date.now();
      const res = psql(["-v", "VERBOSITY=verbose", "-c", "SELECT pg_sleep(7)"], { user: APP });
      assert.notEqual(res.status, 0);
      assert.match(res.err, /statement timeout|57014/);
      assert.ok(Date.now() - started < 6500, "cancelled at about 5 s, not after 7");
    });

    describe("table privileges: exactly what the application needs", () => {
      const matrix = [
        // table, privilege, expected
        ["User", "SELECT", true], ["User", "INSERT", true], ["User", "UPDATE", true], ["User", "DELETE", false], ["User", "TRUNCATE", false],
        ["Attendance", "SELECT", true], ["Attendance", "INSERT", true], ["Attendance", "UPDATE", true], ["Attendance", "DELETE", false], ["Attendance", "TRUNCATE", false],
        ["OrgUnit", "SELECT", true], ["OrgUnit", "INSERT", true], ["OrgUnit", "UPDATE", true], ["OrgUnit", "DELETE", true], ["OrgUnit", "TRUNCATE", false],
        ["PasswordResetToken", "SELECT", true], ["PasswordResetToken", "INSERT", true], ["PasswordResetToken", "UPDATE", true], ["PasswordResetToken", "DELETE", true], ["PasswordResetToken", "TRUNCATE", false],
        ["AuditLog", "SELECT", true], ["AuditLog", "INSERT", true], ["AuditLog", "UPDATE", false], ["AuditLog", "DELETE", false], ["AuditLog", "TRUNCATE", false],
        ["_prisma_migrations", "SELECT", false], ["_prisma_migrations", "INSERT", false], ["_prisma_migrations", "UPDATE", false], ["_prisma_migrations", "DELETE", false],
      ];
      for (const [table, privilege, expected] of matrix) {
        test(`${privilege} on "${table}": ${expected ? "granted" : "NOT granted"}`, () => {
          assert.equal(value(`SELECT has_table_privilege('${APP}', 'public."${table}"', '${privilege}')::text`), String(expected));
        });
      }

      test("for real, as the role: it can read and insert audit rows but UPDATE / DELETE / TRUNCATE fail with permission denied", () => {
        assert.equal(asApp(`INSERT INTO "AuditLog" ("id","entity","entityId","action") VALUES ('role-test','User','u1','TEST')`).status, 0);
        assert.equal(asApp(`SELECT count(*) FROM "AuditLog"`).status, 0);
        for (const statement of [`UPDATE "AuditLog" SET "action" = 'X'`, `DELETE FROM "AuditLog"`, `TRUNCATE "AuditLog"`]) {
          const res = asApp(statement);
          assert.notEqual(res.status, 0, statement);
          assert.match(res.err, /permission denied/i, statement);
        }
        assert.equal(value(`SELECT count(*) FROM "AuditLog" WHERE "id" = 'role-test'`), "1");
      });

      test("for real: the application's normal statements work (user insert/update, unit delete) and a user DELETE is refused", () => {
        assert.equal(asApp(`INSERT INTO "User" ("id","name","email","passwordHash","updatedAt") VALUES ('ru1','R','r@example.com','x',now())`).status, 0);
        assert.equal(asApp(`UPDATE "User" SET "name" = 'R2' WHERE "id" = 'ru1'`).status, 0);
        assert.equal(asApp(`INSERT INTO "OrgUnit" ("id","name","updatedAt") VALUES ('rou1','Temp',now())`).status, 0);
        assert.equal(asApp(`DELETE FROM "OrgUnit" WHERE "id" = 'rou1'`).status, 0);
        assert.match(asApp(`DELETE FROM "User" WHERE "id" = 'ru1'`).err, /permission denied/i);
      });

      test("for real: the migration history is not readable by the application", () => {
        assert.match(asApp(`SELECT * FROM "_prisma_migrations"`).err, /permission denied/i);
      });
    });

    describe("schema and database privileges", () => {
      test("the application role cannot create tables in public (REVOKE CREATE), but can use the schema", () => {
        const res = asApp(`CREATE TABLE public."Rogue" ("id" int)`);
        assert.notEqual(res.status, 0);
        assert.match(res.err, /permission denied for schema public/i);
        assert.equal(value(`SELECT has_schema_privilege('${APP}', 'public', 'USAGE')::text`), "true");
      });

      test("REVOKE CREATE ON SCHEMA public FROM PUBLIC also closed the door for every other role (the PostgreSQL <= 14 default)", () => {
        const res = sql(`CREATE TABLE public."Rogue2" ("id" int)`, { user: OTHER });
        assert.notEqual(res.status, 0);
        assert.match(res.err, /permission denied for schema public/i);
      });

      test("the role may connect to the database named by db_name", () => {
        assert.equal(value(`SELECT has_database_privilege('${APP}', '${DB}', 'CONNECT')::text`), "true");
        assert.equal(value(`SELECT has_database_privilege('${APP}', '${DB}', 'CREATE')::text`), "false");
        assert.equal(value(`SELECT has_database_privilege('${APP}', '${DB}', 'TEMPORARY')::text`), "true", "PUBLIC's default; documented, not changed by the script");
      });
    });

    describe("tables created by FUTURE migrations", () => {
      test("get SELECT, INSERT, UPDATE for the application role automatically, and never DELETE", () => {
        value(`CREATE TABLE public."FutureThing" ("id" int primary key)`);
        for (const [privilege, expected] of [["SELECT", true], ["INSERT", true], ["UPDATE", true], ["DELETE", false], ["TRUNCATE", false]]) {
          assert.equal(value(`SELECT has_table_privilege('${APP}', 'public."FutureThing"', '${privilege}')::text`), String(expected), privilege);
        }
      });
    });

    describe("running it again", () => {
      test("is idempotent: no error, still one role, the same privileges", () => {
        const before = value(`SELECT string_agg(table_name || ':' || privilege_type, ',' ORDER BY table_name, privilege_type) FROM information_schema.role_table_grants WHERE grantee = '${APP}'`);
        const res = runScript({ app_role: APP, app_pw: first, db_name: DB });
        assert.equal(res.status, 0, res.err);
        assert.equal(value(`SELECT count(*) FROM pg_roles WHERE rolname = '${APP}'`), "1");
        assert.equal(value(`SELECT string_agg(table_name || ':' || privilege_type, ',' ORDER BY table_name, privilege_type) FROM information_schema.role_table_grants WHERE grantee = '${APP}'`), before);
      });

      test("rotates the password: a new app_pw replaces the old hash", () => {
        const next = password();
        assert.equal(runScript({ app_role: APP, app_pw: next, db_name: DB }).status, 0);
        const rotated = value(`SELECT rolpassword FROM pg_authid WHERE rolname = '${APP}'`);
        assert.notEqual(rotated, firstHash);
        assert.match(rotated, /^SCRAM-SHA-256\$/);
      });

      test("repairs privileges that were widened by hand (re-running restores the least privilege)", () => {
        value(`GRANT DELETE ON "User" TO "${APP}"`);
        value(`GRANT UPDATE, DELETE, TRUNCATE ON "AuditLog" TO "${APP}"`);
        assert.equal(runScript({ app_role: APP, app_pw: password(), db_name: DB }).status, 0);
        assert.equal(value(`SELECT has_table_privilege('${APP}', 'public."AuditLog"', 'UPDATE')::text`), "false");
        assert.equal(value(`SELECT has_table_privilege('${APP}', 'public."AuditLog"', 'DELETE')::text`), "false");
        assert.equal(value(`SELECT has_table_privilege('${APP}', 'public."AuditLog"', 'TRUNCATE')::text`), "false");
        // DELETE on User is granted by hand and NOT revoked by the script (it only adds); documented: review privileges after manual changes
      });
    });

    describe("the audit trigger and the role together", () => {
      test("even a role that was given UPDATE on the audit table by mistake cannot change an audit row (the migration's trigger)", () => {
        value(`GRANT UPDATE, DELETE ON "AuditLog" TO "${OTHER}"`);
        value(`GRANT USAGE ON SCHEMA public TO "${OTHER}"`);
        const res = sql(`UPDATE "AuditLog" SET "action" = 'FORGED'`, { user: OTHER });
        assert.notEqual(res.status, 0);
        assert.match(res.err, /AuditLog is append-only/);
      });
    });
  });
});
