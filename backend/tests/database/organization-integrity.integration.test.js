// Organization integrity enforced by PostgreSQL itself. Every attempt below is raw SQL (or a direct model write) that bypasses all
// application validation: the database must refuse it on its own. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

const ROOT_KEY = '"organizationId", lower(name)'; // the key of the per-Organization root-name index, as PostgreSQL reports it
const SIBLING_KEY = '"parentId", lower(name)';

let counter = 0;
const newId = () => `id-${++counter}`;

const insertUnit = ({ organizationId, name, parentId = null, id = newId() }) =>
  h.exec(`INSERT INTO "OrgUnit" ("id", "name", "parentId", "organizationId", "updatedAt") VALUES ($1, $2, $3, $4, now())`, id, name, parentId, organizationId).then(() => id);

const insertUser = ({ role, organizationId = null, orgUnitId = null, isActive = true, email = `u${++counter}@hr.test` }) =>
  h.exec(
    `INSERT INTO "User" ("id", "name", "email", "passwordHash", "role", "organizationId", "orgUnitId", "isActive", "updatedAt")
     VALUES (gen_random_uuid()::text, 'Test', $1, 'x', $2::"Role", $3, $4, $5, now())`,
    email,
    role,
    organizationId,
    orgUnitId,
    isActive,
  );

describe("Organization integrity is enforced by the database", () => {
  let a;
  let b;

  before(async () => {
    await h.start({ app: false });
    a = await h.createOrganization("Organization A", "A first unit");
    b = await h.createOrganization("Organization B", "B first unit");
  });
  after(() => h.stop());

  describe("every ordinary user and every unit has an Organization", () => {
    for (const role of ["ADMIN", "MANAGER", "EMPLOYEE"]) {
      test(`a ${role} without an Organization is refused`, async () => {
        const error = await h.failure(insertUser({ role, organizationId: null, orgUnitId: null, isActive: false }));
        assert.equal(error?.code, "23514");
        assert.equal(error.constraint, "User_role_organization_unit_check");
      });
    }

    test("a unit without an Organization is refused (NOT NULL)", async () => {
      const error = await h.failure(h.exec(`INSERT INTO "OrgUnit" ("id", "name", "updatedAt") VALUES ($1, 'Orphan', now())`, newId()));
      assert.equal(error?.code, "23502");
    });

    test("a unit of an Organization that does not exist is refused (foreign key)", async () => {
      const error = await h.failure(insertUnit({ organizationId: "no-such-organization", name: "Ghost" }));
      assert.equal(error?.code, "23503");
      assert.equal(error.constraint, "OrgUnit_organizationId_fkey");
    });
  });

  describe("a parent and its child belong to the SAME Organization", () => {
    test("a child under a parent of another Organization is refused", async () => {
      const error = await h.failure(insertUnit({ organizationId: b.organization.id, name: "Cross child", parentId: a.unit.id }));
      assert.equal(error?.code, "23503");
      assert.equal(error.constraint, "OrgUnit_parent_same_organization_fkey");
    });

    test("a child under a parent of the same Organization is accepted", async () => {
      assert.equal(await h.failure(insertUnit({ organizationId: a.organization.id, name: "Same-org child", parentId: a.unit.id })), null);
    });

    test("an existing child cannot be re-parented across Organizations", async () => {
      const parentOfB = b.unit.id;
      const [child] = await h.sql(`SELECT "id" FROM "OrgUnit" WHERE "name" = 'Same-org child'`);
      const error = await h.failure(h.exec(`UPDATE "OrgUnit" SET "parentId" = $1 WHERE "id" = $2`, parentOfB, child.id));
      assert.equal(error?.code, "23503");
      assert.equal(error.constraint, "OrgUnit_parent_same_organization_fkey");
    });

    test("the Organization of a unit that still has children or users cannot be changed", async () => {
      // declared as a maintenance operation (Phase 4), so that it is the foreign keys that decide here, as they always did
      const error = await h.failure(h.exec(`UPDATE "OrgUnit" SET "organizationId" = $1 FROM ${h.MAINTENANCE} WHERE "id" = $2`, b.organization.id, a.unit.id));
      assert.equal(error?.code, "23001", "restrict_violation: the composite foreign keys have ON UPDATE RESTRICT");
    });
  });

  describe("a user's unit belongs to the user's Organization", () => {
    test("a user in Organization A cannot be given a unit of Organization B", async () => {
      const error = await h.failure(insertUser({ role: "EMPLOYEE", organizationId: a.organization.id, orgUnitId: b.unit.id }));
      assert.equal(error?.code, "23503");
      assert.equal(error.constraint, "User_unit_same_organization_fkey");
    });

    test("the same is refused when an existing user is moved to a unit of another Organization", async () => {
      // Since Phase 4 an employee created WITH a unit also has a row in EmployeeUnitHistory, whose own same-Organization key would refuse the second change first (and
      // refuse it just as well). This test is about the key between the user and the unit, so its fixture is created without that row: the trigger is off for the insert only.
      await h.exec(`ALTER TABLE "User" DISABLE TRIGGER "User_record_employee_unit"`);
      try {
        await insertUser({ role: "EMPLOYEE", organizationId: a.organization.id, orgUnitId: a.unit.id, email: "mover@hr.test" });
      } finally {
        await h.exec(`ALTER TABLE "User" ENABLE TRIGGER "User_record_employee_unit"`);
      }
      const error = await h.failure(h.exec(`UPDATE "User" SET "orgUnitId" = $1 WHERE "email" = 'mover@hr.test'`, b.unit.id));
      assert.equal(error?.constraint, "User_unit_same_organization_fkey");
      const error2 = await h.failure(h.exec(`UPDATE "User" SET "organizationId" = $1 WHERE "email" = 'mover@hr.test'`, b.organization.id));
      assert.equal(error2?.constraint, "User_unit_same_organization_fkey", "changing only the user's Organization is refused as well");
    });

    test("through the model API (no raw SQL) the database refuses it too", async () => {
      const error = await h.failure(
        h.ctx.prisma.user.create({
          data: { name: "Api cross", email: "api-cross@hr.test", passwordHash: "x", role: "EMPLOYEE", organizationId: a.organization.id, orgUnitId: b.unit.id },
        }),
      );
      assert.equal(error?.prismaCode, "P2003");
    });

    test("a user in the same Organization as the unit is accepted", async () => {
      assert.equal(await h.failure(insertUser({ role: "MANAGER", organizationId: b.organization.id, orgUnitId: b.unit.id })), null);
    });
  });

  describe("unit names: case-insensitive, unique per Organization (roots) and per parent (siblings)", () => {
    test("root names may be reused across DIFFERENT Organizations", async () => {
      assert.equal(await h.failure(insertUnit({ organizationId: a.organization.id, name: "Headquarters" })), null);
      assert.equal(await h.failure(insertUnit({ organizationId: b.organization.id, name: "Headquarters" })), null);
    });

    test("a duplicate root name within one Organization is refused", async () => {
      const error = await h.failure(insertUnit({ organizationId: a.organization.id, name: "Headquarters" }));
      assert.equal(error?.code, "23505");
      assert.equal(error.key, ROOT_KEY);
    });

    test("...whatever its capitalization (case-insensitive)", async () => {
      for (const name of ["HEADQUARTERS", "headquarters", "HeadQuarters"]) {
        const error = await h.failure(insertUnit({ organizationId: a.organization.id, name }));
        assert.equal(error?.code, "23505", name);
        assert.equal(error.key, ROOT_KEY);
      }
    });

    test("a duplicate sibling name under one parent is refused, ignoring case", async () => {
      await insertUnit({ organizationId: a.organization.id, name: "Sales", parentId: a.unit.id });
      for (const name of ["Sales", "SALES", "sales"]) {
        const error = await h.failure(insertUnit({ organizationId: a.organization.id, name, parentId: a.unit.id }));
        assert.equal(error?.code, "23505", name);
        assert.equal(error.key, SIBLING_KEY);
      }
    });

    test("the same name under DIFFERENT parents is fine, and a root may share a name with a non-root", async () => {
      assert.equal(await h.failure(insertUnit({ organizationId: b.organization.id, name: "Sales", parentId: b.unit.id })), null);
      assert.equal(await h.failure(insertUnit({ organizationId: a.organization.id, name: "Sales" })), null, "a ROOT named Sales next to a child named Sales");
    });
  });

  describe("e-mail addresses are unique across ALL Organizations", () => {
    test("the same e-mail in two Organizations is refused", async () => {
      await insertUser({ role: "ADMIN", organizationId: a.organization.id, email: "shared@hr.test" });
      const error = await h.failure(insertUser({ role: "ADMIN", organizationId: b.organization.id, email: "shared@hr.test" }));
      assert.equal(error?.code, "23505");
      assert.equal(error.key, "email");
    });
  });

  describe("the role / organization / unit rule", () => {
    test("an ADMIN may not have a unit", async () => {
      const error = await h.failure(insertUser({ role: "ADMIN", organizationId: a.organization.id, orgUnitId: a.unit.id }));
      assert.equal(error?.constraint, "User_role_organization_unit_check");
    });

    test("a SUPER_ADMIN belongs to no Organization and no unit", async () => {
      assert.equal(await h.failure(insertUser({ role: "SUPER_ADMIN", organizationId: null, orgUnitId: null })), null);
      const withOrg = await h.failure(insertUser({ role: "SUPER_ADMIN", organizationId: a.organization.id, orgUnitId: null }));
      assert.equal(withOrg?.constraint, "User_role_organization_unit_check");
      const withUnit = await h.failure(insertUser({ role: "SUPER_ADMIN", organizationId: null, orgUnitId: a.unit.id }));
      assert.equal(withUnit?.constraint, "User_role_organization_unit_check");
    });

    test("an active MANAGER or EMPLOYEE needs a unit; an inactive legacy one may have none", async () => {
      for (const role of ["MANAGER", "EMPLOYEE"]) {
        const active = await h.failure(insertUser({ role, organizationId: a.organization.id, orgUnitId: null, isActive: true }));
        assert.equal(active?.constraint, "User_role_organization_unit_check", role);
        assert.equal(await h.failure(insertUser({ role, organizationId: a.organization.id, orgUnitId: null, isActive: false })), null, `${role} inactive`);
      }
    });

    test("an ADMIN with an Organization and no unit is the valid shape", async () => {
      assert.equal(await h.failure(insertUser({ role: "ADMIN", organizationId: b.organization.id })), null);
    });
  });

  describe("Organizations cannot be removed from under their data", () => {
    test("an Organization that has units or users cannot be deleted (ON DELETE RESTRICT)", async () => {
      const error = await h.failure(h.exec(`DELETE FROM "Organization" WHERE "id" = $1`, a.organization.id));
      assert.equal(error?.code, "23001", "restrict_violation (the code toAppError already maps to 409)");
    });

    // Since Phase 5 the snapshot guard of "Attendance" refuses a row whose Organization is not its employee's BEFORE the foreign keys are asked (that is tested in
    // tests/database/attendance-snapshot-integrity). These two tests are about the foreign keys, so the owner switches the guard off for the length of the statement.
    const withoutSnapshotGuard = async (work) => {
      await h.exec(`ALTER TABLE "Attendance" DISABLE TRIGGER "Attendance_snapshot_guard"`);
      try {
        return await work();
      } finally {
        await h.exec(`ALTER TABLE "Attendance" ENABLE TRIGGER "Attendance_snapshot_guard"`);
      }
    };

    test("an audit row, an attendance row or a snapshot cannot point at an Organization that does not exist", async () => {
      const audit = await h.failure(h.exec(`INSERT INTO "AuditLog" ("id", "organizationId", "action", "entity", "entityId") VALUES ($1, 'no-such-organization', 'X', 'User', 'y')`, newId()));
      assert.equal(audit?.constraint, "AuditLog_organizationId_fkey");
      const [user] = await h.sql(`SELECT "id" FROM "User" LIMIT 1`);
      const attendance = await withoutSnapshotGuard(() =>
        h.failure(h.exec(`INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt", "timeZoneSnapshot", "organizationId") VALUES ($1, $2, '2026-12-09', '2026-12-09 08:00', 'UTC', 'no-such-organization')`, newId(), user.id)),
      );
      assert.equal(attendance?.constraint, "Attendance_organizationId_fkey");
    });

    test("an attendance snapshot unit must belong to the snapshot Organization", async () => {
      const [user] = await h.sql(`SELECT "id" FROM "User" LIMIT 1`);
      const error = await withoutSnapshotGuard(() =>
        h.failure(
          h.exec(
            `INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt", "timeZoneSnapshot", "organizationId", "orgUnitId") VALUES ($1, $2, '2026-12-08', '2026-12-08 08:00', 'UTC', $3, $4)`,
            newId(),
            user.id,
            a.organization.id,
            b.unit.id,
          ),
        ),
      );
      assert.equal(error?.constraint, "Attendance_unit_same_organization_fkey");
      assert.equal(
        await withoutSnapshotGuard(() => h.failure(h.exec(`INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt", "timeZoneSnapshot", "organizationId", "orgUnitId") VALUES ($1, $2, '2026-12-07', '2026-12-07 08:00', 'UTC', $3, $4)`, newId(), user.id, a.organization.id, a.unit.id))),
        null,
        "the matching unit is accepted",
      );
    });
  });
});
