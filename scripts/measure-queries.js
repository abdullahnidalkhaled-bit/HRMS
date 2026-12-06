// Counts the SQL statements the REAL application sends to PostgreSQL for typical requests (PERF-1, PERF-2).
//
//   TEST_DATABASE_URL=postgresql://... node scripts/measure-queries.js [--json]
//
// It uses the integration-test harness (tests/support/db.js: own schema, real migrations, safety guards) and
// wraps the Prisma client so that every statement is recorded, BEGIN/COMMIT included. Run it on two checkouts
// to compare them: the numbers it prints are statements per request, not timings.
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
// @prisma/client loads ".env" from the working directory when it is first required: measure from an empty directory,
// so the numbers do not depend on the developer's own settings (log level, time zone...).
process.chdir(require("node:fs").mkdtempSync(path.join(require("node:os").tmpdir(), "hr-measure-")));
Object.assign(process.env, { LOG_LEVEL: "silent", COMPANY_TIMEZONE: "UTC" }); // defined first: the project's .env fills in only what is not defined
const prismaPackage = require(path.join(ROOT, "node_modules", "@prisma", "client"));
const statements = [];
class CountingClient extends prismaPackage.PrismaClient {
  constructor(options = {}) {
    super({ ...options, log: [{ emit: "event", level: "query" }] });
    this.$on("query", (event) => statements.push(event.query));
  }
}
require.cache[require.resolve(path.join(ROOT, "node_modules", "@prisma", "client"))].exports = { ...prismaPackage, PrismaClient: CountingClient };

const h = require("../tests/support/db");

const HOUR = 60 * 60 * 1000;
const results = [];

async function measure(label, action) {
  statements.length = 0;
  const res = await action();
  const sql = statements.map((s) => s.replace(/\s+/g, " ").replace(/"?[a-z0-9_]+"?\."/gi, '"').slice(0, 110));
  results.push({ label, status: res.status, statements: sql.length, unfilteredOrgUnitScans: sql.filter((s) => /"OrgUnit"/.test(s) && /^SELECT/.test(s) && (!/WHERE/.test(s) || /WHERE 1=1/.test(s))).length, sql });
  return res;
}

async function buildOrganization(prisma) {
  // 1 root, 15 departments, 14 teams each = 226 units
  const root = await prisma.orgUnit.create({ data: { name: "Company" } });
  const teams = [];
  for (let d = 0; d < 15; d++) {
    const dept = await prisma.orgUnit.create({ data: { name: `Dept ${d}`, parentId: root.id } });
    for (let t = 0; t < 14; t++) teams.push(await prisma.orgUnit.create({ data: { name: `Team ${d}-${t}`, parentId: dept.id } }));
  }
  return { root, teams };
}

async function main() {
  await h.start();
  try {
    await h.reset();
    const { prisma } = h.ctx;
    const { root, teams } = await buildOrganization(prisma);
    const admin = await h.createUser("ADMIN");
    const manager = await h.createUser("MANAGER", teams[0].id);
    const employee = await h.createUser("EMPLOYEE", teams[0].id);
    const staff = [];
    for (let i = 0; i < 30; i++) staff.push(await h.createUser("EMPLOYEE", teams[i % teams.length].id));
    for (const user of staff.slice(0, 10)) await h.seedSession(user, { checkedInHoursAgo: 30, workedHours: 8 });

    // warm up the connection pool, the app and the query engine so the first measured request is not special
    await h.req(admin, "get", "/api/auth/me");

    await measure("GET /api/auth/me (authentication only)", () => h.req(employee, "get", "/api/auth/me"));

    const fresh = await h.createUser("EMPLOYEE", teams[1].id);
    await measure("POST /api/attendance/check-in (nothing open)", () => h.req(fresh, "post", "/api/attendance/check-in"));
    await measure("POST /api/attendance/check-in (already checked in -> 409)", () => h.req(fresh, "post", "/api/attendance/check-in"));
    await measure("POST /api/attendance/check-out", () => h.req(fresh, "post", "/api/attendance/check-out"));
    await measure("POST /api/attendance/check-out (nothing open -> 409)", () => h.req(fresh, "post", "/api/attendance/check-out"));

    const forgetful = await h.createUser("EMPLOYEE", teams[2].id);
    await h.seedSession(forgetful, { checkedInHoursAgo: 30 });
    await measure("POST /api/attendance/check-in (forgotten session recovered)", () => h.req(forgetful, "post", "/api/attendance/check-in"));

    await measure("GET /api/users?limit=20 (ADMIN)", () => h.req(admin, "get", "/api/users?limit=20"));
    await measure("GET /api/users?search=employee (ADMIN)", () => h.req(admin, "get", "/api/users?search=employee&limit=20"));
    await measure("GET /api/users (MANAGER)", () => h.req(manager, "get", "/api/users"));
    await measure("GET /api/attendance/me (EMPLOYEE)", () => h.req(staff[0], "get", "/api/attendance/me"));
    await measure("GET /api/attendance (MANAGER)", () => h.req(manager, "get", "/api/attendance"));
    await measure("GET /api/attendance (ADMIN)", () => h.req(admin, "get", "/api/attendance?limit=50"));

    await measure("GET /api/org-units/tree (EMPLOYEE)", () => h.req(employee, "get", "/api/org-units/tree"));
    await measure("GET /api/org-units/tree (MANAGER)", () => h.req(manager, "get", "/api/org-units/tree"));
    await measure("GET /api/org-units/tree (ADMIN)", () => h.req(admin, "get", "/api/org-units/tree"));
    await measure("GET /api/org-units/tree (ADMIN, second call)", () => h.req(admin, "get", "/api/org-units/tree"));
    await measure("GET /api/org-units/:id (MANAGER)", () => h.req(manager, "get", `/api/org-units/${teams[0].id}`));
    void root;
  } finally {
    await h.stop();
  }

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }
  console.log("statements = SQL statements sent to PostgreSQL (BEGIN and COMMIT included); org = 226 units, 33 users\n");
  for (const r of results) {
    console.log(`${String(r.statements).padStart(3)}  ${r.label.padEnd(66)} HTTP ${r.status}${r.unfilteredOrgUnitScans ? `   (${r.unfilteredOrgUnitScans} whole-table OrgUnit scan)` : ""}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
