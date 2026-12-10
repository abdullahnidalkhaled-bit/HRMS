// Static guards on the BASELINE migration and on the folders around it (no database needed). Phase 9 replaced the 29 migrations of the first phases with ONE baseline; this file keeps
// protecting what the sealed originals protected, in the form that fits the new strategy:
//   1. the baseline is the first migration of the project and is sealed by the SHA-256 of its executable SQL: a change of the schema is a NEW migration after it, never an edit of it;
//   2. it only CREATES (a baseline is for an empty database): nothing dropped, truncated, deleted, updated, renamed or switched off - and the only data it writes is the configuration row;
//   3. its privilege block is conditional on the application role and grants nothing the model does not;
//   4. the 29 originals are archived untouched (migration-safety.unit.test.js seals each of them) and none is left where Prisma would read it.
// That the baseline REALLY equals the originals is proven by baseline-equivalence.integration.test.js (a real database); that adopting it changes nothing by baseline-adoption.integration.test.js.
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PRISMA = path.resolve(__dirname, "..", "..", "prisma");
const MIGRATIONS = path.join(PRISMA, "migrations");
const HISTORY = path.join(PRISMA, "migration-history");
const BASELINE = "20261214000000_baseline";

// SHA-256 of the EXECUTABLE SQL of the baseline (comments removed, whitespace collapsed; line endings do not matter). Its comments may be corrected; its statements may never change.
const BASELINE_EXECUTABLE = "a3d88eb4a3c7dba79b9df02574a6038d70fa59f526bbabfa26da619e2ac6e9a1";

const folders = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
const sql = fs.readFileSync(path.join(MIGRATIONS, BASELINE, "migration.sql"), "utf8").replace(/\r\n/g, "\n");
const code = (text) => text.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
const executable = (text) => code(text).replace(/\s+/g, " ").trim();
// Without comments, string literals and the BODIES of functions and DO blocks: what is left are the top-level statements.
const skeleton = (text) =>
  code(text)
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "$$$$")
    .replace(/'(?:[^']|'')*'/g, "''");
const statements = skeleton(sql)
  .split(";")
  .map((s) => s.replace(/\s+/g, " ").trim())
  .filter(Boolean);
const grantsBlock = sql.match(/DO \$grants\$[\s\S]*?\$grants\$;/)[0];

describe("the baseline migration", () => {
  test("it is the FIRST migration of the project, and every later migration (forward-only) sorts after it; the lock file names PostgreSQL", () => {
    const names = folders(MIGRATIONS);
    assert.equal(names[0], BASELINE);
    assert.deepEqual(names, [...new Set(names)].sort());
    assert.match(fs.readFileSync(path.join(MIGRATIONS, "migration_lock.toml"), "utf8"), /provider\s*=\s*"postgresql"/);
    assert.ok(fs.existsSync(path.join(MIGRATIONS, BASELINE, "migration.sql")));
  });

  test("it sorts after every archived original, and none of the originals is left in the folder Prisma reads", () => {
    const history = folders(HISTORY);
    assert.equal(history.length, 29);
    assert.ok(history.every((name) => name < BASELINE), "the baseline comes after the last of the 29");
    const live = new Set(folders(MIGRATIONS));
    assert.deepEqual(history.filter((name) => live.has(name)), [], "no original is applied twice");
  });

  test("the archive explains itself (a README next to the 29 folders)", () => {
    const readme = fs.readFileSync(path.join(HISTORY, "README.md"), "utf8");
    assert.match(readme, /never reads/i);
    assert.match(readme, /baseline/i);
    assert.match(readme, /migration-safety\.unit/);
  });

  test("its executable SQL is sealed (a later change of the schema is a NEW migration, never an edit of this one)", () => {
    assert.equal(crypto.createHash("sha256").update(executable(sql)).digest("hex"), BASELINE_EXECUTABLE);
  });

  describe("it only creates", () => {
    test("every top-level statement is a CREATE, an ADD CONSTRAINT, the privilege block, or the one INSERT of the configuration row", () => {
      for (const statement of statements) {
        assert.ok(
          /^(CREATE (EXTENSION|TYPE|FUNCTION|TABLE|INDEX|UNIQUE INDEX|TRIGGER|CONSTRAINT TRIGGER) |ALTER TABLE ONLY "[A-Za-z]+" ADD CONSTRAINT |DO \$\$|INSERT INTO "SystemConfiguration" )/.test(statement),
          `unexpected statement: ${statement.slice(0, 90)}`,
        );
      }
      assert.ok(statements.length > 100, `${statements.length} statements were read`);
    });

    test("nothing is dropped, truncated, deleted, updated, renamed, disabled or replaced - not by a top-level statement and not by the privilege block (what runs when it is applied)", () => {
      const forbidden = [/\bDROP\b/, /\bTRUNCATE\b/, /\bDELETE FROM\b/, /^\s*UPDATE\s/m, /\bRENAME\b/, /\bDISABLE\b/, /ALTER TYPE/, /ALTER COLUMN/, /OR REPLACE/];
      const applied = `${statements.join(";\n")};\n${skeleton(grantsBlock)}`;
      for (const pattern of forbidden) assert.ok(!pattern.test(applied), `${pattern} found`);
    });

    test("it never touches the migration history of Prisma: no statement creates it (Prisma does), and the only mention is the guarded REVOKE of the application role", () => {
      assert.ok(!statements.some((s) => /_prisma_migrations/.test(s)));
      const mentions = code(sql).match(/_prisma_migrations/g) ?? [];
      assert.equal(mentions.length, 2, "the guard (to_regclass) and the REVOKE");
      assert.match(sql, /IF to_regclass\('"_prisma_migrations"'\) IS NOT NULL THEN[^\n]*\n\s+REVOKE ALL ON "_prisma_migrations" FROM hr_app;/);
    });

    test("names are not schema-qualified (the tests apply migrations in their own schemas), except the operator class of the trigram indexes, as in the original", () => {
      const withoutAllowed = code(sql).replace(/public\.gin_trgm_ops/g, "").replace(/WITH SCHEMA public/g, "");
      assert.ok(!/\bpublic\./.test(withoutAllowed), "a name is qualified with public.");
      assert.equal((code(sql).match(/public\.gin_trgm_ops/g) ?? []).length, 2);
      assert.match(sql, /CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;/);
    });
  });

  describe("what it contains (the census of the approved design)", () => {
    const count = (re) => (skeleton(sql).match(re) ?? []).length;
    test("the nine tables of the model, the Role enum, 22 functions, 20 triggers (6 deferred constraint triggers), 33 indexes besides the primary keys and 38 constraints", () => {
      const tables = [...skeleton(sql).matchAll(/^CREATE TABLE "([A-Za-z]+)"/gm)].map((m) => m[1]).sort();
      assert.deepEqual(tables, ["Attendance", "AuditLog", "EmployeeUnitHistory", "ManagerAssignmentHistory", "OrgUnit", "Organization", "PasswordResetToken", "SystemConfiguration", "User"]);
      assert.equal(count(/^CREATE TYPE "Role" AS ENUM/gm), 1);
      assert.equal(count(/^CREATE FUNCTION /gm), 22);
      assert.equal(count(/^CREATE (CONSTRAINT )?TRIGGER /gm), 20);
      assert.equal(count(/^CREATE CONSTRAINT TRIGGER /gm), 6);
      assert.equal(count(/^CREATE (UNIQUE )?INDEX /gm), 33);
      assert.equal(count(/ADD CONSTRAINT/g), 38);
      assert.equal(count(/ADD CONSTRAINT "[A-Za-z]+_[a-z_]*same_organization_fkey"/g), 9, "the nine composite same-Organization foreign keys");
    });

    test("the append-only protections, the snapshot guards and the hierarchy guard are in it", () => {
      for (const trigger of ["AuditLog_append_only", "ManagerAssignmentHistory_append_only", "EmployeeUnitHistory_append_only", "Attendance_snapshot_guard", "Attendance_snapshot_is_immutable", "OrgUnit_parent_is_acyclic", "OrgUnit_organization_is_immutable", "SystemConfiguration_guard"]) {
        assert.match(sql, new RegExp(`CREATE TRIGGER "${trigger}"`), trigger);
      }
      assert.match(sql, /CREATE UNIQUE INDEX "Attendance_one_session_per_workdate"/);
    });
  });

  describe("the only data it writes", () => {
    test("is the singleton row of SystemConfiguration (zone UTC, cutover = the moment it runs), written AFTER the guard trigger of that table exists", () => {
      const inserts = statements.filter((s) => /^INSERT INTO/.test(s));
      assert.equal(inserts.length, 1);
      assert.match(sql, /INSERT INTO "SystemConfiguration" \("id", "businessTimeZone", "attendanceSnapshotsSince"\)\s+VALUES \(1, 'UTC', \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)\);/);
      assert.ok(sql.indexOf('CREATE TRIGGER "SystemConfiguration_guard"') < sql.indexOf('INSERT INTO "SystemConfiguration"'));
    });
  });

  describe("its privilege block", () => {
    test("runs only when the role hr_app exists, and every statement in it is about hr_app", () => {
      assert.match(grantsBlock, /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'hr_app'\) THEN/);
      const lines = grantsBlock.split("\n").filter((l) => /^\s*(GRANT|REVOKE)\b/.test(l));
      assert.ok(lines.length >= 10);
      for (const line of lines) assert.match(line, /\b(TO|FROM) hr_app;/, line);
    });

    test("grants exactly the net grants of the migrations: no ALL, no TRUNCATE, REFERENCES or TRIGGER, DELETE only on PasswordResetToken, UPDATE of Attendance and OrgUnit on columns only", () => {
      const grants = grantsBlock.split("\n").filter((l) => /^\s*GRANT\b/.test(l)).map((l) => l.trim());
      assert.deepEqual(grants, [
        'GRANT SELECT, INSERT ON "AuditLog" TO hr_app;',
        'GRANT SELECT, INSERT ON "EmployeeUnitHistory" TO hr_app;',
        'GRANT SELECT, INSERT ON "ManagerAssignmentHistory" TO hr_app;',
        'GRANT SELECT, INSERT ON "OrgUnit" TO hr_app;',
        'GRANT UPDATE ("name", "parentId", "isActive", "updatedAt") ON "OrgUnit" TO hr_app;',
        'GRANT SELECT, INSERT, UPDATE ON "Organization" TO hr_app;',
        'GRANT SELECT, INSERT, UPDATE, DELETE ON "PasswordResetToken" TO hr_app;',
        'GRANT SELECT ON "SystemConfiguration" TO hr_app;',
        'GRANT UPDATE ("checkOutAt", "autoClosed", "correctedAt") ON "Attendance" TO hr_app;',
      ]);
    });
  });

  test("it documents its purpose, where it comes from, that it is for EMPTY databases only, and its recovery - and names the migrations it replaces", () => {
    const header = sql.slice(0, sql.indexOf("CREATE EXTENSION"));
    for (const needle of ["BASELINE", "PURPOSE", "WHAT IT IS GENERATED FROM", "FOR EMPTY DATABASES ONLY", "Recovery:", "prisma/migration-history", "Forward-only", "baseline-equivalence.integration.test.js"]) {
      assert.ok(header.includes(needle), `the header says "${needle}"`);
    }
    const history = folders(HISTORY);
    assert.ok(header.includes(history[0]) && header.includes(history.at(-1)), "the first and the last of the 29 are named");
  });
});
