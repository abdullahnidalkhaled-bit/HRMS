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
  "20261209130000_business_time_zone",
  "20261209130100_organization_check_gate",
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

// The same seal for the five remediation migrations: the first three, and the two of the final closure (sealed when the final correction
// was added). Later changes of their functions are made by NEW migrations that replace them: nothing edits a migration that exists.
const REMEDIATION_EXECUTABLE = {
  "20261209120000_active_unit_invariant": "2a67b79c0e919e984bcd9448c97c863f569d6de3d7bdccd0ffc8eb4c76259901",
  "20261209120100_attendance_work_date_consistency": "200e8328ade1b9f0950f46feba12775710ffb7f9ebbb42e2cc8307f46598a430",
  "20261209120200_runtime_role_privileges": "7bbc266e202ff7bf4f67c4d10bfd023d6531061d59309874dcc2cdc36a1b9635",
  // the two of the final closure
  "20261209130000_business_time_zone": "a990610c8957da396739df58f3ac2b8cbfb3757af5968ba720e8e000ca797948",
  "20261209130100_organization_check_gate": "29deba683621e16aa59857b4a159f14a5adb9a226fbadf74387b3406acff9a42",
};

// The final correction ("units are deactivated, never deleted"): a migration of its own, never an edit of one above.
const CORRECTION = ["20261209140000_orgunit_names_among_active_units"];

const read = (name) => fs.readFileSync(path.join(MIGRATIONS, name, "migration.sql"), "utf8").replace(/\r\n/g, "\n");
// The statements without comments: what is left to analyse.
const code = (sql) => sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
// ... and without the text of string literals (an error message may say "Rename them": that is not a RENAME statement).
const statements = (sql) => code(sql).replace(/'(?:[^']|'')*'/g, "''");
const executable = (sql) => code(sql).replace(/\s+/g, " ").trim();

describe("migration files", () => {
  test("the migrations of the project are exactly the sealed originals, the six Phase 1 migrations, the five remediation migrations and the one of the final correction", () => {
    const names = fs
      .readdirSync(MIGRATIONS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(names, [...Object.keys(SEALED), ...PHASE_1, ...REMEDIATION, ...CORRECTION]);
  });

  for (const [name, expected] of Object.entries(PHASE_1_EXECUTABLE)) {
    test(`the executable SQL of Phase 1 migration ${name} is unchanged (only its comments may be corrected)`, () => {
      assert.equal(crypto.createHash("sha256").update(executable(read(name))).digest("hex"), expected, "the statements of a committed migration must not change: add a new migration instead");
    });
  }

  for (const [name, expected] of Object.entries(REMEDIATION_EXECUTABLE)) {
    test(`the executable SQL of remediation migration ${name} is unchanged (later changes are NEW migrations)`, () => {
      assert.equal(crypto.createHash("sha256").update(executable(read(name))).digest("hex"), expected, "add a new forward-only migration instead of editing this one");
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
          [/\bINSERT\s+INTO\s+(?!"SystemConfiguration")/i, "INSERT INTO anything but the one configuration row of SystemConfiguration"],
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

    test("the functions that are replaced are exactly the ones named here, each in a migration that says why, and the message and SQLSTATE of the older checks are unchanged", () => {
      const replaced = [];
      for (const name of REMEDIATION) for (const m of code(read(name)).matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+("?\w+"?)/gi)) replaced.push(`${name.slice(0, 14)} ${m[1]}`);
      assert.deepEqual(replaced, [
        '20261209120000 "organization_keeps_unit"', // lock order (active_unit_invariant), replaced again by organization_check_gate
        '20261209130000 "attendance_work_date_matches_check_in"', // the zone comes from SystemConfiguration (business_time_zone)
        '20261209130100 "organization_keeps_unit"',
        '20261209130100 "organization_requires_active_unit"',
        '20261209130100 "organization_keeps_active_unit"',
      ]);
      const all = REMEDIATION.map(read).join("\n");
      assert.match(all, /RAISE EXCEPTION 'Organization % must keep at least one organizational unit', OLD\."organizationId"\s+USING ERRCODE = '23514'/);
      assert.match(all, /RAISE EXCEPTION 'Attendance workDate must be the date of checkInAt in the time zone of timeZoneSnapshot'/);
    });

    test("the checks take ONE lock: the gate. No remediation migration takes a row lock on Organization any more, and the gate is the only advisory lock of the triggers", () => {
      const gate = code(read("20261209130100_organization_check_gate"));
      assert.doesNotMatch(statements(read("20261209130100_organization_check_gate")), /FOR\s+(NO\s+KEY\s+)?UPDATE/i, "the new functions lock no row");
      assert.equal((gate.match(/pg_advisory_xact_lock/g) ?? []).length, 1, "exactly one lock statement, inside organization_check_gate");
      assert.equal((gate.match(/"organization_check_gate"\(TG_TABLE_SCHEMA\)/g) ?? []).length, 3, "every check that races goes through the gate, with the schema of the table");
      assert.match(gate, /transaction_isolation'\) = 'repeatable read'[\s\S]*?ERRCODE = '0A000'/, "REPEATABLE READ is refused, not silently accepted");
    });

    test("every remediation migration documents its purpose and its recovery", () => {
      for (const name of REMEDIATION) {
        const sql = read(name);
        assert.match(sql, /^-- Phase 1 remediation, migration \d+:/, `${name} starts with its purpose`);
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

  describe("the migration of the final correction changes indexes and privileges, never data", () => {
    const name = CORRECTION[0];
    const sql = () => statements(read(name));

    test("it contains no statement that writes or removes a row or a structure, apart from the two index replacements it announces", () => {
      for (const [pattern, label] of [
        [/\bDROP\s+(TABLE|COLUMN|TYPE|SCHEMA|CONSTRAINT|TRIGGER|FUNCTION)\b/i, "a DROP of data structures"],
        [/\bTRUNCATE\b/i, "TRUNCATE"],
        [/\bDISABLE\s+TRIGGER\b/i, "DISABLE TRIGGER"],
        [/\bDELETE\s+FROM\b/i, "DELETE FROM"],
        [/\bINSERT\s+INTO\b/i, "INSERT INTO"],
        [/\bUPDATE\s+"/i, "UPDATE of a table"],
        [/\bALTER\s+(TABLE|COLUMN)\b/i, "ALTER TABLE"],
        [/\bRENAME\b/i, "RENAME"],
      ]) {
        assert.ok(!pattern.test(sql()), `${name} contains ${label}`);
      }
    });

    test("the only DROPs are the two old name indexes, each announced by a reasoned marker, and each AFTER its replacement was created", () => {
      const text = read(name);
      const drops = (code(text).match(/\bDROP\s+INDEX\s+"?[\w]+"?/gi) ?? []).map((d) => d.replace(/\s+/g, " "));
      assert.deepEqual(drops, ['DROP INDEX "OrgUnit_org_root_name_ci"', 'DROP INDEX "OrgUnit_sibling_name_ci"']);
      assert.match(text, /-- migration-safety: allow .{8,}\nDROP INDEX "OrgUnit_org_root_name_ci";/);
      assert.match(text, /-- migration-safety: allow .{8,}\nDROP INDEX "OrgUnit_sibling_name_ci";/);
      assert.ok(text.indexOf('CREATE UNIQUE INDEX "OrgUnit_org_root_name_active_ci"') < text.indexOf('DROP INDEX "OrgUnit_org_root_name_ci"'));
      assert.ok(text.indexOf('CREATE UNIQUE INDEX "OrgUnit_sibling_name_active_ci"') < text.indexOf('DROP INDEX "OrgUnit_sibling_name_ci"'));
    });

    test("the new indexes are the old ones narrowed to ACTIVE units (so creating them cannot fail), and the privilege statement is exact", () => {
      const text = code(read(name)).replace(/\s+/g, " ");
      assert.match(text, /CREATE UNIQUE INDEX "OrgUnit_org_root_name_active_ci" ON "OrgUnit" \("organizationId", lower\("name"\)\) WHERE "parentId" IS NULL AND "isActive"/);
      assert.match(text, /CREATE UNIQUE INDEX "OrgUnit_sibling_name_active_ci" ON "OrgUnit" \("parentId", lower\("name"\)\) WHERE "parentId" IS NOT NULL AND "isActive"/);
      assert.match(text, /REVOKE ALL ON "OrgUnit" FROM hr_app; GRANT SELECT, INSERT, UPDATE ON "OrgUnit" TO hr_app;/);
    });

    test("it documents its purpose and its recovery", () => {
      const text = read(name);
      assert.match(text, /^-- Phase 1 final correction, migration \d+:/);
      assert.match(text, /Recovery:/);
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
