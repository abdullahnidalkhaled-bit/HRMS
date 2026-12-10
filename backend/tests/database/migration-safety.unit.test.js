// PHASE 9: the migrations this file exercises are the ARCHIVED HISTORY (prisma/migration-history: the 29 that the single baseline replaced, byte for byte what was applied). Nothing in
// this file changed but where it reads them from: it keeps proving that the old upgrade path behaved as approved, and baseline-equivalence.integration.test.js proves that the baseline equals it.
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

// The ARCHIVED history: the 29 migrations the baseline replaced (Phase 9), sealed exactly as before. The baseline itself is guarded by migration-baseline.unit.test.js.
const MIGRATIONS = path.resolve(__dirname, "..", "..", "prisma", "migration-history");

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

// The final correction ("units are deactivated, never deleted"): a migration of its own, never an edit of one above. Committed since,
// so it is sealed like the others.
const CORRECTION = ["20261209140000_orgunit_names_among_active_units"];
const CORRECTION_EXECUTABLE = { "20261209140000_orgunit_names_among_active_units": "b3f878451a81dcc91d4c02fd36b667c71f1610546b51fa5f27fe6e71f77b49ec" };

// Phase 2 (roles, authorization, account management): two forward-only migrations, a privilege and two protections. Their executable SQL is
// sealed from the day they were written (they are final): a later change is a NEW migration, never an edit of these.
const PHASE_2 = ["20261210100000_organization_management_privilege", "20261210100100_last_privileged_account_protection"];
// Phase 3 (units, managers and assignment history): the history table with its constraints, the trigger that records it (and the baseline), and the acyclic
// hierarchy. Their executable SQL is sealed from here on, like every migration before them: a later change is a NEW migration, never an edit of these.
const PHASE_3 = ["20261211100000_manager_assignment_history", "20261211100100_manager_assignment_recording", "20261211100200_orgunit_hierarchy_acyclic"];
const PHASE_3_EXECUTABLE = {
  "20261211100000_manager_assignment_history": "237848f26dc751134123aea3d3bf644e70176d3be6cafd72a6a6ca21e6ffe4b3",
  "20261211100100_manager_assignment_recording": "330f8f7d6712a6717204c57de13d4a7b3e20814f7b134b8c71ff052b021dfc36",
  "20261211100200_orgunit_hierarchy_acyclic": "d47c85d231893e6338be7d839c123c3c00db098ed10ea4cd7bff62c24f0f31b6",
};
// Phase 4 (employee transfers): the employee unit history (no baseline), the trigger that records it, and the immutable Organization of a unit (a trigger and a
// column-level privilege). Their executable SQL is sealed from here on, like every migration before them: a later change is a NEW migration, never an edit of these.
const PHASE_4 = ["20261212100000_employee_unit_history", "20261212100100_employee_unit_recording", "20261212100200_orgunit_organization_immutable"];
const PHASE_4_EXECUTABLE = {
  "20261212100000_employee_unit_history": "57ac56f288ecd8812f28d16494e526b7345d18405cdb73401bff94003d329729",
  "20261212100100_employee_unit_recording": "ecc514af979d2b20a23f7eefa9f2aacd603d944332f62dd440d17a688adbaee1",
  "20261212100200_orgunit_organization_immutable": "894bcd0b6710aeaebcaea8e7640afdfd90506840fa7e644b5b7513c9732590af",
};
// Phase 5 (attendance): the mandatory Organization snapshot and the cutover from which a unit snapshot is mandatory, the guards of a NEW session and the immutability of the snapshot,
// the column-level privilege of the application role, and the audit address. Their executable SQL is sealed from here on, like every migration before them: a later change
// is a NEW migration, never an edit of these.
const PHASE_5 = [
  "20261213100000_attendance_snapshot_cutover",
  "20261213100100_attendance_snapshot_guards",
  "20261213100200_attendance_runtime_privileges",
  "20261213100300_audit_log_ip_address",
];
const PHASE_5_EXECUTABLE = {
  "20261213100000_attendance_snapshot_cutover": "e46630198e0e71e8516f753c3782f37643b4d8f79ba333fb44a5b1763ad489ea",
  "20261213100100_attendance_snapshot_guards": "9600bc2c245c206778be99b68da412a6a7bd573c13736ea6281b9256ff81d717",
  "20261213100200_attendance_runtime_privileges": "e5e7d1ebc9bbc4cd02691f6ed240dcf464df117a2113b7ee997626b3851ff480",
  "20261213100300_audit_log_ip_address": "d37423f9aba0311ccd054961eae511ae2395e44b623bf8d1db539ba50b99d782",
};
const PHASE_2_EXECUTABLE = {
  "20261210100000_organization_management_privilege": "16e2025819360531f69aceef09bf557e92e0655a1929cd3443cc89614600040a",
  "20261210100100_last_privileged_account_protection": "28c51180f8b2384091c0675e94c07fa2ead4f00809af448f56b8a970a581dbcf",
};

const read = (name) => fs.readFileSync(path.join(MIGRATIONS, name, "migration.sql"), "utf8").replace(/\r\n/g, "\n");
// The statements without comments: what is left to analyse.
const code = (sql) => sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
// ... and without the text of string literals (an error message may say "Rename them": that is not a RENAME statement).
const statements = (sql) => code(sql).replace(/'(?:[^']|'')*'/g, "''");
const executable = (sql) => code(sql).replace(/\s+/g, " ").trim();

describe("migration files", () => {
  test("the ARCHIVED history (prisma/migration-history) is exactly the sealed originals, the six Phase 1 migrations, the five remediation migrations, the one of the final correction, the two of Phase 2, the three of Phase 3, the three of Phase 4 and the four of Phase 5", () => {
    const names = fs
      .readdirSync(MIGRATIONS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(names, [...Object.keys(SEALED), ...PHASE_1, ...REMEDIATION, ...CORRECTION, ...PHASE_2, ...PHASE_3, ...PHASE_4, ...PHASE_5]);
  });

  for (const [name, expected] of Object.entries(PHASE_5_EXECUTABLE)) {
    test(`the executable SQL of Phase 5 migration ${name} is unchanged (later changes are NEW migrations)`, () => {
      assert.equal(crypto.createHash("sha256").update(executable(read(name))).digest("hex"), expected, "add a new forward-only migration instead of editing this one");
    });
  }

  for (const [name, expected] of Object.entries(PHASE_4_EXECUTABLE)) {
    test(`the executable SQL of Phase 4 migration ${name} is unchanged (later changes are NEW migrations)`, () => {
      assert.equal(crypto.createHash("sha256").update(executable(read(name))).digest("hex"), expected, "add a new forward-only migration instead of editing this one");
    });
  }

  for (const [name, expected] of Object.entries(PHASE_3_EXECUTABLE)) {
    test(`the executable SQL of Phase 3 migration ${name} is unchanged (later changes are NEW migrations)`, () => {
      assert.equal(crypto.createHash("sha256").update(executable(read(name))).digest("hex"), expected, "add a new forward-only migration instead of editing this one");
    });
  }

  for (const [name, expected] of Object.entries(PHASE_2_EXECUTABLE)) {
    test(`the executable SQL of Phase 2 migration ${name} is unchanged (later changes are NEW migrations)`, () => {
      assert.equal(crypto.createHash("sha256").update(executable(read(name))).digest("hex"), expected, "add a new forward-only migration instead of editing this one");
    });
  }

  for (const [name, expected] of Object.entries(CORRECTION_EXECUTABLE)) {
    test(`the executable SQL of the final correction migration ${name} is unchanged (later changes are NEW migrations)`, () => {
      assert.equal(crypto.createHash("sha256").update(executable(read(name))).digest("hex"), expected, "add a new forward-only migration instead of editing this one");
    });
  }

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

  describe("the Phase 2 migrations add a privilege and two protections, and change no data", () => {
    const [privilege, protection] = PHASE_2;

    test("neither writes, removes or restructures anything: no row written, no DROP, no ALTER, no TRUNCATE, no RENAME, no trigger switched off", () => {
      for (const name of PHASE_2) {
        const sql = statements(read(name));
        for (const [pattern, label] of [
          [/\bDROP\b/i, "DROP"],
          [/\bTRUNCATE\b/i, "TRUNCATE"],
          [/\bDISABLE\s+TRIGGER\b/i, "DISABLE TRIGGER"],
          [/\bDELETE\s+FROM\b/i, "DELETE FROM"],
          [/\bINSERT\s+INTO\b/i, "INSERT INTO"],
          [/\bUPDATE\s+"/i, "UPDATE of a table"],
          [/\bALTER\b/i, "ALTER"],
          [/\bRENAME\b/i, "RENAME"],
          [/\bCREATE\s+OR\s+REPLACE\b/i, "CREATE OR REPLACE (nothing existing is replaced)"],
          [/\bCREATE\s+(TABLE|INDEX|UNIQUE|TYPE)\b/i, "a new table, index or type"],
        ]) {
          assert.ok(!pattern.test(sql), `${name} contains ${label}`);
        }
      }
    });

    test("the privilege migration grants exactly SELECT, INSERT, UPDATE on Organization to hr_app, only when that role exists, and never DELETE or TRUNCATE", () => {
      const sql = statements(read(privilege)).replace(/\s+/g, " ");
      assert.match(sql, /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = ''\) THEN REVOKE ALL ON "Organization" FROM hr_app; GRANT SELECT, INSERT, UPDATE ON "Organization" TO hr_app; END IF;/);
      assert.ok(!/\b(DELETE|TRUNCATE|REFERENCES|TRIGGER)\b/i.test(sql), "no other privilege");
      assert.deepEqual([...sql.matchAll(/\bON\s+("?\w+"?)/gi)].map((m) => m[1]), ['"Organization"', '"Organization"'], "it touches no other table");
    });

    test("the protection migration adds exactly two NEW functions and two NEW deferred constraint triggers on User, and both take THE gate lock first", () => {
      const sql = code(read(protection));
      assert.deepEqual([...sql.matchAll(/CREATE\s+FUNCTION\s+("?\w+"?)/gi)].map((m) => m[1]), ['"organization_keeps_admin"', '"system_keeps_super_admin"']);
      assert.deepEqual(
        [...sql.matchAll(/CREATE\s+CONSTRAINT\s+TRIGGER\s+("?\w+"?)\s+AFTER\s+([\s\S]*?)\s+ON\s+"User"\s+DEFERRABLE\s+INITIALLY\s+DEFERRED\s+FOR\s+EACH\s+ROW/gi)].map((m) => [m[1], m[2].replace(/\s+/g, " ").trim()]),
        [
          ['"User_organization_keeps_admin"', 'DELETE OR UPDATE OF "role", "isActive", "organizationId"'],
          ['"User_system_keeps_super_admin"', 'DELETE OR UPDATE OF "role", "isActive"'],
        ],
      );
      assert.equal([...sql.matchAll(/PERFORM\s+"organization_check_gate"\(TG_TABLE_SCHEMA\)/g)].length, 2, "each takes the one lock of the organization checks");
      for (const body of sql.split(/CREATE\s+FUNCTION/i).slice(1)) {
        assert.ok(body.indexOf('"organization_check_gate"') < body.indexOf("NOT EXISTS"), "the lock is taken BEFORE the check reads");
      }
    });

    test("both refuse with SQLSTATE 23514 and name their constraint, and do nothing for a change that cannot break the rule", () => {
      const sql = statements(read(protection));
      assert.equal([...read(protection).matchAll(/USING ERRCODE = '23514', CONSTRAINT = '(\w+)'/g)].map((m) => m[1]).join(), "User_organization_keeps_admin,User_system_keeps_super_admin");
      assert.match(sql, /OLD\."role" <> ''\s+OR NOT OLD\."isActive"/, "only an ACTIVE administrator that is removed needs a check");
      assert.match(sql, /RETURN NULL;\s+END IF;\s+PERFORM "organization_check_gate"/, "an unrelated change returns before it locks anything");
    });

    test("each documents its purpose and its recovery", () => {
      for (const name of PHASE_2) {
        const sql = read(name);
        assert.match(sql, /^-- Phase 2, migration \d:/, `${name} starts with its purpose`);
        assert.match(sql, /Recovery:/, `${name} documents how to recover`);
      }
    });
  });

  describe("the Phase 3 migrations: one new table with its guards, one recording trigger, one hierarchy guard - and no existing data is changed", () => {
    const [history, recording, acyclic] = PHASE_3;

    test("none of them drops, truncates, deletes, renames or alters anything that exists, switches a trigger off, or replaces a function", () => {
      for (const name of PHASE_3) {
        const sql = statements(read(name));
        for (const [pattern, label] of [
          [/\bDROP\b/i, "DROP"],
          [/\bTRUNCATE\b/i, "TRUNCATE"],
          [/\bDISABLE\s+TRIGGER\b/i, "DISABLE TRIGGER"],
          [/\bDELETE\s+FROM\b/i, "DELETE FROM"],
          [/\bUPDATE\s+"/i, "UPDATE of a table"],
          [/\bRENAME\b/i, "RENAME"],
          [/\bCREATE\s+OR\s+REPLACE\b/i, "CREATE OR REPLACE (nothing existing is replaced)"],
          [/\bSECURITY\s+DEFINER\b/i, "SECURITY DEFINER (every trigger of this project runs as the invoker)"],
        ]) {
          assert.ok(!pattern.test(sql), `${name} contains ${label}`);
        }
        // the only ALTER TABLE is on the table this phase creates (its own foreign keys)
        for (const m of sql.matchAll(/\bALTER\s+TABLE\s+("?\w+"?)/gi)) assert.equal(m[1], '"ManagerAssignmentHistory"', `${name} alters ${m[1]}`);
      }
    });

    test("the only INSERT is the baseline of the existing managers, into the history table, and it is in the recording migration alone", () => {
      assert.deepEqual([...statements(read(history)).matchAll(/\bINSERT\s+INTO\s+("?\w+"?)/gi)].map((m) => m[1]), []);
      assert.deepEqual([...statements(read(acyclic)).matchAll(/\bINSERT\s+INTO\s+("?\w+"?)/gi)].map((m) => m[1]), []);
      const inserts = [...statements(read(recording)).matchAll(/\bINSERT\s+INTO\s+("?\w+"?)/gi)].map((m) => m[1]);
      assert.deepEqual(inserts, ['"ManagerAssignmentHistory"', '"ManagerAssignmentHistory"'], "the baseline, and the row the trigger writes");
    });

    test("the history migration creates exactly one table, its indexes and constraints, the unique index on User that its foreign key needs, two triggers on its own table, and a conditional SELECT / INSERT grant", () => {
      const sql = statements(read(history));
      assert.deepEqual([...sql.matchAll(/\bCREATE\s+TABLE\s+("?\w+"?)/gi)].map((m) => m[1]), ['"ManagerAssignmentHistory"']);
      assert.deepEqual([...sql.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+("?\w+"?)\s+ON\s+("?\w+"?)/gi)].map((m) => m[2]), ['"User"', '"ManagerAssignmentHistory"', '"ManagerAssignmentHistory"', '"ManagerAssignmentHistory"', '"ManagerAssignmentHistory"']);
      assert.deepEqual([...sql.matchAll(/CREATE\s+TRIGGER\s+("?\w+"?)\s+(BEFORE[^;]*?ON\s+"ManagerAssignmentHistory")/gi)].map((m) => m[1]), ['"ManagerAssignmentHistory_append_only"', '"ManagerAssignmentHistory_guard"']);
      assert.match(sql.replace(/\s+/g, " "), /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = ''\) THEN REVOKE ALL ON "ManagerAssignmentHistory" FROM hr_app; GRANT SELECT, INSERT ON "ManagerAssignmentHistory" TO hr_app; END IF;/);
      assert.ok(!/GRANT[^;]*\b(UPDATE|DELETE|TRUNCATE)\b/i.test(sql), "the application role never gets UPDATE, DELETE or TRUNCATE on it");
    });

    test("the history is append-only for everybody (42501, like the audit table), and every row is checked: current unit, unbroken chain, strictly later, same Organization", () => {
      const raw = read(history);
      assert.match(raw, /RAISE EXCEPTION 'ManagerAssignmentHistory is append-only: % is not allowed', TG_OP USING ERRCODE = '42501'/);
      for (const constraint of ["ManagerAssignmentHistory_describes_current_unit", "ManagerAssignmentHistory_continuous", "ManagerAssignmentHistory_in_order"]) assert.ok(raw.includes(constraint), constraint);
      for (const fk of ["manager_same_organization_fkey", "previous_unit_same_organization_fkey", "new_unit_same_organization_fkey"]) assert.ok(raw.includes(`ManagerAssignmentHistory_${fk}`), fk);
      assert.match(code(raw), /CHECK \("previousUnitId" IS DISTINCT FROM "newUnitId"\)/, "a no-op never leaves a row");
      assert.match(code(raw), /FOR NO KEY UPDATE/, "the guard locks the manager's row before it reads the last one");
    });

    test("the recording trigger fires AFTER an INSERT or an UPDATE of role / orgUnitId of an account, as the invoker, and writes a row only for a MANAGER whose unit changed", () => {
      const sql = code(read(recording));
      assert.match(sql, /CREATE TRIGGER "User_record_manager_assignment"\s+AFTER INSERT OR UPDATE OF "role", "orgUnitId" ON "User"\s+FOR EACH ROW/);
      assert.match(sql, /NEW\."role" <> 'MANAGER' OR NEW\."orgUnitId" IS NULL THEN\s+RETURN NULL/);
      assert.match(sql, /IF FOUND AND last_unit = NEW\."orgUnitId" THEN\s+RETURN NULL/, "the unit did not change: no row");
      assert.match(sql, /nullif\(current_setting\('hr\.actor_id', true\), ''\)/);
      assert.match(sql, /nullif\(current_setting\('hr\.assignment_reason', true\), ''\)/);
      assert.match(sql, /moment := last_at \+ interval '1 microsecond'/, "effectiveAt moves strictly forward whatever the clock did");
      assert.match(sql, /\(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/, "the database clock, in UTC like every timestamp of the project");
    });

    test("the baseline is written BEFORE the trigger exists (so it cannot be counted twice), one row per MANAGER that has a unit, labelled as a baseline, with no actor", () => {
      const raw = read(recording);
      const sql = code(raw);
      assert.ok(sql.indexOf("INSERT INTO") < sql.indexOf("CREATE TRIGGER"), "baseline first, trigger after");
      assert.match(sql, /WHERE u\."role" = 'MANAGER' AND u\."orgUnitId" IS NOT NULL/);
      assert.match(raw, /'Baseline: the manager assignment history starts here\. The assignment before this moment was not recorded\.'/);
    });

    test("the hierarchy migration checks the data first (a count, no id), then adds one trigger that takes THE hierarchy lock of the service", () => {
      const raw = read(acyclic);
      const sql = code(raw);
      assert.ok(sql.indexOf("$check$") < sql.indexOf("CREATE FUNCTION"), "the data check comes first");
      assert.match(sql, /RAISE EXCEPTION 'Cannot enforce an acyclic unit hierarchy: % unit\(s\) are their own ancestor/);
      assert.match(sql, /CREATE TRIGGER "OrgUnit_parent_is_acyclic"\s+BEFORE UPDATE OF "parentId" ON "OrgUnit"\s+FOR EACH ROW/);
      assert.match(sql, /pg_advisory_xact_lock\(71540210\)/, "the same key as HIERARCHY_LOCK of org-units.service.js");
      assert.ok(sql.indexOf("pg_advisory_xact_lock") < sql.indexOf("WITH RECURSIVE ancestors"), "the lock is taken before the walk");
      assert.match(sql, /ERRCODE = '23514', CONSTRAINT = 'OrgUnit_parent_is_acyclic'/);
    });

    test("the lock key of the trigger is the one the service really uses", () => {
      const service = fs.readFileSync(path.resolve(__dirname, "..", "..", "src", "modules", "org-units", "org-units.service.js"), "utf8");
      assert.match(service, /const HIERARCHY_LOCK = 71_540_210;/);
    });

    test("each documents its purpose and its recovery", () => {
      for (const name of PHASE_3) {
        const sql = read(name);
        assert.match(sql, /^-- Phase 3, migration \d:/, `${name} starts with its purpose`);
        assert.match(sql, /Recovery:/, `${name} documents how to recover`);
      }
    });
  });

  describe("the Phase 4 migrations: one new table with its guards, one recording trigger with NO baseline, one immutability trigger - and no existing data is changed", () => {
    const [history, recording, immutable] = PHASE_4;

    test("none of them drops, truncates, deletes, renames or alters anything that exists, switches a trigger off, or replaces a function", () => {
      for (const name of PHASE_4) {
        const sql = statements(read(name));
        for (const [pattern, label] of [
          [/\bDROP\b/i, "DROP"],
          [/\bTRUNCATE\b/i, "TRUNCATE"],
          [/\bDISABLE\s+TRIGGER\b/i, "DISABLE TRIGGER"],
          [/\bDELETE\s+FROM\b/i, "DELETE FROM"],
          [/\bUPDATE\s+"/i, "UPDATE of a table"],
          [/\bRENAME\b/i, "RENAME"],
          [/\bCREATE\s+OR\s+REPLACE\b/i, "CREATE OR REPLACE (nothing existing is replaced)"],
          [/\bSECURITY\s+DEFINER\b/i, "SECURITY DEFINER (every trigger of this project runs as the invoker)"],
        ]) {
          assert.ok(!pattern.test(sql), `${name} contains ${label}`);
        }
        // the only ALTER TABLE is on the table this phase creates (its own foreign keys)
        for (const m of sql.matchAll(/\bALTER\s+TABLE\s+("?\w+"?)/gi)) assert.equal(m[1], '"EmployeeUnitHistory"', `${name} alters ${m[1]}`);
      }
    });

    test("NOTHING is written to the history by a migration: the only INSERT is the trigger's own, inside the function of the recording migration - no baseline, no invented row", () => {
      for (const name of [history, immutable]) assert.deepEqual([...statements(read(name)).matchAll(/\bINSERT\s+INTO\b/gi)], [], name);
      const sql = statements(read(recording));
      assert.equal([...sql.matchAll(/\bINSERT\s+INTO\b/gi)].length, 1);
      assert.ok(sql.indexOf("CREATE FUNCTION") < sql.indexOf("INSERT INTO"), "the INSERT is inside the function: nothing runs before the trigger exists");
      assert.ok(!/Baseline/i.test(sql), "no baseline label");
    });

    test("the history migration creates exactly one table, its indexes and constraints, two triggers on its own table, and a conditional SELECT / INSERT grant", () => {
      const sql = statements(read(history));
      assert.deepEqual([...sql.matchAll(/\bCREATE\s+TABLE\s+("?\w+"?)/gi)].map((m) => m[1]), ['"EmployeeUnitHistory"']);
      assert.deepEqual([...sql.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+("?\w+"?)\s+ON\s+("?\w+"?)/gi)].map((m) => m[2]), ['"EmployeeUnitHistory"', '"EmployeeUnitHistory"', '"EmployeeUnitHistory"', '"EmployeeUnitHistory"']);
      assert.deepEqual([...sql.matchAll(/CREATE\s+TRIGGER\s+("?\w+"?)\s+(BEFORE[^;]*?ON\s+"EmployeeUnitHistory")/gi)].map((m) => m[1]), ['"EmployeeUnitHistory_append_only"', '"EmployeeUnitHistory_guard"']);
      assert.match(sql.replace(/\s+/g, " "), /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = ''\) THEN REVOKE ALL ON "EmployeeUnitHistory" FROM hr_app; GRANT SELECT, INSERT ON "EmployeeUnitHistory" TO hr_app; END IF;/);
      assert.ok(!/GRANT[^;]*\b(UPDATE|DELETE|TRUNCATE)\b/i.test(sql), "the application role never gets UPDATE, DELETE or TRUNCATE on it");
    });

    test("the history is append-only for everybody (42501, like the audit table), and every row is checked: current unit, no fork, strictly later, same Organization", () => {
      const raw = read(history);
      assert.match(raw, /RAISE EXCEPTION 'EmployeeUnitHistory is append-only: % is not allowed', TG_OP USING ERRCODE = '42501'/);
      for (const constraint of ["EmployeeUnitHistory_describes_current_unit", "EmployeeUnitHistory_continuous", "EmployeeUnitHistory_in_order"]) assert.ok(raw.includes(constraint), constraint);
      for (const fk of ["employee_same_organization_fkey", "from_unit_same_organization_fkey", "to_unit_same_organization_fkey"]) assert.ok(raw.includes(`EmployeeUnitHistory_${fk}`), fk);
      assert.match(code(raw), /CHECK \("fromUnitId" IS DISTINCT FROM "toUnitId"\)/, "a no-op never leaves a row");
      assert.match(code(raw), /FOR NO KEY UPDATE/, "the guard locks the employee's row before it reads the last one");
      assert.match(code(raw), /"role" = 'EMPLOYEE'/, "a row is about an EMPLOYEE (a manager's unit has a history of its own)");
    });

    test("the recording trigger fires AFTER an INSERT or an UPDATE of role / orgUnitId of an account, as the invoker, and writes a row only for an EMPLOYEE whose unit changed", () => {
      const sql = code(read(recording));
      assert.match(sql, /CREATE TRIGGER "User_record_employee_unit"\s+AFTER INSERT OR UPDATE OF "role", "orgUnitId" ON "User"\s+FOR EACH ROW/);
      assert.match(sql, /NEW\."role" <> 'EMPLOYEE' OR NEW\."orgUnitId" IS NULL THEN\s+RETURN NULL/);
      assert.match(sql, /IF FOUND AND last_unit = NEW\."orgUnitId" THEN\s+RETURN NULL/, "the unit did not change: no row");
      assert.match(sql, /OLD\."role" = 'EMPLOYEE' AND OLD\."orgUnitId" IS NOT NULL THEN\s+from_unit := OLD\."orgUnitId"/, "the source unit is the one the employee provably was in");
      assert.match(sql, /nullif\(current_setting\('hr\.actor_id', true\), ''\)/);
      assert.match(sql, /nullif\(current_setting\('hr\.transfer_reason', true\), ''\)/, "its own reason setting: it never reads the manager history's");
      assert.match(sql, /moment := last_at \+ interval '1 microsecond'/, "effectiveAt moves strictly forward whatever the clock did");
      assert.match(sql, /\(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/, "the database clock, in UTC like every timestamp of the project");
    });

    test("the immutability migration adds one BEFORE UPDATE trigger that refuses a change of organizationId unless a maintenance operation declared itself, and a column-level grant", () => {
      const raw = read(immutable);
      const sql = code(raw);
      assert.match(sql, /CREATE TRIGGER "OrgUnit_organization_is_immutable"\s+BEFORE UPDATE OF "organizationId" ON "OrgUnit"\s+FOR EACH ROW WHEN \(OLD\."organizationId" IS DISTINCT FROM NEW\."organizationId"\)/);
      assert.match(sql, /current_setting\('hr\.allow_unit_organization_change', true\) = 'on'/);
      assert.match(sql, /ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_is_immutable'/);
      assert.match(sql.replace(/\s+/g, " "), /REVOKE UPDATE ON "OrgUnit" FROM hr_app; GRANT UPDATE \("name", "parentId", "isActive", "updatedAt"\) ON "OrgUnit" TO hr_app;/);
      assert.ok(!/GRANT[^;]*"organizationId"/i.test(sql), "the application role is never granted the column");
    });

    test("no code of the application ever declares the maintenance operation or writes a unit's Organization", () => {
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
      for (const file of walk(path.resolve(__dirname, "..", "..", "src")).filter((f) => f.endsWith(".js"))) {
        const text = fs.readFileSync(file, "utf8");
        assert.ok(!text.includes("allow_unit_organization_change"), `${file} declares a maintenance operation`);
      }
      // the service of the units updates name and parentId only (a unit has no organizationId field to update)
      const service = fs.readFileSync(path.resolve(__dirname, "..", "..", "src", "modules", "org-units", "org-units.service.js"), "utf8");
      assert.ok(!/orgUnit\.update\([^)]*organizationId/s.test(service));
    });

    test("each documents its purpose and its recovery", () => {
      for (const name of PHASE_4) {
        const sql = read(name);
        assert.match(sql, /^-- Phase 4, migration \d:/, `${name} starts with its purpose`);
        assert.match(sql, /Recovery:/, `${name} documents how to recover`);
      }
    });
  });

  describe("the Phase 5 migrations: no session, no audit row and no configuration value is read for a change, changed, deleted or invented", () => {
    const [cutover, guards, privileges, address] = PHASE_5;

    test("none of them drops, truncates, deletes, renames, switches a trigger off, replaces a function or runs as its owner - and NONE writes or updates a row of any table", () => {
      for (const name of PHASE_5) {
        const sql = statements(read(name));
        for (const [pattern, label] of [
          [/\bDROP\b(?!\s+(DEFAULT|NOT\s+NULL))/i, "DROP (of anything but a default)"],
          [/\bTRUNCATE\b/i, "TRUNCATE"],
          [/\bDISABLE\s+TRIGGER\b/i, "DISABLE TRIGGER"],
          [/\bDELETE\s+FROM\b/i, "DELETE FROM"],
          [/\bUPDATE\s+"/i, "UPDATE of a table"],
          [/\bINSERT\s+INTO\b/i, "INSERT INTO"],
          [/\bRENAME\b/i, "RENAME"],
          [/\bCREATE\s+OR\s+REPLACE\b/i, "CREATE OR REPLACE (nothing existing is replaced)"],
          [/\bSECURITY\s+DEFINER\b/i, "SECURITY DEFINER (every trigger of this project runs as the invoker)"],
        ]) {
          assert.ok(!pattern.test(sql), `${name} contains ${label}`);
        }
        for (const m of sql.matchAll(/\bALTER\s+TABLE\s+("?\w+"?)/gi)) assert.ok(['"Attendance"', '"SystemConfiguration"', '"AuditLog"'].includes(m[1]), `${name} alters ${m[1]}`);
      }
    });

    test("the cutover migration refuses (a count only, nothing guessed) before it makes the Organization snapshot NOT NULL, adds the cutover with no lasting default, and adds two indexes", () => {
      const raw = read(cutover);
      const sql = code(raw);
      assert.ok(sql.indexOf("RAISE EXCEPTION") < sql.indexOf('ALTER COLUMN "organizationId" SET NOT NULL'), "the check comes first");
      assert.match(sql, /Cannot make the Organization snapshot of attendance mandatory: % session\(s\) have none/);
      assert.match(sql, /ADD COLUMN "attendanceSnapshotsSince" TIMESTAMP\(3\) NOT NULL DEFAULT \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/);
      assert.match(sql, /ALTER COLUMN "attendanceSnapshotsSince" DROP DEFAULT/, "the default only filled the one existing row");
      assert.deepEqual([...sql.matchAll(/CREATE INDEX "(\w+)"/g)].map((m) => m[1]), ["Attendance_organizationId_checkInAt_idx", "Attendance_orgUnitId_checkInAt_idx"]);
      assert.ok(!/"orgUnitId"\s+SET\s+NOT\s+NULL/.test(sql), "the unit stays nullable: the history has none, for ever");
    });

    test("the guards migration adds exactly two triggers on Attendance: a BEFORE INSERT guard and a BEFORE UPDATE immutability trigger with the maintenance declaration", () => {
      const sql = code(read(guards));
      assert.deepEqual([...sql.matchAll(/CREATE TRIGGER "(\w+)"/g)].map((m) => m[1]), ["Attendance_snapshot_guard", "Attendance_snapshot_is_immutable"]);
      assert.match(sql, /CREATE TRIGGER "Attendance_snapshot_guard"\s+BEFORE INSERT ON "Attendance"\s+FOR EACH ROW/);
      assert.match(sql, /CREATE TRIGGER "Attendance_snapshot_is_immutable"\s+BEFORE UPDATE OF "userId", "organizationId", "orgUnitId" ON "Attendance"/);
      assert.match(sql, /current_setting\('hr\.allow_attendance_snapshot_change', true\) = 'on'/);
      for (const rule of [
        "Attendance_snapshot_organization",
        "Attendance_new_session_member_role",
        "Attendance_new_session_active_employee",
        "Attendance_new_session_unit",
        "Attendance_snapshot_is_current_assignment",
        "Attendance_new_session_active_unit",
        "Attendance_new_session_active_organization",
        "Attendance_snapshot_is_immutable",
      ]) assert.ok(sql.includes(rule), rule);
      assert.match(sql, /NEW\."checkInAt" < since THEN\s+RETURN NEW/, "the history (and a restore of it) is exempt: a unit of the past is never required");
    });

    test("the privilege migration gives the application role UPDATE on exactly three columns of Attendance, conditionally", () => {
      const sql = code(read(privileges)).replace(/\s+/g, " ");
      assert.match(sql, /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'hr_app'\) THEN REVOKE UPDATE ON "Attendance" FROM hr_app; GRANT UPDATE \("checkOutAt", "autoClosed", "correctedAt"\) ON "Attendance" TO hr_app; END IF;/);
      assert.ok(!/GRANT[^;]*("userId"|"organizationId"|"orgUnitId"|"workDate"|"checkInAt"|"timeZoneSnapshot")/.test(sql), "no snapshot, identity or date column is ever granted");
    });

    test("the address migration only adds a nullable column and its length CHECK: no default, no trigger, no row touched", () => {
      const sql = code(read(address)).replace(/\s+/g, " ");
      assert.match(sql, /ALTER TABLE "AuditLog" ADD COLUMN "ipAddress" TEXT;/);
      assert.match(sql, /ADD CONSTRAINT "AuditLog_ipAddress_check" CHECK \("ipAddress" IS NULL OR char_length\("ipAddress"\) BETWEEN 2 AND 45\)/);
      assert.ok(!/DEFAULT/i.test(sql) && !/TRIGGER/i.test(sql));
    });

    test("no code of the application declares the snapshot maintenance operation, and none updates a snapshot column", () => {
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
      for (const file of walk(path.resolve(__dirname, "..", "..", "src")).filter((f) => f.endsWith(".js"))) {
        assert.ok(!fs.readFileSync(file, "utf8").includes("allow_attendance_snapshot_change"), `${file} declares a maintenance operation`);
      }
      const service = fs.readFileSync(path.resolve(__dirname, "..", "..", "src", "modules", "attendance", "attendance.service.js"), "utf8");
      // every UPDATE of the service writes the end of a session only
      for (const m of service.matchAll(/SET\s+"checkOutAt"[^`]*?(?=WHERE|FROM)/gs)) assert.ok(!/"(userId|organizationId|orgUnitId|workDate|checkInAt|timeZoneSnapshot)"\s*=/.test(m[0]), m[0]);
      assert.ok(!/data:\s*\{[^}]*(orgUnitId|organizationId|workDate|checkInAt|timeZoneSnapshot)/.test(service.slice(service.indexOf("updateMany"))), "the correction updates checkOutAt, autoClosed and correctedAt only");
    });

    test("each documents its purpose and its recovery", () => {
      for (const name of PHASE_5) {
        const sql = read(name);
        assert.match(sql, /^-- Phase 5, migration \d:/, `${name} starts with its purpose`);
        assert.match(sql, /Recovery:/, `${name} documents how to recover`);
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
