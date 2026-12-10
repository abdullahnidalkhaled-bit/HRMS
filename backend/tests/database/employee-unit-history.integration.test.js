// THE EMPLOYEE UNIT HISTORY, as PostgreSQL enforces it (migrations employee_unit_history and employee_unit_recording). An EMPLOYEE's unit is recorded by a trigger of the
// "User" table, in the same statement that changes it, for EVERY writer; a guard refuses any row that is not exactly what that trigger would write; the table is
// append-only; and employee, source unit and destination unit are in the row's Organization. There is NO baseline: an employee that existed before the history has no
// row, and the first row of one is its first real transfer. The writers here are the MIGRATION role (fixtures), the INTEGRITY role (non-superuser, SELECT/INSERT on
// the history, UPDATE/DELETE on the hierarchy tables) and the RESTRICTED application role; no statement under test is made by a superuser except where the test says so
// (the owner, to prove the trigger refuses even them). The API on top of it: tests/employees. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { holdAndRace, summary } = require("../support/concurrency");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;

describe("employee unit history (database)", () => {
  let integrity;
  let integrityA;
  let integrityB;
  let rt;

  before(async () => {
    await h.start({ app: false });
    [integrity, integrityA, integrityB] = [await h.integrityClient("emp-history"), await h.integrityClient("emp-historyA"), await h.integrityClient("emp-historyB")];
    rt = h.runtimeClient("emp-history-rt");
  });
  after(() => h.stop());
  beforeEach(() => h.exec(`TRUNCATE "AuditLog", "Attendance", "User", "OrgUnit", "Organization" CASCADE`));

  // An Organization with three units, and its first ADMIN (so that nothing else interferes).
  async function world() {
    const { organization, unit } = await h.createOrganization(`Org ${id("o")}`, "HQ");
    const a = await h.createOrgUnit({ organizationId: organization.id, name: "Alpha", parentId: unit.id });
    const b = await h.createOrgUnit({ organizationId: organization.id, name: "Beta", parentId: unit.id });
    const admin = await h.createUser("ADMIN", null, { organizationId: organization.id });
    return { organization, hq: unit, a, b, admin };
  }
  const rows = (userId) => h.sql(`SELECT * FROM "EmployeeUnitHistory" WHERE "userId" = $1 ORDER BY "effectiveAt"`, userId);
  const managerRows = (userId) => h.sql(`SELECT * FROM "ManagerAssignmentHistory" WHERE "managerId" = $1 ORDER BY "effectiveAt"`, userId);
  const shape = (list) => list.map((r) => [r.fromUnitId, r.toUnitId]);
  const managerShape = (list) => list.map((r) => [r.previousUnitId, r.newUnitId]);
  const setUnit = (client, userId, unitId) => client.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, userId, unitId);
  const employee = (w, unit = w.a) => h.createUser("EMPLOYEE", unit.id, { organizationId: w.organization.id });
  // The recording trigger is switched off for what stands for an employee that EXISTED BEFORE the history (the owner does that, and always switches it back on).
  async function withoutRecording(work) {
    await h.exec(`ALTER TABLE "User" DISABLE TRIGGER "User_record_employee_unit"`);
    try {
      return await work();
    } finally {
      await h.exec(`ALTER TABLE "User" ENABLE TRIGGER "User_record_employee_unit"`);
    }
  }

  describe("what is recorded, and what is not", () => {
    test("an EMPLOYEE created with a unit has ONE row: the initial placement (no source unit, no actor, no reason)", async () => {
      const w = await world();
      const e = await employee(w);
      const [row, ...others] = await rows(e.id);
      assert.equal(others.length, 0);
      assert.deepEqual([row.fromUnitId, row.toUnitId, row.organizationId, row.actorId, row.reason], [null, w.a.id, w.organization.id, null, null]);
      assert.ok(row.effectiveAt instanceof Date);
    });

    test("an ADMIN and a SUPER_ADMIN have no row; a MANAGER has one in the MANAGER history, never here - and the other way round for an employee", async () => {
      const w = await world();
      await h.createUser("SUPER_ADMIN");
      const m = await h.createUser("MANAGER", w.a.id, { organizationId: w.organization.id });
      const e = await employee(w);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "EmployeeUnitHistory" WHERE "userId" <> $1`, e.id))[0].n, 0, "nobody but the employee has an employee row");
      assert.equal((await rows(m.id)).length, 0);
      assert.equal((await managerRows(m.id)).length, 1);
      assert.equal((await managerRows(e.id)).length, 0, "and an employee has no manager row");
    });

    test("a real transfer adds exactly ONE row (from = the old unit), later than the first, and the old row is untouched", async () => {
      const w = await world();
      const e = await employee(w);
      const [first] = await rows(e.id);
      assert.equal(await h.failure(setUnit(integrity, e.id, w.b.id)), null);
      const [again, second, ...rest] = await rows(e.id);
      assert.equal(rest.length, 0);
      assert.deepEqual(again, first, "the first row is exactly as it was");
      assert.deepEqual([second.fromUnitId, second.toUnitId], [w.a.id, w.b.id]);
      assert.ok(second.effectiveAt > first.effectiveAt, "later");
    });

    test("nothing is recorded when the unit did not change: the same unit, a rename, a deactivation, a re-activation, a promotion to MANAGER and a demotion back into the same unit", async () => {
      const w = await world();
      const e = await employee(w);
      for (const statement of [
        `UPDATE "User" SET "orgUnitId" = "orgUnitId" WHERE "id" = $1`,
        `UPDATE "User" SET "name" = 'Renamed' WHERE "id" = $1`,
        `UPDATE "User" SET "role" = "role" WHERE "id" = $1`,
        `UPDATE "User" SET "isActive" = false WHERE "id" = $1`,
        `UPDATE "User" SET "isActive" = true WHERE "id" = $1`,
        `UPDATE "User" SET "role" = 'MANAGER' WHERE "id" = $1`, // an employee row is not written for a manager
        `UPDATE "User" SET "role" = 'EMPLOYEE' WHERE "id" = $1`, // back into the unit of the last row
      ]) {
        assert.equal(await h.failure(h.exec(statement, e.id)), null, statement);
        assert.equal((await rows(e.id)).length, 1, `still one row after: ${statement}`);
      }
    });

    test("an employee that EXISTED BEFORE the history has no row - nothing is invented - and the first REAL transfer records the unit they were really in, then the chain continues", async () => {
      const w = await world();
      const legacy = await withoutRecording(() => employee(w, w.a));
      assert.equal((await rows(legacy.id)).length, 0, "no baseline, no guessed date, no guessed unit");
      assert.equal(await h.failure(setUnit(integrity, legacy.id, w.b.id)), null);
      assert.deepEqual(shape(await rows(legacy.id)), [[w.a.id, w.b.id]], "from = the unit of the row BEFORE the statement: provable");
      assert.equal(await h.failure(setUnit(integrity, legacy.id, w.hq.id)), null);
      assert.deepEqual(shape(await rows(legacy.id)), [[w.a.id, w.b.id], [w.b.id, w.hq.id]]);
    });

    test("a MANAGER that is demoted starts a new SPELL as an employee (from = NULL): it is not a transfer the account made as an employee; into the unit of the last row it is nothing", async () => {
      const w = await world();
      const e = await employee(w, w.a);
      await h.exec(`UPDATE "User" SET "role" = 'MANAGER' WHERE "id" = $1`, e.id);
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.b.id); // a manager assignment: the manager history's business
      assert.equal((await rows(e.id)).length, 1, "while a manager, nothing is added here");
      assert.deepEqual(managerShape(await managerRows(e.id)), [[null, w.a.id], [w.a.id, w.b.id]]);
      await h.exec(`UPDATE "User" SET "role" = 'EMPLOYEE' WHERE "id" = $1`, e.id);
      assert.deepEqual(shape(await rows(e.id)), [[null, w.a.id], [null, w.b.id]], "an employee again, in Beta: a new spell");
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.a.id);
      assert.deepEqual(shape(await rows(e.id)), [[null, w.a.id], [null, w.b.id], [w.b.id, w.a.id]], "and the next transfer continues from that spell");
      // a manager moved back into the unit of the last employee row, then demoted: nothing to record
      await h.exec(`UPDATE "User" SET "role" = 'MANAGER' WHERE "id" = $1`, e.id);
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.b.id);
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.a.id);
      await h.exec(`UPDATE "User" SET "role" = 'EMPLOYEE' WHERE "id" = $1`, e.id);
      assert.equal((await rows(e.id)).length, 3, "the unit of the last row: no new row");
    });

    test("two transfers in ONE transaction are two rows in order, with effectiveAt strictly increasing", async () => {
      const w = await world();
      const e = await employee(w);
      await integrity.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.b.id);
        await tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.a.id);
      });
      const list = await rows(e.id);
      assert.deepEqual(shape(list), [[null, w.a.id], [w.a.id, w.b.id], [w.b.id, w.a.id]]);
      assert.ok(list[1].effectiveAt > list[0].effectiveAt && list[2].effectiveAt > list[1].effectiveAt);
    });

    test("a clock that is BEHIND the employee's last row (it stepped back, a restore, a skewed server) cannot make a row that is not strictly later: it is dated one microsecond after the last", async () => {
      const w = await world();
      const e = await employee(w);
      // The OWNER pushes the employee's only row an hour into the future (the one way to simulate a clock that is behind): the trigger must still move forward.
      await h.exec(`ALTER TABLE "EmployeeUnitHistory" DISABLE TRIGGER "EmployeeUnitHistory_append_only"`);
      try {
        await h.exec(`UPDATE "EmployeeUnitHistory" SET "effectiveAt" = "effectiveAt" + interval '1 hour' WHERE "userId" = $1`, e.id);
      } finally {
        await h.exec(`ALTER TABLE "EmployeeUnitHistory" ENABLE TRIGGER "EmployeeUnitHistory_append_only"`);
      }
      assert.equal(await h.failure(setUnit(integrity, e.id, w.b.id)), null, "the transfer is not refused");
      assert.equal(await h.failure(setUnit(integrity, e.id, w.a.id)), null);
      const list = await rows(e.id);
      assert.deepEqual(shape(list), [[null, w.a.id], [w.a.id, w.b.id], [w.b.id, w.a.id]]);
      const steps = await h.sql(
        `SELECT (extract(epoch FROM "effectiveAt" - lag("effectiveAt") OVER (ORDER BY "effectiveAt")) * 1000000)::bigint AS micros
           FROM "EmployeeUnitHistory" WHERE "userId" = $1 ORDER BY "effectiveAt"`,
        e.id,
      );
      assert.deepEqual(steps.map((s) => (s.micros === null ? null : Number(s.micros))), [null, 1, 1], "exactly one microsecond after the row before, twice");
      assert.ok(list[2].effectiveAt.getTime() > Date.now() + 30 * 60 * 1000, "and the rows are in the future of the clock: the clock really was behind");
    });

    test("who and why come from the transaction's settings (its OWN reason setting); without them the row has neither; the settings die with the transaction", async () => {
      const w = await world();
      const e = await employee(w);
      await integrity.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('hr.actor_id', ${w.admin.id}, true), set_config('hr.transfer_reason', 'Moved to the new branch', true), set_config('hr.assignment_reason', 'the manager history''s reason', true)`;
        await tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.b.id);
      });
      await setUnit(integrity, e.id, w.a.id); // a later transaction of the same role: the settings are gone
      const list = await rows(e.id);
      assert.deepEqual([list[1].actorId, list[1].reason], [w.admin.id, "Moved to the new branch"], "the manager history's reason is never read here");
      assert.deepEqual([list[2].actorId, list[2].reason], [null, null]);
    });

    test("an actor that is not an account, or a reason that is too long, refuses the WHOLE change: the employee keeps their unit", async () => {
      const w = await world();
      const e = await employee(w);
      for (const [actor, reason] of [["not-a-user", "x"], [w.admin.id, "x".repeat(501)]]) {
        const error = await h.failure(
          integrity.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT set_config('hr.actor_id', ${actor}, true), set_config('hr.transfer_reason', ${reason}, true)`;
            await tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.b.id);
          }),
        );
        assert.ok(["23503", "23514"].includes(error?.code), JSON.stringify(error));
        assert.equal((await h.sql(`SELECT "orgUnitId" FROM "User" WHERE "id" = $1`, e.id))[0].orgUnitId, w.a.id);
      }
      assert.equal((await rows(e.id)).length, 1);
    });

    test("it is recorded for the RESTRICTED application role too (the trigger runs as the invoker: SELECT and INSERT are all it needs)", async () => {
      const w = await world();
      const e = await employee(w);
      assert.equal(await h.failure(setUnit(rt, e.id, w.b.id)), null);
      assert.deepEqual(shape(await rows(e.id)), [[null, w.a.id], [w.a.id, w.b.id]]);
    });

    test("the history stays when the employee is deactivated, and is never changed by it", async () => {
      const w = await world();
      const e = await employee(w);
      await setUnit(integrity, e.id, w.b.id);
      const before = await rows(e.id);
      await h.exec(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, e.id);
      assert.deepEqual(await rows(e.id), before);
    });
  });

  describe("every row is consistent, whoever inserts it (the guard)", () => {
    const insert = (client, values) =>
      client.$executeRawUnsafe(
        `INSERT INTO "EmployeeUnitHistory" ("id","userId","organizationId","fromUnitId","toUnitId","effectiveAt") VALUES ($1,$2,$3,$4,$5,$6::timestamp)`,
        id("h"),
        values.userId,
        values.organizationId,
        values.fromUnitId ?? null,
        values.toUnitId,
        values.effectiveAt ?? "2030-01-01 00:00:00",
      );

    test("exactly what the trigger would write is accepted from any writer - and nothing else", async () => {
      const w = await world();
      await withoutRecording(async () => {
        const e = await employee(w); // created with no row: the recording trigger is off
        assert.equal((await rows(e.id)).length, 0);
        const base = { userId: e.id, organizationId: w.organization.id, toUnitId: w.a.id };
        assert.equal((await h.failure(insert(integrity, { ...base, toUnitId: w.b.id })))?.code, "23514", "a unit that is not the employee's current one");
        assert.equal(await h.failure(insert(integrity, base)), null, "the initial placement, as it should be");
        assert.deepEqual(shape(await rows(e.id)), [[null, w.a.id]]);
      });
    });

    test("a row for somebody who is not an EMPLOYEE is refused (23514): not a manager, not an administrator", async () => {
      const w = await world();
      const manager = await h.createUser("MANAGER", w.a.id, { organizationId: w.organization.id });
      for (const user of [manager, w.admin]) {
        const error = await h.failure(insert(integrity, { userId: user.id, organizationId: w.organization.id, toUnitId: w.a.id }));
        assert.equal(error?.code, "23514");
        assert.match(error.message, /must describe the current unit of an EMPLOYEE/);
      }
    });

    test("a no-op row (from = to) is refused by the CHECK; a broken chain and a row that is not later are refused by the guard; a new spell (from NULL) is accepted", async () => {
      const w = await world();
      await withoutRecording(async () => {
        const e = await employee(w);
        const base = { userId: e.id, organizationId: w.organization.id };
        assert.equal(await h.failure(insert(integrity, { ...base, toUnitId: w.a.id, effectiveAt: "2030-01-01 00:00:00" })), null);
        assert.equal((await h.failure(insert(integrity, { ...base, fromUnitId: w.a.id, toUnitId: w.a.id, effectiveAt: "2030-01-02 00:00:00" })))?.constraint, "EmployeeUnitHistory_unit_changed_check");
        await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.b.id); // the employee moved; nobody recorded it
        const broken = await h.failure(insert(integrity, { ...base, fromUnitId: w.hq.id, toUnitId: w.b.id, effectiveAt: "2030-01-03 00:00:00" }));
        assert.match(broken?.message ?? "", /source unit of an employee transfer must be the unit of the employee's last recorded placement/);
        const early = await h.failure(insert(integrity, { ...base, fromUnitId: w.a.id, toUnitId: w.b.id, effectiveAt: "2029-12-31 00:00:00" }));
        assert.match(early?.message ?? "", /must take effect after/);
        assert.equal(await h.failure(insert(integrity, { ...base, fromUnitId: w.a.id, toUnitId: w.b.id, effectiveAt: "2030-01-03 00:00:00" })), null, "the honest row is accepted");
        assert.deepEqual(shape(await rows(e.id)), [[null, w.a.id], [w.a.id, w.b.id]]);
        await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.hq.id);
        assert.equal(await h.failure(insert(integrity, { ...base, toUnitId: w.hq.id, effectiveAt: "2030-01-04 00:00:00" })), null, "NULL starts a new spell: it is not a fork");
      });
    });

    test("an employee of Organization A cannot be recorded in a unit of Organization B, nor under B's name: refused by the guard, and - with the guard off - by the composite foreign keys (23503)", async () => {
      const w = await world();
      const other = await world();
      const e = await employee(w);
      const CASES = [
        ["a unit of another Organization as the destination", { userId: e.id, organizationId: w.organization.id, toUnitId: other.a.id }],
        ["another Organization's name for the same employee and unit", { userId: e.id, organizationId: other.organization.id, toUnitId: w.a.id }],
        ["a source unit of another Organization", { userId: e.id, organizationId: w.organization.id, fromUnitId: other.a.id, toUnitId: w.a.id }],
      ];
      for (const [label, values] of CASES) {
        const error = await h.failure(insert(integrity, values));
        assert.ok(["23514", "23503"].includes(error?.code), `${label}: ${JSON.stringify(error)}`);
      }
      // The foreign keys are a layer of their own: the guard (a trigger) is switched off by the owner, and they still refuse every one of them.
      await h.exec(`ALTER TABLE "EmployeeUnitHistory" DISABLE TRIGGER "EmployeeUnitHistory_guard"`);
      try {
        for (const [label, values] of CASES) {
          const error = await h.failure(insert(integrity, values));
          assert.equal(error?.code, "23503", `${label}: ${JSON.stringify(error)}`);
          assert.match(error.constraint ?? error.message, /same_organization_fkey/, label);
        }
      } finally {
        await h.exec(`ALTER TABLE "EmployeeUnitHistory" ENABLE TRIGGER "EmployeeUnitHistory_guard"`);
      }
      assert.equal((await rows(e.id)).length, 1, "only the trigger's own row");
    });

    test("the history is about accounts and units that exist, and they cannot be deleted from under it (ON DELETE RESTRICT)", async () => {
      const w = await world();
      const e = await employee(w);
      for (const statement of [`DELETE FROM "User" WHERE "id" = $1`, `DELETE FROM "OrgUnit" WHERE "id" = $2`]) {
        const error = await h.failure(h.exec(statement, e.id, w.a.id));
        assert.ok(error, statement);
      }
      assert.equal((await rows(e.id)).length, 1);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "User" WHERE "id" = $1`, e.id))[0].n, 1);
    });

    test("the Organization of an employee that has history cannot change either (the composite key restricts it)", async () => {
      const w = await world();
      const other = await world();
      const e = await employee(w);
      const error = await h.failure(h.exec(`UPDATE "User" SET "organizationId" = $2 WHERE "id" = $1`, e.id, other.organization.id));
      assert.ok(error, "refused");
      assert.equal((await h.sql(`SELECT "organizationId" FROM "User" WHERE "id" = $1`, e.id))[0].organizationId, w.organization.id);
    });
  });

  describe("the history is append-only", () => {
    test("UPDATE and DELETE are refused for the application role and the integrity role by privilege, and for the OWNER by the trigger; TRUNCATE by privilege", async () => {
      const w = await world();
      const e = await employee(w);
      const [row] = await rows(e.id);
      for (const [label, client, expectedMessage] of [
        ["application role", rt, /permission denied/i],
        ["integrity role", integrity, /permission denied/i],
        ["owner", h.ctx.prisma, /EmployeeUnitHistory is append-only/],
      ]) {
        for (const statement of [`UPDATE "EmployeeUnitHistory" SET "reason" = 'tampered' WHERE "id" = $1`, `DELETE FROM "EmployeeUnitHistory" WHERE "id" = $1`]) {
          const error = await h.failure(client.$executeRawUnsafe(statement, row.id));
          assert.equal(error?.code, "42501", `${label}: ${statement}`);
          assert.match(error.message, expectedMessage, label);
        }
      }
      for (const client of [rt, integrity]) assert.equal((await h.failure(client.$executeRawUnsafe(`TRUNCATE "EmployeeUnitHistory"`)))?.code, "42501");
      assert.deepEqual((await rows(e.id))[0], row, "the row is exactly as it was written");
    });

    test("the application role cannot WRITE a row that the trigger would not write: a forged row is refused by the guard", async () => {
      const w = await world();
      const e = await employee(w);
      const forged = await h.failure(
        rt.$executeRawUnsafe(
          `INSERT INTO "EmployeeUnitHistory" ("id","userId","organizationId","fromUnitId","toUnitId","effectiveAt") VALUES ($1,$2,$3,$4,$5,now() AT TIME ZONE 'UTC')`,
          id("h"),
          e.id,
          w.organization.id,
          w.hq.id,
          w.b.id,
        ),
      );
      assert.equal(forged?.code, "23514");
      assert.equal((await rows(e.id)).length, 1);
    });
  });

  describe("two writers of one employee's unit at the same moment", () => {
    test("DETERMINISTIC: the second WAITS for the first (the employee's row), then its transfer is recorded after it: the chain has no fork", async (t) => {
      const w = await world();
      const e = await employee(w, w.hq);
      const result = await holdAndRace(
        { client: integrityA, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.a.id) },
        [{ client: integrityB, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, e.id, w.b.id) }],
      );
      t.diagnostic(`holder + challenger: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1, "the second transaction waited for the first");
      assert.equal(result.holder.ok && result.challengers[0].ok, true);
      assert.deepEqual(shape(await rows(e.id)), [[null, w.hq.id], [w.hq.id, w.a.id], [w.a.id, w.b.id]]);
      assert.equal((await h.sql(`SELECT "orgUnitId" FROM "User" WHERE "id" = $1`, e.id))[0].orgUnitId, w.b.id);
    });

    test("FREE-RUNNING: many employees transferred by two connections at once, repeatedly: every chain is continuous and ends in the employee's real unit", async () => {
      const w = await world();
      const employees = [];
      for (let n = 0; n < 6; n += 1) employees.push(await employee(w, w.hq));
      for (let round = 0; round < 5; round += 1) {
        await Promise.all(
          employees.flatMap((e) => [
            h.failure(setUnit(integrityA, e.id, round % 2 ? w.a.id : w.b.id)),
            h.failure(setUnit(integrityB, e.id, round % 2 ? w.b.id : w.a.id)),
          ]),
        );
      }
      for (const e of employees) {
        const list = await rows(e.id);
        for (let i = 1; i < list.length; i += 1) {
          assert.equal(list[i].fromUnitId, list[i - 1].toUnitId, `employee ${e.id}: row ${i} continues row ${i - 1}`);
          assert.ok(list[i].effectiveAt > list[i - 1].effectiveAt);
        }
        assert.equal(list.at(-1).toUnitId, (await h.sql(`SELECT "orgUnitId" FROM "User" WHERE "id" = $1`, e.id))[0].orgUnitId, "the last row is the employee's real unit");
        assert.ok(list.every((r) => r.fromUnitId !== r.toUnitId));
      }
    });
  });
});
