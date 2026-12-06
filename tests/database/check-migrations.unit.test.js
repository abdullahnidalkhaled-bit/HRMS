const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { after, describe, test } = require("node:test");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "check-migrations.js");
const checker = require(SCRIPT);

// DB-3: the migration safety net (scripts/check-migrations.js). Fixtures are built in temporary directories; the real
// migrations are checked at the end.
const roots = [];
function fixture(migrations, { manifest } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hr-migrations-"));
  roots.push(root);
  const dir = path.join(root, "prisma", "migrations");
  for (const [name, sql] of Object.entries(migrations)) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "migration.sql"), sql);
  }
  const manifestPath = path.join(root, "prisma", "migration-checksums.json");
  if (manifest) fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return { root, dir, manifestPath };
}
after(() => roots.forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

const scan = (sql, options) => checker.scanSql(sql, options);
const rules = (sql) => scan(sql).findings.map((f) => f.rule);

describe("static rules", () => {
  test("a safe migration (create table, add index, add nullable or defaulted column) has no findings", () => {
    const sql = `
      CREATE TABLE "Thing" ("id" TEXT NOT NULL, CONSTRAINT "Thing_pkey" PRIMARY KEY ("id"));
      CREATE INDEX "Thing_name_idx" ON "Thing"("id");
      ALTER TABLE "User" ADD COLUMN "a" TEXT, ADD COLUMN "b" BOOLEAN NOT NULL DEFAULT false;
      CREATE UNIQUE INDEX "Attendance_one_open_per_user_2" ON "Attendance"("userId") WHERE "checkOutAt" IS NULL;`;
    assert.deepEqual(scan(sql).findings, []);
  });

  for (const [rule, sql] of [
    ["drop-table", 'DROP TABLE "Thing";'],
    ["drop-column", 'ALTER TABLE "User" DROP COLUMN "name";'],
    ["drop-index", 'DROP INDEX "User_orgUnitId_idx";'],
    ["drop-constraint", 'ALTER TABLE "User" DROP CONSTRAINT "User_role_check";'],
    ["drop-trigger", 'DROP TRIGGER "x" ON "User";'],
    ["drop-other", 'DROP FUNCTION "hr_work_date"(timestamp, text);'],
    ["alter-type", 'ALTER TABLE "User" ALTER COLUMN "name" TYPE VARCHAR(5);'],
    ["alter-type", "ALTER TYPE \"Role\" ADD VALUE 'X';"],
    ["rename", 'ALTER TABLE "User" RENAME COLUMN "name" TO "fullName";'],
    ["truncate", 'TRUNCATE TABLE "Attendance";'],
    ["delete-no-where", 'DELETE FROM "Attendance";'],
    ["update-no-where", `UPDATE "User" SET "name" = 'x';`],
    ["disable-trigger", 'ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_append_only";'],
    ["not-null-no-default", 'ALTER TABLE "User" ADD COLUMN "x" TEXT NOT NULL;'],
  ]) {
    test(`flags ${rule}: ${sql.slice(0, 50)}`, () => {
      assert.ok(rules(sql).includes(rule), JSON.stringify(rules(sql)));
    });
  }

  test("DELETE and UPDATE with a WHERE clause are fine", () => {
    assert.deepEqual(rules(`DELETE FROM "T" WHERE "id" = 1; UPDATE "T" SET "a" = 1 WHERE "id" = 2;`), []);
  });

  test("words inside comments and string literals are not statements", () => {
    const sql = `
      -- DROP TABLE "Attendance";
      /* DROP INDEX "Attendance_one_open_per_user"; */
      INSERT INTO "T" ("m") VALUES ('DROP TABLE x; TRUNCATE y');`;
    assert.deepEqual(scan(sql).findings, []);
  });

  test("GRANT/REVOKE lists that contain the word TRUNCATE are not a TRUNCATE statement", () => {
    assert.deepEqual(rules(`REVOKE UPDATE, DELETE, TRUNCATE ON "AuditLog" FROM hr_app;`), []);
  });

  test("a destructive statement hidden inside a DO block (dollar quoting) is still found", () => {
    const sql = `DO $x$ BEGIN DROP INDEX "Some_idx"; END $x$;`;
    assert.ok(rules(sql).includes("drop-index"));
  });

  test("semicolons inside a dollar-quoted function body do not split the statement", () => {
    const statements = checker.splitStatements(`CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $f$ SELECT 1; SELECT 2; $f$; SELECT 3;`);
    assert.equal(statements.length, 2);
  });
});

describe("protected objects", () => {
  for (const sql of [
    'DROP INDEX "Attendance_one_open_per_user";',
    'ALTER TABLE "Attendance" DROP CONSTRAINT "Attendance_checkout_after_checkin";',
    'ALTER TABLE "Attendance" DROP CONSTRAINT "Attendance_auto_closed_has_checkout";',
    'DROP TRIGGER "AuditLog_append_only" ON "AuditLog";',
    'DROP INDEX "OrgUnit_root_name_ci";',
    'DROP INDEX "OrgUnit_sibling_name_ci";',
    'DROP TABLE "Attendance";',
    'DROP TABLE "AuditLog";',
    'ALTER INDEX "Attendance_one_open_per_user" RENAME TO "x";',
  ]) {
    test(`dropping or renaming is its own finding: ${sql.slice(0, 60)}`, () => {
      assert.ok(rules(sql).includes("protected-object"), JSON.stringify(rules(sql)));
    });
  }

  test("the typical `prisma migrate dev` accident is caught (it does not know the partial index)", () => {
    const generated = `-- DropIndex\nDROP INDEX "Attendance_one_open_per_user";\n\n-- CreateIndex\nCREATE INDEX "Attendance_userId_idx" ON "Attendance"("userId");`;
    const { findings } = scan(generated);
    assert.ok(findings.some((f) => f.rule === "protected-object" && !f.allowed));
  });

  test("a migration that only mentions or creates a protected object is fine", () => {
    assert.deepEqual(rules('CREATE UNIQUE INDEX "Attendance_one_open_per_user" ON "Attendance"("userId") WHERE "checkOutAt" IS NULL;'), []);
  });
});

describe("the allow marker", () => {
  const drop = 'DROP INDEX "Attendance_one_open_per_user";';

  test("a marker with a reason, above the statement, allows it", () => {
    const { findings, errors } = scan(`-- migration-safety: allow replaced by Attendance_open_v2 in this migration\n${drop}`);
    assert.ok(findings.length > 0 && findings.every((f) => f.allowed));
    assert.equal(findings[0].reason, "replaced by Attendance_open_v2 in this migration");
    assert.deepEqual(errors, []);
  });

  test("a marker on the same line, at the end, also works", () => {
    const { findings } = scan(`${drop} -- migration-safety: allow replaced by Attendance_open_v2`);
    assert.ok(findings.every((f) => f.allowed));
  });

  test("a marker without a reason (or with a one-word excuse) does not allow anything and is an error", () => {
    for (const marker of ["-- migration-safety: allow", "-- migration-safety: allow ok"]) {
      const { findings, errors } = scan(`${marker}\n${drop}`);
      assert.ok(findings.some((f) => !f.allowed), "the finding stays");
      assert.equal(errors.length, 1, marker);
    }
  });

  test("a marker allows only ITS statement, not the ones after it", () => {
    const { findings } = scan(`-- migration-safety: allow dropping the old index only\nDROP INDEX "Old_idx";\nDROP INDEX "Other_idx";`);
    assert.deepEqual(findings.map((f) => f.allowed), [true, false]);
  });

  test("a marker in another statement's comment text is not enough (it must say 'migration-safety: allow')", () => {
    const { findings } = scan(`-- we allow this because it is old\n${drop}`);
    assert.ok(findings.some((f) => !f.allowed));
  });
});

describe("checksums of sealed migrations", () => {
  const ok = 'CREATE TABLE "A" ("id" TEXT);';

  test("seal records the checksums and the check passes; the entries are never rewritten by a second seal", () => {
    const f = fixture({ "20260101000000_a": ok });
    assert.deepEqual(checker.seal({ migrationsDir: f.dir, manifest: f.manifestPath }).added, ["20260101000000_a"]);
    assert.deepEqual(checker.checkMigrations({ migrationsDir: f.dir, manifest: f.manifestPath, git: false }).errors, []);

    const before = fs.readFileSync(f.manifestPath, "utf8");
    fs.writeFileSync(path.join(f.dir, "20260101000000_a", "migration.sql"), `${ok}\n-- edited`);
    assert.deepEqual(checker.seal({ migrationsDir: f.dir, manifest: f.manifestPath }).added, []);
    assert.equal(fs.readFileSync(f.manifestPath, "utf8"), before, "an existing entry is never changed by seal");
  });

  test("editing a sealed migration is an error, even a one-character change", () => {
    const f = fixture({ "20260101000000_a": ok });
    checker.seal({ migrationsDir: f.dir, manifest: f.manifestPath });
    fs.writeFileSync(path.join(f.dir, "20260101000000_a", "migration.sql"), ok.replace("TEXT", "TEXT "));
    const { errors } = checker.checkMigrations({ migrationsDir: f.dir, manifest: f.manifestPath, git: false });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /content changed after the migration was sealed/);
  });

  test("a different line-ending style (CRLF checkout) is not a change", () => {
    const f = fixture({ "20260101000000_a": "CREATE TABLE \"A\" (\n  \"id\" TEXT\n);\n" });
    checker.seal({ migrationsDir: f.dir, manifest: f.manifestPath });
    fs.writeFileSync(path.join(f.dir, "20260101000000_a", "migration.sql"), "CREATE TABLE \"A\" (\r\n  \"id\" TEXT\r\n);\r\n");
    assert.deepEqual(checker.checkMigrations({ migrationsDir: f.dir, manifest: f.manifestPath, git: false }).errors, []);
  });

  test("removing a sealed migration is an error", () => {
    const f = fixture({ "20260101000000_a": ok, "20260102000000_b": ok });
    checker.seal({ migrationsDir: f.dir, manifest: f.manifestPath });
    fs.rmSync(path.join(f.dir, "20260102000000_b"), { recursive: true });
    const { errors } = checker.checkMigrations({ migrationsDir: f.dir, manifest: f.manifestPath, git: false });
    assert.match(errors.join("\n"), /20260102000000_b: sealed migration is missing/);
  });

  test("a migration that is not sealed yet is a warning (an error with --strict)", () => {
    const f = fixture({ "20260101000000_a": ok });
    const loose = checker.checkMigrations({ migrationsDir: f.dir, manifest: f.manifestPath, git: false });
    assert.deepEqual(loose.errors, []);
    assert.equal(loose.warnings.length, 1);
    assert.equal(checker.checkMigrations({ migrationsDir: f.dir, manifest: f.manifestPath, git: false, strict: true }).errors.length, 1);
  });

  test("seal refuses a migration with an open finding, unless the exception is accepted with a reason", () => {
    const f = fixture({ "20260101000000_drop": 'DROP INDEX "Old_idx";' });
    const refused = checker.seal({ migrationsDir: f.dir, manifest: f.manifestPath });
    assert.deepEqual(refused.added, []);
    assert.equal(refused.errors.length, 1);

    const accepted = checker.seal({
      migrationsDir: f.dir,
      manifest: f.manifestPath,
      accept: [{ name: "20260101000000_drop", rule: "drop-index", reason: "Old_idx is unused (reviewed)" }],
    });
    assert.deepEqual(accepted.added, ["20260101000000_drop"]);
    assert.deepEqual(checker.checkMigrations({ migrationsDir: f.dir, manifest: f.manifestPath, git: false }).errors, []);
  });

  test("an accepted exception covers only its rule", () => {
    const f = fixture({ "20260101000000_m": 'DROP INDEX "Old_idx"; TRUNCATE TABLE "X";' });
    const { errors } = checker.seal({
      migrationsDir: f.dir,
      manifest: f.manifestPath,
      accept: [{ name: "20260101000000_m", rule: "drop-index", reason: "Old_idx is unused (reviewed)" }],
    });
    assert.equal(errors.length, 1, "TRUNCATE is still an open finding");
  });
});

describe("git history (applied migration files are never modified)", () => {
  const git = (cwd, ...args) => {
    const res = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout.trim();
  };
  const ok = 'CREATE TABLE "A" ("id" TEXT);';

  function repo(extra = {}) {
    const f = fixture({ "20260101000000_a": ok, ...extra });
    git(f.root, "init", "-q", "-b", "main");
    git(f.root, "config", "user.email", "t@example.com");
    git(f.root, "config", "user.name", "t");
    git(f.root, "config", "commit.gpgsign", "false");
    git(f.root, "add", "-A");
    git(f.root, "commit", "-q", "-m", "base");
    return f;
  }
  const run = (f, options = {}) => checker.checkMigrations({ migrationsDir: f.dir, manifest: f.manifestPath, ...options });

  test("an unchanged tree passes; a NEW migration (even uncommitted) passes", () => {
    const f = repo();
    assert.deepEqual(run(f).errors.filter((e) => e.startsWith("git:")), []);
    fs.mkdirSync(path.join(f.dir, "20260102000000_new"));
    fs.writeFileSync(path.join(f.dir, "20260102000000_new", "migration.sql"), ok);
    assert.deepEqual(run(f).errors.filter((e) => e.startsWith("git:")), []);
  });

  test("editing a committed migration is an error (no manifest needed)", () => {
    const f = repo();
    fs.appendFileSync(path.join(f.dir, "20260101000000_a", "migration.sql"), "\n-- sneaky\n");
    const errors = run(f).errors.filter((e) => e.startsWith("git:"));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /modified migration file since HEAD/);
  });

  test("deleting a committed migration is an error", () => {
    const f = repo();
    fs.rmSync(path.join(f.dir, "20260101000000_a"), { recursive: true });
    assert.match(run(f).errors.join("\n"), /deleted migration file since HEAD/);
  });

  test("renaming a committed migration is an error", () => {
    const f = repo();
    git(f.root, "mv", "prisma/migrations/20260101000000_a", "prisma/migrations/20260101000000_renamed");
    assert.match(run(f).errors.join("\n"), /renamed migration file since HEAD/);
  });

  test("against another base (pull request): the merge base is used, committed edits are found, new migrations are fine", () => {
    const f = repo();
    git(f.root, "checkout", "-q", "-b", "feature");
    fs.mkdirSync(path.join(f.dir, "20260102000000_new"));
    fs.writeFileSync(path.join(f.dir, "20260102000000_new", "migration.sql"), ok);
    git(f.root, "add", "-A");
    git(f.root, "commit", "-q", "-m", "new migration");
    assert.deepEqual(run(f, { base: "main" }).errors.filter((e) => e.startsWith("git:")), []);

    fs.appendFileSync(path.join(f.dir, "20260101000000_a", "migration.sql"), "\n-- edited later\n");
    git(f.root, "commit", "-q", "-am", "edit an applied migration");
    assert.match(run(f, { base: "main" }).errors.join("\n"), /modified migration file since main/);
  });

  test("an unknown base is an error, never a silent pass", () => {
    const f = repo();
    const { errors } = run(f, { base: "origin/does-not-exist" });
    assert.match(errors.join("\n"), /base "origin\/does-not-exist" cannot be resolved/);
    assert.match(errors.join("\n"), /fetch-depth: 0/);
  });

  test("outside a git work tree the history check is skipped with a warning (the checksums still work)", () => {
    const f = fixture({ "20260101000000_a": ok });
    // The premise is "no repository around the fixture". A temporary directory that itself lies inside some work tree (a home
    // directory that is a repository, a TEMP below a checkout) must not change it: git is told not to look above the fixture's
    // parent. The canonical spelling is used because git compares the ceiling with its own canonical paths.
    const saved = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync.native(path.dirname(f.root));
    let result;
    try {
      result = run(f);
    } finally {
      if (saved === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = saved;
    }
    assert.ok(result.warnings.some((w) => w.includes("not inside a git work tree")));
  });
});

describe("the command line and the real project", () => {
  const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });

  test("npm run check:migrations passes on the project's migrations (no unsealed ones, no open findings)", () => {
    const res = cli("--strict", "--no-git");
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /OK/);
  });

  test("the project's migrations are not edited compared with HEAD", () => {
    const res = cli("--no-git");
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const git = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: ROOT, encoding: "utf8" });
    if (git.status === 0) {
      const withGit = cli();
      assert.equal(withGit.status, 0, withGit.stdout + withGit.stderr);
    }
  });

  test("exit code 1 and a readable message for a migration that drops a protected object", () => {
    const f = fixture({ "20260101000000_bad": 'DROP INDEX "Attendance_one_open_per_user";' });
    const res = cli("--migrations-dir", f.dir, "--manifest", f.manifestPath, "--no-git");
    assert.equal(res.status, 1);
    assert.match(res.stderr, /protected-object/);
    assert.match(res.stderr, /Attendance_one_open_per_user/);
    assert.match(res.stderr, /migration-safety: allow/);
  });

  test("an unknown option fails instead of being ignored", () => {
    const res = cli("--frobnicate");
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unknown option/);
  });

  test("the real migrations still protect every object the script lists", () => {
    const all = fs
      .readdirSync(path.join(ROOT, "prisma", "migrations"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => fs.readFileSync(path.join(ROOT, "prisma", "migrations", entry.name, "migration.sql"), "utf8"))
      .join("\n");
    for (const object of checker.PROTECTED) assert.ok(all.includes(object.name), `${object.name} is created by a migration`);
  });
});
