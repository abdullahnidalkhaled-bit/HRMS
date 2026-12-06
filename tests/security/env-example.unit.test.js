const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const dotenv = require("dotenv");

const ROOT = path.resolve(__dirname, "..", "..");
const ENV_JS = path.join(ROOT, "src", "config", "env.js");
const exampleText = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");

// Active variables of the example, and ALL variables it mentions (active or commented out as "#NAME=value").
const active = dotenv.parse(exampleText);
const documented = new Set([...exampleText.matchAll(/^#?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));

function* sourceFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (entry.name.endsWith(".js")) yield full;
  }
}

// Every environment variable the application, the Prisma schema and the seed script really read.
function variablesUsedByTheCode() {
  const names = new Set();
  const files = [...sourceFiles(path.join(ROOT, "src")), path.join(ROOT, "prisma", "seed.js")];
  for (const file of files) {
    const code = fs.readFileSync(file, "utf8");
    for (const m of code.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) names.add(m[1]);
    for (const m of code.matchAll(/process\.env\[\s*"([A-Z][A-Z0-9_]*)"\s*\]/g)) names.add(m[1]);
    for (const m of code.matchAll(/(?:parse[A-Za-z]*|requiredInProduction)\(\s*"([A-Z][A-Z0-9_]*)"/g)) names.add(m[1]);
    for (const m of code.matchAll(/const \{([^}]*)\} = process\.env/g)) {
      for (const part of m[1].split(",")) {
        const name = part.replace(/\/\/.*$/gm, "").trim();
        if (/^[A-Z][A-Z0-9_]*$/.test(name)) names.add(name);
      }
    }
  }
  const schema = fs.readFileSync(path.join(ROOT, "prisma", "schema.prisma"), "utf8");
  for (const m of schema.matchAll(/env\("([A-Z][A-Z0-9_]*)"\)/g)) names.add(m[1]);
  return names;
}

const used = variablesUsedByTheCode();

// Loads src/config/env.js in a fresh directory that holds `envFile` as ".env" (like a developer's checkout),
// with none of the application's variables inherited from the shell.
function loadConfig({ envFile, vars = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-envexample-"));
  try {
    if (envFile !== undefined) fs.writeFileSync(path.join(dir, ".env"), envFile);
    const env = { ...process.env };
    for (const name of new Set([...used, ...documented])) delete env[name];
    const code = `console.log("CONFIG " + JSON.stringify(require(${JSON.stringify(ENV_JS)})))`;
    const res = spawnSync(process.execPath, ["-e", code], { cwd: dir, env: { ...env, ...vars }, encoding: "utf8" });
    const line = res.stdout.split("\n").find((l) => l.startsWith("CONFIG "));
    return { ok: res.status === 0, stderr: res.stderr, config: line ? JSON.parse(line.slice(7)) : null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const without = (name) => exampleText.replace(new RegExp(`^${name}=.*$`, "m"), "");
const replacing = (name, value) => exampleText.replace(new RegExp(`^${name}=.*$`, "m"), `${name}=${value}`);

describe(".env.example matches the code", () => {
  test("the code reads at least the variables everybody knows about (the scan itself works)", () => {
    for (const name of ["DATABASE_URL", "JWT_SECRET", "HEADER_TIMEOUT", "LOGIN_IP_LIMIT", "ATTENDANCE_STALE_AFTER_HOURS", "SEED_ADMIN_EMAIL"]) {
      assert.ok(used.has(name), `${name} should be found in the source`);
    }
  });

  test("every variable the code reads is documented in .env.example", () => {
    const missing = [...used].filter((name) => !documented.has(name)).sort();
    assert.deepEqual(missing, [], `undocumented variables: ${missing.join(", ")}`);
  });

  test("the example documents no variable the code does not read (nothing invented)", () => {
    const invented = [...documented].filter((name) => !used.has(name)).sort();
    assert.deepEqual(invented, [], `variables nobody reads: ${invented.join(", ")}`);
  });

  test("the required variables are active (not commented out)", () => {
    for (const name of ["DATABASE_URL", "MIGRATE_DATABASE_URL", "JWT_SECRET"]) {
      assert.ok(active[name], `${name} must be set in the example`);
    }
  });
});

describe(".env.example works when copied to .env", () => {
  test("the application configuration loads from it as it is, with the documented defaults", () => {
    const { ok, stderr, config } = loadConfig({ envFile: exampleText });
    assert.ok(ok, stderr);
    assert.equal(config.port, 3000);
    assert.equal(config.isProduction, false);
    assert.equal(config.trustProxy, false);
    assert.equal(config.rateLimit.store, "memory");
    assert.equal(config.HEADER_TIMEOUT, 20000);
    assert.equal(config.REQUEST_TIMEOUT, 30000);
    assert.equal(config.tokenTtlSeconds, 3600);
    assert.deepEqual(config.attendance, { staleAfterMs: 16 * 3600_000, autoCloseAfterMs: 8 * 3600_000 });
    assert.equal(config.rateLimit.login.failureLimit, 5);
  });

  test("every optional variable accepts its documented value when it is uncommented", () => {
    const uncommented = exampleText.replace(/^#([A-Z][A-Z0-9_]*=)/gm, "$1");
    const { ok, stderr } = loadConfig({ envFile: uncommented });
    assert.ok(ok, stderr);
  });
});

describe("configuration is validated early, with a clear message", () => {
  const fails = (envFile, expected, vars) => {
    const { ok, stderr } = loadConfig({ envFile, vars });
    assert.equal(ok, false, "the process must not start");
    assert.ok(stderr.includes(expected), `expected "${expected}" in:\n${stderr}`);
  };

  test("no .env at all", () => fails(undefined, "JWT_SECRET is required"));
  test("a missing JWT secret", () => fails(without("JWT_SECRET"), "JWT_SECRET is required and must be at least 32 characters"));
  test("a short JWT secret", () => fails(replacing("JWT_SECRET", '"too-short"'), "must be at least 32 characters"));
  test("a missing database URL", () => fails(without("DATABASE_URL"), "DATABASE_URL is required"));
  test("a database URL that is not PostgreSQL", () => fails(replacing("DATABASE_URL", '"mysql://u:p@localhost/db"'), "must be a postgresql:// URL"));
  test("production without PUBLIC_HOST (with a real secret, so that is the first problem found)", () =>
    fails(replacing("NODE_ENV", "production"), "PUBLIC_HOST is required when NODE_ENV=production", { JWT_SECRET: "k".repeat(48) }));

  test("production with the placeholder secret of the example", () => {
    const production = replacing("NODE_ENV", "production") + "\nPUBLIC_HOST=hr.example.com\nRATE_LIMIT_STORE=memory\n";
    fails(production, "JWT_SECRET still has the placeholder value from .env.example");
  });

  test("a bad optional value stops the startup too", () => fails(`${exampleText}\nHEADER_TIMEOUT=soon\n`, "HEADER_TIMEOUT must be a positive integer"));
});

describe("the example cannot connect to anything real", () => {
  test("both database URLs point at this machine and carry an obvious placeholder password", () => {
    for (const name of ["DATABASE_URL", "MIGRATE_DATABASE_URL"]) {
      const url = new URL(active[name]);
      assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), `${name} host is ${url.hostname}`);
      assert.match(decodeURIComponent(url.password), /^CHANGE_ME/, `${name} password must be a placeholder`);
    }
  });

  test("the secrets are placeholders, not random-looking real values", () => {
    assert.match(active.JWT_SECRET, /^change-me/i);
    assert.match(active.SEED_ADMIN_PASSWORD, /^CHANGE_ME/);
    for (const [name, value] of Object.entries(active)) {
      assert.ok(!/^[0-9a-f]{32,}$/i.test(value), `${name} looks like a real hex secret`);
      assert.ok(!/^[A-Za-z0-9+/_-]{40,}={0,2}$/.test(value) || /change-?me/i.test(value), `${name} looks like a real secret`);
    }
  });

  test("the only other hosts mentioned are the reserved example domains", () => {
    const hosts = [...exampleText.matchAll(/(?:https?|rediss?|postgres(?:ql)?):\/\/(?:[^@/\s]+@)?([^:/\s"]+)/g)].map((m) => m[1]);
    for (const host of hosts) assert.ok(/^(localhost|127\.0\.0\.1|(?:[a-z0-9-]+\.)?example\.com)$/.test(host), `unexpected host ${host}`);
  });
});
