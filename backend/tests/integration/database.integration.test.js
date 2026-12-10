// The harness itself, against a real PostgreSQL: the migrations apply from scratch, the schema has the expected shape, and the
// real app boots on it and answers through HTTP. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

describe("integration harness: real database, real migrations, real app", () => {
  before(() => h.start());
  after(() => h.stop());

  test("the database is the test database, in its own schema", async () => {
    const [row] = await h.sql("SELECT current_database() AS db, current_schema() AS schema");
    assert.match(row.db, /_test$/);
    assert.equal(row.schema, h.ctx.schema);
    assert.match(h.ctx.schema, /^t\d+_[0-9a-f]{6}$/);
  });

  test("every migration of the project is recorded as applied, in order", async () => {
    const applied = await h.sql("SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY started_at");
    assert.deepEqual(applied.map((r) => r.migration_name), h.migrationNames());
  });

  test("the migrated schema has the tables of the model", async () => {
    const tables = await h.sql("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1");
    assert.deepEqual(
      tables.map((r) => r.table_name),
      ["Attendance", "AuditLog", "EmployeeUnitHistory", "ManagerAssignmentHistory", "OrgUnit", "Organization", "PasswordResetToken", "SystemConfiguration", "User", "_prisma_migrations"],
    );
  });

  test("the Prisma client reads and writes through the migrated schema", async () => {
    const { organization } = await h.createOrganization("Connectivity check");
    const found = await h.ctx.prisma.organization.findUnique({ where: { id: organization.id } });
    assert.equal(found.name, "Connectivity check");
    assert.equal(found.isActive, true);
  });

  test("the real app answers through HTTP with the standard error envelope and a request id", async () => {
    const response = await h.req(null, "GET", "/api/does-not-exist");
    assert.equal(response.status, 404);
    assert.equal(response.body.error.code, "NOT_FOUND");
    assert.equal(response.body.error.requestId, response.get("x-request-id"));
  });

  test("a protected route refuses an anonymous request, and accepts a user the database knows", async () => {
    await h.useDefaultOrganization();
    assert.equal((await h.req(null, "GET", "/api/auth/me")).status, 401);

    const admin = await h.createUser("ADMIN");
    const me = await h.req(admin, "GET", "/api/auth/me");
    assert.equal(me.status, 200);
    assert.equal(me.body.user.id, admin.id);
    assert.equal(me.body.user.role, "ADMIN");
    assert.ok(!("organizationId" in me.body.user), "the response shape of /auth/me did not change in Phase 1");
  });
});
