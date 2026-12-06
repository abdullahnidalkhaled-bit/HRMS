// Parses every JavaScript file of the project (node --check): the cheapest guard against a typo that
// would only show up at runtime. This is a syntax check, not a style linter (ESLint is not configured).
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const FOLDERS = ["src", "tests", "prisma", "scripts"];

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith(".js")) yield full;
  }
}

let checked = 0;
const failures = [];
for (const folder of FOLDERS) {
  const dir = path.join(ROOT, folder);
  if (!fs.existsSync(dir)) continue;
  for (const file of walk(dir)) {
    checked += 1;
    const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    if (result.status !== 0) failures.push(`${path.relative(ROOT, file)}\n${result.stderr}`);
  }
}

if (failures.length) {
  console.error(`${failures.length} file(s) do not parse:\n\n${failures.join("\n")}`);
  process.exit(1);
}
console.log(`syntax ok: ${checked} files`);
