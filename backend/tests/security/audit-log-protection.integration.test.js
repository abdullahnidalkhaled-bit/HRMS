// THE AUDIT TRAIL CANNOT BE EMPTIED OR REWRITTEN - proved with ACTUAL statements, run by the REAL roles of the harness, against a schema built from prisma/schema.sql.
//
//   owner              h.ctx.prisma         the role that owns the tables (the migration role: a superuser in this environment)
//   application role   h.runtimeClient      what the running API connects as: SELECT and INSERT on "AuditLog", nothing else
//   integrity role     h.integrityClient    a NON-superuser that may write and delete rows of Organization, OrgUnit and User, and has no privilege at all on "AuditLog"
//
// What protects the trail (prisma/schema.sql, docs/AUDITLOG-APPLIED-CHANGES.sql):
//   - PRIVILEGES: the application role has SELECT and INSERT on "AuditLog" - no UPDATE, no DELETE, no TRUNCATE, no TRIGGER, no REFERENCES. It owns nothing and has no role attribute.
//   - "AuditLog_append_only": a ROW-level BEFORE DELETE OR UPDATE trigger, which refuses for EVERYBODY, the owner included (SQLSTATE 42501).
//   - "AuditLog_no_truncate": a STATEMENT-level BEFORE TRUNCATE trigger with the same effect. A row-level trigger never fires on a TRUNCATE: until this trigger existed the owner could
//     empty the trail with one statement - directly, or with TRUNCATE "User" / "OrgUnit" / "Organization" CASCADE, which reaches "AuditLog" through its foreign keys.
//   - BOTH triggers are ENABLE ALWAYS: they also fire in a session that set session_replication_role = replica (what a superuser does to skip ordinary triggers).
//
// WHAT NO PRIVILEGE OR TRIGGER CAN DO - and this file says so with a test, not only in the documentation: the role that OWNS the table (and any superuser) can switch the protection off
// on purpose (ALTER TABLE ... DISABLE TRIGGER, DROP TRIGGER, DROP TABLE). The protection is against accident, against every other role, and against the cascade and replica-role
// routes; it is not a guarantee against the owner. Section 5 proves that limit inside transactions that are rolled back.
//
// Fixtures empty the trail with h.truncateTables (switches ONLY the truncate trigger off inside its own transaction): section 6.
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const h = require("../support/db");
const { seedWorld } = require("../support/world");

const OWNER_REFUSAL = (operation) => new RegExp(`AuditLog is append-only: ${operation} is not allowed`);
const PRIVILEGE_REFUSAL = /permission denied/;
const TABLES = ["AuditLog", "User", "Organization", "OrgUnit", "Attendance", "PasswordResetToken"];

class Rollback extends Error {}

describe("AuditLog protection: real roles, real statements", () => {
  let w;
  let rt;
  let integrity;

  before(async () => {
    await h.start();
    rt = h.runtimeClient("audit-protection-rt");
    integrity = await h.integrityClient("audit-protection-integrity");
  });
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    w = await seedWorld();
  });

  // ---- helpers ------------------------------------------------------------------------------------------------------
  const owner = () => h.ctx.prisma;
  const actors = () => [
    { label: "owner", client: owner(), refusedBy: "trigger" },
    { label: "application role", client: rt, refusedBy: "privilege" },
    { label: "integrity role", client: integrity, refusedBy: "privilege" },
  ];
  const roleName = (actor) => (actor.label === "owner" ? null : actor.label === "application role" ? h.ctx.runtimeRole : h.ctx.integrityRole);

  // count and a checksum of every row, per table: what "nothing changed" means
  async function digest(client = owner()) {
    const out = {};
    for (const table of TABLES) {
      const [row] = await client.$queryRawUnsafe(`SELECT count(*)::int AS n, coalesce(md5(string_agg(t::text, ',' ORDER BY t."id")), 'empty') AS d FROM "${table}" t`);
      out[table] = `${row.n}:${row.d}`;
    }
    return out;
  }
  const triggerRows = () =>
    h.sql(
      `SELECT t.tgname AS name, t.tgenabled::text AS enabled, t.tgfoid AS fn, pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t WHERE t.tgrelid = '"AuditLog"'::regclass AND NOT t.tgisinternal ORDER BY t.tgname`,
    );
  const triggerStates = async () => Object.fromEntries((await triggerRows()).map((t) => [t.name, t.enabled]));

  // rows written through the REAL API: each operation writes its audit row in its own transaction
  async function writeTrail() {
    assert.equal((await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { name: "Renamed By Admin" })).status, 200);
    assert.equal((await h.req(w.admin, "patch", `/api/users/${w.peer.id}`, { name: "Second Rename" })).status, 200);
    assert.equal((await h.req(w.employee, "post", "/api/attendance/check-in")).status, 201);
    const n = await owner().auditLog.count();
    assert.ok(n >= 3, `the API wrote its audit rows (found ${n})`);
    return n;
  }

  // the statements that would empty or rewrite the trail. `id` = the statement takes one parameter (an existing audit row id).
  const TRUNCATES = [
    { sql: `TRUNCATE "AuditLog"`, op: "TRUNCATE" },
    { sql: `TRUNCATE TABLE ONLY "AuditLog"`, op: "TRUNCATE" },
    { sql: `TRUNCATE "AuditLog" RESTART IDENTITY`, op: "TRUNCATE" },
    { sql: `TRUNCATE "AuditLog" CONTINUE IDENTITY CASCADE`, op: "TRUNCATE" },
    { sql: `TRUNCATE "User" CASCADE`, op: "TRUNCATE" }, // reaches "AuditLog" through AuditLog_actorId_fkey / AuditLog_subjectUserId_fkey
    { sql: `TRUNCATE "OrgUnit" CASCADE`, op: "TRUNCATE" },
    { sql: `TRUNCATE "Organization" CASCADE`, op: "TRUNCATE" }, // AuditLog_organizationId_fkey
    { sql: `TRUNCATE "User", "OrgUnit", "Organization", "Attendance" CASCADE`, op: "TRUNCATE" },
  ];
  const DELETES = [
    { sql: `DELETE FROM "AuditLog"`, op: "DELETE" },
    { sql: `DELETE FROM "AuditLog" WHERE "id" = $1`, op: "DELETE", id: true },
    { sql: `DELETE FROM "AuditLog" a USING "User" u WHERE a."subjectUserId" = u."id"`, op: "DELETE" },
    { sql: `MERGE INTO "AuditLog" AS a USING (SELECT "id" FROM "AuditLog" LIMIT 1) AS s ON a."id" = s."id" WHEN MATCHED THEN DELETE`, op: "DELETE" },
  ];
  const UPDATES = [
    { sql: `UPDATE "AuditLog" SET "reason" = 'tampered'`, op: "UPDATE" },
    { sql: `UPDATE "AuditLog" SET "action" = 'TAMPERED' WHERE "id" = $1`, op: "UPDATE", id: true },
    { sql: `UPDATE "AuditLog" SET "before" = '{"x":1}'::jsonb, "after" = NULL WHERE "id" = $1`, op: "UPDATE", id: true },
    { sql: `UPDATE "AuditLog" SET "createdAt" = now() - interval '10 years' WHERE "id" = $1`, op: "UPDATE", id: true },
    { sql: `UPDATE "AuditLog" SET "actorId" = NULL, "ipAddress" = NULL`, op: "UPDATE" },
    // an INSERT that turns into an UPDATE of the existing row (needs the UPDATE privilege, and fires the UPDATE trigger)
    {
      sql: `INSERT INTO "AuditLog" ("id", "action", "entity", "entityId") SELECT "id", "action", "entity", "entityId" FROM "AuditLog" LIMIT 1 ON CONFLICT ("id") DO UPDATE SET "reason" = 'rewritten'`,
      op: "UPDATE",
    },
    { sql: `MERGE INTO "AuditLog" AS a USING (SELECT "id" FROM "AuditLog" LIMIT 1) AS s ON a."id" = s."id" WHEN MATCHED THEN UPDATE SET "reason" = 'rewritten'`, op: "UPDATE" },
  ];
  const DESTRUCTIVE = [...TRUNCATES, ...DELETES, ...UPDATES];

  async function expectRefused(actor, statement, id) {
    const error = await h.failure(actor.client.$executeRawUnsafe(statement.sql, ...(statement.id ? [id] : [])));
    assert.ok(error, `${actor.label}: ${statement.sql} was NOT refused`);
    assert.equal(error.code, "42501", `${actor.label}: ${statement.sql} -> ${error.code} ${error.message.slice(0, 120)}`);
    if (actor.refusedBy === "trigger") assert.match(error.message, OWNER_REFUSAL(statement.op), `${actor.label}: ${statement.sql}`);
    else assert.match(error.message, PRIVILEGE_REFUSAL, `${actor.label}: ${statement.sql}`);
  }

  // run `work` in an owner transaction that is ALWAYS rolled back, and return what it observed
  async function rolledBack(work) {
    let seen;
    try {
      await owner().$transaction(
        async (tx) => {
          seen = await work(tx);
          throw new Rollback();
        },
        { timeout: 30_000 },
      );
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    return seen;
  }

  // =====================================================================================================================
  describe("1. every route to emptying or rewriting the trail is refused, for every role", () => {
    for (const actor of ["owner", "application role", "integrity role"]) {
      test(`${actor}: TRUNCATE (all forms, and the cascades from User / OrgUnit / Organization), DELETE and UPDATE (all forms, MERGE and ON CONFLICT DO UPDATE included) are refused with SQLSTATE 42501 - and nothing changes`, async () => {
        const who = actors().find((a) => a.label === actor);
        await writeTrail();
        const [{ id }] = await h.sql(`SELECT "id" FROM "AuditLog" ORDER BY "createdAt", "id" LIMIT 1`);
        const before = await digest();
        for (const statement of DESTRUCTIVE) await expectRefused(who, statement, id);
        assert.deepEqual(await digest(), before, "every table has exactly the rows it had");
      });
    }

    test("the OWNER in replica mode (session_replication_role = replica, what a superuser does to skip ordinary triggers): TRUNCATE, DELETE and UPDATE are STILL refused, because both triggers are ENABLE ALWAYS", async () => {
      await writeTrail();
      const [{ id }] = await h.sql(`SELECT "id" FROM "AuditLog" LIMIT 1`);
      const before = await digest();
      for (const statement of DESTRUCTIVE) {
        const error = await h.failure(
          owner().$transaction(async (tx) => {
            await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
            await tx.$executeRawUnsafe(statement.sql, ...(statement.id ? [id] : []));
          }),
        );
        assert.ok(error, `replica mode: ${statement.sql} was NOT refused`);
        assert.equal(error.code, "42501", `replica mode: ${statement.sql} -> ${error.code} ${error.message.slice(0, 120)}`);
        assert.match(error.message, OWNER_REFUSAL(statement.op), `replica mode: ${statement.sql}`);
      }
      assert.deepEqual(await digest(), before);
    });

    test("CONTROL (so the replica-mode test above is not vacuous): in replica mode an ORDINARY trigger IS skipped - that is the very bypass the ALWAYS setting closes", async () => {
      await h.exec(`CREATE TABLE audit_protection_control ("id" integer PRIMARY KEY)`);
      await h.exec(`CREATE FUNCTION audit_protection_control_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'control trigger'; END $$`);
      await h.exec(`CREATE TRIGGER audit_protection_control_trigger BEFORE DELETE ON audit_protection_control FOR EACH ROW EXECUTE FUNCTION audit_protection_control_refuse()`);
      try {
        await h.exec(`INSERT INTO audit_protection_control VALUES (1), (2)`);
        const [{ role }] = await h.sql(`SELECT current_setting('session_replication_role') AS role`);
        assert.equal(role, "origin", "a normal session");
        assert.match((await h.failure(h.exec(`DELETE FROM audit_protection_control WHERE "id" = 1`))).message, /control trigger/, "in a normal session the ordinary trigger refuses");
        const deleted = await owner().$transaction(async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
          assert.equal((await tx.$queryRawUnsafe(`SELECT current_setting('session_replication_role') AS role`))[0].role, "replica", "the owner can set replica mode here");
          return tx.$executeRawUnsafe(`DELETE FROM audit_protection_control WHERE "id" = 1`);
        });
        assert.equal(deleted, 1, "in replica mode the ORDINARY trigger did not fire: the row is gone");
      } finally {
        await h.exec(`DROP TABLE audit_protection_control`);
        await h.exec(`DROP FUNCTION audit_protection_control_refuse()`);
      }
    });

    test("a refused TRUNCATE ... CASCADE is ATOMIC: no table was emptied, not even the ones the cascade reached before it met the audit trail", async () => {
      await writeTrail();
      const before = await digest();
      assert.ok(Object.values(before).every((value) => !value.startsWith("0:")) || before.PasswordResetToken.startsWith("0:"), "the fixture filled the tables the cascade reaches");
      for (const sql of [`TRUNCATE "Organization" CASCADE`, `TRUNCATE "User" CASCADE`, `TRUNCATE "OrgUnit" CASCADE`]) {
        const error = await h.failure(h.exec(sql));
        assert.equal(error?.code, "42501", sql);
        assert.deepEqual(await digest(), before, `after ${sql}`);
      }
    });

    test("the protection is SPECIFIC to the trail: a table that does not reach it can still be truncated by the owner (rolled back here)", async () => {
      await rolledBack(async (tx) => {
        await tx.$executeRawUnsafe(`TRUNCATE "PasswordResetToken"`);
        await tx.$executeRawUnsafe(`TRUNCATE "Attendance"`);
        assert.equal((await tx.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "Attendance"`))[0].n, 0);
      });
    });
  });

  // =====================================================================================================================
  describe("2. the rows are exactly preserved", () => {
    test("rows written by the real API (a rename, another rename, a check-in) are byte-identical after every destructive attempt by every role, in the same order", async () => {
      const expected = await writeTrail();
      const [{ id }] = await h.sql(`SELECT "id" FROM "AuditLog" ORDER BY "createdAt", "id" LIMIT 1`);
      const trail = async () => JSON.stringify(await owner().auditLog.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] }));
      const before = await trail();
      for (const actor of actors()) for (const statement of DESTRUCTIVE) await expectRefused(actor, statement, id);
      assert.equal(await trail(), before, "every column of every row");
      assert.equal(await owner().auditLog.count(), expected, "the number of rows");
    });

    test("an attempt that FAILS half-way (a cascade that runs into the trail) leaves the data of the other tables and the sequence of audit rows untouched, and the trail keeps growing normally afterwards", async () => {
      await writeTrail();
      const before = await digest();
      assert.equal((await h.failure(h.exec(`TRUNCATE "User" CASCADE`)))?.code, "42501");
      assert.deepEqual(await digest(), before);
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.outsider.id}`, { name: "After The Attempt" })).status, 200);
      assert.equal(await owner().auditLog.count({ where: { action: "USER_RENAMED", subjectUserId: w.outsider.id } }), 1, "a new row was appended");
      const after = await digest();
      assert.equal(Number(after.AuditLog.split(":")[0]), Number(before.AuditLog.split(":")[0]) + 1);
    });
  });

  // =====================================================================================================================
  describe("3. normal operation still works", () => {
    test("the APPLICATION role appends audit rows and reads them back", async () => {
      const id = crypto.randomUUID();
      const inserted = await rt.$executeRawUnsafe(`INSERT INTO "AuditLog" ("id", "action", "entity", "entityId", "reason", "organizationId") VALUES ($1, 'PROTECTION_TEST', 'Test', 'entity-1', 'appended by the application role', $2)`, id, w.organization.id);
      assert.equal(inserted, 1);
      const [row] = await rt.$queryRawUnsafe(`SELECT "id", "action", "reason" FROM "AuditLog" WHERE "id" = $1`, id);
      assert.deepEqual({ ...row }, { id, action: "PROTECTION_TEST", reason: "appended by the application role" });
      assert.ok((await rt.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "AuditLog"`))[0].n >= 1);
    });

    test("the OWNER can still append, and the trail is still readable as a whole", async () => {
      const id = crypto.randomUUID();
      assert.equal(await owner().$executeRawUnsafe(`INSERT INTO "AuditLog" ("id", "action", "entity", "entityId") VALUES ($1, 'OWNER_APPEND', 'Test', 'e')`, id), 1);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "id" = $1`, id))[0].n, 1);
    });

    test("an API operation writes its audit row in the SAME transaction: both exist, or neither (a failing audit write undoes the change)", async () => {
      const before = await owner().user.findUnique({ where: { id: w.employee.id }, select: { name: true } });
      const rows = () => owner().auditLog.count({ where: { action: "USER_RENAMED", subjectUserId: w.employee.id } });
      assert.equal((await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { name: "Renamed Once" })).status, 200);
      assert.equal(await rows(), 1, "the change and its row");

      const role = `"${h.ctx.runtimeRole}"`;
      await h.exec(`REVOKE INSERT ON "AuditLog" FROM ${role}`);
      try {
        const res = await h.req(w.admin, "patch", `/api/users/${w.employee.id}`, { name: "Never Stored" });
        assert.equal(res.status, 500, "the audit write failed, so the operation failed");
      } finally {
        await h.exec(`GRANT SELECT, INSERT ON "AuditLog" TO ${role}`);
      }
      assert.equal((await owner().user.findUnique({ where: { id: w.employee.id }, select: { name: true } })).name, "Renamed Once", "the rename was rolled back with its audit row");
      assert.equal(await rows(), 1, "no second row");
      assert.notEqual(before.name, "Never Stored");
    });

    test("and the other way round: an operation that FAILS leaves no audit row of success", async () => {
      await h.exec(`CREATE FUNCTION audit_protection_forced_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$`);
      await h.exec(`CREATE TRIGGER audit_protection_forced_failure_trigger BEFORE UPDATE ON "User" FOR EACH ROW EXECUTE FUNCTION audit_protection_forced_failure()`);
      const before = await owner().auditLog.count();
      try {
        const res = await h.req(w.admin, "patch", `/api/users/${w.peer.id}`, { name: "Will Not Happen" });
        assert.equal(res.status, 500);
      } finally {
        await h.exec(`DROP TRIGGER audit_protection_forced_failure_trigger ON "User"`);
        await h.exec(`DROP FUNCTION audit_protection_forced_failure()`);
      }
      assert.equal(await owner().auditLog.count(), before, "no audit row was kept");
      assert.notEqual((await owner().user.findUnique({ where: { id: w.peer.id }, select: { name: true } })).name, "Will Not Happen");
    });

    test("the audit reads that endpoints allow still work: a SUPER_ADMIN reads an Organization's subscription history (a view of the trail), an ADMIN is refused", async () => {
      const organizationId = w.organization.id;
      for (const note of ["first", "second"]) {
        await rt.$executeRawUnsafe(`INSERT INTO "AuditLog" ("id", "action", "entity", "entityId", "reason", "organizationId") VALUES ($1, 'SUBSCRIPTION_NOTE', 'OrganizationSubscription', $2, $3, $2)`, crypto.randomUUID(), organizationId, note);
      }
      const expected = await owner().auditLog.count({ where: { organizationId, entity: "OrganizationSubscription" } });
      assert.ok(expected >= 2);
      const res = await h.req(w.superAdmin, "get", `/api/organizations/${organizationId}/subscription/history`);
      assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 200));
      assert.equal(res.body.meta.total, expected);
      assert.equal((await h.req(w.admin, "get", `/api/organizations/${organizationId}/subscription/history`)).status, 403);
    });
  });

  // =====================================================================================================================
  describe("4. the catalog and the privileges of the roles", () => {
    test("exactly two triggers guard the table, both ENABLE ALWAYS, both calling the same function, with the exact definitions", async () => {
      const triggers = await triggerRows();
      assert.deepEqual(
        triggers.map((t) => t.name),
        ["AuditLog_append_only", "AuditLog_no_truncate"],
        "no other trigger on the table",
      );
      assert.deepEqual(
        triggers.map((t) => t.enabled),
        ["A", "A"],
      );
      assert.equal(triggers[0].fn, triggers[1].fn, "one function for both");
      assert.match(triggers[0].def, /^CREATE TRIGGER "AuditLog_append_only" BEFORE DELETE OR UPDATE ON .*"AuditLog" FOR EACH ROW EXECUTE FUNCTION .*audit_log_is_append_only\(\)$/);
      assert.match(triggers[1].def, /^CREATE TRIGGER "AuditLog_no_truncate" BEFORE TRUNCATE ON .*"AuditLog" FOR EACH STATEMENT EXECUTE FUNCTION .*audit_log_is_append_only\(\)$/);
    });

    test("the function always raises (it never returns a row to let the operation through) and is not SECURITY DEFINER", async () => {
      const [fn] = await h.sql(`SELECT prosecdef, prosrc FROM pg_proc WHERE proname = 'audit_log_is_append_only' AND pronamespace = current_schema()::regnamespace`);
      assert.equal(fn.prosecdef, false);
      assert.match(fn.prosrc, /RAISE EXCEPTION 'AuditLog is append-only: % is not allowed', TG_OP USING ERRCODE = '42501'/);
      assert.doesNotMatch(fn.prosrc, /\bRETURN\b/i, "there is no path that lets the statement continue");
    });

    test("nothing else weakens the table: no rule, no row-level-security policy, no inheritance child, an ordinary table", async () => {
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM pg_rules WHERE schemaname = current_schema() AND tablename = 'AuditLog'`))[0].n, 0);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = current_schema() AND tablename = 'AuditLog'`))[0].n, 0);
      const [table] = await h.sql(`SELECT relkind::text AS kind, relrowsecurity AS rls, relispartition AS partition FROM pg_class WHERE oid = '"AuditLog"'::regclass`);
      assert.deepEqual({ ...table }, { kind: "r", rls: false, partition: false });
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = '"AuditLog"'::regclass OR inhrelid = '"AuditLog"'::regclass`))[0].n, 0);
    });

    test("the table is owned by the owner role - not by the application role, not by the integrity role - and PUBLIC holds no privilege on it", async () => {
      const [{ me }] = await h.sql(`SELECT current_user AS me`);
      const [table] = await h.sql(`SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = '"AuditLog"'::regclass`);
      assert.equal(table.owner, me);
      assert.notEqual(table.owner, h.ctx.runtimeRole);
      assert.notEqual(table.owner, h.ctx.integrityRole);
      assert.equal(
        (await h.sql(`SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = '"AuditLog"'::regclass AND a.grantee = 0`))[0].n,
        0,
        "no ACL entry for PUBLIC",
      );
    });

    test("the application role and the integrity role own nothing in the schema and have no role attribute that would bypass any of this", async () => {
      for (const role of [h.ctx.runtimeRole, h.ctx.integrityRole]) {
        const [attributes] = await h.sql(`SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1`, role);
        assert.deepEqual({ ...attributes }, { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false }, role);
        assert.equal((await h.sql(`SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)`, role))[0].n, 0, `${role} owns nothing`);
        assert.equal((await h.sql(`SELECT count(*)::int AS n FROM pg_auth_members m WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1)`, role))[0].n, 0, `${role} is a member of no role`);
      }
    });

    test("the privilege matrix on AuditLog, measured by PostgreSQL: the application role SELECT and INSERT only; the integrity role nothing; no column of the table can be UPDATEd by either", async () => {
      const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
      const has = async (role, privilege) => (await h.sql(`SELECT has_table_privilege($1::name, '"AuditLog"'::regclass, $2::text) AS ok`, role, privilege))[0].ok;
      const matrix = async (role) => Object.fromEntries(await Promise.all(PRIVILEGES.map(async (p) => [p, await has(role, p)])));
      assert.deepEqual(await matrix(h.ctx.runtimeRole), { SELECT: true, INSERT: true, UPDATE: false, DELETE: false, TRUNCATE: false, REFERENCES: false, TRIGGER: false });
      assert.deepEqual(await matrix(h.ctx.integrityRole), { SELECT: false, INSERT: false, UPDATE: false, DELETE: false, TRUNCATE: false, REFERENCES: false, TRIGGER: false });
      const columns = (await h.sql(`SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'AuditLog'`)).map((c) => c.name);
      assert.ok(columns.length >= 13, "the table's columns were found");
      for (const role of [h.ctx.runtimeRole, h.ctx.integrityRole]) {
        for (const column of columns) {
          const [{ ok }] = await h.sql(`SELECT has_column_privilege($1::name, '"AuditLog"'::regclass, $2::text, 'UPDATE') AS ok`, role, column);
          assert.equal(ok, false, `${role} may not UPDATE "${column}"`);
        }
      }
    });

    for (const actor of ["application role", "integrity role"]) {
      test(`${actor}: it cannot switch the protection off or change who owns or sees the table - DISABLE / DROP the triggers, DROP TABLE, replica mode, OWNER TO, RULE, POLICY, RLS, a trigger of its own, SET ROLE (all 42501)`, async () => {
        const who = actors().find((a) => a.label === actor);
        const [{ me }] = await h.sql(`SELECT current_user AS me`);
        const role = `"${roleName(who)}"`;
        const statements = [
          `ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_append_only"`,
          `ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_no_truncate"`,
          `ALTER TABLE "AuditLog" DISABLE TRIGGER ALL`,
          `ALTER TABLE "AuditLog" DISABLE TRIGGER USER`,
          `DROP TRIGGER "AuditLog_append_only" ON "AuditLog"`,
          `DROP TRIGGER "AuditLog_no_truncate" ON "AuditLog"`,
          `DROP TABLE "AuditLog"`,
          `DROP TABLE "AuditLog" CASCADE`,
          `SET session_replication_role = replica`,
          `ALTER TABLE "AuditLog" OWNER TO ${role}`,
          `ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY`,
          `CREATE RULE audit_protection_rule AS ON DELETE TO "AuditLog" DO INSTEAD NOTHING`,
          `CREATE POLICY audit_protection_policy ON "AuditLog" USING (true)`,
          `CREATE TRIGGER audit_protection_own_trigger BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only()`,
          `CREATE OR REPLACE FUNCTION audit_log_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`, // replacing the function that every trigger calls
          `SET ROLE "${me}"`,
        ];
        const before = await digest();
        for (const sql of statements) {
          const error = await h.failure(who.client.$executeRawUnsafe(sql));
          assert.ok(error, `${actor}: ${sql} was NOT refused`);
          assert.equal(error.code, "42501", `${actor}: ${sql} -> ${error.code} ${error.message.slice(0, 120)}`);
        }
        assert.deepEqual(await triggerStates(), { AuditLog_append_only: "A", AuditLog_no_truncate: "A" }, "the triggers are untouched");
        assert.deepEqual(await digest(), before);
      });
    }

    test("a GRANT by the application role to itself or to PUBLIC changes nothing (PostgreSQL warns and grants nothing): the privileges are what they were", async () => {
      const role = `"${h.ctx.runtimeRole}"`;
      for (const sql of [`GRANT UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON "AuditLog" TO ${role}`, `GRANT ALL ON "AuditLog" TO PUBLIC`, `GRANT UPDATE ON "AuditLog" TO ${role} WITH GRANT OPTION`]) {
        const error = await h.failure(rt.$executeRawUnsafe(sql));
        if (error) assert.equal(error.code, "42501", sql); // an error or a warning: either way nothing is granted
      }
      const has = async (privilege) => (await h.sql(`SELECT has_table_privilege($1::name, '"AuditLog"'::regclass, $2::text) AS ok`, h.ctx.runtimeRole, privilege))[0].ok;
      for (const privilege of ["UPDATE", "DELETE", "TRUNCATE", "TRIGGER", "REFERENCES"]) assert.equal(await has(privilege), false, privilege);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = '"AuditLog"'::regclass AND a.grantee = 0`))[0].n, 0, "PUBLIC got nothing");
    });
  });

  // =====================================================================================================================
  describe("5. the honest limit: nothing can stop the role that OWNS the table", () => {
    test("RESIDUAL: the table owner can deliberately switch the protection off (documented limitation)", async () => {
      await writeTrail();
      const before = await digest();
      const [{ id }] = await h.sql(`SELECT "id" FROM "AuditLog" LIMIT 1`);

      // each deliberate act below is a DDL statement of its own - the statements the application role is refused in section 4 - and each is rolled back
      const outcomes = await rolledBack(async (tx) => {
        const results = {};
        const count = async () => (await tx.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "AuditLog"`))[0].n;
        const savepointed = async (name, work) => {
          await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
          try {
            results[name] = await work();
          } finally {
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
          }
        };
        await savepointed("disable_truncate_trigger_then_truncate", async () => {
          await tx.$executeRawUnsafe(`ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_no_truncate"`);
          await tx.$executeRawUnsafe(`TRUNCATE "AuditLog"`);
          return count();
        });
        await savepointed("drop_truncate_trigger_then_truncate", async () => {
          await tx.$executeRawUnsafe(`DROP TRIGGER "AuditLog_no_truncate" ON "AuditLog"`);
          await tx.$executeRawUnsafe(`TRUNCATE "AuditLog"`);
          return count();
        });
        await savepointed("disable_row_trigger_then_delete", async () => {
          await tx.$executeRawUnsafe(`ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_append_only"`);
          await tx.$executeRawUnsafe(`DELETE FROM "AuditLog" WHERE "id" = $1`, id);
          return count();
        });
        await savepointed("disable_all_triggers_then_update", async () => {
          await tx.$executeRawUnsafe(`ALTER TABLE "AuditLog" DISABLE TRIGGER ALL`);
          await tx.$executeRawUnsafe(`UPDATE "AuditLog" SET "reason" = 'rewritten by the owner'`);
          return (await tx.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "reason" = 'rewritten by the owner'`))[0].n;
        });
        await savepointed("drop_table", async () => {
          await tx.$executeRawUnsafe(`DROP TABLE "AuditLog"`);
          return "dropped";
        });
        return results;
      });
      assert.equal(outcomes.disable_truncate_trigger_then_truncate, 0, "the owner emptied the trail after disabling the TRUNCATE trigger");
      assert.equal(outcomes.drop_truncate_trigger_then_truncate, 0, "or after dropping it");
      assert.equal(outcomes.disable_row_trigger_then_delete, Number(before.AuditLog.split(":")[0]) - 1, "deleted a row after disabling the row-level trigger");
      assert.ok(outcomes.disable_all_triggers_then_update > 0, "rewrote rows after DISABLE TRIGGER ALL");
      assert.equal(outcomes.drop_table, "dropped", "dropped the table");

      // ... and the rollback brought everything back: the data, the triggers and the refusals
      assert.deepEqual(await digest(), before, "the trail is exactly as it was");
      assert.deepEqual(await triggerStates(), { AuditLog_append_only: "A", AuditLog_no_truncate: "A" });
      for (const statement of [TRUNCATES[0], DELETES[0], UPDATES[0]]) await expectRefused(actors()[0], statement, id);
    });

    test("RESIDUAL: it takes a deliberate DDL statement - the owner's ordinary data statements, in every session mode, are refused (nothing is switched off by accident)", async () => {
      await writeTrail();
      const [{ id }] = await h.sql(`SELECT "id" FROM "AuditLog" LIMIT 1`);
      const before = await digest();
      for (const statement of DESTRUCTIVE) await expectRefused(actors()[0], statement, id);
      assert.deepEqual(await digest(), before);
    });
  });

  // =====================================================================================================================
  describe("6. the fixture helper h.truncateTables", () => {
    test("it empties the trail (and what the cascade reaches) and turns the protection back on in the SAME transaction: both triggers ALWAYS enabled, a plain TRUNCATE refused again", async () => {
      await writeTrail();
      assert.ok((await owner().auditLog.count()) > 0);
      await h.truncateTables(`"AuditLog", "Attendance", "User", "OrgUnit", "Organization"`);
      assert.equal(await owner().auditLog.count(), 0, "the trail was emptied");
      assert.equal(await owner().user.count(), 0);
      assert.deepEqual(await triggerStates(), { AuditLog_append_only: "A", AuditLog_no_truncate: "A" }, "protection is back on, as ALWAYS");
      assert.match((await h.failure(h.exec(`TRUNCATE "AuditLog"`))).message, OWNER_REFUSAL("TRUNCATE"));
    });

    test("a failing TRUNCATE inside it does not leave the protection off: the transaction rolls back and the trigger is still ALWAYS enabled, the rows are still there", async () => {
      await writeTrail();
      const before = await digest();
      await assert.rejects(h.truncateTables(`"AuditLog", "TableThatDoesNotExist"`));
      assert.deepEqual(await triggerStates(), { AuditLog_append_only: "A", AuditLog_no_truncate: "A" });
      assert.deepEqual(await digest(), before);
      assert.match((await h.failure(h.exec(`TRUNCATE "AuditLog"`))).message, OWNER_REFUSAL("TRUNCATE"));
    });

    test("it does not weaken the OTHER trigger: during and after it, DELETE and UPDATE of a row stay refused", async () => {
      await writeTrail();
      const [{ id }] = await h.sql(`SELECT "id" FROM "AuditLog" LIMIT 1`);
      await h.truncateTables(`"PasswordResetToken"`); // a call that does not touch the trail at all
      for (const statement of [...DELETES.slice(0, 2), ...UPDATES.slice(0, 2)]) await expectRefused(actors()[0], statement, id);
      assert.deepEqual(await triggerStates(), { AuditLog_append_only: "A", AuditLog_no_truncate: "A" });
    });
  });

  // =====================================================================================================================
  describe("7. the snapshot the tests (and a fresh database) are built from carries the protection", () => {
    test("prisma/schema.sql defines both triggers and switches both to ALWAYS; the built schema has them, 31 triggers in all", async () => {
      const text = fs.readFileSync(h.SCHEMA_SQL, "utf8").replace(/\r\n/g, "\n");
      assert.match(text, /CREATE TRIGGER "AuditLog_append_only" BEFORE DELETE OR UPDATE ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only\(\);/);
      assert.match(text, /CREATE TRIGGER "AuditLog_no_truncate" BEFORE TRUNCATE ON "AuditLog" FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only\(\);/);
      assert.match(text, /ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_append_only";/);
      assert.match(text, /ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_no_truncate";/);
      assert.ok(text.indexOf("CREATE FUNCTION audit_log_is_append_only") < text.indexOf('CREATE TRIGGER "AuditLog_no_truncate"'), "the function is defined before the trigger that calls it");
      assert.deepEqual(await triggerStates(), { AuditLog_append_only: "A", AuditLog_no_truncate: "A" });
      const [counts] = await h.sql(`SELECT (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = current_schema()::regnamespace AND NOT t.tgisinternal) AS triggers, (SELECT count(*)::int FROM pg_proc WHERE pronamespace = current_schema()::regnamespace AND prokind = 'f') AS functions`);
      assert.deepEqual({ ...counts }, { triggers: 31, functions: 33 });
    });

    test("the statements around them did not break the build: the database-wide extensions the snapshot needs exist, and the whole structure works (the API wrote audit rows in this very file)", async () => {
      const extensions = (await h.sql(`SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm', 'btree_gist') ORDER BY extname`)).map((e) => e.extname);
      assert.deepEqual(extensions, ["btree_gist", "pg_trgm"]);
      assert.ok((await writeTrail()) >= 3);
    });
  });
});
