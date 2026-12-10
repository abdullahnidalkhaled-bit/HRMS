// The BASELINE FAILS CLOSED (the baseline-era counterpart of migration-fail-closed.integration.test.js, which keeps proving the same of the archived chain). The baseline is for EMPTY
// databases: it creates objects and never drops or alters one, so on a database that already has any of them it must stop, say so, and leave exactly what was there - no half schema,
// no changed row. Its privilege block must be conditional on the application role and must give exactly the net grants of the migrations it replaced, never more. The scripts are
// run by `prisma db execute`, the same engine that applies migrations (one multi-statement script = one transaction). Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const h = require("../support/db");
const catalog = require("../support/catalog");

const BASELINE = "20261214000000_baseline";
const BASELINE_SQL = fs.readFileSync(path.join(h.MIGRATIONS_DIR, BASELINE, "migration.sql"), "utf8");
const GRANTS = BASELINE_SQL.match(/DO \$grants\$[\s\S]*?\$grants\$;/)[0];
const PRISMA_CLI = path.join(h.ROOT, "node_modules", "prisma", "build", "index.js");

const adminUrlFor = (schema) => {
  const u = new URL(h.ctx.adminUrl);
  u.searchParams.set("schema", schema);
  return u.href;
};
// A script, as the Prisma engine runs it, in the given schema (the owner connection: it creates objects).
function runScript(sqlText, schema = h.ctx.schema) {
  const url = adminUrlFor(schema);
  const result = spawnSync(process.execPath, [PRISMA_CLI, "db", "execute", "--stdin", "--schema", path.join(h.ROOT, "prisma", "schema.prisma")], {
    cwd: h.ROOT,
    env: { ...process.env, DATABASE_URL: url, MIGRATE_DATABASE_URL: url },
    input: sqlText,
    encoding: "utf8",
    timeout: 120_000,
  });
  return { ok: result.status === 0, output: `${result.stdout}\n${result.stderr}` };
}
const snapshot = (schema) => catalog.snapshot((sql) => h.sql(sql), schema);
const objectsIn = async (schema) => ({
  tables: (await h.sql(`SELECT relname FROM pg_class WHERE relnamespace = '${schema}'::regnamespace AND relkind IN ('r','S','v','m') ORDER BY 1`)).map((r) => r.relname),
  functions: (await h.sql(`SELECT proname FROM pg_proc WHERE pronamespace = '${schema}'::regnamespace ORDER BY 1`)).map((r) => r.proname),
  types: (await h.sql(`SELECT typname FROM pg_type WHERE typnamespace = '${schema}'::regnamespace AND typtype IN ('e','c') AND typrelid = 0 ORDER BY 1`)).map((r) => r.typname),
});

describe("the baseline fails closed", () => {
  const scratch = [];
  before(() => h.start({ app: false }));
  after(async () => {
    try {
      for (const schema of scratch) await h.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await h.stop();
    }
  });
  const freshSchema = async (label) => {
    const name = `${h.ctx.schema}_${label}`;
    await h.exec(`CREATE SCHEMA "${name}"`);
    scratch.push(name);
    return name;
  };

  describe("on a database that is not empty", () => {
    test("applied again to a database that already has the schema it stops at its first statement, says what exists, and changes NOTHING (objects, privileges, the configuration row)", async () => {
      const before = await snapshot(h.ctx.schema);
      const [config] = await h.sql(`SELECT "id", "businessTimeZone", "attendanceSnapshotsSince"::text AS since, "updatedAt"::text AS updated FROM "SystemConfiguration"`);
      const run = runScript(BASELINE_SQL);
      assert.equal(run.ok, false, "the second application is refused");
      assert.match(run.output, /already exists/i);
      assert.deepEqual(await snapshot(h.ctx.schema), before, "not one object or privilege changed");
      assert.deepEqual(await h.sql(`SELECT "id", "businessTimeZone", "attendanceSnapshotsSince"::text AS since, "updatedAt"::text AS updated FROM "SystemConfiguration"`), [config], "the one row of data is exactly as it was");
    });

    for (const [label, conflict, what] of [
      ["tbl", `CREATE TABLE "User" ("id" integer)`, "a table named User"],
      ["typ", `CREATE TYPE "Role" AS ENUM ('X')`, "the enum type Role"],
      ["fun", `CREATE FUNCTION "hr_work_date"(checked_in timestamp without time zone, tz text) RETURNS date LANGUAGE sql AS 'SELECT NULL::date'`, "the function hr_work_date(timestamp, text)"],
    ]) {
      test(`${what} already exists: the baseline is refused and leaves NOTHING of itself behind - the script is one transaction`, async () => {
        const schema = await freshSchema(label);
        await h.exec(conflict.replace(/^(CREATE (?:TABLE|TYPE|FUNCTION)) /, `$1 "${schema}".`));
        const before = await objectsIn(schema);
        assert.equal(before.tables.length + before.functions.length + before.types.length, 1, "the schema starts with exactly the conflicting object");
        const run = runScript(BASELINE_SQL, schema);
        assert.equal(run.ok, false);
        assert.match(run.output, /already exists/i);
        assert.deepEqual(await objectsIn(schema), before, "no table, function, enum or trigger of the baseline survived the failure");
      });
    }
  });

  describe("the privilege block", () => {
    const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
    async function withRole(fn) {
      const name = `hr_it_b_${crypto.randomBytes(4).toString("hex")}`;
      await h.exclusiveRoleWork((tx) => tx.$executeRawUnsafe(`CREATE ROLE "${name}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`));
      try {
        return await fn(name);
      } finally {
        await h.exclusiveRoleWork(async (tx) => {
          await tx.$executeRawUnsafe(`DROP OWNED BY "${name}"`);
          await tx.$executeRawUnsafe(`DROP ROLE IF EXISTS "${name}"`);
        });
      }
    }
    const runBlock = (role, schema) =>
      h.exclusiveRoleWork(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path = "${schema}"`);
        await tx.$executeRawUnsafe(GRANTS.replaceAll("hr_app", role));
      });
    // table -> { table-level privileges, columns it may UPDATE }
    async function effective(role, schema) {
      const tables = await h.sql(`SELECT c.relname AS name, c.oid FROM pg_class c WHERE c.relnamespace = '${schema}'::regnamespace AND c.relkind = 'r' ORDER BY 1`);
      const result = {};
      for (const { name } of tables) {
        const regclass = `"${schema}"."${name}"`;
        const table = [];
        for (const p of PRIVILEGES) if ((await h.sql(`SELECT has_table_privilege($1, '${regclass}', '${p}') AS ok`, role))[0].ok) table.push(p);
        const columns = (
          await h.sql(`SELECT a.attname FROM pg_attribute a WHERE a.attrelid = '${regclass}'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, '${regclass}', a.attname, 'UPDATE') ORDER BY 1`, role)
        ).map((r) => r.attname);
        result[name] = { table, updateColumns: table.includes("UPDATE") ? "(all)" : columns };
      }
      return result;
    }
    const NET_GRANTS = {
      Attendance: { table: [], updateColumns: ["autoClosed", "checkOutAt", "correctedAt"] },
      AuditLog: { table: ["INSERT", "SELECT"], updateColumns: [] },
      EmployeeUnitHistory: { table: ["INSERT", "SELECT"], updateColumns: [] },
      ManagerAssignmentHistory: { table: ["INSERT", "SELECT"], updateColumns: [] },
      OrgUnit: { table: ["INSERT", "SELECT"], updateColumns: ["isActive", "name", "parentId", "updatedAt"] },
      Organization: { table: ["INSERT", "SELECT", "UPDATE"], updateColumns: "(all)" },
      PasswordResetToken: { table: ["DELETE", "INSERT", "SELECT", "UPDATE"], updateColumns: "(all)" },
      SystemConfiguration: { table: ["SELECT"], updateColumns: [] },
      User: { table: [], updateColumns: [] },
      _prisma_migrations: { table: [], updateColumns: [] },
    };
    const sortedTables = (map) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, { table: [...v.table].sort(), updateColumns: Array.isArray(v.updateColumns) ? [...v.updateColumns].sort() : v.updateColumns }]));

    test("with the role present it grants exactly the net grants of the 29 migrations (the full model is db-roles.sql's job) - never DELETE, TRUNCATE, REFERENCES or TRIGGER on a data table", async () => {
      await withRole(async (role) => {
        await runBlock(role, h.ctx.schema);
        const got = sortedTables(await effective(role, h.ctx.schema));
        assert.deepEqual(got, sortedTables(NET_GRANTS));
        for (const [table, { table: privileges }] of Object.entries(got)) {
          if (table === "PasswordResetToken") continue; // the only table that is cleaned up by the application (used and expired reset tokens)
          assert.ok(!privileges.some((p) => ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"].includes(p)), `${table}: ${privileges}`);
        }
        assert.ok(!got.PasswordResetToken.table.some((p) => ["TRUNCATE", "REFERENCES", "TRIGGER"].includes(p)));
      });
    });

    test("with the role ABSENT it does nothing, without an error: no privilege is created for a role that does not exist", async () => {
      const before = await snapshot(h.ctx.schema);
      await h.exclusiveRoleWork(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path = "${h.ctx.schema}"`);
        await tx.$executeRawUnsafe(GRANTS.replaceAll("hr_app", "hr_it_b_no_such_role_exists"));
      });
      assert.deepEqual(await snapshot(h.ctx.schema), before);
    });

    test("it is repeatable: run twice, the same privileges (REVOKE ALL first, then GRANT), and the migration history stays unreachable for the role", async () => {
      await withRole(async (role) => {
        await runBlock(role, h.ctx.schema);
        const once = sortedTables(await effective(role, h.ctx.schema));
        await runBlock(role, h.ctx.schema);
        assert.deepEqual(sortedTables(await effective(role, h.ctx.schema)), once);
        assert.deepEqual(once._prisma_migrations, { table: [], updateColumns: [] });
      });
    });
  });
});
