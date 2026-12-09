// THE MANAGER ASSIGNMENT HISTORY, as PostgreSQL enforces it (migrations manager_assignment_history and manager_assignment_recording). A MANAGER's unit is
// recorded by a trigger of the "User" table, in the same statement that changes it, for EVERY writer; a guard refuses any row that is not exactly what
// that trigger would write; the table is append-only; and manager, previous unit and new unit are in the row's Organization. The writers here are the
// MIGRATION role (fixtures), the INTEGRITY role (non-superuser, SELECT/INSERT on the history, UPDATE/DELETE on the hierarchy tables) and the RESTRICTED
// application role; no statement under test is made by a superuser except where the test says so (the owner, to prove the trigger refuses even them).
// The API on top of it: tests/managers. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");
const { holdAndRace, summary } = require("../support/concurrency");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;

describe("manager assignment history (database)", () => {
  let integrity;
  let integrityA;
  let integrityB;
  let rt;

  before(async () => {
    await h.start({ app: false });
    [integrity, integrityA, integrityB] = [await h.integrityClient("history"), await h.integrityClient("historyA"), await h.integrityClient("historyB")];
    rt = h.runtimeClient("history-rt");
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
  const rows = (managerId) => h.sql(`SELECT * FROM "ManagerAssignmentHistory" WHERE "managerId" = $1 ORDER BY "effectiveAt"`, managerId);
  const shape = (list) => list.map((r) => [r.previousUnitId, r.newUnitId]);
  const setUnit = (client, userId, unitId) => client.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, userId, unitId);
  const manager = (w, unit = w.a) => h.createUser("MANAGER", unit.id, { organizationId: w.organization.id });

  describe("what is recorded, and what is not", () => {
    test("a MANAGER created with a unit has ONE row: the initial assignment (no previous unit, no actor, no reason)", async () => {
      const w = await world();
      const m = await manager(w);
      const [row, ...others] = await rows(m.id);
      assert.equal(others.length, 0);
      assert.deepEqual([row.previousUnitId, row.newUnitId, row.organizationId, row.actorId, row.reason], [null, w.a.id, w.organization.id, null, null]);
      assert.ok(row.effectiveAt instanceof Date);
    });

    test("an EMPLOYEE, an ADMIN and a SUPER_ADMIN have no row; promoting an employee to MANAGER records the initial assignment", async () => {
      const w = await world();
      const employee = await h.createUser("EMPLOYEE", w.a.id, { organizationId: w.organization.id });
      await h.createUser("SUPER_ADMIN");
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "ManagerAssignmentHistory"`))[0].n, 0, "nobody is a manager yet");
      assert.equal(await h.failure(h.exec(`UPDATE "User" SET "role" = 'MANAGER' WHERE "id" = $1`, employee.id)), null);
      assert.deepEqual(shape(await rows(employee.id)), [[null, w.a.id]]);
    });

    test("a real change of unit adds exactly ONE row (previous = the old unit), later than the first, and the old row is untouched", async () => {
      const w = await world();
      const m = await manager(w);
      const [first] = await rows(m.id);
      assert.equal(await h.failure(setUnit(integrity, m.id, w.b.id)), null);
      const [again, second, ...rest] = await rows(m.id);
      assert.equal(rest.length, 0);
      assert.deepEqual(again, first, "the first row is exactly as it was");
      assert.deepEqual([second.previousUnitId, second.newUnitId], [w.a.id, w.b.id]);
      assert.ok(second.effectiveAt > first.effectiveAt, "later");
    });

    test("nothing is recorded when the unit did not change: the same unit, a rename, a deactivation, a demotion, a re-promotion into the same unit", async () => {
      const w = await world();
      const m = await manager(w);
      for (const statement of [
        `UPDATE "User" SET "orgUnitId" = "orgUnitId" WHERE "id" = $1`,
        `UPDATE "User" SET "name" = 'Renamed' WHERE "id" = $1`,
        `UPDATE "User" SET "role" = "role" WHERE "id" = $1`,
        `UPDATE "User" SET "isActive" = false WHERE "id" = $1`,
        `UPDATE "User" SET "role" = 'EMPLOYEE' WHERE "id" = $1`,
        `UPDATE "User" SET "role" = 'MANAGER' WHERE "id" = $1`, // back into the unit of the last row
      ]) {
        assert.equal(await h.failure(h.exec(statement, m.id)), null, statement);
        assert.equal((await rows(m.id)).length, 1, `still one row after: ${statement}`);
      }
    });

    test("a manager that was demoted, moved as an employee and promoted again gets ONE row, previous = the unit of their last row", async () => {
      const w = await world();
      const m = await manager(w, w.a);
      await h.exec(`UPDATE "User" SET "role" = 'EMPLOYEE' WHERE "id" = $1`, m.id);
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, m.id, w.b.id); // an employee transfer: not a manager assignment
      assert.equal((await rows(m.id)).length, 1);
      await h.exec(`UPDATE "User" SET "role" = 'MANAGER' WHERE "id" = $1`, m.id);
      assert.deepEqual(shape(await rows(m.id)), [[null, w.a.id], [w.a.id, w.b.id]]);
    });

    test("a legacy INACTIVE manager without a unit has no row until given a unit; taking the unit away records nothing; the next unit continues the chain", async () => {
      const w = await world();
      const legacy = await h.createUser("MANAGER", null, { isActive: false, organizationId: w.organization.id });
      assert.equal((await rows(legacy.id)).length, 0);
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, legacy.id, w.a.id);
      await h.exec(`UPDATE "User" SET "orgUnitId" = NULL WHERE "id" = $1`, legacy.id);
      assert.equal((await rows(legacy.id)).length, 1, "no unit: no row");
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, legacy.id, w.b.id);
      assert.deepEqual(shape(await rows(legacy.id)), [[null, w.a.id], [w.a.id, w.b.id]]);
    });

    test("two changes in ONE transaction are two rows in order, with effectiveAt strictly increasing", async () => {
      const w = await world();
      const m = await manager(w);
      await integrity.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, m.id, w.b.id);
        await tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, m.id, w.a.id);
      });
      const list = await rows(m.id);
      assert.deepEqual(shape(list), [[null, w.a.id], [w.a.id, w.b.id], [w.b.id, w.a.id]]);
      assert.ok(list[1].effectiveAt > list[0].effectiveAt && list[2].effectiveAt > list[1].effectiveAt);
    });

    test("a clock that is BEHIND the manager's last row (it stepped back, a restore, a skewed server) cannot make a row that is not strictly later: it is dated one microsecond after the last", async () => {
      const w = await world();
      const m = await manager(w);
      // The OWNER pushes the manager's only row an hour into the future (the one way to simulate a clock that is behind): the trigger must still move forward.
      await h.exec(`ALTER TABLE "ManagerAssignmentHistory" DISABLE TRIGGER "ManagerAssignmentHistory_append_only"`);
      try {
        await h.exec(`UPDATE "ManagerAssignmentHistory" SET "effectiveAt" = "effectiveAt" + interval '1 hour' WHERE "managerId" = $1`, m.id);
      } finally {
        await h.exec(`ALTER TABLE "ManagerAssignmentHistory" ENABLE TRIGGER "ManagerAssignmentHistory_append_only"`);
      }
      assert.equal(await h.failure(setUnit(integrity, m.id, w.b.id)), null, "the change is not refused");
      assert.equal(await h.failure(setUnit(integrity, m.id, w.a.id)), null);
      const list = await rows(m.id);
      assert.deepEqual(shape(list), [[null, w.a.id], [w.a.id, w.b.id], [w.b.id, w.a.id]]);
      const steps = await h.sql(
        `SELECT (extract(epoch FROM "effectiveAt" - lag("effectiveAt") OVER (ORDER BY "effectiveAt")) * 1000000)::bigint AS micros
           FROM "ManagerAssignmentHistory" WHERE "managerId" = $1 ORDER BY "effectiveAt"`,
        m.id,
      );
      assert.deepEqual(steps.map((s) => (s.micros === null ? null : Number(s.micros))), [null, 1, 1], "exactly one microsecond after the row before, twice");
      assert.ok(list[2].effectiveAt.getTime() > Date.now() + 30 * 60 * 1000, "and the rows are in the future of the clock: the clock really was behind");
    });

    test("who and why come from the transaction's settings; without them the row has neither; the settings die with the transaction", async () => {
      const w = await world();
      const m = await manager(w);
      await integrity.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('hr.actor_id', ${w.admin.id}, true), set_config('hr.assignment_reason', 'Reorganization of the sales branch', true)`;
        await tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, m.id, w.b.id);
      });
      await setUnit(integrity, m.id, w.a.id); // a later transaction of the same role: the settings are gone
      const list = await rows(m.id);
      assert.deepEqual([list[1].actorId, list[1].reason], [w.admin.id, "Reorganization of the sales branch"]);
      assert.deepEqual([list[2].actorId, list[2].reason], [null, null]);
    });

    test("an actor that is not an account, or a reason that is too long, refuses the WHOLE change: the manager keeps their unit", async () => {
      const w = await world();
      const m = await manager(w);
      for (const [actor, reason] of [["not-a-user", "x"], [w.admin.id, "x".repeat(501)]]) {
        const error = await h.failure(
          integrity.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT set_config('hr.actor_id', ${actor}, true), set_config('hr.assignment_reason', ${reason}, true)`;
            await tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, m.id, w.b.id);
          }),
        );
        assert.ok(["23503", "23514"].includes(error?.code), JSON.stringify(error));
        assert.equal((await h.sql(`SELECT "orgUnitId" FROM "User" WHERE "id" = $1`, m.id))[0].orgUnitId, w.a.id);
      }
      assert.equal((await rows(m.id)).length, 1);
    });

    test("it is recorded for the RESTRICTED application role too (the trigger runs as the invoker: SELECT and INSERT are all it needs)", async () => {
      const w = await world();
      const m = await manager(w);
      assert.equal(await h.failure(setUnit(rt, m.id, w.b.id)), null);
      assert.deepEqual(shape(await rows(m.id)), [[null, w.a.id], [w.a.id, w.b.id]]);
    });
  });

  describe("every row is consistent, whoever inserts it (the guard)", () => {
    // The recording trigger is switched off for these cases, so that the SOLE thing between a hand-written row and the table is the guard. The owner
    // (the harness's own privileged client) does that, and always switches it back on.
    async function withoutRecording(work) {
      await h.exec(`ALTER TABLE "User" DISABLE TRIGGER "User_record_manager_assignment"`);
      try {
        return await work();
      } finally {
        await h.exec(`ALTER TABLE "User" ENABLE TRIGGER "User_record_manager_assignment"`);
      }
    }
    const insert = (client, values) =>
      client.$executeRawUnsafe(
        `INSERT INTO "ManagerAssignmentHistory" ("id","managerId","organizationId","previousUnitId","newUnitId","effectiveAt") VALUES ($1,$2,$3,$4,$5,$6::timestamp)`,
        id("h"),
        values.managerId,
        values.organizationId,
        values.previousUnitId ?? null,
        values.newUnitId,
        values.effectiveAt ?? "2030-01-01 00:00:00",
      );

    test("exactly what the trigger would write is accepted from any writer - and nothing else", async () => {
      const w = await world();
      await withoutRecording(async () => {
        const m = await manager(w); // created with no row: the recording trigger is off
        assert.equal((await rows(m.id)).length, 0);
        const base = { managerId: m.id, organizationId: w.organization.id, newUnitId: w.a.id };
        assert.equal((await h.failure(insert(integrity, { ...base, newUnitId: w.b.id })))?.code, "23514", "a unit that is not the manager's current one");
        assert.equal((await h.failure(insert(integrity, { ...base, previousUnitId: w.b.id })))?.code, "23514", "a previous unit when there is no earlier row");
        assert.equal(await h.failure(insert(integrity, base)), null, "the initial assignment, as it should be");
        assert.deepEqual(shape(await rows(m.id)), [[null, w.a.id]]);
      });
    });

    test("a row for somebody who is not a MANAGER is refused (23514)", async () => {
      const w = await world();
      const employee = await h.createUser("EMPLOYEE", w.a.id, { organizationId: w.organization.id });
      const error = await h.failure(insert(integrity, { managerId: employee.id, organizationId: w.organization.id, newUnitId: w.a.id }));
      assert.equal(error?.code, "23514");
      assert.match(error.message, /must describe the current unit of a MANAGER/);
    });

    test("a no-op row (previous = new) is refused by the CHECK, a broken chain and a row that is not later are refused by the guard", async () => {
      const w = await world();
      await withoutRecording(async () => {
        const m = await manager(w);
        const base = { managerId: m.id, organizationId: w.organization.id };
        assert.equal(await h.failure(insert(integrity, { ...base, newUnitId: w.a.id, effectiveAt: "2030-01-01 00:00:00" })), null);
        assert.equal((await h.failure(insert(integrity, { ...base, previousUnitId: w.a.id, newUnitId: w.a.id, effectiveAt: "2030-01-02 00:00:00" })))?.constraint, "ManagerAssignmentHistory_unit_changed_check");
        await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, m.id, w.b.id); // the manager moved; nobody recorded it
        const broken = await h.failure(insert(integrity, { ...base, previousUnitId: w.hq.id, newUnitId: w.b.id, effectiveAt: "2030-01-03 00:00:00" }));
        assert.match(broken?.message ?? "", /previous unit of a manager assignment must be the unit of the manager's last assignment/);
        const early = await h.failure(insert(integrity, { ...base, previousUnitId: w.a.id, newUnitId: w.b.id, effectiveAt: "2029-12-31 00:00:00" }));
        assert.match(early?.message ?? "", /must take effect after/);
        assert.equal(await h.failure(insert(integrity, { ...base, previousUnitId: w.a.id, newUnitId: w.b.id, effectiveAt: "2030-01-03 00:00:00" })), null, "the honest row is accepted");
        assert.deepEqual(shape(await rows(m.id)), [[null, w.a.id], [w.a.id, w.b.id]]);
      });
    });

    test("a manager of Organization A cannot be recorded in a unit of Organization B, nor under B's name: refused by the guard, and - with the guard off - by the composite foreign keys (23503)", async () => {
      const w = await world();
      const other = await world();
      const m = await manager(w);
      const CASES = [
        ["a unit of another Organization as the new unit", { managerId: m.id, organizationId: w.organization.id, newUnitId: other.a.id }],
        ["another Organization's name for the same manager and unit", { managerId: m.id, organizationId: other.organization.id, newUnitId: w.a.id }],
        ["a previous unit of another Organization", { managerId: m.id, organizationId: w.organization.id, previousUnitId: other.a.id, newUnitId: w.a.id }],
      ];
      for (const [label, values] of CASES) {
        const error = await h.failure(insert(integrity, values));
        assert.ok(["23514", "23503"].includes(error?.code), `${label}: ${JSON.stringify(error)}`);
      }
      // The foreign keys are a layer of their own: the guard (a trigger) is switched off by the owner, and they still refuse every one of them.
      await h.exec(`ALTER TABLE "ManagerAssignmentHistory" DISABLE TRIGGER "ManagerAssignmentHistory_guard"`);
      try {
        for (const [label, values] of CASES) {
          const error = await h.failure(insert(integrity, values));
          assert.equal(error?.code, "23503", `${label}: ${JSON.stringify(error)}`);
          assert.match(error.constraint ?? error.message, /same_organization_fkey/, label);
        }
      } finally {
        await h.exec(`ALTER TABLE "ManagerAssignmentHistory" ENABLE TRIGGER "ManagerAssignmentHistory_guard"`);
      }
      assert.equal((await rows(m.id)).length, 1, "only the trigger's own row");
    });

    test("the history is about accounts and units that exist, and they cannot be deleted from under it (ON DELETE RESTRICT)", async () => {
      const w = await world();
      const m = await manager(w);
      for (const statement of [`DELETE FROM "User" WHERE "id" = $1`, `DELETE FROM "OrgUnit" WHERE "id" = $2`]) {
        const error = await h.failure(h.exec(statement, m.id, w.a.id));
        assert.ok(error, statement);
      }
      assert.equal((await rows(m.id)).length, 1);
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "User" WHERE "id" = $1`, m.id))[0].n, 1);
    });
  });

  describe("the history is append-only", () => {
    test("UPDATE and DELETE are refused for the application role and the integrity role by privilege, and for the OWNER by the trigger; TRUNCATE by privilege", async () => {
      const w = await world();
      const m = await manager(w);
      const [row] = await rows(m.id);
      for (const [label, client, expectedMessage] of [
        ["application role", rt, /permission denied/i],
        ["integrity role", integrity, /permission denied/i],
        ["owner", h.ctx.prisma, /ManagerAssignmentHistory is append-only/],
      ]) {
        for (const statement of [`UPDATE "ManagerAssignmentHistory" SET "reason" = 'tampered' WHERE "id" = $1`, `DELETE FROM "ManagerAssignmentHistory" WHERE "id" = $1`]) {
          const error = await h.failure(client.$executeRawUnsafe(statement, row.id));
          assert.equal(error?.code, "42501", `${label}: ${statement}`);
          assert.match(error.message, expectedMessage, label);
        }
      }
      for (const client of [rt, integrity]) assert.equal((await h.failure(client.$executeRawUnsafe(`TRUNCATE "ManagerAssignmentHistory"`)))?.code, "42501");
      assert.deepEqual((await rows(m.id))[0], row, "the row is exactly as it was written");
    });

    test("the application role cannot WRITE a row that the trigger would not write: a forged row is refused by the guard", async () => {
      const w = await world();
      const m = await manager(w);
      const forged = await h.failure(
        rt.$executeRawUnsafe(
          `INSERT INTO "ManagerAssignmentHistory" ("id","managerId","organizationId","previousUnitId","newUnitId","effectiveAt") VALUES ($1,$2,$3,$4,$5,now() AT TIME ZONE 'UTC')`,
          id("h"),
          m.id,
          w.organization.id,
          w.a.id,
          w.b.id,
        ),
      );
      assert.equal(forged?.code, "23514");
      assert.equal((await rows(m.id)).length, 1);
    });
  });

  describe("two writers of one manager's unit at the same moment", () => {
    test("DETERMINISTIC: the second WAITS for the first (the manager's row), then its change is recorded after it: the chain has no fork", async (t) => {
      const w = await world();
      const m = await manager(w, w.hq);
      const result = await holdAndRace(
        { client: integrityA, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, m.id, w.a.id) },
        [{ client: integrityB, work: (tx) => tx.$executeRawUnsafe(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, m.id, w.b.id) }],
      );
      t.diagnostic(`holder + challenger: ${summary([result.holder, ...result.challengers])}`);
      assert.equal(result.blocked, 1, "the second transaction waited for the first");
      assert.equal(result.holder.ok && result.challengers[0].ok, true);
      assert.deepEqual(shape(await rows(m.id)), [[null, w.hq.id], [w.hq.id, w.a.id], [w.a.id, w.b.id]]);
      assert.equal((await h.sql(`SELECT "orgUnitId" FROM "User" WHERE "id" = $1`, m.id))[0].orgUnitId, w.b.id);
    });

    test("FREE-RUNNING: many managers reassigned by two connections at once, repeatedly: every chain is continuous and ends in the manager's real unit", async () => {
      const w = await world();
      const managers = [];
      for (let n = 0; n < 6; n += 1) managers.push(await manager(w, w.hq));
      for (let round = 0; round < 5; round += 1) {
        await Promise.all(
          managers.flatMap((m) => [
            h.failure(setUnit(integrityA, m.id, round % 2 ? w.a.id : w.b.id)),
            h.failure(setUnit(integrityB, m.id, round % 2 ? w.b.id : w.a.id)),
          ]),
        );
      }
      for (const m of managers) {
        const list = await rows(m.id);
        for (let i = 1; i < list.length; i += 1) {
          assert.equal(list[i].previousUnitId, list[i - 1].newUnitId, `manager ${m.id}: row ${i} continues row ${i - 1}`);
          assert.ok(list[i].effectiveAt > list[i - 1].effectiveAt);
        }
        assert.equal(list.at(-1).newUnitId, (await h.sql(`SELECT "orgUnitId" FROM "User" WHERE "id" = $1`, m.id))[0].orgUnitId, "the last row is the manager's real unit");
        assert.ok(list.every((r) => r.previousUnitId !== r.newUnitId));
      }
    });
  });
});
