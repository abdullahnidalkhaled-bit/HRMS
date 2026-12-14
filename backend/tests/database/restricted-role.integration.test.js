// What the application can and cannot do as its RESTRICTED database role (the role of DATABASE_URL), against a real PostgreSQL whose
// privileges were set by the real prisma/db-roles.sql. The migration role (TEST_DATABASE_URL) owns the tables and builds fixtures;
// everything under test below is executed by the application role through its own connection (h.runtimeClient()).
//
// A denied statement is never accepted as "denied" on its own: each denial says WHERE it came from. "permission denied for ..." is
// the privilege rule; "AuditLog is append-only" is the trigger. Both are SQLSTATE 42501, so the code alone proves nothing.
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");

const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
// The permission model, written down independently of the script that applies it (prisma/db-roles.sql). A table that is not
// listed must have NO privilege: adding a table to the schema without deciding its permissions fails the test below.
const MODEL = {
  Attendance: ["SELECT", "INSERT", "UPDATE"],
  AuditLog: ["SELECT", "INSERT"],
  EmployeeUnitHistory: ["SELECT", "INSERT"], // Phase 4: append-only; the rows are written by a trigger that runs as the invoker
  ManagerAssignmentHistory: ["SELECT", "INSERT"], // Phase 3: append-only; the rows are written by a trigger that runs as the invoker
  OrgUnit: ["SELECT", "INSERT", "UPDATE"], // units are DEACTIVATED (an UPDATE), never deleted: no runtime operation needs DELETE. UPDATE is COLUMN-level since Phase 4 (see test 13)
  Organization: ["SELECT", "INSERT", "UPDATE"], // Phase 2: a SUPER_ADMIN renames, deactivates and re-activates Organizations (never DELETE); the unit checks need no row lock
  PasswordResetToken: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  SystemConfiguration: ["SELECT"], // the business time zone and the accidental-check-out threshold: read by the application, changed only by the owner role
  User: ["SELECT", "INSERT", "UPDATE"],
  // Phase 10: subscriptions and optional modules. The catalog is read-only for the application, a plan is created and fixed, the Organization's subscription / activation / exceptions are
  // written by a SUPER_ADMIN (UPDATE on columns only, see "the column-level UPDATE" below) and nothing here is ever deleted.
  Module: ["SELECT", "UPDATE"], // columns only: name, description, isActive, updatedAt (never the code, never an INSERT: the catalog is managed by releases)
  SubscriptionPlan: ["SELECT", "INSERT", "UPDATE"], // columns only: name, description, isActive, updatedAt
  PlanModule: ["SELECT", "INSERT", "UPDATE"], // columns only: isActive, updatedAt (an entitlement is switched, never deleted)
  OrganizationSubscription: ["SELECT", "INSERT", "UPDATE"],
  OrganizationModule: ["SELECT", "INSERT", "UPDATE"],
  OrganizationModuleException: ["SELECT", "INSERT", "UPDATE"],
};

const PRIVILEGE_DENIED = /permission denied for (table|schema|database)|must be owner of/i;
const TRIGGER_DENIED = /AuditLog is append-only: (UPDATE|DELETE) is not allowed/;
const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;

describe("the application runs as a restricted database role", () => {
  let rt;
  let role;

  before(async () => {
    await h.start(); // the real application too: it runs as the same restricted role
    rt = h.runtimeClient();
    role = h.ctx.runtimeRole;
  });
  after(() => h.stop());

  describe("the two roles", () => {
    test("the migration role and the application role are different roles, and the application role is not powerful", async (t) => {
      const facts = await h.environment();
      t.diagnostic(`PostgreSQL: ${facts.version}`);
      t.diagnostic(`migration role: ${facts.migrationRole} (superuser: ${facts.migrationRoleIsSuperuser}) | application role: ${facts.applicationRole} (temporary: ${facts.temporaryApplicationRole}) | database: ${facts.database}`);
      t.diagnostic(`integrity role: ${facts.integrityRole} (superuser: ${facts.integrityRoleIsSuperuser}; any role attribute: ${facts.integrityRoleIsPowerful})`);
      assert.notEqual(facts.applicationRole, facts.migrationRole);
      assert.equal(facts.applicationRole, role);
      assert.equal(facts.applicationRoleIsPowerful, false, "no superuser, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS");
      assert.match(facts.database, /_test$/);
      // the third role, the one of the database-integrity tests: neither of the other two, and not a superuser either
      assert.notEqual(facts.integrityRole, facts.migrationRole);
      assert.notEqual(facts.integrityRole, facts.applicationRole);
      assert.equal(facts.integrityRoleIsPowerful, false, "the integrity role is not a superuser and has no role attribute");
    });

    test("the application's OWN client (the one the HTTP app uses) connects as the application role", async () => {
      const [row] = await h.ctx.appPrisma.$queryRaw`SELECT current_user AS "user"`;
      assert.equal(row.user, role);
    });

    test("the application role owns nothing in the schema and is a member of no other role", async () => {
      const [row] = await h.sql(
        `SELECT (SELECT count(*)::int FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relowner = r.oid) AS owned,
                (SELECT count(*)::int FROM pg_auth_members WHERE member = r.oid) AS memberships
           FROM pg_roles r WHERE r.rolname = $1`,
        role,
      );
      assert.deepEqual({ ...row }, { owned: 0, memberships: 0 });
    });

    test("its timeouts are set for THIS database only, and the migration role is not limited", async () => {
      const settings = await h.sql(
        `SELECT s.setconfig::text AS config, s.setdatabase <> 0 AS "forThisDatabaseOnly"
           FROM pg_db_role_setting s WHERE s.setrole = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
        role,
      );
      assert.equal(settings.length, 1);
      assert.equal(settings[0].forThisDatabaseOnly, true, "a role setting without IN DATABASE would follow the role into every database");
      assert.match(settings[0].config, /statement_timeout=5s/);
      assert.match(settings[0].config, /lock_timeout=3s/);
      assert.match(settings[0].config, /idle_in_transaction_session_timeout=10s/);

      const [app] = await rt.$queryRaw`SELECT current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt, current_setting('idle_in_transaction_session_timeout') AS it`;
      assert.deepEqual({ ...app }, { st: "5s", lt: "3s", it: "10s" }, "as the application role connects, the timeouts are in force");
      const [admin] = await h.ctx.prisma.$queryRaw`SELECT current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt`;
      assert.deepEqual({ ...admin }, { st: "0", lt: "0" }, "the migration role has no timeout");
    });
  });

  describe("the permission model: what the role may do to each table", () => {
    test("every table of the schema is in the model, and the role has EXACTLY the modelled privileges on it (nothing more, nothing less)", async () => {
      // "may UPDATE" = on the table or on any column (OrgUnit: columns only, Phase 4); a column-level UPDATE on any OTHER table would show up here too
      const rows = await h.sql(
        `SELECT c.relname AS "table", p.privilege, (CASE WHEN p.privilege IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') THEN has_any_column_privilege($1, c.oid, p.privilege) ELSE has_table_privilege($1, c.oid, p.privilege) END) AS granted
           FROM pg_class c CROSS JOIN (VALUES ${PRIVILEGES.map((p) => `('${p}')`).join(", ")}) AS p(privilege)
          WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p') ORDER BY 1, 2`,
        role,
      );
      const tables = [...new Set(rows.map((r) => r.table))].sort();
      assert.deepEqual(tables, Object.keys(MODEL).sort(), "a new table needs an entry in the model (and in prisma/db-roles.sql)");
      for (const row of rows) {
        assert.equal(row.granted, MODEL[row.table].includes(row.privilege), `${row.table}: ${row.privilege} should be ${MODEL[row.table].includes(row.privilege) ? "granted" : "denied"}`);
      }
    });

    test("no column-level privilege adds anything, no sequence is reachable, and the role cannot create objects in the schema", async () => {
      // the tables whose rows are never changed by the application have no UPDATE on ANY column (a column grant would not show as a table privilege)
      const neverUpdated = ["AuditLog", "ManagerAssignmentHistory", "EmployeeUnitHistory"];
      const [columns] = await h.sql(
        `SELECT count(*)::int AS n FROM information_schema.column_privileges WHERE grantee = $1 AND table_schema = current_schema() AND table_name = ANY($2::text[]) AND privilege_type = 'UPDATE'`,
        role,
        neverUpdated,
      );
      assert.equal(columns.n, 0, "no UPDATE on any column of an append-only table");
      // the catalog and the plans change ONLY in the columns of the model (never the code, never an id, never who/when it was created)
      const COLUMN_UPDATES = {
        Module: ["description", "isActive", "name", "updatedAt"],
        SubscriptionPlan: ["description", "isActive", "name", "updatedAt"],
        PlanModule: ["isActive", "updatedAt"],
        OrganizationSubscription: ["assignedAt", "assignedById", "planId", "status", "statusChangedAt", "statusChangedById", "updatedAt"],
        OrganizationModule: ["activatedAt", "changedById", "isEnabled", "updatedAt"],
      };
      for (const [table, expected] of Object.entries(COLUMN_UPDATES)) {
        const got = await h.sql(`SELECT column_name AS c FROM information_schema.column_privileges WHERE grantee = $1 AND table_schema = current_schema() AND table_name = $2 AND privilege_type = 'UPDATE' ORDER BY 1`, role, table);
        assert.deepEqual(got.map((r) => r.c), expected, `${table}: UPDATE on exactly the modelled columns`);
      }
      const [sequences] = await h.sql(`SELECT count(*)::int AS n FROM pg_sequence q JOIN pg_class c ON c.oid = q.seqrelid WHERE c.relnamespace = current_schema()::regnamespace AND has_sequence_privilege($1, c.oid, 'USAGE, SELECT, UPDATE')`, role);
      assert.equal(sequences.n, 0, "no sequence is reachable");
      const [schema] = await h.sql(`SELECT has_schema_privilege($1, current_schema(), 'USAGE') AS usage, has_schema_privilege($1, current_schema(), 'CREATE') AS "create"`, role);
      assert.deepEqual({ ...schema }, { usage: true, create: false });
      const [database] = await h.sql(`SELECT has_database_privilege($1, current_database(), 'CONNECT') AS connect, has_database_privilege($1, current_database(), 'CREATE') AS "create"`, role);
      assert.deepEqual({ ...database }, { connect: true, create: false }, "it cannot create schemas either");
    });

    test("default privileges would hand the role NO future table", async () => {
      const rows = await h.sql(`SELECT defaclobjtype::text AS kind FROM pg_default_acl WHERE defaclnamespace = current_schema()::regnamespace AND defaclacl::text LIKE '%' || $1 || '=%'`, role);
      assert.deepEqual(rows, []);
    });
  });

  describe("1-6. ordinary operations work for the application role", () => {
    let org;
    let unit;
    let employee;

    before(async () => {
      ({ organization: org, unit } = await h.createOrganization("Role test organization", "Role test unit"));
      employee = await h.createUser("EMPLOYEE", unit.id);
    });

    test("1. reads: every table that the application reads (the model API too: the Prisma client of the application)", async () => {
      for (const table of ["User", "OrgUnit", "Organization", "Attendance", "AuditLog", "PasswordResetToken"]) {
        assert.equal(await h.failure(rt.$queryRawUnsafe(`SELECT count(*) FROM "${table}"`)), null, table);
      }
      assert.ok((await h.ctx.appPrisma.organization.findMany()).length >= 1);
    });

    test("2. Organization: read, create (with its first unit), rename, deactivate and re-activate; never delete", async () => {
      const orgId = id("org");
      await rt.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`INSERT INTO "Organization" ("id", "name", "updatedAt") VALUES ($1, 'Created by the application', now())`, orgId);
        await tx.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "updatedAt") VALUES ($1, 'First', $2, now())`, id("u"), orgId);
      });
      // Phase 2: what a SUPER_ADMIN does through PATCH and DELETE /api/organizations/:id is an UPDATE made by this role
      for (const statement of [`UPDATE "Organization" SET "name" = 'Renamed by the application' WHERE "id" = $1`, `UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, `UPDATE "Organization" SET "isActive" = true WHERE "id" = $1`]) {
        assert.equal(await h.failure(rt.$executeRawUnsafe(statement, orgId)), null, statement);
      }
      assert.equal((await h.sql(`SELECT "name", "isActive" FROM "Organization" WHERE "id" = $1`, orgId))[0].name, "Renamed by the application");
      // an Organization is never deleted
      for (const statement of [`DELETE FROM "Organization" WHERE "id" = $1`, `TRUNCATE "Organization" CASCADE`]) {
        const denied = await h.failure(rt.$executeRawUnsafe(statement, ...(statement.startsWith("DELETE") ? [orgId] : [])));
        assert.equal(denied?.code, "42501", statement);
        assert.match(denied.message, PRIVILEGE_DENIED);
      }
    });

    test("3. Units: create, rename, move and DEACTIVATE (the way a unit goes away); never delete", async () => {
      const unitId = id("u");
      assert.ok((await rt.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "OrgUnit"`))[0].n >= 1, "SELECT works for the application role");
      assert.equal(await h.failure(rt.$executeRawUnsafe(`INSERT INTO "OrgUnit" ("id", "name", "organizationId", "updatedAt") VALUES ($1, 'Second', $2, now())`, unitId, org.id)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "name" = 'Second renamed', "parentId" = $2 WHERE "id" = $1`, unitId, unit.id)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unitId)), null, "deactivation works for the application role");
      assert.equal((await h.sql(`SELECT "isActive" FROM "OrgUnit" WHERE "id" = $1`, unitId))[0].isActive, false);

      // a PHYSICAL delete is refused by the privilege rule, active or not - and the row is still there
      for (const target of [unitId, unit.id]) {
        const denied = await h.failure(rt.$executeRawUnsafe(`DELETE FROM "OrgUnit" WHERE "id" = $1`, target));
        assert.equal(denied?.code, "42501");
        assert.match(denied.message, /permission denied for table/i, "the PRIVILEGE rule answered, not a trigger or a foreign key");
        assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "OrgUnit" WHERE "id" = $1`, target))[0].n, 1);
      }
      const truncate = await h.failure(rt.$executeRawUnsafe(`TRUNCATE "OrgUnit" CASCADE`));
      assert.equal(truncate?.code, "42501");
    });

    test("4. Users: create and update; never delete", async () => {
      const userId = id("user");
      assert.equal(
        await h.failure(
          rt.$executeRawUnsafe(
            `INSERT INTO "User" ("id", "name", "email", "passwordHash", "role", "organizationId", "orgUnitId", "updatedAt") VALUES ($1, 'New user', $2, 'x', 'EMPLOYEE', $3, $4, now())`,
            userId,
            `${userId}@hr.test`,
            org.id,
            unit.id,
          ),
        ),
        null,
      );
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "User" SET "name" = 'Renamed', "tokenVersion" = "tokenVersion" + 1 WHERE "id" = $1`, userId)), null);
      const denied = await h.failure(rt.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = $1`, userId));
      assert.equal(denied?.code, "42501");
      assert.match(denied.message, PRIVILEGE_DENIED);
    });

    test("5. Attendance: check in, close and correct a session; never delete one", async () => {
      const sessionId = id("att");
      assert.equal(
        await h.failure(
          rt.$executeRawUnsafe(
            `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot")
             SELECT $1, u."id", u."organizationId", u."orgUnitId", '2026-12-10', '2026-12-10 08:00', 'UTC' FROM "User" u WHERE u."id" = $2`,
            sessionId,
            employee.id,
          ),
        ),
        null,
      );
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = '2026-12-10 16:00', "autoClosed" = true, "correctedAt" = now() WHERE "id" = $1`, sessionId)), null);
      const denied = await h.failure(rt.$executeRawUnsafe(`DELETE FROM "Attendance" WHERE "id" = $1`, sessionId));
      assert.equal(denied?.code, "42501");
      assert.match(denied.message, PRIVILEGE_DENIED);
    });

    test("6. password reset tokens: create, mark used, clean up", async () => {
      const tokenId = id("tok");
      await rt.$executeRawUnsafe(`INSERT INTO "PasswordResetToken" ("id", "userId", "tokenHash", "expiresAt") VALUES ($1, $2, $3, now() + interval '1 hour')`, tokenId, employee.id, id("hash"));
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "PasswordResetToken" SET "usedAt" = now() WHERE "id" = $1`, tokenId)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`DELETE FROM "PasswordResetToken" WHERE "id" = $1`, tokenId)), null);
    });
  });

  describe("6-8. AuditLog: the privilege rule AND the trigger, each proven on its own", () => {
    let auditId;

    before(async () => {
      auditId = id("audit");
      assert.equal(await h.failure(rt.$executeRawUnsafe(`INSERT INTO "AuditLog" ("id", "action", "entity", "entityId") VALUES ($1, 'TEST_ACTION', 'Test', 'entity-1')`, auditId)), null, "the application can APPEND");
    });
    const original = async () => (await h.sql(`SELECT "action", "entity", "entityId", "createdAt"::text AS "createdAt" FROM "AuditLog" WHERE "id" = $1`, auditId))[0];

    test("the application can read what it appended", async () => {
      assert.equal((await rt.$queryRawUnsafe(`SELECT "action" FROM "AuditLog" WHERE "id" = $1`, auditId))[0].action, "TEST_ACTION");
    });

    test("7-8. UPDATE and DELETE are denied by the PRIVILEGE RULE (SQLSTATE 42501, 'permission denied'), not by the trigger", async () => {
      const before = await original();
      for (const [label, statement] of [
        ["UPDATE", `UPDATE "AuditLog" SET "action" = 'TAMPERED' WHERE "id" = $1`],
        ["DELETE", `DELETE FROM "AuditLog" WHERE "id" = $1`],
      ]) {
        const error = await h.failure(rt.$executeRawUnsafe(statement, auditId));
        assert.equal(error?.code, "42501", label);
        assert.match(error.message, /permission denied for table/i, `${label} is refused before any row is touched`);
        assert.doesNotMatch(error.message, /append-only/, `${label}: the trigger never ran`);
      }
      const truncate = await h.failure(rt.$executeRawUnsafe(`TRUNCATE "AuditLog"`));
      assert.equal(truncate?.code, "42501");
      assert.match(truncate.message, /permission denied/i);
      assert.deepEqual(await original(), before, "the row is unchanged");
    });

    test("the TRIGGER holds on its own: even a role that was granted UPDATE and DELETE (the drift of an old database) is refused by it", async () => {
      await h.exec(`GRANT UPDATE, DELETE ON "AuditLog" TO "${role}"`);
      try {
        const before = await original();
        for (const [label, statement] of [
          ["UPDATE", `UPDATE "AuditLog" SET "action" = 'TAMPERED' WHERE "id" = $1`],
          ["DELETE", `DELETE FROM "AuditLog" WHERE "id" = $1`],
        ]) {
          const error = await h.failure(rt.$executeRawUnsafe(statement, auditId));
          assert.equal(error?.code, "42501", label);
          assert.match(error.message, TRIGGER_DENIED, `${label} reached the row and was stopped by the trigger`);
          assert.doesNotMatch(error.message, /permission denied/i);
        }
        assert.deepEqual(await original(), before, "the row is unchanged");
      } finally {
        await h.exec(`REVOKE UPDATE, DELETE ON "AuditLog" FROM "${role}"`);
      }
    });

    test("... and the OWNER (the migration role, a superuser here) is refused by the trigger too", async () => {
      const before = await original();
      for (const statement of [`UPDATE "AuditLog" SET "action" = 'TAMPERED' WHERE "id" = $1`, `DELETE FROM "AuditLog" WHERE "id" = $1`]) {
        const error = await h.failure(h.exec(statement, auditId));
        assert.equal(error?.code, "42501");
        assert.match(error.message, TRIGGER_DENIED);
      }
      assert.deepEqual(await original(), before);
    });

    test("the triggers are attached to AuditLog, enabled for EVERY session (ALWAYS: also under session_replication_role = replica), and the application role cannot switch them off", async () => {
      const [trigger] = await h.sql(`SELECT t.tgenabled::text AS enabled, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t WHERE t.tgrelid = '"AuditLog"'::regclass AND t.tgname = 'AuditLog_append_only'`);
      assert.equal(trigger.enabled, "A"); // was "O" (origin only) until the audit-trail protection: a session in replica mode skipped it
      assert.match(trigger.def, /BEFORE DELETE OR UPDATE ON .*"AuditLog" FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only\(\)/);
      const [truncate] = await h.sql(`SELECT t.tgenabled::text AS enabled, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t WHERE t.tgrelid = '"AuditLog"'::regclass AND t.tgname = 'AuditLog_no_truncate'`);
      assert.equal(truncate.enabled, "A");
      assert.match(truncate.def, /BEFORE TRUNCATE ON .*"AuditLog" FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only\(\)/);
      for (const statement of [
        `ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_append_only"`,
        `ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_no_truncate"`,
        `DROP TRIGGER "AuditLog_append_only" ON "AuditLog"`,
        `DROP TRIGGER "AuditLog_no_truncate" ON "AuditLog"`,
        `SET session_replication_role = replica`,
      ]) {
        const error = await h.failure(rt.$executeRawUnsafe(statement));
        assert.equal(error?.code, "42501", statement);
      }
    });
  });

  // The live database still has a Prisma migration table (inert, one row) from the history that was retired on purpose; a built test schema has none. The owner creates one here, as
  // Prisma did, to prove that what a table of the history carried is invisible to the application role: it is not in the model, so it has no privilege at all.
  describe("9. a Prisma migration table (the live database still has one) is invisible to the application", () => {
    before(() =>
      h.exec(`CREATE TABLE "_prisma_migrations" ("id" varchar(36) PRIMARY KEY, "checksum" varchar(64) NOT NULL, "finished_at" timestamptz, "migration_name" varchar(255) NOT NULL, "logs" text, "rolled_back_at" timestamptz, "started_at" timestamptz NOT NULL DEFAULT now(), "applied_steps_count" integer NOT NULL DEFAULT 0)`),
    );
    after(() => h.exec(`DROP TABLE "_prisma_migrations"`));
    for (const statement of [
      `SELECT * FROM "_prisma_migrations"`,
      `INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "started_at", "applied_steps_count") VALUES ('x', 'x', 'x', now(), 0)`,
      `UPDATE "_prisma_migrations" SET "applied_steps_count" = 0`,
      `DELETE FROM "_prisma_migrations"`,
    ]) {
      test(statement.slice(0, 40), async () => {
        const error = await h.failure(rt.$executeRawUnsafe(statement));
        assert.equal(error?.code, "42501");
        assert.match(error.message, /permission denied for table/i);
      });
    }
  });

  describe("10. the application role can neither change the schema nor build one", () => {
    for (const statement of [
      `CREATE TABLE "Evil" ("id" integer)`,
      `CREATE FUNCTION evil() RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
      `ALTER TABLE "User" ADD COLUMN "evil" integer`,
      `ALTER TABLE "Attendance" DROP COLUMN "workDate"`,
      `DROP TABLE "PasswordResetToken"`,
      `DROP INDEX "Attendance_one_session_per_workdate"`,
      `ALTER TYPE "Role" ADD VALUE 'EVIL'`,
      `CREATE TRIGGER evil BEFORE INSERT ON "User" FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only()`,
      `ALTER TABLE "Attendance" DISABLE TRIGGER "Attendance_work_date_consistency"`,
      `DROP TRIGGER "Attendance_legacy_exemption_guard" ON "Attendance"`,
      `DROP TRIGGER "OrgUnit_organization_keeps_unit_active" ON "OrgUnit"`,
      // Phase 10
      `DROP INDEX "Attendance_one_void_per_workdate"`,
      `DROP TRIGGER "Attendance_void_guard" ON "Attendance"`,
      `ALTER TABLE "Organization" DISABLE TRIGGER "Organization_setup_is_one_way"`,
      `ALTER TABLE "OrganizationModuleException" DISABLE TRIGGER "OrganizationModuleException_guard"`,
      `DROP FUNCTION organization_module_effective(text, text)`,
      `ALTER TABLE "SystemConfiguration" DROP CONSTRAINT "SystemConfiguration_accidental_checkout_range"`,
    ]) {
      test(statement.slice(0, 70), async () => {
        const error = await h.failure(rt.$executeRawUnsafe(statement));
        assert.equal(error?.code, "42501");
        assert.match(error.message, PRIVILEGE_DENIED);
      });
    }

    test("it cannot build a database either: no schema (the structure of an installation) is created by it, and nothing is left behind", async () => {
      const schema = `denied_${crypto.randomBytes(3).toString("hex")}`;
      const error = await h.failure(rt.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`));
      assert.equal(error?.code, "42501");
      assert.match(error.message, PRIVILEGE_DENIED);
      const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1`, schema);
      assert.equal(n, 0, "no schema was created");
    });
  });

  describe("11-12. the unit / Organization checks need no privilege to update an Organization (the role has one since Phase 2, for something else)", () => {
    test("11. the application role CAN lock an Organization row (Phase 2: it has UPDATE for organization management); no check depends on it", async () => {
      const { organization } = await h.createOrganization("Lock test", "Lock unit");
      const lock = await h.failure(rt.$transaction((tx) => tx.$queryRawUnsafe(`SELECT "id" FROM "Organization" WHERE "id" = $1 FOR NO KEY UPDATE`, organization.id)));
      assert.equal(lock, null);
    });

    test("12b. ... and WITHOUT it the checks answer exactly the same: with UPDATE on Organization withdrawn from the role for the length of this test, a unit is deactivated, the last one is refused, an administrator is protected (it is given back afterwards)", async () => {
      const grantee = `"${role}"`;
      await h.exec(`REVOKE UPDATE ON "Organization" FROM ${grantee}`);
      try {
        const { organization, unit } = await h.createOrganization("Without update", "First");
        const second = await h.createOrgUnit({ organizationId: organization.id, name: "Second" });
        assert.equal((await h.failure(rt.$executeRawUnsafe(`UPDATE "Organization" SET "name" = 'x' WHERE "id" = $1`, organization.id)))?.code, "42501", "(the revoke took effect)");
        assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unit.id)), null);
        assert.equal((await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, second.id)))?.code, "23514", "the last active unit: refused by the rule, not by a missing privilege");
        // the administrator protection of Phase 2 reads "User" and "Organization" only, too
        const admin = await h.createUser("ADMIN", null, { organizationId: organization.id });
        const refused = await h.failure(rt.$executeRawUnsafe(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, admin.id));
        assert.equal(refused?.code, "23514");
        assert.match(refused.message, /must keep at least one active administrator/);
      } finally {
        await h.exec(`GRANT UPDATE ON "Organization" TO ${grantee}`);
      }
    });

    test("12. the checks (they run as the invoker, SELECT only) work for it: deactivate one of two units, refuse the last, move, create", async () => {
      const { organization, unit } = await h.createOrganization("Trigger test", "First");
      const second = await h.createOrgUnit({ organizationId: organization.id, name: "Second" });
      const other = await h.createOrganization("Trigger test target", "Target first");
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, unit.id)), null);
      const last = await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, second.id));
      assert.equal(last?.code, "23514", "the invariant is enforced for this role too");
      // Until Phase 4 this role could also MOVE the unit to another Organization with raw SQL (this test used to assert that it works): it can not any more -
      // PostgreSQL refuses the column (42501) before any check is asked. Test 13 and tests/database/orgunit-organization-immutable have the rest.
      const moved = await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "organizationId" = $2 WHERE "id" = $1`, unit.id, other.organization.id));
      assert.equal(moved?.code, "42501");
      assert.equal((await h.sql(`SELECT "organizationId" FROM "OrgUnit" WHERE "id" = $1`, unit.id))[0].organizationId, organization.id, "the unit stays in its Organization");
    });

    test("13. UPDATE on OrgUnit is COLUMN-level: rename, move and deactivate work; organizationId, id and createdAt can not be written, whatever the statement", async () => {
      const { organization, unit } = await h.createOrganization("Column test", "Root");
      const child = await h.createOrgUnit({ organizationId: organization.id, name: "Child" });
      assert.equal((await h.sql(`SELECT has_table_privilege($1, '"OrgUnit"', 'UPDATE') AS whole`, role))[0].whole, false, "no table-level UPDATE");
      const updatable = await h.sql(`SELECT a.attname AS name FROM pg_attribute a WHERE a.attrelid = '"OrgUnit"'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, '"OrgUnit"', a.attname, 'UPDATE') ORDER BY 1`, role);
      assert.deepEqual(updatable.map((c) => c.name), ["isActive", "name", "parentId", "updatedAt"]);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "name" = 'Renamed', "parentId" = $2, "updatedAt" = now() WHERE "id" = $1`, child.id, unit.id)), null, "rename + move");
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, child.id)), null, "deactivate");
      for (const [column, value] of [["organizationId", "'x'"], ["id", "'x'"], ["createdAt", "now()"]]) {
        const error = await h.failure(rt.$executeRawUnsafe(`UPDATE "OrgUnit" SET "${column}" = ${value} WHERE "id" = $1`, child.id));
        assert.equal(error?.code, "42501", column);
      }
      // a statement that only LOCKS rows (what the deactivation of a unit does) needs UPDATE on some column, which it has
      assert.equal(await h.failure(rt.$queryRawUnsafe(`SELECT "id" FROM "OrgUnit" WHERE "id" = $1 FOR NO KEY UPDATE`, unit.id)), null);
    });

    test("the earlier claim 'UPDATE on Organization is needed for the lock' is retired, and the PostgreSQL fact behind it is recorded: a COLUMN-level UPDATE would have been enough", async () => {
      // On a scratch table of this test schema: FOR NO KEY UPDATE needs UPDATE on at least one column, nothing more.
      await h.exec(`CREATE TABLE "IT_lock_fact" ("id" integer PRIMARY KEY, "payload" text)`);
      try {
        await h.exec(`INSERT INTO "IT_lock_fact" VALUES (1, 'x')`);
        await h.exec(`GRANT SELECT ON "IT_lock_fact" TO "${role}"`);
        const lock = () => rt.$transaction((tx) => tx.$queryRawUnsafe(`SELECT "id" FROM "IT_lock_fact" WHERE "id" = 1 FOR NO KEY UPDATE`));
        assert.equal((await h.failure(lock()))?.code, "42501", "SELECT alone: refused");
        await h.exec(`GRANT UPDATE ("payload") ON "IT_lock_fact" TO "${role}"`);
        assert.equal(await h.failure(lock()), null, "a single column-level UPDATE: the lock is granted");
        const rewrite = await h.failure(rt.$executeRawUnsafe(`UPDATE "IT_lock_fact" SET "id" = 2 WHERE "id" = 1`));
        assert.equal(rewrite?.code, "42501", "... while the other columns stay unwritable");
      } finally {
        await h.exec(`DROP TABLE "IT_lock_fact"`);
      }
    });
  });

  describe("13. SystemConfiguration (the business time zone): readable by the application role, changeable by nobody but the migration role", () => {
    test("the application role reads it", async () => {
      const rows = await rt.$queryRawUnsafe(`SELECT "id", "businessTimeZone" FROM "SystemConfiguration"`);
      assert.deepEqual(rows.map((r) => ({ ...r })), [{ id: 1, businessTimeZone: "UTC" }]);
    });

    for (const [label, statement] of [
      ["UPDATE the zone", `UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Asia/Riyadh'`],
      ["INSERT another row", `INSERT INTO "SystemConfiguration" ("id", "businessTimeZone") VALUES (2, 'UTC')`],
      ["DELETE the row", `DELETE FROM "SystemConfiguration"`],
      ["TRUNCATE the table", `TRUNCATE "SystemConfiguration"`],
      ["switch off its guard", `ALTER TABLE "SystemConfiguration" DISABLE TRIGGER "SystemConfiguration_guard"`],
    ]) {
      test(`the application role cannot ${label}: SQLSTATE 42501, and the zone is unchanged`, async () => {
        const error = await h.failure(rt.$executeRawUnsafe(statement));
        assert.equal(error?.code, "42501");
        assert.match(error.message, PRIVILEGE_DENIED);
        assert.equal((await h.sql(`SELECT "businessTimeZone" FROM "SystemConfiguration"`))[0].businessTimeZone, "UTC");
      });
    }
  });
});
