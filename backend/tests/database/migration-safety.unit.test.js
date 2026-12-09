// Static guards on the migration files (no database needed). A small, current replacement for the "check-migrations" script that
// was removed with the old test suite; it protects what Phase 1 promised:
//   1. an APPLIED migration is history: the five original migrations are sealed by their SHA-256 and must never change;
//   2. the Phase 1 migrations contain nothing destructive (no dropped table or column, no TRUNCATE, no trigger switched off,
//      no rewrite of the append-only audit table), apart from the one reviewed replacement of the old root-name index;
//   3. their order is the order the design needs (the enum value is committed before the CHECK constraint that names it).
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS = path.resolve(__dirname, "..", "..", "prisma", "migrations");

// SHA-256 of each sealed migration (line endings normalized to LF, so a Windows checkout compares equal).
const SEALED = {
  "20261129085436_init": "480712f5e2a04421665161b0f29338b70ae8a131c14a60dcb348c6e5e4b63771",
  "20261206105430_attendance_auto_close_and_audit_log": "c37969b6ac85bf39dcb55e82b520c53f3a86cfc692a4fb9ef65faed757e3b7be",
  "20261206121036_security_tokens_audit_and_password_reset": "ca93a7ed2f7f0c7e8e23c5034615f21b8d8197ade3f6ff1d75b23151576d9e2b",
  "20261206121119_orgunit_name_uniqueness_ci": "90675ed8fefde3bd132ef1c77becf00ac853de36c64517dfc8d91442a99bdd31",
  "20261206121332_attendance_user_indexes_and_work_date": "8f79d24b05ebffb1af2c01e52f1ee32276dc9b64ab78a8e4a9f42bc0eed38f82",
};

const PHASE_1 = [
  "20261209090000_super_admin_role_enum",
  "20261209090100_organization_model_and_backfill",
  "20261209090200_organization_referential_integrity",
  "20261209090300_user_role_organization_checks",
  "20261209090400_organization_requires_unit",
  "20261209090500_attendance_snapshots_and_one_session_per_workdate",
];

// The forward-only migrations added after Phase 1 was committed (the remediation): new files, never an edit of the six above.
const REMEDIATION = [
  "20261209120000_active_unit_invariant",
  "20261209120100_attendance_work_date_consistency",
  "20261209120200_runtime_role_privileges",
];

// SHA-256 of the EXECUTABLE SQL (comments removed, whitespace collapsed) of the six committed Phase 1 migrations. Their comments may
// be corrected (the header of the last one was, to state the historical time zone accurately); their statements may never change.
const PHASE_1_EXECUTABLE = {
  "20261209090000_super_admin_role_enum": "85fe03f7ce5ea6e6c141294ad1167fb0b7b8167b7f9bb50d67ec85e086e8693f",
  "20261209090100_organization_model_and_backfill": "0ec83a4794226d9a5e7f411065e148ec501cc3b10cf28efbc86320d360f2645b",
  "20261209090200_organization_referential_integrity": "91a66c07ccf9cbb6aed841b1a8c5447536644d339385aa06368f8dce50233942",
  "20261209090300_user_role_organization_checks": "d9d7e34b26d8c3f732c5cae1f150a29e31c5181f2ddf0de672c0cd0a7e818ff6",
  "20261209090400_organization_requires_unit": "9c861eff9564109119eac0d674161c83f1d7358539afdf88b55678f5fb60673f",
  "20261209090500_attendance_snapshots_and_one_session_per_workdate": "863165cd68f7b94b2fd0817fb3c97f6f97521d337e660729755e0fd7507d85c1",
};

const read = (name) => fs.readFileSync(path.join(MIGRATIONS, name, "migration.sql"), "utf8").replace(/\r\n/g, "\n");
// The statements without comments: what is left to analyse.
const code = (sql) => sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
// ... and without the text of string literals (an error message may say "Rename them": that is not a RENAME statement).
const statements = (sql) => code(sql).replace(/'(?:[^']|'')*'/g, "''");
const executable = (sql) => code(sql).replace(/\s+/g, " ").trim();

describe("migration files", () => {
  test("the migrations of the project are exactly the sealed originals, the six Phase 1 migrations and the three remediation migrations", () => {
    const names = fs
      .readdirSync(MIGRATIONS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(names, [...Object.keys(SEALED), ...PHASE_1, ...REMEDIATION]);
  });

  for (const [name, expected] of Object.entries(PHASE_1_EXECUTABLE)) {
    test(`the executable SQL of Phase 1 migration ${name} is unchanged (only its comments may be corrected)`, () => {
      assert.equal(crypto.createHash("sha256").update(executable(read(name))).digest("hex"), expected, "the statements of a committed migration must not change: add a new migration instead");
    });
  }

  for (const [name, expected] of Object.entries(SEALED)) {
    test(`applied migration ${name} is unchanged`, () => {
      assert.equal(crypto.createHash("sha256").update(read(name)).digest("hex"), expected, "an applied migration is history: add a new migration instead of editing it");
    });
  }

  describe("the Phase 1 migrations are not destructive", () => {
    const FORBIDDEN = [
      [/\bDROP\s+TABLE\b/i, "DROP TABLE"],
      [/\bDROP\s+COLUMN\b/i, "DROP COLUMN"],
      [/\bTRUNCATE\b/i, "TRUNCATE"],
      [/\bDROP\s+TYPE\b/i, "DROP TYPE"],
      [/\bDROP\s+SCHEMA\b/i, "DROP SCHEMA"],
      [/\bDISABLE\s+TRIGGER\b/i, "DISABLE TRIGGER"],
      [/\bDROP\s+TRIGGER\b/i, "DROP TRIGGER"],
      [/\bDELETE\s+FROM\b/i, "DELETE FROM"],
      [/\bALTER\s+COLUMN\b[^;]*\bTYPE\b/i, "ALTER COLUMN ... TYPE"],
      [/\bRENAME\b/i, "RENAME"],
      [/\bUPDATE\s+"AuditLog"/i, "UPDATE of the append-only AuditLog"],
      [/\bDELETE\s+FROM\s+"AuditLog"/i, "DELETE from the append-only AuditLog"],
    ];

    for (const name of PHASE_1) {
      test(`${name} contains no destructive statement`, () => {
        const sql = statements(read(name));
        for (const [pattern, label] of FORBIDDEN) assert.ok(!pattern.test(sql), `${name} contains ${label}`);
      });
    }

    test("the only DROP in all six is the reviewed replacement of the global root-name index, announced by a reasoned marker", () => {
      const all = PHASE_1.map(read).join("\n");
      const drops = code(all).match(/\bDROP\s+\w+(\s+\w+)?\s+"?[\w]+"?/gi) ?? [];
      assert.deepEqual(drops.map((d) => d.replace(/\s+/g, " ")), ['DROP INDEX "OrgUnit_root_name_ci"']);
      assert.match(all, /-- migration-safety: allow .{8,}\nDROP INDEX "OrgUnit_root_name_ci";/, "the drop needs a marker that gives the reason");
      // ... and its replacement is created BEFORE the old index is dropped, so there is no unprotected moment.
      assert.ok(all.indexOf('CREATE UNIQUE INDEX "OrgUnit_org_root_name_ci"') < all.indexOf('DROP INDEX "OrgUnit_root_name_ci"'));
    });

    test("the append-only trigger of AuditLog is never touched, and old audit rows are not rewritten", () => {
      const all = code(PHASE_1.map(read).join("\n"));
      assert.ok(!/AuditLog_append_only/.test(all));
      assert.ok(!/\bUPDATE\s+"AuditLog"/i.test(all));
      assert.match(all, /ALTER TABLE "AuditLog" ADD COLUMN "organizationId" TEXT;/, "only a nullable column is added");
    });

    test("no migration adds a NOT NULL column without a default to a table that may hold rows", () => {
      for (const name of PHASE_1) {
        const sql = code(read(name));
        const additions = sql.match(/ADD COLUMN\s+"[^"]+"\s+[A-Z0-9()]+(?:\s+[A-Z]+)*/gi) ?? [];
        for (const addition of additions) {
          if (/NOT NULL/i.test(addition)) assert.match(addition, /DEFAULT/i, `${name}: ${addition}`);
        }
      }
    });
  });

  describe("the remediation migrations change structure and privileges, never data", () => {
    for (const name of REMEDIATION) {
      test(`${name} contains no destructive statement and writes no row`, () => {
        const sql = statements(read(name));
        for (const [pattern, label] of [
          [/\bDROP\s+(TABLE|COLUMN|TYPE|SCHEMA|INDEX|CONSTRAINT)\b/i, "a DROP of data structures"],
          [/\bTRUNCATE\b/i, "TRUNCATE"],
          [/\bDISABLE\s+TRIGGER\b/i, "DISABLE TRIGGER"],
          [/\bDROP\s+TRIGGER\b/i, "DROP TRIGGER (an existing integrity trigger is never replaced: new triggers are added beside it)"],
          [/\bDELETE\s+FROM\b/i, "DELETE FROM"],
          [/\bINSERT\s+INTO\b/i, "INSERT INTO"],
          [/\bUPDATE\s+"/i, "UPDATE of a table"],
          [/\bALTER\s+COLUMN\b[^;]*\bTYPE\b/i, "ALTER COLUMN ... TYPE"],
          [/\bRENAME\b/i, "RENAME"],
        ]) {
          assert.ok(!pattern.test(sql), `${name} contains ${label}`);
        }
      });
    }

    test("the existing triggers are not redefined: the two new 'keeps/requires' triggers are separate objects, named to fire AFTER the older ones", () => {
      const sql = statements(read(REMEDIATION[0]));
      assert.ok(!/AuditLog_append_only|"Organization_requires_unit"\s|"OrgUnit_organization_keeps_unit"\s/.test(sql));
      assert.match(sql, /CREATE CONSTRAINT TRIGGER "Organization_requires_unit_active"/);
      assert.match(sql, /CREATE CONSTRAINT TRIGGER "OrgUnit_organization_keeps_unit_active"/);
      // PostgreSQL fires the triggers of one event in the alphabetical order of their names: the new names sort after the old ones.
      assert.ok("Organization_requires_unit" < "Organization_requires_unit_active");
      assert.ok("OrgUnit_organization_keeps_unit" < "OrgUnit_organization_keeps_unit_active");
    });

    test("the ONLY existing function that is replaced is organization_keeps_unit (its lock order), with the same check, message and SQLSTATE", () => {
      const all = REMEDIATION.map(read).join("\n");
      const replaced = [...code(all).matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+("?\w+"?)/gi)].map((m) => m[1]);
      assert.deepEqual(replaced, ['"organization_keeps_unit"']);
      assert.match(all, /RAISE EXCEPTION 'Organization % must keep at least one organizational unit', OLD\."organizationId"\s+USING ERRCODE = '23514'/);
    });

    test("every remediation migration documents its purpose and its recovery", () => {
      for (const name of REMEDIATION) {
        const sql = read(name);
        assert.match(sql, /^-- Phase 1 remediation, migration \d:/, `${name} starts with its purpose`);
        assert.match(sql, /Recovery:/, `${name} documents how to recover`);
      }
    });

    test("they do not leak personal data in messages: no migration message interpolates a name or an e-mail", () => {
      for (const name of REMEDIATION) {
        const raised = [...read(name).matchAll(/RAISE EXCEPTION '([^']*)'([^;]*);/g)];
        for (const [, , args] of raised) assert.ok(!/"name"|"email"|\.name|\.email/i.test(args), `${name}: ${args}`);
      }
    });
  });

  describe("ordering", () => {
    test("the enum value is added in its OWN migration, with nothing else, and before the CHECK constraint that names it", () => {
      const statements = code(read(PHASE_1[0])).split(";").map((s) => s.trim()).filter(Boolean);
      assert.equal(statements.length, 1);
      assert.match(statements[0], /^ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'SUPER_ADMIN' BEFORE 'ADMIN'$/);

      const mentioning = PHASE_1.filter((name) => /SUPER_ADMIN/.test(code(read(name))));
      assert.deepEqual(mentioning, [PHASE_1[0], PHASE_1[3]], "only the enum migration and the role CHECK name the value");
      assert.ok(PHASE_1.indexOf(mentioning[1]) > PHASE_1.indexOf(mentioning[0]));
    });

    test("every Phase 1 migration documents its purpose and its recovery", () => {
      for (const name of PHASE_1) {
        const sql = read(name);
        assert.match(sql, /^-- Phase 1, migration \d of 6:/, `${name} starts with its purpose`);
        assert.match(sql, /Recovery:/, `${name} documents how to recover`);
      }
    });
  });
});
