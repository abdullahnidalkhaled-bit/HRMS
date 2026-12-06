const { after, before, beforeEach, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// PERF-2: how many SQL statements the REAL application sends to PostgreSQL per request. Every statement counts,
// BEGIN and COMMIT included. The Prisma client is wrapped (before the app loads it) so each statement is recorded.
// These are upper bounds: a change that makes a request cheaper keeps passing, one that makes it dearer fails.
//
// Measured with scripts/measure-queries.js on the same data (statements per request):
//
//   request                                   before   after
//   GET  /api/auth/me                              1       1
//   POST /api/attendance/check-in (normal)         5       2   = authentication + ONE insert
//   POST /api/attendance/check-in (409)            4       3
//   POST /api/attendance/check-in (recovered)      6       4
//   POST /api/attendance/check-out                 6       2   = authentication + ONE UPDATE ... RETURNING
//   POST /api/attendance/check-out (409)           2       2
//   GET  /api/users?limit=20 (ADMIN)               5       3
//   GET  /api/users (MANAGER)                      6       4
//   GET  /api/attendance/me                        5       3
//   GET  /api/attendance (MANAGER)                 7       5
//   GET  /api/attendance (ADMIN)                   6       4
const ROOT = path.resolve(__dirname, "..", "..");
// @prisma/client loads ".env" from the working directory when it is first required: work from an empty directory so a
// developer's real .env can never influence the test.
process.chdir(require("node:fs").mkdtempSync(path.join(require("node:os").tmpdir(), "hr-qc-")));
const prismaPackage = require(path.join(ROOT, "node_modules", "@prisma", "client"));
const statements = [];
class CountingClient extends prismaPackage.PrismaClient {
  constructor(options = {}) {
    super({ ...options, log: [{ emit: "event", level: "query" }] });
    this.$on("query", (event) => statements.push(event.query.replace(/\s+/g, " ").trim()));
  }
}
require.cache[require.resolve(path.join(ROOT, "node_modules", "@prisma", "client"))].exports = { ...prismaPackage, PrismaClient: CountingClient };

const h = require("../support/db");

// The project's .env is loaded by @prisma/client whenever it is required; what these tests assume is therefore defined first.
const HERMETIC = { env: { LOG_LEVEL: "silent", COMPANY_TIMEZONE: "UTC" } };

const isTransactionControl = (sql) => /^(BEGIN|COMMIT|ROLLBACK)/i.test(sql);

async function measure(action) {
  statements.length = 0;
  const res = await action();
  return { res, sql: [...statements] };
}

describe("statements per request", () => {
  let admin;
  let manager;
  let employee;
  let unit;

  before(() => h.start(HERMETIC));
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    unit = await h.ctx.prisma.orgUnit.create({ data: { name: "Team" } });
    admin = await h.createUser("ADMIN");
    manager = await h.createUser("MANAGER", unit.id);
    employee = await h.createUser("EMPLOYEE", unit.id);
    await h.req(admin, "get", "/api/auth/me"); // warm up the pool and the query engine
  });

  test("authentication is ONE query per request, whatever the endpoint", async () => {
    const { res, sql } = await measure(() => h.req(employee, "get", "/api/auth/me"));
    assert.equal(res.status, 200);
    assert.equal(sql.length, 1);
    assert.match(sql[0], /^SELECT .* FROM "[^"]+"\."User" WHERE/);
    assert.match(sql[0], /"tokenVersion"/, "the same query reads the token version (revocation)");
  });

  test("check-in: after authentication ONE statement, a plain INSERT guarded by the unique index (no read-then-write, no transaction)", async () => {
    const { res, sql } = await measure(() => h.req(employee, "post", "/api/attendance/check-in"));
    assert.equal(res.status, 201);
    assert.equal(sql.length, 2, sql.join("\n"));
    assert.match(sql[1], /^INSERT INTO "Attendance"/);
    assert.ok(!sql.some(isTransactionControl), "no BEGIN/COMMIT: the single statement is atomic by itself");
  });

  test("check-in while already checked in: the refused INSERT plus ONE statement to look at the open session (409)", async () => {
    await h.req(employee, "post", "/api/attendance/check-in");
    const { res, sql } = await measure(() => h.req(employee, "post", "/api/attendance/check-in"));
    assert.equal(res.status, 409);
    assert.ok(sql.length <= 3, sql.join("\n"));
    assert.ok(!sql.some(isTransactionControl));
  });

  test("check-in over a forgotten session: refused INSERT, ONE statement that closes it, the INSERT again (no transaction needed)", async () => {
    await h.seedSession(employee, { checkedInHoursAgo: 30 });
    const { res, sql } = await measure(() => h.req(employee, "post", "/api/attendance/check-in"));
    assert.equal(res.status, 201);
    assert.ok(sql.length <= 4, sql.join("\n"));
    assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: employee.id, checkOutAt: null } }), 1, "exactly the new session is open");
    assert.equal(await h.ctx.prisma.attendance.count({ where: { userId: employee.id, autoClosed: true } }), 1, "the forgotten one was closed by the system");
  });

  test("check-out: after authentication ONE UPDATE ... RETURNING (no read first, no transaction)", async () => {
    await h.req(employee, "post", "/api/attendance/check-in");
    const { res, sql } = await measure(() => h.req(employee, "post", "/api/attendance/check-out"));
    assert.equal(res.status, 200);
    assert.equal(sql.length, 2, sql.join("\n"));
    assert.match(sql[1], /^UPDATE "Attendance"/);
    assert.match(sql[1], /RETURNING/);
    assert.ok(!sql.some(isTransactionControl));
  });

  test("check-out without an open session is the same single UPDATE (409), and changes nothing", async () => {
    const { res, sql } = await measure(() => h.req(employee, "post", "/api/attendance/check-out"));
    assert.equal(res.status, 409);
    assert.equal(sql.length, 2);
    assert.equal(await h.ctx.prisma.attendance.count(), 0);
  });

  test("lists: the page and its total are two statements (run in parallel), nothing else besides authentication", async () => {
    const mine = await measure(() => h.req(employee, "get", "/api/attendance/me"));
    assert.equal(mine.res.status, 200);
    assert.equal(mine.sql.length, 3, mine.sql.join("\n"));

    const everybody = await measure(() => h.req(admin, "get", "/api/attendance?limit=50"));
    assert.equal(everybody.res.status, 200);
    assert.ok(everybody.sql.length <= 4, everybody.sql.join("\n"));

    const users = await measure(() => h.req(admin, "get", "/api/users?limit=20"));
    assert.equal(users.res.status, 200);
    assert.ok(users.sql.length <= 3, users.sql.join("\n"));
  });

  test("a manager's visible units are computed ONCE per request (request-scoped memoization), not once per use", async () => {
    const { res, sql } = await measure(() => h.req(manager, "get", "/api/attendance"));
    assert.equal(res.status, 200);
    assert.equal(sql.filter((s) => /WITH RECURSIVE/.test(s)).length, 1, sql.join("\n"));
    assert.ok(sql.length <= 5, sql.join("\n"));

    const users = await measure(() => h.req(manager, "get", "/api/users"));
    assert.equal(users.res.status, 200);
    assert.equal(users.sql.filter((s) => /WITH RECURSIVE/.test(s)).length, 1, users.sql.join("\n"));
    assert.ok(users.sql.length <= 4, users.sql.join("\n"));
  });

  test("the memo is per request: the next request sees a change made in between (nothing is shared across requests or users)", async () => {
    const first = await h.req(manager, "get", "/api/attendance");
    assert.equal(first.body.data.length, 0);

    const child = await h.ctx.prisma.orgUnit.create({ data: { name: "Child", parentId: unit.id } });
    const newcomer = await h.createUser("EMPLOYEE", child.id);
    await h.seedSession(newcomer, { checkedInHoursAgo: 3, workedHours: 2 });

    const second = await h.req(manager, "get", "/api/attendance");
    assert.equal(second.body.data.length, 1, "the new unit is part of the manager's tree on the very next request");

    // and a different user at the same moment gets his own answer
    const [asManager, asEmployee] = await Promise.all([h.req(manager, "get", "/api/attendance"), h.req(employee, "get", "/api/attendance")]);
    assert.equal(asManager.status, 200);
    assert.equal(asEmployee.status, 403);
  });
});

describe("no caching of authentication: revocation applies on the very next request", () => {
  let user;

  before(() => h.start(HERMETIC));
  after(h.stop);
  beforeEach(async () => {
    await h.reset();
    user = await h.createUser("EMPLOYEE", null, { password: "Passw0rd-1" });
    await h.req(user, "get", "/api/auth/me");
  });

  test("every request runs its own user query (N requests, N queries - no cache, no shared in-flight lookup)", async () => {
    statements.length = 0;
    for (let i = 0; i < 5; i++) assert.equal((await h.req(user, "get", "/api/auth/me")).status, 200);
    assert.equal(statements.length, 5);

    statements.length = 0;
    const parallel = await Promise.all(Array.from({ length: 20 }, () => h.req(user, "get", "/api/auth/me")));
    assert.ok(parallel.every((res) => res.status === 200));
    assert.equal(statements.length, 20, "concurrent requests are not merged into one lookup");
  });

  test("deactivation made directly in the database is effective on the very next request", async () => {
    assert.equal((await h.req(user, "get", "/api/auth/me")).status, 200);
    await h.ctx.prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
    assert.equal((await h.req(user, "get", "/api/auth/me")).status, 401);
  });

  test("a token version change made directly in the database is effective on the very next request", async () => {
    assert.equal((await h.req(user, "get", "/api/auth/me")).status, 200);
    await h.ctx.prisma.user.update({ where: { id: user.id }, data: { tokenVersion: { increment: 1 } } });
    assert.equal((await h.req(user, "get", "/api/auth/me")).status, 401);
  });

  test("a role change made directly in the database is effective on the very next request", async () => {
    assert.equal((await h.req(user, "get", "/api/users")).status, 403);
    await h.ctx.prisma.user.update({ where: { id: user.id }, data: { role: "ADMIN" } });
    assert.equal((await h.req(user, "get", "/api/users")).status, 200, "the token is still valid, the role is read fresh");
    await h.ctx.prisma.user.update({ where: { id: user.id }, data: { role: "EMPLOYEE" } });
    assert.equal((await h.req(user, "get", "/api/users")).status, 403);
  });

  test("logout revokes the token for the very next request, even one already on its way", async () => {
    assert.equal((await h.req(user, "post", "/api/auth/logout")).status, 204);
    assert.equal((await h.req(user, "get", "/api/auth/me")).status, 401);
    const burst = await Promise.all(Array.from({ length: 10 }, () => h.req(user, "get", "/api/auth/me")));
    assert.ok(burst.every((res) => res.status === 401));
  });

  test("a password change through the API revokes the old token at once, with no stale window", async () => {
    const changed = await h.req(user, "patch", `/api/users/${user.id}`, { password: "Another-pass-1", currentPassword: "Passw0rd-1" });
    assert.equal(changed.status, 200);
    assert.equal((await h.req(user, "get", "/api/auth/me")).status, 401);
  });
});
