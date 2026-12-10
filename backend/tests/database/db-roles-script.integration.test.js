// PHASE 9: the migrations this file exercises are the ARCHIVED HISTORY (prisma/migration-history: the 29 that the single baseline replaced, byte for byte what was applied). Nothing in
// this file changed but where it reads them from (the privilege statements of the originals are what db-roles.sql is compared with; the baseline repeats their net effect and baseline-equivalence.integration.test.js proves it).
// prisma/db-roles.sql (the permission model of the application role) and the migration runtime_role_privileges, tested as what
// they are: scripts that change privileges. The script must be repeatable, must REMOVE drift (privileges an old database collected),
// must never create a role or a password, and must stop - changing nothing - when the situation is not what it expects.
//
// Each test uses its own throw-away roles (hr_it_*), created and dropped here, in the test schema of this file only.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const h = require("../support/db");

const SCRIPT = fs.readFileSync(path.join(h.ROOT, "prisma", "db-roles.sql"), "utf8");
const migrationSql = (name) => fs.readFileSync(path.join(h.HISTORY_DIR, name, "migration.sql"), "utf8");
const PRIVILEGE_MIGRATION = migrationSql("20261209120200_runtime_role_privileges");
// The privilege statements of a migration are one DO block named $grants$ (the other statements of the migration are not run here).
const grantsBlock = (name) => migrationSql(name).match(/DO \$grants\$[\s\S]*?\$grants\$;/)[0];
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

describe("prisma/db-roles.sql and the privilege statements of the migrations", () => {
  before(() => h.start({ app: false }));
  after(() => h.stop());

  // A throw-away role (restricted by default), dropped together with everything it was granted. Roles and the privileges on the
  // database are shared-catalog rows that parallel test files also update: all of it goes through the harness' advisory lock.
  async function withRole(fn, { attributes = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS" } = {}) {
    const name = `hr_it_s_${crypto.randomBytes(4).toString("hex")}`;
    await h.exclusiveRoleWork((tx) => tx.$executeRawUnsafe(`CREATE ROLE "${name}" NOLOGIN ${attributes}`));
    try {
      return await fn(name);
    } finally {
      await h.exclusiveRoleWork(async (tx) => {
        await tx.$executeRawUnsafe(`DROP OWNED BY "${name}"`);
        await tx.$executeRawUnsafe(`DROP ROLE IF EXISTS "${name}"`);
      });
    }
  }
  // The script, for `role`, in the schema of this test; optionally after some SQL in the SAME transaction (SET LOCAL ROLE ...).
  const runScript = (role, { before = [], schema } = {}) =>
    h.failure(
      h.exclusiveRoleWork(async (tx) => {
        for (const statement of before) await tx.$executeRawUnsafe(statement);
        if (schema) await tx.$executeRawUnsafe(`SET LOCAL search_path = "${schema}"`);
        await tx.$queryRaw`SELECT set_config('hr.app_role', ${role}, true)`;
        await tx.$executeRawUnsafe(SCRIPT);
      }),
    );
  // role -> table -> [privileges it effectively has]
  async function privilegesOf(role) {
    // "the role can UPDATE this table" means: on the table or on any column (what the script itself checks, and what a column-level grant of Phase 4 needs)
    const rows = await h.sql(
      `SELECT c.relname AS "table", p.privilege, (CASE WHEN p.privilege IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') THEN has_any_column_privilege($1, c.oid, p.privilege) ELSE has_table_privilege($1, c.oid, p.privilege) END) AS granted
         FROM pg_class c CROSS JOIN (VALUES ${PRIVILEGES.map((p) => `('${p}')`).join(", ")}) AS p(privilege)
        WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'`,
      role,
    );
    const result = {};
    for (const row of rows) (result[row.table] ??= []).push(...(row.granted ? [row.privilege] : []));
    for (const table of Object.keys(result)) result[table].sort();
    return result;
  }
  const EXPECTED = {
    Attendance: ["INSERT", "SELECT", "UPDATE"],
    AuditLog: ["INSERT", "SELECT"],
    EmployeeUnitHistory: ["INSERT", "SELECT"], // Phase 4: append-only; PostgreSQL writes the rows, as the invoker
    ManagerAssignmentHistory: ["INSERT", "SELECT"], // Phase 3: append-only; PostgreSQL writes the rows, as the invoker
    OrgUnit: ["INSERT", "SELECT", "UPDATE"], // units are deactivated, never deleted; UPDATE on COLUMNS only (Phase 4: see the tests below)
    Organization: ["INSERT", "SELECT", "UPDATE"], // Phase 2: a SUPER_ADMIN renames, deactivates and re-activates Organizations
    PasswordResetToken: ["DELETE", "INSERT", "SELECT", "UPDATE"],
    SystemConfiguration: ["SELECT"],
    User: ["INSERT", "SELECT", "UPDATE"],
    _prisma_migrations: [],
  };

  describe("the script, for a role", () => {
    test("gives exactly the model, and running it AGAIN changes nothing (repeatable)", async () => {
      await withRole(async (role) => {
        assert.equal(await runScript(role), null);
        const first = await privilegesOf(role);
        assert.deepEqual(first, EXPECTED);
        assert.equal(await runScript(role), null);
        assert.deepEqual(await privilegesOf(role), first);
      });
    });

    test("REMOVES drift: privileges a role collected over time (UPDATE/DELETE/TRUNCATE on AuditLog, the migration table, TRIGGER, a column)", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT ALL ON "AuditLog", "_prisma_migrations", "User", "Attendance" TO "${role}"`);
        await h.exec(`GRANT SELECT ("id") ON "_prisma_migrations" TO "${role}"`);
        assert.ok((await privilegesOf(role)).AuditLog.includes("DELETE"), "the drift exists before");
        assert.equal(await runScript(role), null);
        assert.deepEqual(await privilegesOf(role), EXPECTED);
        const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM information_schema.column_privileges WHERE grantee = $1 AND table_schema = current_schema() AND table_name = '_prisma_migrations'`, role);
        assert.equal(n, 0, "column-level grants are gone too");
      });
    });

    test("does not depend on - and removes - DEFAULT privileges: a table created afterwards is NOT visible to the role", async () => {
      await withRole(async (role) => {
        await h.exec(`ALTER DEFAULT PRIVILEGES IN SCHEMA "${h.ctx.schema}" GRANT ALL ON TABLES TO "${role}"`);
        await h.exec(`CREATE TABLE "IT_before" ("id" integer)`);
        try {
          assert.equal((await privilegesOf(role)).IT_before.length, 7, "the default privileges handed over the table");
          assert.equal(await runScript(role), null);
          const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_default_acl WHERE defaclnamespace = current_schema()::regnamespace AND defaclacl::text LIKE '%' || $1 || '=%'`, role);
          assert.equal(n, 0, "no default privilege is left");
          assert.deepEqual((await privilegesOf(role)).IT_before, [], "the table from before lost its grants");
          await h.exec(`CREATE TABLE "IT_after" ("id" integer)`);
          assert.deepEqual((await privilegesOf(role)).IT_after, [], "a future table is invisible until the model says otherwise");
        } finally {
          await h.exec(`DROP TABLE IF EXISTS "IT_before", "IT_after"`);
        }
      });
    });

    test("the timeouts go to THIS database only, and a second run does not duplicate them", async () => {
      await withRole(async (role) => {
        await runScript(role);
        await runScript(role);
        const rows = await h.sql(`SELECT setdatabase <> 0 AS "perDatabase", setconfig::text AS config FROM pg_db_role_setting WHERE setrole = (SELECT oid FROM pg_roles WHERE rolname = $1)`, role);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].perDatabase, true);
        assert.equal((rows[0].config.match(/statement_timeout/g) ?? []).length, 1);
      });
    });
  });

  describe("the script FAILS CLOSED: it says why and changes nothing (one transaction)", () => {
    test("a role that does not exist: it never creates a role or a password", async () => {
      const missing = `hr_it_missing_${crypto.randomBytes(3).toString("hex")}`;
      const error = await runScript(missing);
      assert.match(error?.message ?? "", /does not exist/);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1`, missing))[0].n, 0, "no role was created");
    });

    for (const [attribute, label] of [
      ["CREATEDB", "CREATEDB"],
      ["CREATEROLE", "CREATEROLE"],
      ["REPLICATION", "REPLICATION"],
      ["BYPASSRLS", "BYPASSRLS"],
    ]) {
      test(`a role with ${label} is refused: the application must not use a powerful role`, async () => {
        await withRole(
          async (role) => {
            const error = await runScript(role);
            assert.match(error?.message ?? "", /is not restricted/);
            assert.deepEqual(await privilegesOf(role), Object.fromEntries(Object.keys(EXPECTED).map((t) => [t, []])), "no privilege was granted");
          },
          { attributes: `NOSUPERUSER ${attribute}` },
        );
      });
    }

    test("a superuser is refused (the migration role of the tests itself)", async () => {
      const error = await runScript((await h.environment()).migrationRole);
      assert.match(error?.message ?? "", /is not restricted/);
    });

    test("the role that RUNS the script cannot be the application role", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT USAGE ON SCHEMA "${h.ctx.schema}" TO "${role}"`); // else current_schema() is NULL for that role
        const error = await runScript(role, { before: [`SET LOCAL ROLE "${role}"`] });
        assert.match(error?.message ?? "", /is the role running this script/);
      });
    });

    test("a role that OWNS a table of the schema is refused (the application must own nothing)", async () => {
      await withRole(async (role) => {
        await h.exec(`ALTER TABLE "PasswordResetToken" OWNER TO "${role}"`);
        try {
          const error = await runScript(role);
          assert.match(error?.message ?? "", /owns objects in schema/);
        } finally {
          await h.exec(`ALTER TABLE "PasswordResetToken" OWNER TO CURRENT_USER`);
        }
      });
    });

    test("a table of the model that does not exist (migrations not run): refused, with the instruction to run them first", async () => {
      await withRole(async (role) => {
        const schema = `it_empty_${crypto.randomBytes(3).toString("hex")}`;
        await h.exec(`CREATE SCHEMA "${schema}"`);
        try {
          const error = await runScript(role, { schema });
          assert.match(error?.message ?? "", /does not exist in schema .*run prisma migrate deploy first/);
        } finally {
          await h.exec(`DROP SCHEMA "${schema}" CASCADE`);
        }
      });
    });

    test("privileges that arrive through ANOTHER role are detected by the final check, and the whole run is rolled back", async () => {
      await withRole(async (role) => {
        await withRole(async (group) => {
          await h.exec(`GRANT SELECT ON "_prisma_migrations" TO "${group}"`);
          await h.exec(`GRANT "${group}" TO "${role}"`);
          const error = await runScript(role);
          assert.match(error?.message ?? "", /Privilege check failed: role .* has SELECT on table "_prisma_migrations" \(the model says it must not have it\)/);
          assert.deepEqual((await privilegesOf(role))._prisma_migrations, ["SELECT"], "only the inherited privilege: nothing else was granted by the failed run");
          assert.deepEqual((await privilegesOf(role)).User, [], "the model grants were rolled back with the rest");
        });
      });
    });
  });

  describe("the column-level UPDATE of OrgUnit (Phase 4) is verified too", () => {
    test("a column privilege that arrives through ANOTHER role - one the script's REVOKE cannot take away - is detected by the final check, and the whole run is rolled back", async () => {
      await withRole(async (role) => {
        await withRole(async (group) => {
          await h.exec(`GRANT UPDATE ("organizationId") ON "OrgUnit" TO "${group}"`);
          await h.exec(`GRANT "${group}" TO "${role}"`);
          const error = await runScript(role);
          assert.match(error?.message ?? "", /Privilege check failed: role .* has UPDATE on column "OrgUnit"\."organizationId" \(the model says it must not have it\)/);
          assert.deepEqual((await privilegesOf(role)).User, [], "the model grants were rolled back with the rest");
          assert.equal((await h.sql(`SELECT has_column_privilege($1, '"OrgUnit"', 'name', 'UPDATE') AS can`, role))[0].can, false, "and the failed run left the role without the columns it would have been given");
        });
      });
    });
  });

  describe("migration runtime_role_privileges", () => {
    // The migration names the role hr_app; the tests point it at a throw-away role (the same SQL, one word replaced).
    const forRole = (role) => PRIVILEGE_MIGRATION.replaceAll("hr_app", role);

    test("leaves exactly SELECT, INSERT, UPDATE on Organization and SELECT, INSERT on AuditLog - removing what default privileges handed over - and nothing on the migration table", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT ALL ON "Organization", "AuditLog", "_prisma_migrations" TO "${role}"`); // what the development database had
        assert.equal(await h.failure(h.exec(forRole(role))), null);
        const got = await privilegesOf(role);
        assert.deepEqual(got.Organization, ["INSERT", "SELECT", "UPDATE"]);
        assert.deepEqual(got.AuditLog, ["INSERT", "SELECT"]);
        assert.deepEqual(got._prisma_migrations, []);
        assert.deepEqual(got.User, [], "it grants nothing on any other table");
      });
    });

    test("business_time_zone: the application role gets SELECT on SystemConfiguration and nothing else (what default privileges handed over is removed)", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT ALL ON "SystemConfiguration" TO "${role}"`);
        const block = grantsBlock("20261209130000_business_time_zone").replaceAll("hr_app", role);
        assert.equal(await h.failure(h.exec(block)), null);
        assert.deepEqual((await privilegesOf(role)).SystemConfiguration, ["SELECT"]);
        assert.deepEqual((await privilegesOf(role)).User, [], "nothing else was granted");
      });
    });

    test("organization_check_gate: UPDATE on Organization is withdrawn, SELECT and INSERT stay, and nothing else changes", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT SELECT, INSERT, UPDATE ON "Organization" TO "${role}"`); // the previous model
        await h.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON "OrgUnit" TO "${role}"`);
        const block = grantsBlock("20261209130100_organization_check_gate").replaceAll("hr_app", role);
        assert.equal(await h.failure(h.exec(block)), null);
        const got = await privilegesOf(role);
        assert.deepEqual(got.Organization, ["INSERT", "SELECT"]);
        assert.deepEqual(got.OrgUnit, ["DELETE", "INSERT", "SELECT", "UPDATE"], "other tables are not touched");
      });
    });

    test("orgunit_names_among_active_units: DELETE on OrgUnit is withdrawn (what an older setup handed over), SELECT, INSERT, UPDATE stay, nothing else changes", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON "OrgUnit" TO "${role}"`); // the previous model, and more
        await h.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON "PasswordResetToken" TO "${role}"`);
        const block = grantsBlock("20261209140000_orgunit_names_among_active_units").replaceAll("hr_app", role);
        assert.equal(await h.failure(h.exec(block)), null);
        const got = await privilegesOf(role);
        assert.deepEqual(got.OrgUnit, ["INSERT", "SELECT", "UPDATE"]);
        assert.deepEqual(got.PasswordResetToken, ["DELETE", "INSERT", "SELECT", "UPDATE"], "other tables are not touched");
      });
    });

    test("organization_management_privilege: UPDATE on Organization is given back (a SUPER_ADMIN manages Organizations), never DELETE, and nothing else changes", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT SELECT, INSERT ON "Organization" TO "${role}"`); // what organization_check_gate left
        await h.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON "PasswordResetToken" TO "${role}"`);
        const block = grantsBlock("20261210100000_organization_management_privilege").replaceAll("hr_app", role);
        assert.equal(await h.failure(h.exec(block)), null);
        const got = await privilegesOf(role);
        assert.deepEqual(got.Organization, ["INSERT", "SELECT", "UPDATE"]);
        assert.deepEqual(got.PasswordResetToken, ["DELETE", "INSERT", "SELECT", "UPDATE"], "other tables are not touched");
      });
    });

    test("manager_assignment_history: SELECT and INSERT on the new table (never UPDATE, DELETE or TRUNCATE), nothing else changes", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT ALL ON "ManagerAssignmentHistory" TO "${role}"`); // what a default privilege could have handed over
        await h.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON "PasswordResetToken" TO "${role}"`);
        const block = grantsBlock("20261211100000_manager_assignment_history").replaceAll("hr_app", role);
        assert.equal(await h.failure(h.exec(block)), null);
        const got = await privilegesOf(role);
        assert.deepEqual(got.ManagerAssignmentHistory, ["INSERT", "SELECT"]);
        assert.deepEqual(got.PasswordResetToken, ["DELETE", "INSERT", "SELECT", "UPDATE"], "other tables are not touched");
      });
    });

    test("employee_unit_history: SELECT and INSERT on the new table (never UPDATE, DELETE or TRUNCATE), nothing else changes", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT ALL ON "EmployeeUnitHistory" TO "${role}"`); // what a default privilege could have handed over
        await h.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON "PasswordResetToken" TO "${role}"`);
        const block = grantsBlock("20261212100000_employee_unit_history").replaceAll("hr_app", role);
        assert.equal(await h.failure(h.exec(block)), null);
        const got = await privilegesOf(role);
        assert.deepEqual(got.EmployeeUnitHistory, ["INSERT", "SELECT"]);
        assert.deepEqual(got.PasswordResetToken, ["DELETE", "INSERT", "SELECT", "UPDATE"], "other tables are not touched");
      });
    });

    test("orgunit_organization_immutable: the role loses the table-level UPDATE on OrgUnit and keeps UPDATE on exactly name, parentId, isActive and updatedAt", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT SELECT, INSERT, UPDATE ON "OrgUnit" TO "${role}"`); // what it had before
        const block = grantsBlock("20261212100200_orgunit_organization_immutable").replaceAll("hr_app", role);
        assert.equal(await h.failure(h.exec(block)), null);
        assert.deepEqual((await privilegesOf(role)).OrgUnit, ["INSERT", "SELECT", "UPDATE"], "it can still update (some columns)");
        assert.equal((await h.sql(`SELECT has_table_privilege($1, '"OrgUnit"', 'UPDATE') AS whole`, role))[0].whole, false, "but not the whole table");
        const columns = await h.sql(`SELECT a.attname AS name FROM pg_attribute a WHERE a.attrelid = '"OrgUnit"'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, '"OrgUnit"', a.attname, 'UPDATE') ORDER BY 1`, role);
        assert.deepEqual(columns.map((c) => c.name), ["isActive", "name", "parentId", "updatedAt"]);
      });
    });

    test("attendance_runtime_privileges: the role loses the table-level UPDATE on Attendance and keeps UPDATE on exactly checkOutAt, autoClosed and correctedAt (and SELECT, INSERT)", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT SELECT, INSERT, UPDATE ON "Attendance" TO "${role}"`); // what it had before
        const block = grantsBlock("20261213100200_attendance_runtime_privileges").replaceAll("hr_app", role);
        assert.equal(await h.failure(h.exec(block)), null);
        assert.deepEqual((await privilegesOf(role)).Attendance, ["INSERT", "SELECT", "UPDATE"], "it can still update (some columns)");
        assert.equal((await h.sql(`SELECT has_table_privilege($1, '"Attendance"', 'UPDATE') AS whole`, role))[0].whole, false);
        const columns = await h.sql(`SELECT a.attname AS name FROM pg_attribute a WHERE a.attrelid = '"Attendance"'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, '"Attendance"', a.attname, 'UPDATE') ORDER BY 1`, role);
        assert.deepEqual(columns.map((c) => c.name), ["autoClosed", "checkOutAt", "correctedAt"]);
      });
    });

    test("the script grants the same column-level UPDATE on Attendance as on OrgUnit, and takes back a stray one that arrived through another role's membership (refused, rolled back)", async () => {
      await withRole(async (role) => {
        await withRole(async (group) => {
          await h.exec(`GRANT UPDATE ("orgUnitId") ON "Attendance" TO "${group}"`);
          await h.exec(`GRANT "${group}" TO "${role}"`);
          const error = await runScript(role);
          assert.match(error?.message ?? "", /Privilege check failed: role .* has UPDATE on column "Attendance"\."orgUnitId" \(the model says it must not have it\)/);
          assert.deepEqual((await privilegesOf(role)).User, [], "rolled back with the rest");
        });
      });
      await withRole(async (role) => {
        assert.equal(await runScript(role), null);
        const columns = await h.sql(`SELECT a.attname AS name FROM pg_attribute a WHERE a.attrelid = '"Attendance"'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, '"Attendance"', a.attname, 'UPDATE') ORDER BY 1`, role);
        assert.deepEqual(columns.map((c) => c.name), ["autoClosed", "checkOutAt", "correctedAt"]);
      });
    });

    test("the script grants the same column-level UPDATE: organizationId, id and createdAt are not updatable, and there is no table-level UPDATE", async () => {
      await withRole(async (role) => {
        assert.equal(await runScript(role), null);
        const columns = await h.sql(`SELECT a.attname AS name FROM pg_attribute a WHERE a.attrelid = '"OrgUnit"'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, '"OrgUnit"', a.attname, 'UPDATE') ORDER BY 1`, role);
        assert.deepEqual(columns.map((c) => c.name), ["isActive", "name", "parentId", "updatedAt"]);
        assert.equal((await h.sql(`SELECT has_table_privilege($1, '"OrgUnit"', 'UPDATE') AS whole`, role))[0].whole, false);
      });
    });

    test("a role that has UPDATE on a column the model does not list (given beforehand) is taken back to the model by the script", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT UPDATE ("organizationId") ON "OrgUnit" TO "${role}"`);
        assert.equal(await runScript(role), null);
        assert.equal((await h.sql(`SELECT has_column_privilege($1, '"OrgUnit"', 'organizationId', 'UPDATE') AS can`, role))[0].can, false);
      });
    });

    test("both privilege statements do nothing when the role does not exist", async () => {
      const absent = `hr_it_absent_${crypto.randomBytes(3).toString("hex")}`;
      for (const name of ["20261209130000_business_time_zone", "20261209130100_organization_check_gate", "20261209140000_orgunit_names_among_active_units", "20261210100000_organization_management_privilege", "20261211100000_manager_assignment_history", "20261212100000_employee_unit_history", "20261212100200_orgunit_organization_immutable", "20261213100200_attendance_runtime_privileges"]) {
        assert.equal(await h.failure(h.exec(grantsBlock(name).replaceAll("hr_app", absent))), null, name);
      }
    });

    test("is repeatable, and does nothing at all when the role does not exist", async () => {
      await withRole(async (role) => {
        await h.exec(forRole(role));
        assert.equal(await h.failure(h.exec(forRole(role))), null);
      });
      assert.equal(await h.failure(h.exec(forRole(`hr_it_absent_${crypto.randomBytes(3).toString("hex")}`))), null);
    });
  });
});
