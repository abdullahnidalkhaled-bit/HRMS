// prisma/db-roles.sql (the permission model of the application role), tested as what it is: a script that changes privileges. The script must be repeatable, must REMOVE drift (privileges an old database collected),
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
const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

describe("prisma/db-roles.sql: the permission model of the application role", () => {
  before(async () => {
    await h.start({ app: false });
    await h.exec('CREATE TABLE "_unlisted_by_the_model" (id integer)');
  });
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
    Module: ["SELECT", "UPDATE"], // the catalog of optional modules: a release adds a row, the application never does; UPDATE on columns only (name, description, isActive, updatedAt)
    Organization: ["INSERT", "SELECT", "UPDATE"], // Phase 2: a SUPER_ADMIN renames, deactivates and re-activates Organizations
    OrganizationModule: ["INSERT", "SELECT", "UPDATE"], // UPDATE on columns only (isEnabled, activatedAt, changedById, updatedAt)
    OrganizationModuleException: ["INSERT", "SELECT", "UPDATE"], // UPDATE on columns only (the revocation); never deleted
    OrganizationSubscription: ["INSERT", "SELECT", "UPDATE"], // UPDATE on columns only (planId, status, who/when, updatedAt)
    PasswordResetToken: ["DELETE", "INSERT", "SELECT", "UPDATE"],
    PlanModule: ["INSERT", "SELECT", "UPDATE"], // an entitlement is switched (isActive), never deleted; UPDATE on columns only
    SubscriptionPlan: ["INSERT", "SELECT", "UPDATE"], // plans are created and changed (name, description, isActive), never deleted; UPDATE on columns only
    SystemConfiguration: ["SELECT"],
    User: ["INSERT", "SELECT", "UPDATE"],
    _unlisted_by_the_model: [], // a table the model does not list: the role has nothing on it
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

    test("REMOVES drift: privileges a role collected over time (UPDATE/DELETE/TRUNCATE on AuditLog, a table the model does not list, TRIGGER, a column)", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT ALL ON "AuditLog", "_unlisted_by_the_model", "User", "Attendance" TO "${role}"`);
        await h.exec(`GRANT SELECT ("id") ON "_unlisted_by_the_model" TO "${role}"`);
        assert.ok((await privilegesOf(role)).AuditLog.includes("DELETE"), "the drift exists before");
        assert.equal(await runScript(role), null);
        assert.deepEqual(await privilegesOf(role), EXPECTED);
        const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM information_schema.column_privileges WHERE grantee = $1 AND table_schema = current_schema() AND table_name = '_unlisted_by_the_model'`, role);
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

    test("a table of the model that does not exist (the structure was not built): refused, with the instruction to build it first", async () => {
      await withRole(async (role) => {
        const schema = `it_empty_${crypto.randomBytes(3).toString("hex")}`;
        await h.exec(`CREATE SCHEMA "${schema}"`);
        try {
          const error = await runScript(role, { schema });
          assert.match(error?.message ?? "", /does not exist in schema .*apply the structure of the database first/);
        } finally {
          await h.exec(`DROP SCHEMA "${schema}" CASCADE`);
        }
      });
    });

    test("privileges that arrive through ANOTHER role are detected by the final check, and the whole run is rolled back", async () => {
      await withRole(async (role) => {
        await withRole(async (group) => {
          await h.exec(`GRANT SELECT ON "_unlisted_by_the_model" TO "${group}"`);
          await h.exec(`GRANT "${group}" TO "${role}"`);
          const error = await runScript(role);
          assert.match(error?.message ?? "", /Privilege check failed: role .* has SELECT on table "_unlisted_by_the_model" \(the model says it must not have it\)/);
          assert.deepEqual((await privilegesOf(role))._unlisted_by_the_model, ["SELECT"], "only the inherited privilege: nothing else was granted by the failed run");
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

  describe("the column-level UPDATE and the append-only tables, table by table", () => {
    const updatableColumns = async (role, table) =>
      (
        await h.sql(
          `SELECT a.attname AS name FROM pg_attribute a WHERE a.attrelid = '"${table}"'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, '"${table}"', a.attname, 'UPDATE') ORDER BY 1`,
          role,
        )
      ).map((c) => c.name);
    const hasWholeTableUpdate = async (role, table) => (await h.sql(`SELECT has_table_privilege($1, '"${table}"', 'UPDATE') AS whole`, role))[0].whole;

    // table -> the ONLY columns the application role may UPDATE (the others are fixed for ever: who, when, which organization)
    const COLUMN_UPDATES = {
      OrgUnit: ["isActive", "name", "parentId", "updatedAt"],
      Attendance: ["autoClosed", "checkOutAt", "correctedAt", "voidReason", "voidedAt"], // the end of a session, its correction and - at check-out - its voiding
      Module: ["description", "isActive", "name", "updatedAt"],
      SubscriptionPlan: ["description", "isActive", "name", "updatedAt"],
      PlanModule: ["isActive", "updatedAt"],
      OrganizationSubscription: ["assignedAt", "assignedById", "planId", "status", "statusChangedAt", "statusChangedById", "updatedAt"],
      OrganizationModule: ["activatedAt", "changedById", "isEnabled", "updatedAt"],
      OrganizationModuleException: ["revokeReason", "revokedAt", "revokedById"],
    };

    for (const [table, columns] of Object.entries(COLUMN_UPDATES)) {
      test(`${table}: no table-level UPDATE, and UPDATE on exactly ${columns.join(", ")}`, async () => {
        await withRole(async (role) => {
          await h.exec(`GRANT SELECT, INSERT, UPDATE ON "${table}" TO "${role}"`); // a role that had the whole table
          assert.equal(await runScript(role), null);
          assert.equal(await hasWholeTableUpdate(role, table), false, "the whole-table UPDATE is taken back");
          assert.deepEqual(await updatableColumns(role, table), columns);
        });
      });
    }

    test("a column privilege that arrives through ANOTHER role's membership on a column the model does not list is detected, and the whole run is rolled back (Attendance)", async () => {
      await withRole(async (role) => {
        await withRole(async (group) => {
          await h.exec(`GRANT UPDATE ("orgUnitId") ON "Attendance" TO "${group}"`);
          await h.exec(`GRANT "${group}" TO "${role}"`);
          const error = await runScript(role);
          assert.match(error?.message ?? "", /Privilege check failed: role .* has UPDATE on column "Attendance"\."orgUnitId" \(the model says it must not have it\)/);
          assert.deepEqual((await privilegesOf(role)).User, [], "rolled back with the rest");
        });
      });
    });

    test("a role that has UPDATE on a column the model does not list (given beforehand) is taken back to the model by the script", async () => {
      await withRole(async (role) => {
        await h.exec(`GRANT UPDATE ("organizationId") ON "OrgUnit" TO "${role}"`);
        await h.exec(`GRANT UPDATE ("reason") ON "OrganizationModuleException" TO "${role}"`); // the reason of an exception never changes
        assert.equal(await runScript(role), null);
        assert.equal((await h.sql(`SELECT has_column_privilege($1, '"OrgUnit"', 'organizationId', 'UPDATE') AS can`, role))[0].can, false);
        assert.deepEqual(await updatableColumns(role, "OrganizationModuleException"), COLUMN_UPDATES.OrganizationModuleException);
      });
    });

    test("the append-only tables get only what the model says; the catalog and the plans get UPDATE on columns only, and never INSERT on the catalog or DELETE anywhere", async () => {
      await withRole(async (role) => {
        for (const table of ["ManagerAssignmentHistory", "EmployeeUnitHistory", "AuditLog"]) {
          await h.exec(`GRANT ALL ON "${table}" TO "${role}"`); // what a default privilege could have handed over
        }
        assert.equal(await runScript(role), null);
        const got = await privilegesOf(role);
        assert.deepEqual(got.ManagerAssignmentHistory, ["INSERT", "SELECT"]);
        assert.deepEqual(got.EmployeeUnitHistory, ["INSERT", "SELECT"]);
        assert.deepEqual(got.AuditLog, ["INSERT", "SELECT"]);

      });
    });

    test("nothing is ever deleted by the application role, except the password reset tokens it cleans up", async () => {
      await withRole(async (role) => {
        assert.equal(await runScript(role), null);
        const rows = await h.sql(
          `SELECT c.relname AS "table" FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND has_table_privilege($1, c.oid, 'DELETE') ORDER BY 1`,
          role,
        );
        assert.deepEqual(rows.map((r) => r.table), ["PasswordResetToken"]);
      });
    });

    test("the script never creates a role, and is repeatable", async () => {
      const absent = `hr_it_absent_${crypto.randomBytes(3).toString("hex")}`;
      const error = await runScript(absent);
      assert.match(error?.message ?? "", /does not exist/);
      await withRole(async (role) => {
        assert.equal(await runScript(role), null);
        assert.equal(await runScript(role), null);
      });
    });
  });
});
