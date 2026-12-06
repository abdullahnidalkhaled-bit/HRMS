const fs = require("node:fs");
const path = require("node:path");
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");

// The handover files (README, Postman, CI, environment template) are code too: they rot silently.
// These tests keep them true to the project.
const ROOT = path.resolve(__dirname, "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const exists = (file) => fs.existsSync(path.join(ROOT, file));
const pkg = JSON.parse(read("package.json"));

describe("deliverables exist", () => {
  for (const file of [
    "README.md",
    ".env.example",
    ".gitignore",
    ".github/workflows/ci.yml",
    "docker-compose.test.yml",
    "postman/hr-system.postman_collection.json",
    "postman/hr-system.postman_environment.json",
    "prisma/schema.prisma",
    "package-lock.json",
  ]) {
    test(file, () => assert.ok(exists(file)));
  }

  test("package.json has real test commands and an engines range", () => {
    for (const script of ["start", "test", "test:unit", "test:integration", "check:syntax", "audit:prod", "db:test:up", "db:test:down"]) {
      assert.ok(pkg.scripts[script], `npm run ${script}`);
    }
    assert.ok(!/no test specified/.test(pkg.scripts.test), "the placeholder test script is gone");
    assert.match(pkg.engines.node, />=\s*22/);
    assert.ok(pkg.devDependencies.supertest, "supertest is declared");
    // npm runs the install script of @prisma/client BEFORE the prisma CLI exists, which leaves an ungenerated client
    assert.equal(pkg.scripts.postinstall, "prisma generate", "npm ci must leave a generated Prisma client");
    assert.ok(pkg.dependencies.prisma, "the prisma CLI is needed in production too (prisma migrate deploy)");
  });

  test(".gitignore keeps real env files out and the template in", () => {
    const lines = read(".gitignore").split(/\r?\n/);
    for (const rule of [".env", ".env.*", "!.env.example", "node_modules/", "coverage"]) assert.ok(lines.includes(rule), `.gitignore has "${rule}"`);
    assert.ok(lines.indexOf("!.env.example") > lines.indexOf(".env.*"), "the exception comes after the rule it overrides");
  });
});

describe("README is true", () => {
  const readme = read("README.md");

  test("every `npm run <script>` it mentions exists", () => {
    for (const m of readme.matchAll(/npm run ([a-z][a-z0-9:-]*)/g)) assert.ok(pkg.scripts[m[1]], `README mentions npm run ${m[1]}`);
  });

  test("every file or folder it points at exists", () => {
    const roots = /^(?:prisma|src|tests|postman|scripts|\.github|docker-compose\.test\.yml|\.env\.example)/;
    const missing = [];
    for (const m of readme.matchAll(/`([^`\s]+)`/g)) {
      const candidate = m[1].replace(/[.,;:]+$/, "");
      if (!roots.test(candidate) || /[*<>{}]/.test(candidate)) continue;
      if (!exists(candidate)) missing.push(candidate);
    }
    assert.deepEqual(missing, []);
  });

  test("it documents the handover steps", () => {
    for (const text of ["cp .env.example .env", "npx prisma migrate deploy", "node prisma/seed.js", "npm test", "TEST_DATABASE_URL", "MIGRATE_DATABASE_URL", "postman/hr-system.postman_collection.json", ".github/workflows/ci.yml"]) {
      assert.ok(readme.includes(text), `README mentions ${text}`);
    }
  });
});

describe("CI workflow", () => {
  const ci = read(".github/workflows/ci.yml");

  test("runs on pull requests and on pushes to the main branch", () => {
    assert.match(ci, /^on:\s*\n\s+pull_request:/m);
    assert.match(ci, /push:\s*\n\s+branches:\s*\[[^\]]*\bmain\b/);
  });

  test("starts PostgreSQL and uses the committed lockfile", () => {
    assert.match(ci, /services:\s*\n\s+postgres:/);
    assert.match(ci, /image: postgres:\d+/);
    assert.match(ci, /run: npm ci/);
  });

  test("runs install -> migrate -> migration safety check -> test -> syntax check -> audit, in that order", () => {
    const steps = ["run: npm ci", "prisma migrate deploy", "run: npm run check:migrations", "run: npm test", "run: npm run check:syntax", "run: npm audit --omit=dev"].map((s) => ci.indexOf(s));
    assert.ok(steps.every((i) => i >= 0), `a step is missing: ${steps}`);
    assert.deepEqual(steps, [...steps].sort((a, b) => a - b));
  });

  test("does not hide failures or contain credentials", () => {
    assert.ok(!/continue-on-error/.test(ci), "no step may ignore its failure");
    assert.ok(!/\|\|\s*true/.test(ci), "no '|| true'");
    assert.ok(!/--no-audit|--force/.test(ci));
    for (const m of ci.matchAll(/(?:postgresql|redis):\/\/[^:\s]+:([^@\s]+)@/g)) assert.equal(m[1], "hr_test", "only the throw-away CI database password");
  });

  test("tests the Node versions the project supports", () => {
    assert.match(ci, /node:\s*\[22,\s*24\]/);
  });
});

describe("Postman collection and environment", () => {
  const collection = JSON.parse(read("postman/hr-system.postman_collection.json"));
  const environment = JSON.parse(read("postman/hr-system.postman_environment.json"));

  function requests(items = collection.item, trail = []) {
    return items.flatMap((item) => (item.item ? requests(item.item, [...trail, item.name]) : [{ ...item, trail }]));
  }
  const all = requests();

  // Normalizes "{{baseUrl}}/api/users/{{userId}}" and "/api/users/:id" to the same shape.
  const shape = (route) => route.replace(/\{\{[^}]+\}\}/g, ":id").replace(/\/:[A-Za-z]+/g, "/:id").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id");

  // The routes that really exist, read from the route files and from app.js.
  function implementedRoutes() {
    const routes = new Set();
    const app = read("src/app.js");
    for (const m of app.matchAll(/^app\.get\(\s*['"](\/[^'"]*)['"]/gm)) routes.add(`GET ${m[1]}`); // /health, /health/live, /health/ready, /metrics
    for (const m of app.matchAll(/app\.use\(\s*['"](\/api\/[a-z-]+)['"],\s*require\(['"]\.\/modules\/([a-z-]+)\//g)) {
      const file = read(`src/modules/${m[2]}/${m[2]}.routes.js`);
      for (const r of file.matchAll(/router\.(get|post|put|patch|delete)\(\s*["']([^"']*)["']/g)) {
        routes.add(`${r[1].toUpperCase()} ${shape(m[1] + (r[2] === "/" ? "" : r[2]))}`);
      }
    }
    return routes;
  }

  test("is a valid Postman v2.1 collection", () => {
    assert.equal(collection.info.schema, "https://schema.getpostman.com/json/collection/v2.1.0/collection.json");
    assert.ok(collection.info.name && collection.item.length >= 5);
    assert.deepEqual(collection.item.map((f) => f.name.replace(/^\d+\.\s*/, "")), ["Bootstrap (run first)", "Authentication", "Users", "Organization Units", "Attendance", "Other"]);
  });

  test("has a request for EVERY route of the API", () => {
    const covered = new Set(all.map((r) => `${r.request.method} ${shape(r.request.url.path.map((s) => (s.startsWith("{{") ? ":id" : s)).join("/").replace(/^/, "/"))}`));
    const missing = [...implementedRoutes()].filter((route) => !covered.has(route));
    assert.deepEqual(missing, [], "routes with no Postman request");
  });

  test("has no request for a route that does not exist (except the explicit [404] example)", () => {
    const implemented = [...implementedRoutes()].map((route) => {
      const [method, pattern] = route.split(" ");
      return { method, regex: new RegExp(`^${pattern.replace(/:id/g, "[^/]+")}$`) };
    });
    for (const r of all) {
      if (r.name.startsWith("[404]")) continue;
      // a literal value in a parameter position ("/api/users/not-a-uuid") is a legitimate negative test
      const concrete = "/" + r.request.url.path.map((segment) => (segment.startsWith("{{") ? "x" : segment)).join("/");
      assert.ok(
        implemented.some((route) => route.method === r.request.method && route.regex.test(concrete)),
        `"${r.name}" calls ${r.request.method} ${concrete}, which is not an endpoint`,
      );
    }
  });

  test("every request checks its response", () => {
    for (const r of all) {
      const script = (r.event ?? []).find((e) => e.listen === "test");
      assert.ok(script && script.script.exec.join("\n").includes("pm.test("), `"${r.name}" has no test`);
      assert.ok(/status/.test(script.script.exec.join("\n")), `"${r.name}" does not check the status`);
    }
  });

  test("authentication is a variable, never a literal token", () => {
    for (const r of all) {
      for (const field of r.request.auth?.bearer ?? []) assert.match(field.value, /^\{\{[A-Za-z]+\}\}$/, `"${r.name}"`);
      for (const h of r.request.header ?? []) assert.ok(!/bearer\s+[A-Za-z0-9_-]{20,}/i.test(h.value), `"${r.name}" has a literal token`);
    }
    assert.ok(!/eyJ[A-Za-z0-9_-]{10,}\./.test(JSON.stringify(collection)), "no JWT inside the collection");
  });

  test("every {{variable}} it uses is defined (collection, environment, or set by a script)", () => {
    const defined = new Set([...collection.variable.map((v) => v.key), ...environment.values.map((v) => v.key)]);
    for (const m of JSON.stringify(collection).matchAll(/(?:set|setVar)\(\\?"([A-Za-z]+)\\?"/g)) defined.add(m[1]);
    const used = new Set([...JSON.stringify(collection.item).matchAll(/\{\{([A-Za-z]+)\}\}/g)].map((m) => m[1]));
    const undefinedNames = [...used].filter((name) => !defined.has(name));
    assert.deepEqual(undefinedNames, []);
  });

  test("the environment is importable, has the documented variables, and holds no credential", () => {
    assert.equal(environment._postman_variable_scope, "environment");
    assert.ok(environment.name);
    const byKey = Object.fromEntries(environment.values.map((v) => [v.key, v]));
    for (const key of ["baseUrl", "token", "adminToken", "managerToken", "employeeToken", "adminEmail", "adminPassword", "managerPassword", "employeePassword"]) {
      assert.ok(byKey[key], `variable ${key}`);
    }
    assert.equal(byKey.baseUrl.value, "http://localhost:3000");
    for (const key of ["token", "adminToken", "managerToken", "employeeToken"]) {
      assert.equal(byKey[key].value, "", `${key} starts empty`);
      assert.equal(byKey[key].type, "secret");
    }
    for (const key of ["adminPassword", "managerPassword", "employeePassword"]) {
      assert.match(byKey[key].value, /^(CHANGE_ME|ChangeMe)/, `${key} is a placeholder`);
      assert.equal(byKey[key].type, "secret");
    }
    const collectionKeys = collection.variable.map((v) => v.key).sort();
    assert.deepEqual(environment.values.map((v) => v.key).sort(), collectionKeys, "the environment and the collection variables agree");
  });

  test("the seeded admin of the environment is the one of .env.example", () => {
    const example = Object.fromEntries([...read(".env.example").matchAll(/^([A-Z_]+)="?([^"\n]*)"?$/gm)].map((m) => [m[1], m[2]]));
    const byKey = Object.fromEntries(environment.values.map((v) => [v.key, v.value]));
    assert.equal(byKey.adminEmail, example.SEED_ADMIN_EMAIL);
    assert.equal(byKey.adminPassword, example.SEED_ADMIN_PASSWORD);
  });
});

describe("no secrets in the repository files", () => {
  function* files(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "coverage"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) yield* files(full);
      else if (!/\.(png|jpg|ico|lock)$/.test(entry.name) && entry.name !== ".env" && entry.name !== "package-lock.json") yield full;
    }
  }

  test("no private keys, cloud keys, long hex secrets or real database passwords", () => {
    const findings = [];
    for (const file of files(ROOT)) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      if (/BEGIN [A-Z ]*PRIVATE KEY/.test(text)) findings.push(`${rel}: private key`);
      if (/AKIA[0-9A-Z]{16}/.test(text)) findings.push(`${rel}: AWS key`);
      if (/JWT_SECRET\s*[:=]\s*["']?[0-9a-fA-F]{40,}/.test(text)) findings.push(`${rel}: JWT secret`);
      for (const m of text.matchAll(/postgres(?:ql)?:\/\/([^:/\s"'`]+):([^@\s"'`]+)@([^:/\s"'`]+)/g)) {
        const [, , password, host] = m;
        const harmless = /^(localhost|127\.0\.0\.1|db|postgres)$/.test(host) || /CHANGE_ME|\*\*\*|^pass(word)?$|^hr_test$|^nobody$/.test(password);
        if (!harmless) findings.push(`${rel}: database URL with a password for ${host}`);
      }
    }
    assert.deepEqual(findings, []);
  });
});
