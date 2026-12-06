#!/usr/bin/env node
// Migration safety check (DB-3).   npm run check:migrations
//
// Prisma cannot express some objects this project depends on (partial and expression indexes, CHECK constraints, the
// audit trigger, pg_trgm indexes). They live only in hand-written SQL, and the classic accident is that a later
// `prisma migrate dev` notices that "the schema does not have them" and generates a migration that DROPS them. This
// script is the net under that accident. It checks, without needing a database:
//
//   1. STATIC RULES   every migration.sql is scanned for destructive statements: DROP TABLE / COLUMN / INDEX /
//                     CONSTRAINT / TRIGGER / FUNCTION / TYPE / SCHEMA / EXTENSION, ALTER COLUMN ... TYPE, ALTER TYPE,
//                     RENAME, TRUNCATE, DELETE or UPDATE without WHERE, DISABLE TRIGGER, ADD COLUMN ... NOT NULL without
//                     DEFAULT (fails on a table that already has rows).
//   2. PROTECTED      dropping, renaming or disabling an object listed in PROTECTED (Attendance_one_open_per_user, the
//                     CHECK constraints, the append-only audit trigger, the case-insensitive OrgUnit indexes...) or
//                     dropping the table that holds it, is its own finding.
//   3. ALLOW MARKER   an intended destructive change is allowed by a comment that gives the reason, placed anywhere
//                     between the previous statement and the end of the statement it allows:
//                         -- migration-safety: allow replaced by the partial case-insensitive indexes (DB-1)
//                     A marker without a reason (at least 8 characters) is an error of its own.
//   4. CHECKSUMS      prisma/migration-checksums.json records the SHA-256 of every migration that has been "sealed"
//                     (reviewed and applied somewhere). A sealed migration whose content changed, or that disappeared,
//                     is an error: an applied migration is history, never edited (CRLF/LF differences are ignored).
//                     Migrations that cannot carry a marker because they are already sealed keep their reviewed exceptions
//                     in the manifest ("exceptions": [{ "rule": "drop-index", "reason": "..." }]).
//   5. GIT            when run inside a git work tree, no migration file that exists in the BASE may be modified, renamed
//                     or deleted (new migrations are fine). The base is, in this order: --base <ref>, $CHECK_MIGRATIONS_BASE,
//                     origin/$GITHUB_BASE_REF (GitHub pull requests), otherwise HEAD. For a ref other than HEAD the merge
//                     base is used, which needs the history: in GitHub Actions use `actions/checkout` with
//                     `fetch-depth: 0`. An unresolvable base is an error (it must never pass silently).
//
// Options
//   --base <ref>             git base (see above)
//   --no-git                 skip check 5
//   --strict                 a migration that is not in the manifest yet is an error (default: a warning)
//   --seal                   add the migrations that are missing from the manifest (never changes an existing entry);
//                            refuses a migration that still has findings, unless --accept name:rule=reason is given
//   --accept name:rule=why   with --seal: record a reviewed exception for that migration
//   --drift                  OPTIONAL, needs a database: compare it with prisma/schema.prisma (`prisma migrate diff`).
//                            The ONLY difference tolerated is dropping the two pg_trgm indexes, which Prisma cannot model
//                            (User_name_trgm, User_email_trgm); anything else is drift and fails.
//   --url <postgresql-url>   database for --drift (default: $DRIFT_DATABASE_URL, then $MIGRATE_DATABASE_URL, then
//                            $DATABASE_URL). This script never reads .env files.
//   --migrations-dir / --manifest   other locations (the tests use them)
//
// Exit code: 0 = nothing wrong, 1 = at least one error.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_MIGRATIONS_DIR = path.join(ROOT, "prisma", "migrations");
const DEFAULT_MANIFEST = path.join(ROOT, "prisma", "migration-checksums.json");

// Objects that exist only in hand-written SQL and must survive every future migration.
const PROTECTED = [
  { name: "Attendance_one_open_per_user", kind: "index", why: "one open attendance session per employee (concurrency guard)" },
  { name: "Attendance_checkout_after_checkin", kind: "constraint", why: "a check-out is never before its check-in" },
  { name: "Attendance_auto_closed_has_checkout", kind: "constraint", why: "an automatically closed session has a check-out" },
  { name: "AuditLog_append_only", kind: "trigger", why: "the audit trail is append-only" },
  { name: "OrgUnit_root_name_ci", kind: "index", why: "case-insensitive unique root unit names" },
  { name: "OrgUnit_sibling_name_ci", kind: "index", why: "case-insensitive unique sibling unit names" },
  { name: "User_name_trgm", kind: "index", why: "trigram index of the user search" },
  { name: "User_email_trgm", kind: "index", why: "trigram index of the user search" },
];
const PROTECTED_TABLES = ["Attendance", "AuditLog"];

const RULES = [
  { id: "drop-table", re: /\bDROP\s+TABLE\b/i, message: "DROP TABLE deletes data" },
  { id: "drop-column", re: /\bDROP\s+COLUMN\b/i, message: "DROP COLUMN deletes data" },
  { id: "drop-index", re: /\bDROP\s+INDEX\b/i, message: "DROP INDEX: is the replacement in place?" },
  { id: "drop-constraint", re: /\bDROP\s+CONSTRAINT\b/i, message: "DROP CONSTRAINT removes a database guarantee" },
  { id: "drop-trigger", re: /\bDROP\s+TRIGGER\b/i, message: "DROP TRIGGER removes a database guarantee" },
  { id: "drop-other", re: /\bDROP\s+(FUNCTION|TYPE|SCHEMA|EXTENSION|VIEW|POLICY|SEQUENCE|DOMAIN)\b/i, message: "DROP of a database object" },
  { id: "alter-type", re: /\bALTER\s+COLUMN\b[^;]*?\bTYPE\b|\bALTER\s+TYPE\b/i, message: "changing a type rewrites data and can lose it" },
  { id: "rename", re: /\bRENAME\s+(TO|COLUMN|CONSTRAINT)\b/i, message: "RENAME breaks the code that runs during the deploy" },
  { id: "truncate", re: /\bTRUNCATE\s+(?!ON\b|,)/i, message: "TRUNCATE deletes all rows" },
  { id: "delete-no-where", re: /\bDELETE\s+FROM\b(?![^;]*\bWHERE\b)/i, message: "DELETE without WHERE" },
  { id: "update-no-where", re: /\bUPDATE\s+(ONLY\s+)?"?\w+"?\s+SET\b(?![^;]*\bWHERE\b)/i, message: "UPDATE without WHERE" },
  { id: "disable-trigger", re: /\bDISABLE\s+(TRIGGER|ROW\s+LEVEL\s+SECURITY)\b/i, message: "disables a database guarantee" },
  {
    id: "not-null-no-default",
    test: (text) => [...text.matchAll(/\bADD\s+COLUMN\b([^,;]*)/gi)].some((m) => /\bNOT\s+NULL\b/i.test(m[1]) && !/\bDEFAULT\b/i.test(m[1])),
    message: "ADD COLUMN ... NOT NULL without DEFAULT fails on a table that already has rows",
  },
];

const MARKER = /--\s*migration-safety:\s*allow\b(.*)$/i;
const MIN_REASON = 8;

// ---- SQL tokenizer -------------------------------------------------------------------------------
// Splits a migration into top-level statements. Comments are removed, string literals are emptied, identifiers in
// double quotes are kept (the protected-object check needs the names). Dollar-quoted bodies ($fn$ ... $fn$) are scanned
// as code but their semicolons do not end the outer statement.
function splitStatements(sql) {
  const statements = [];
  let text = "";
  let line = 1;
  let startLine = null;
  let i = 0;
  const dollarStack = [];

  const flush = (endLine) => {
    if (text.trim()) statements.push({ text: text.replace(/\s+/g, " ").trim(), startLine, endLine });
    text = "";
    startLine = null;
  };
  const put = (chunk) => {
    if (startLine === null && chunk.trim()) startLine = line;
    text += chunk;
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "\n") {
      line += 1;
      text += " ";
      i += 1;
    } else if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) {
        if (sql[i] === "\n") line += 1;
        i += 1;
      }
      i += 2;
    } else if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else {
          if (sql[i] === "\n") line += 1;
          i += 1;
        }
      }
      i += 1;
      put("''");
    } else if (ch === '"') {
      let end = i + 1;
      while (end < sql.length && sql[end] !== '"') end += 1;
      put(sql.slice(i, end + 1));
      i = end + 1;
    } else if (ch === "$") {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tag) {
        if (dollarStack[dollarStack.length - 1] === tag[0]) dollarStack.pop();
        else dollarStack.push(tag[0]);
        put(" ");
        i += tag[0].length;
      } else {
        put(ch);
        i += 1;
      }
    } else if (ch === ";" && dollarStack.length === 0) {
      flush(line);
      i += 1;
    } else {
      put(ch);
      i += 1;
    }
  }
  flush(line);
  return statements;
}

function findMarkers(sql) {
  const markers = [];
  sql.split(/\r?\n/).forEach((lineText, index) => {
    const m = MARKER.exec(lineText);
    if (m) markers.push({ line: index + 1, reason: m[1].trim() });
  });
  return markers;
}

const quote = (name) => `"${name}"`;
const mentions = (text, name) => text.includes(quote(name)) || new RegExp(`\\b${name}\\b`).test(text);

function protectedFindings(text) {
  const found = [];
  for (const object of PROTECTED) {
    if (!mentions(text, object.name)) continue;
    if (/\b(DROP\s+(INDEX|CONSTRAINT|TRIGGER)|RENAME|ALTER\s+INDEX|DISABLE\s+TRIGGER|REINDEX)\b/i.test(text)) {
      found.push({ rule: "protected-object", message: `touches ${object.name} (${object.why})` });
    }
  }
  for (const table of PROTECTED_TABLES) {
    if (new RegExp(`\\bDROP\\s+TABLE\\b[^;]*${quote(table)}`, "i").test(text)) {
      found.push({ rule: "protected-object", message: `drops the table ${table}, which carries protected constraints and indexes` });
    }
  }
  return found;
}

// -> { findings: [{ rule, message, line, allowed, reason }], errors: [string] }
function scanSql(sql, { exceptions = [] } = {}) {
  const statements = splitStatements(sql);
  const markers = findMarkers(sql);
  const findings = [];
  const errors = [];

  for (const marker of markers) {
    if (marker.reason.length < MIN_REASON) {
      errors.push({ line: marker.line, message: `migration-safety marker needs a reason of at least ${MIN_REASON} characters` });
    }
  }

  let previousEnd = 0;
  for (const statement of statements) {
    const marker = markers.find((m) => m.line > previousEnd && m.line <= statement.endLine && m.reason.length >= MIN_REASON);
    const hits = [];
    for (const rule of RULES) {
      const matches = rule.test ? rule.test(statement.text) : rule.re.test(statement.text);
      if (matches) hits.push({ rule: rule.id, message: rule.message });
    }
    hits.push(...protectedFindings(statement.text));

    for (const hit of hits) {
      const exception = exceptions.find((e) => e.rule === hit.rule);
      findings.push({
        ...hit,
        line: statement.startLine,
        sql: statement.text.slice(0, 90),
        allowed: Boolean(marker || exception),
        reason: marker?.reason ?? exception?.reason ?? null,
      });
    }
    previousEnd = statement.endLine;
  }
  return { findings, errors };
}

// ---- checksums -----------------------------------------------------------------------------------
const checksum = (sql) => crypto.createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");

function listMigrations(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function readManifest(file) {
  if (!fs.existsSync(file)) return { version: 1, migrations: {} };
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  if (manifest.version !== 1 || typeof manifest.migrations !== "object") throw new Error(`${file}: unsupported manifest`);
  return manifest;
}

// ---- git -----------------------------------------------------------------------------------------
function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function resolveBase(options) {
  if (options.base) return options.base;
  if (process.env.CHECK_MIGRATIONS_BASE) return process.env.CHECK_MIGRATIONS_BASE;
  if (process.env.GITHUB_BASE_REF) return `origin/${process.env.GITHUB_BASE_REF}`;
  return "HEAD";
}

// Errors for migration files that exist in the base and were modified, renamed or deleted since.
function checkGit(migrationsDir, options) {
  const errors = [];
  const warnings = [];
  // WHERE the migrations folder is inside the work tree is asked of git, from inside the folder, never worked out by comparing
  // path strings: the same folder has several spellings (on Windows C:\Users\ABDULL~1\... is the 8.3 short name that TEMP
  // often holds, while git reports C:/Users/Abdullah Khaled/...; also drive letter case, junctions, and /var -> /private/var on
  // macOS), and path.relative() between two spellings produces "../../.." that git rejects as "outside repository".
  let top;
  let prefix; // the folder relative to the top of the work tree, with forward slashes and a trailing slash ("" at the top)
  try {
    [top, prefix = ""] = git(["rev-parse", "--show-toplevel", "--show-prefix"], migrationsDir).split("\n");
  } catch {
    warnings.push("git: not inside a git work tree, the history check was skipped");
    return { errors, warnings };
  }

  const base = resolveBase(options);
  let reference = base;
  try {
    git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`], top);
  } catch {
    errors.push(`git: base "${base}" cannot be resolved. In CI fetch the full history (actions/checkout fetch-depth: 0) or pass --base <ref>.`);
    return { errors, warnings };
  }
  if (base !== "HEAD") {
    try {
      reference = git(["merge-base", base, "HEAD"], top);
    } catch {
      errors.push(`git: no merge base between "${base}" and HEAD. In CI fetch the full history (actions/checkout fetch-depth: 0).`);
      return { errors, warnings };
    }
  }

  const relative = prefix.replace(/\/$/, "") || "."; // the pathspec
  let diff;
  try {
    diff = git(["diff", "--name-status", "--find-renames", reference, "--", relative], top);
  } catch (err) {
    errors.push(`git: could not compare with ${base}: ${String(err.stderr || err.message).trim()}`);
    return { errors, warnings };
  }
  for (const row of diff.split("\n").filter(Boolean)) {
    const [status, ...files] = row.split("\t");
    if (status === "A") continue;
    const inMigration = files.some((file) => file.slice(prefix.length).includes("/")); // a file INSIDE a migration folder (prefix ends with "/")
    if (inMigration) errors.push(`git: ${status.startsWith("R") ? "renamed" : status === "D" ? "deleted" : "modified"} migration file since ${base}: ${files.join(" -> ")}`);
  }
  return { errors, warnings };
}

// ---- the whole check -------------------------------------------------------------------------------
function checkMigrations(options = {}) {
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const manifestPath = options.manifest ?? DEFAULT_MANIFEST;
  const errors = [];
  const warnings = [];
  const notes = [];
  const manifest = readManifest(manifestPath);
  const names = listMigrations(migrationsDir);

  for (const name of Object.keys(manifest.migrations)) {
    if (!names.includes(name)) errors.push(`${name}: sealed migration is missing (applied migrations are never removed)`);
  }

  for (const name of names) {
    const file = path.join(migrationsDir, name, "migration.sql");
    if (!fs.existsSync(file)) {
      errors.push(`${name}: migration.sql is missing`);
      continue;
    }
    const sql = fs.readFileSync(file, "utf8");
    const entry = manifest.migrations[name];

    if (entry) {
      if (entry.sha256 !== checksum(sql)) errors.push(`${name}: the content changed after the migration was sealed (an applied migration is never edited: add a NEW migration)`);
    } else {
      (options.strict ? errors : warnings).push(`${name}: not in ${path.basename(manifestPath)} yet (run: npm run check:migrations -- --seal, after review)`);
    }

    const { findings, errors: markerErrors } = scanSql(sql, { exceptions: entry?.exceptions ?? [] });
    for (const e of markerErrors) errors.push(`${name}:${e.line}: ${e.message}`);
    for (const f of findings) {
      const where = `${name}:${f.line}`;
      if (f.allowed) notes.push(`${where}: ${f.rule} allowed (${f.reason})`);
      else errors.push(`${where}: ${f.rule}: ${f.message}. To allow it add a comment "-- migration-safety: allow <reason>" on or above the statement:  ${f.sql}`);
    }
  }

  if (options.git !== false) {
    const result = checkGit(migrationsDir, options);
    errors.push(...result.errors);
    warnings.push(...result.warnings);
  }
  return { errors, warnings, notes, migrations: names };
}

// Adds the missing migrations to the manifest. Existing entries are never changed.
function seal(options = {}) {
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const manifestPath = options.manifest ?? DEFAULT_MANIFEST;
  const manifest = readManifest(manifestPath);
  const accepted = options.accept ?? [];
  const errors = [];
  const added = [];

  for (const name of listMigrations(migrationsDir)) {
    if (manifest.migrations[name]) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, name, "migration.sql"), "utf8");
    const exceptions = accepted.filter((a) => a.name === name).map(({ rule, reason }) => ({ rule, reason }));
    const { findings, errors: markerErrors } = scanSql(sql, { exceptions });
    const open = findings.filter((f) => !f.allowed);
    if (markerErrors.length || open.length) {
      errors.push(`${name}: not sealed, it still has findings (${[...markerErrors.map((e) => e.message), ...open.map((f) => f.rule)].join("; ")})`);
      continue;
    }
    manifest.migrations[name] = { sha256: checksum(sql), ...(exceptions.length ? { exceptions } : {}) };
    added.push(name);
  }
  if (added.length) {
    const sorted = Object.fromEntries(Object.entries(manifest.migrations).sort(([a], [b]) => a.localeCompare(b)));
    fs.writeFileSync(manifestPath, `${JSON.stringify({ version: 1, migrations: sorted }, null, 2)}\n`);
  }
  return { added, errors };
}

// ---- optional: drift between a database and schema.prisma ---------------------------------------------
// What Prisma reports for the objects it cannot model. Exactly these two statements are expected.
const EXPECTED_DRIFT = [/^DROP INDEX (?:"[^"]+"\.)?"User_email_trgm"$/, /^DROP INDEX (?:"[^"]+"\.)?"User_name_trgm"$/];

function checkDrift({ url, schema = path.join(ROOT, "prisma", "schema.prisma"), prismaCli = path.join(ROOT, "node_modules", "prisma", "build", "index.js") } = {}) {
  if (!url) return { errors: ["drift: no database URL (use --url or DRIFT_DATABASE_URL / MIGRATE_DATABASE_URL / DATABASE_URL)"], statements: [] };
  const result = spawnSync(process.execPath, [prismaCli, "migrate", "diff", "--from-url", url, "--to-schema-datamodel", schema, "--script"], {
    encoding: "utf8",
    env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
  });
  if (result.status !== 0) return { errors: [`drift: prisma migrate diff failed: ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ")}`], statements: [] };

  const statements = splitStatements(result.stdout).map((s) => s.text);
  const unexpected = statements.filter((s) => !EXPECTED_DRIFT.some((re) => re.test(s)));
  return {
    errors: unexpected.map((s) => `drift: the database differs from schema.prisma: ${s}`),
    statements,
  };
}

// ---- command line --------------------------------------------------------------------------------
function parseArgs(argv) {
  const options = { accept: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (argv[i] === undefined) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    if (arg === "--base") options.base = value();
    else if (arg === "--no-git") options.git = false;
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--seal") options.seal = true;
    else if (arg === "--drift") options.drift = true;
    else if (arg === "--url") options.url = value();
    else if (arg === "--migrations-dir") options.migrationsDir = path.resolve(value());
    else if (arg === "--manifest") options.manifest = path.resolve(value());
    else if (arg === "--accept") {
      const m = /^([^:]+):([a-z-]+)=(.{8,})$/.exec(value());
      if (!m) throw new Error("--accept needs name:rule=reason (reason of at least 8 characters)");
      options.accept.push({ name: m[1], rule: m[2], reason: m[3] });
    } else throw new Error(`unknown option ${arg}`);
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 1;
  }

  if (options.seal) {
    const { added, errors } = seal(options);
    for (const name of added) console.log(`sealed ${name}`);
    for (const e of errors) console.error(`ERROR ${e}`);
    if (!added.length && !errors.length) console.log("nothing to seal");
    return errors.length ? 1 : 0;
  }

  const result = checkMigrations(options);
  const errors = [...result.errors];
  const warnings = [...result.warnings];
  let drift = null;
  if (options.drift) {
    drift = checkDrift({ url: options.url ?? process.env.DRIFT_DATABASE_URL ?? process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL });
    errors.push(...drift.errors);
  }

  for (const note of result.notes) console.log(`allowed  ${note}`);
  for (const warning of warnings) console.warn(`WARNING  ${warning}`);
  for (const error of errors) console.error(`ERROR    ${error}`);
  console.log(`${result.migrations.length} migrations checked${drift ? `, drift: ${drift.statements.length} tolerated statement(s)` : ""}: ${errors.length ? `${errors.length} error(s)` : "OK"}`);
  return errors.length ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { scanSql, splitStatements, checkMigrations, seal, checkDrift, checksum, PROTECTED, main };
