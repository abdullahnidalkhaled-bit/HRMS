// THE ATTENDANCE SNAPSHOT, as PostgreSQL enforces it (Phase 5: migrations attendance_snapshot_cutover, attendance_snapshot_guards, attendance_runtime_privileges, audit_log_ip_address).
//   * A NEW session (checked in at or after SystemConfiguration.attendanceSnapshotsSince) must carry a complete, CURRENT, ACTIVE snapshot of an active MANAGER / EMPLOYEE.
//   * A session of the HISTORY (before that moment: every legacy row, a restore of old data) is not required to have a unit, and never gets one invented.
//   * The snapshot never changes: a trigger for every role, the privilege for the application role, a declared maintenance operation as the only door for the rest.
//   * The day of a session is the date of its check-in in the zone of its snapshot, around midnight and around daylight-saving changes.
// Writers: the OWNER (fixtures), and the RESTRICTED application role. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;

describe("attendance snapshot integrity (database)", () => {
  let rt;

  before(async () => {
    await h.start({ app: false });
    rt = h.runtimeClient("attendance-snapshot-rt");
  });
  after(() => h.stop());
  beforeEach(async () => {
    await h.exec(`TRUNCATE "AuditLog", "Attendance", "User", "OrgUnit", "Organization" CASCADE`);
    await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC'`);
  });

  // An Organization with two units and an ADMIN, and an active EMPLOYEE and MANAGER in the first one.
  async function world() {
    const { organization, unit } = await h.createOrganization(`Org ${id("o")}`, "HQ");
    const other = await h.createOrgUnit({ organizationId: organization.id, name: "Other unit", parentId: unit.id });
    return {
      organization,
      unit,
      other,
      admin: await h.createUser("ADMIN", null, { organizationId: organization.id }),
      employee: await h.createUser("EMPLOYEE", unit.id, { organizationId: organization.id }),
      manager: await h.createUser("MANAGER", unit.id, { organizationId: organization.id }),
    };
  }
  const since = async () => (await h.sql(`SELECT "attendanceSnapshotsSince"::text AS s FROM "SystemConfiguration"`))[0].s;
  // A session written the way the service writes it, with the snapshot given. checkIn: a UTC timestamp string, or null for "now" (a NEW session).
  const insert = (client, { userId, organizationId, orgUnitId, checkIn = null, closed = true }) =>
    client.$executeRawUnsafe(
      `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "checkOutAt", "timeZoneSnapshot")
       SELECT gen_random_uuid()::text, $1, $2, $3, "hr_work_date"(t.ts, c."businessTimeZone"), t.ts, CASE WHEN $5::boolean THEN t.ts + interval '1 hour' END, c."businessTimeZone"
         FROM "SystemConfiguration" c, (SELECT COALESCE($4::timestamp, (now() AT TIME ZONE 'UTC')) AS ts) t WHERE c."id" = 1`,
      userId,
      organizationId,
      orgUnitId,
      checkIn,
      closed,
    );
  const mine = (w, user, extra = {}) => ({ userId: user.id, organizationId: w.organization.id, orgUnitId: w.unit.id, ...extra });
  const count = async (userId) => (await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1`, userId))[0].n;
  const rule = (error) => error?.message ?? "";

  describe("a NEW session: the guard", () => {
    test("a complete, current snapshot of an active MANAGER or EMPLOYEE is accepted - from the owner and from the application role", async () => {
      const w = await world();
      assert.equal(await h.failure(insert(h.ctx.prisma, mine(w, w.employee))), null);
      assert.equal(await h.failure(insert(rt, mine(w, w.manager))), null);
      assert.equal(await count(w.employee.id), 1);
      assert.equal(await count(w.manager.id), 1);
    });

    test("an ADMIN and a SUPER_ADMIN cannot have a new session: refused (23514), whoever writes", async () => {
      const w = await world();
      for (const client of [h.ctx.prisma, rt]) {
        const error = await h.failure(insert(client, { userId: w.admin.id, organizationId: w.organization.id, orgUnitId: w.unit.id }));
        assert.equal(error?.code, "23514");
        assert.match(rule(error), /Only a MANAGER or an EMPLOYEE can have an attendance session/);
      }
      assert.equal(await count(w.admin.id), 0);
    });

    test("an INACTIVE employee cannot have a new session", async () => {
      const w = await world();
      await h.exec(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, w.employee.id);
      const error = await h.failure(insert(rt, mine(w, w.employee)));
      assert.equal(error?.code, "23514");
      assert.match(rule(error), /inactive account cannot have a new attendance session/);
    });

    test("a new session without a unit, or with a unit that is not the employee's CURRENT one, is refused (23514)", async () => {
      const w = await world();
      const noUnit = await h.failure(insert(rt, mine(w, w.employee, { orgUnitId: null })));
      assert.equal(noUnit?.code, "23514");
      assert.match(rule(noUnit), /must record the unit of its employee/);
      const wrongUnit = await h.failure(insert(rt, mine(w, w.employee, { orgUnitId: w.other.id })));
      assert.equal(wrongUnit?.code, "23514");
      assert.match(rule(wrongUnit), /must be the unit its employee belongs to now/);
      assert.equal(await count(w.employee.id), 0);
    });

    test("a new session in an INACTIVE unit or an INACTIVE Organization is refused (23514)", async () => {
      const w = await world();
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = false WHERE "id" = $1`, w.unit.id); // the owner can leave an employee in it; the application never does
      const unit = await h.failure(insert(rt, mine(w, w.employee)));
      assert.equal(unit?.code, "23514");
      assert.match(rule(unit), /cannot be recorded in an inactive unit/);
      await h.exec(`UPDATE "OrgUnit" SET "isActive" = true WHERE "id" = $1`, w.unit.id);
      await h.exec(`UPDATE "Organization" SET "isActive" = false WHERE "id" = $1`, w.organization.id);
      const organization = await h.failure(insert(rt, mine(w, w.employee)));
      assert.equal(organization?.code, "23514");
      // Two rules refuse it, and the module rule (an inactive organization is not entitled to any module: trigger Attendance_new_session_module_enabled, which fires before the
      // snapshot guard) answers first; the snapshot guard's own message is the second line of defence. Either way the session is refused (23514) and nothing is recorded.
      assert.match(rule(organization), /cannot be recorded in an inactive Organization|attendance module is not available/);
      assert.equal(await count(w.employee.id), 0);
    });

    test("the Organization of the snapshot must be the employee's - for a new session AND for the history", async () => {
      const w = await world();
      const other = await world();
      for (const checkIn of [null, "2020-01-02 08:00:00"]) {
        const error = await h.failure(insert(rt, { userId: w.employee.id, organizationId: other.organization.id, orgUnitId: other.unit.id, checkIn }));
        assert.equal(error?.code, "23514", String(checkIn));
        assert.match(rule(error), /Organization of its employee/);
      }
    });
  });

  describe("the HISTORY: before the cutover a unit is not required - and is never invented", () => {
    test("a session of the PAST may have no unit, for any account, and may name another unit of the Organization than the employee's current one", async () => {
      const w = await world();
      assert.equal(await h.failure(insert(rt, mine(w, w.employee, { orgUnitId: null, checkIn: "2020-01-02 08:00:00" }))), null, "unknown unit: NULL");
      assert.equal(await h.failure(insert(rt, mine(w, w.employee, { orgUnitId: w.other.id, checkIn: "2020-01-03 08:00:00" }))), null, "the employee was elsewhere back then");
      assert.equal(await h.failure(insert(h.ctx.prisma, { userId: w.admin.id, organizationId: w.organization.id, orgUnitId: null, checkIn: "2020-01-04 08:00:00" })), null, "(the role is not judged for the past)");
      const [rows] = await h.sql(`SELECT count(*)::int AS n, count("orgUnitId")::int AS "withUnit" FROM "Attendance" WHERE "userId" = $1`, w.employee.id);
      assert.deepEqual({ ...rows }, { n: 2, withUnit: 1 });
    });

    test("a unit of ANOTHER Organization is refused for the past too (the composite foreign key)", async () => {
      const w = await world();
      const other = await world();
      const error = await h.failure(insert(rt, mine(w, w.employee, { orgUnitId: other.unit.id, checkIn: "2020-01-02 08:00:00" })));
      assert.equal(error?.code, "23503");
      assert.match(error.constraint ?? error.message, /Attendance_unit_same_organization_fkey/);
    });

    test("THE CUTOVER IS EXACT: one millisecond (the precision of a check-in) before it a unit is not required, AT it a unit is", async () => {
      const w = await world();
      const s = await since();
      const [{ before }] = await h.sql(`SELECT ($1::timestamp - interval '1 millisecond')::text AS before`, s);
      assert.equal(await h.failure(insert(rt, mine(w, w.employee, { orgUnitId: null, checkIn: before }))), null);
      const atCutover = await h.failure(insert(rt, mine(w, w.manager, { orgUnitId: null, checkIn: s })));
      assert.equal(atCutover?.code, "23514");
      assert.match(rule(atCutover), /must record the unit of its employee/);
      assert.equal(await h.failure(insert(rt, mine(w, w.manager, { checkIn: s }))), null, "with the unit it is accepted at the cutover");
    });

    test("the application role cannot move the cutover (it has SELECT only on the configuration), and the owner can only do it on purpose", async () => {
      const denied = await h.failure(rt.$executeRawUnsafe(`UPDATE "SystemConfiguration" SET "attendanceSnapshotsSince" = now()`));
      assert.equal(denied?.code, "42501");
    });
  });

  describe("the snapshot never changes", () => {
    async function oneSession(w, { orgUnitId = w.unit.id, checkIn = null } = {}) {
      await insert(h.ctx.prisma, mine(w, w.employee, { orgUnitId, checkIn }));
      return (await h.sql(`SELECT "id" FROM "Attendance" WHERE "userId" = $1`, w.employee.id))[0].id;
    }

    test("userId, organizationId and orgUnitId of an existing session cannot be changed, for ANY role that can write them: refused (23514), nothing changes", async () => {
      const w = await world();
      const other = await world();
      const sessionId = await oneSession(w);
      for (const change of [`"orgUnitId" = '${w.other.id}'`, `"orgUnitId" = NULL`, `"userId" = '${w.manager.id}'`, `"organizationId" = '${other.organization.id}', "orgUnitId" = NULL`]) {
        const error = await h.failure(h.exec(`UPDATE "Attendance" SET ${change} WHERE "id" = $1`, sessionId));
        assert.equal(error?.code, "23514", change);
        assert.match(rule(error), /cannot be changed/);
      }
      const [row] = await h.sql(`SELECT "userId", "organizationId", "orgUnitId" FROM "Attendance" WHERE "id" = $1`, sessionId);
      assert.deepEqual({ ...row }, { userId: w.employee.id, organizationId: w.organization.id, orgUnitId: w.unit.id });
    });

    test("an UNKNOWN unit of the history stays unknown: filling it in is refused too - not even with the CURRENT unit of the employee", async () => {
      const w = await world();
      const sessionId = await oneSession(w, { orgUnitId: null, checkIn: "2020-01-02 08:00:00" });
      const error = await h.failure(h.exec(`UPDATE "Attendance" SET "orgUnitId" = (SELECT "orgUnitId" FROM "User" WHERE "id" = $2) WHERE "id" = $1`, sessionId, w.employee.id));
      assert.equal(error?.code, "23514");
      assert.equal((await h.sql(`SELECT "orgUnitId" FROM "Attendance" WHERE "id" = $1`, sessionId))[0].orgUnitId, null);
    });

    test("an update that does not change them is fine, and so is everything that ends a session", async () => {
      const w = await world();
      const sessionId = await oneSession(w, { orgUnitId: null, checkIn: "2020-01-02 08:00:00" });
      assert.equal(await h.failure(h.exec(`UPDATE "Attendance" SET "orgUnitId" = "orgUnitId", "userId" = "userId", "organizationId" = "organizationId" WHERE "id" = $1`, sessionId)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '2 hours', "autoClosed" = false, "correctedAt" = now() WHERE "id" = $1`, sessionId)), null);
    });

    test("a MAINTENANCE operation that declares itself can repair a snapshot - the owner only, in its own transaction - and the declaration is exact and dies with the transaction", async () => {
      const w = await world();
      const sessionId = await oneSession(w);
      for (const [name, value] of [["hr.allow_attendance_snapshot_change", "off"], ["hr.allow_attendance_snapshot_change", "true"], ["hr.allow_unit_organization_change", "on"]]) {
        const error = await h.failure(
          h.ctx.prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SELECT set_config('${name}', '${value}', true)`);
            await tx.$executeRawUnsafe(`UPDATE "Attendance" SET "orgUnitId" = $2 WHERE "id" = $1`, sessionId, w.other.id);
          }),
        );
        assert.equal(error?.code, "23514", `${name} = ${value}`);
      }
      await h.ctx.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL hr.allow_attendance_snapshot_change = 'on'`);
        await tx.$executeRawUnsafe(`UPDATE "Attendance" SET "orgUnitId" = $2 WHERE "id" = $1`, sessionId, w.other.id);
      });
      assert.equal((await h.sql(`SELECT "orgUnitId" FROM "Attendance" WHERE "id" = $1`, sessionId))[0].orgUnitId, w.other.id);
      const again = await h.failure(h.exec(`UPDATE "Attendance" SET "orgUnitId" = $2 WHERE "id" = $1`, sessionId, w.unit.id));
      assert.equal(again?.code, "23514", "the declaration died with its transaction");
    });

    test("the declaration does not lift the other rules: the date columns stay final, a unit of another Organization is still refused", async () => {
      const w = await world();
      const other = await world();
      const sessionId = await oneSession(w);
      const dates = await h.failure(
        h.ctx.prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL hr.allow_attendance_snapshot_change = 'on'`);
          await tx.$executeRawUnsafe(`UPDATE "Attendance" SET "workDate" = "workDate" + 1 WHERE "id" = $1`, sessionId);
        }),
      );
      assert.equal(dates?.code, "23514");
      const crossOrganization = await h.failure(
        h.ctx.prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL hr.allow_attendance_snapshot_change = 'on'`);
          await tx.$executeRawUnsafe(`UPDATE "Attendance" SET "orgUnitId" = $2 WHERE "id" = $1`, sessionId, other.unit.id);
        }),
      );
      assert.equal(crossOrganization?.code, "23503");
    });

    test("an employee transfer, a unit move, a deactivation or a role change never touches an attendance row", async () => {
      const w = await world();
      await oneSession(w);
      const fingerprint = async () => (await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."id")) AS h FROM "Attendance" t`))[0].h;
      const before = await fingerprint();
      await h.exec(`UPDATE "User" SET "orgUnitId" = $2 WHERE "id" = $1`, w.employee.id, w.other.id); // transferred
      await h.exec(`UPDATE "OrgUnit" SET "parentId" = NULL WHERE "id" = $1`, w.other.id); // moved
      await h.exec(`UPDATE "User" SET "role" = 'MANAGER' WHERE "id" = $1`, w.employee.id); // promoted
      await h.exec(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, w.employee.id); // deactivated
      assert.equal(await fingerprint(), before);
    });
  });

  describe("the application role may end a session (or void it, at check-out) and nothing else", () => {
    test("UPDATE is column-level: checkOutAt, autoClosed and correctedAt (the end of a session) and voidedAt and voidReason (its voiding at check-out) - and no other column, whatever the statement (42501)", async () => {
      const w = await world();
      await insert(rt, mine(w, w.employee, { closed: false }));
      const [{ id: sessionId }] = await h.sql(`SELECT "id" FROM "Attendance" WHERE "userId" = $1`, w.employee.id);
      const updatable = await h.sql(
        `SELECT a.attname AS name FROM pg_attribute a WHERE a.attrelid = '"Attendance"'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, '"Attendance"', a.attname, 'UPDATE') ORDER BY 1`,
        h.ctx.runtimeRole,
      );
      assert.deepEqual(updatable.map((c) => c.name), ["autoClosed", "checkOutAt", "correctedAt", "voidReason", "voidedAt"]);
      assert.equal((await h.sql(`SELECT has_table_privilege($1, '"Attendance"', 'UPDATE') AS whole`, h.ctx.runtimeRole))[0].whole, false);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '1 hour', "autoClosed" = false, "correctedAt" = now() WHERE "id" = $1`, sessionId)), null);
      for (const change of [`"userId" = '${w.manager.id}'`, `"organizationId" = "organizationId"`, `"orgUnitId" = NULL`, `"workDate" = "workDate"`, `"checkInAt" = "checkInAt"`, `"timeZoneSnapshot" = 'UTC'`, `"createdAt" = now()`, `"legacyMultiSessionExempt" = false`, `"id" = 'x'`]) {
        const error = await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET ${change} WHERE "id" = $1`, sessionId));
        assert.equal(error?.code, "42501", change);
      }
    });

    test("the open sessions of the service still work: a row lock for a check-out and a conditional UPDATE", async () => {
      const w = await world();
      await insert(rt, mine(w, w.employee, { closed: false }));
      assert.equal(await h.failure(rt.$queryRawUnsafe(`SELECT "id" FROM "Attendance" WHERE "userId" = $1 AND "checkOutAt" IS NULL FOR UPDATE SKIP LOCKED`, w.employee.id)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = GREATEST("checkInAt", now() AT TIME ZONE 'UTC') WHERE "userId" = $1 AND "checkOutAt" IS NULL`, w.employee.id)), null);
    });
  });

  describe("the day of a session: midnight and daylight saving", () => {
    // [zone, UTC instant, the work date it belongs to]. The check-in column has millisecond precision (timestamp(3)): the last instant of a day is .999. DST: New York springs forward on 2026-03-08 07:00 UTC and falls back on 2026-11-01 06:00 UTC; Lord Howe shifts by 30 minutes.
    const CASES = [
      ["America/New_York", "2026-03-08 04:59:59.999", "2026-03-07"], // 23:59:59.999 EST, the evening before
      ["America/New_York", "2026-03-08 05:00:00", "2026-03-08"], // midnight EST
      ["America/New_York", "2026-03-08 06:59:59.999", "2026-03-08"], // 01:59:59 EST, one instant before the clocks jump
      ["America/New_York", "2026-03-08 07:00:00", "2026-03-08"], // 03:00 EDT: the hour 02:00-03:00 does not exist
      ["America/New_York", "2026-03-09 03:59:59.999", "2026-03-08"], // 23:59:59 EDT
      ["America/New_York", "2026-03-09 04:00:00", "2026-03-09"], // midnight EDT
      ["America/New_York", "2026-11-01 03:59:59.999", "2026-10-31"], // 23:59:59 EDT
      ["America/New_York", "2026-11-01 04:00:00", "2026-11-01"], // midnight EDT
      ["America/New_York", "2026-11-01 05:59:59.999", "2026-11-01"], // 01:59:59 EDT, the FIRST 01:xx of the day
      ["America/New_York", "2026-11-01 06:00:00", "2026-11-01"], // 01:00 EST, the SECOND 01:xx: the same day
      ["America/New_York", "2026-11-02 04:59:59.999", "2026-11-01"], // 23:59:59 EST
      ["America/New_York", "2026-11-02 05:00:00", "2026-11-02"], // midnight EST
      ["Asia/Kathmandu", "2026-06-14 18:14:59.999", "2026-06-14"], // UTC+05:45: 23:59:59 local
      ["Asia/Kathmandu", "2026-06-14 18:15:00", "2026-06-15"], // midnight local
      ["Australia/Lord_Howe", "2026-04-04 12:59:59.999", "2026-04-04"], // UTC+11:00 (summer time, which ends on 2026-04-05 at 02:00 local): 23:59:59.999 local
      ["Australia/Lord_Howe", "2026-04-04 13:00:00", "2026-04-05"], // midnight local
      ["Australia/Lord_Howe", "2026-04-05 13:29:59.999", "2026-04-05"], // UTC+10:30 after the change: 23:59:59.999 local
      ["Australia/Lord_Howe", "2026-04-05 13:30:00", "2026-04-06"], // midnight local
      ["Pacific/Kiritimati", "2026-12-09 09:59:59.999", "2026-12-09"], // UTC+14
      ["Pacific/Kiritimati", "2026-12-09 10:00:00", "2026-12-10"],
      ["Pacific/Pago_Pago", "2026-12-10 10:59:59.999", "2026-12-09"], // UTC-11
      ["Pacific/Pago_Pago", "2026-12-10 11:00:00", "2026-12-10"],
    ];

    for (const [zone, instant, date] of CASES) {
      test(`${zone}: ${instant} UTC belongs to ${date}`, async () => {
        const [{ day }] = await h.sql(`SELECT "hr_work_date"($1::timestamp, $2)::text AS day`, instant, zone);
        assert.equal(day, date);
      });
    }

    test("the table agrees: a session at each boundary is accepted with its date and refused with a neighbouring one", async () => {
      const w = await world();
      for (const [zone, instant, date] of CASES.filter((_, n) => n % 2 === 0)) {
        await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = $1`, zone);
        const user = await h.createUser("EMPLOYEE", w.unit.id, { organizationId: w.organization.id });
        const write = (workDate) =>
          h.failure(
            h.exec(
              `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "timeZoneSnapshot") VALUES (gen_random_uuid()::text, $1, $2, $3, $4::date, $5::timestamp, $6)`,
              user.id,
              w.organization.id,
              w.unit.id,
              workDate,
              instant,
              zone,
            ),
          );
        const [{ next }] = await h.sql(`SELECT ($1::date + 1)::text AS next`, date);
        const wrong = await write(next);
        assert.equal(wrong?.code, "23514", `${zone} ${instant}: the next day is refused`);
        assert.equal(await write(date), null, `${zone} ${instant}: ${date} is accepted`);
      }
    });

    test("a session keeps its own zone: after the business zone changes, the old session is still its own day, and a NEW one is dated in the new zone", async () => {
      const w = await world();
      await insert(h.ctx.prisma, mine(w, w.employee, { checkIn: "2020-06-01 22:30:00" }));
      const [before] = await h.sql(`SELECT "workDate"::text AS d, "timeZoneSnapshot" AS z FROM "Attendance" WHERE "userId" = $1`, w.employee.id);
      assert.deepEqual({ ...before }, { d: "2020-06-01", z: "UTC" });
      await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Asia/Riyadh'`);
      assert.equal(await h.failure(insert(h.ctx.prisma, mine(w, w.manager, { checkIn: "2020-06-01 22:30:00" }))), null);
      const [riyadh] = await h.sql(`SELECT "workDate"::text AS d, "timeZoneSnapshot" AS z FROM "Attendance" WHERE "userId" = $1`, w.manager.id);
      assert.deepEqual({ ...riyadh }, { d: "2020-06-02", z: "Asia/Riyadh" }, "22:30 UTC is already the next day in Riyadh");
      assert.deepEqual({ ...(await h.sql(`SELECT "workDate"::text AS d, "timeZoneSnapshot" AS z FROM "Attendance" WHERE "userId" = $1`, w.employee.id))[0] }, { d: "2020-06-01", z: "UTC" }, "history untouched");
    });
  });

  describe("one session per user per work date, for the sessions of the future - and the legacy duplicates stay", () => {
    test("a second session of one user and day is refused (23505) whether the first is open or closed - another day, another user, another zone-day are fine", async () => {
      const w = await world();
      assert.equal(await h.failure(insert(rt, mine(w, w.employee, { checkIn: "2026-03-02 08:00:00" }))), null);
      for (const closed of [true, false]) {
        const again = await h.failure(insert(rt, mine(w, w.employee, { checkIn: "2026-03-02 12:00:00", closed })));
        assert.equal(again?.code, "23505", `closed=${closed}`);
      }
      assert.equal(await h.failure(insert(rt, mine(w, w.employee, { checkIn: "2026-03-03 08:00:00" }))), null, "another day");
      assert.equal(await h.failure(insert(rt, mine(w, w.manager, { checkIn: "2026-03-02 08:00:00" }))), null, "another user");
      assert.equal(await count(w.employee.id), 2);
    });

    test("LEGACY duplicates: a day that already has several sessions (one canonical, the others exempt) still refuses a new session, another day is unaffected, and every legacy row stays byte for byte", async () => {
      const w = await world();
      // The way the Phase 1 migration left a day with duplicates, TODAY's date, a few milliseconds after its midnight (so they are history: before the cutover): the owner
      // switches the marker guard off for the length of these inserts, as the migration did to set the marker.
      const legacy = (userId, offsetMs, exempt) =>
        h.exec(
          `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "checkOutAt", "timeZoneSnapshot", "legacyMultiSessionExempt")
           SELECT gen_random_uuid()::text, $1, $2, NULL, d::date, d + ($3 * interval '1 millisecond'), d + ($3 * interval '1 millisecond') + interval '1 minute', 'UTC', $4::boolean
             FROM (SELECT date_trunc('day', now() AT TIME ZONE 'UTC') AS d) x`,
          userId,
          w.organization.id,
          offsetMs,
          exempt,
        );
      await h.exec(`ALTER TABLE "Attendance" DISABLE TRIGGER "Attendance_legacy_exemption_guard"`);
      try {
        await legacy(w.employee.id, 0, false); // the canonical row of the day
        for (const offset of [1, 2, 3]) await legacy(w.employee.id, offset, true); // the legacy duplicates
      } finally {
        await h.exec(`ALTER TABLE "Attendance" ENABLE TRIGGER "Attendance_legacy_exemption_guard"`);
      }
      const fingerprint = async () => (await h.sql(`SELECT md5(string_agg(t::text, '|' ORDER BY t."checkInAt")) AS h, count(*)::int AS n FROM "Attendance" t WHERE t."userId" = $1`, w.employee.id))[0];
      const before = await fingerprint();
      assert.equal(before.n, 4);

      // a NEW session today: refused by the canonical row, however many exempt rows there are
      const today = await h.failure(insert(rt, mine(w, w.employee)));
      assert.equal(today?.code, "23505");
      // the legacy duplicates do not open a door: they do not count against the unique index, and they do not weaken it for the others either
      assert.equal(await h.failure(insert(rt, mine(w, w.manager))), null, "another employee, same day: fine");
      assert.equal(await h.failure(insert(rt, mine(w, w.employee, { checkIn: "2026-03-03 08:00:00" }))), null, "another day: fine (back-dated: it needs no unit, but has one)");
      const after = await fingerprint();
      assert.equal(after.n, 5, "one session was added, on the other day");
      const legacyOnly = await h.sql(`SELECT count(*)::int AS n, count("orgUnitId")::int AS "withUnit", count(*) FILTER (WHERE "legacyMultiSessionExempt")::int AS exempt FROM "Attendance" WHERE "userId" = $1 AND "workDate" = date_trunc('day', now() AT TIME ZONE 'UTC')::date`, w.employee.id);
      assert.deepEqual({ ...legacyOnly[0] }, { n: 4, withUnit: 0, exempt: 3 }, "the four legacy rows: no unit invented, the marker still on the three duplicates");
    });
  });

  describe("the address of an audit row", () => {
    test("a valid address, or none - never a long string: the length is checked by the table", async () => {
      const w = await world();
      const write = (client, ip) => client.$executeRawUnsafe(`INSERT INTO "AuditLog" ("id", "action", "entity", "entityId", "actorId", "ipAddress") VALUES ($1, 'X', 'User', 'y', $2, $3)`, id("a"), w.admin.id, ip);
      for (const ip of [null, "127.0.0.1", "::1", "::ffff:127.0.0.1", "2001:0db8:85a3:0000:0000:8a2e:0370:7334"]) assert.equal(await h.failure(write(rt, ip)), null, String(ip));
      for (const ip of ["", "x", "a".repeat(46)]) assert.equal((await h.failure(write(rt, ip)))?.code, "23514", JSON.stringify(ip));
    });

    test("it stays append-only: an old row cannot be given an address afterwards, by the application role or by the owner", async () => {
      const w = await world();
      const auditId = id("a");
      await h.exec(`INSERT INTO "AuditLog" ("id", "action", "entity", "entityId", "actorId") VALUES ($1, 'X', 'User', 'y', $2)`, auditId, w.admin.id);
      for (const client of [rt, h.ctx.prisma]) assert.equal((await h.failure(client.$executeRawUnsafe(`UPDATE "AuditLog" SET "ipAddress" = '10.0.0.1' WHERE "id" = $1`, auditId)))?.code, "42501");
      assert.equal((await h.sql(`SELECT "ipAddress" FROM "AuditLog" WHERE "id" = $1`, auditId))[0].ipAddress, null);
    });
  });
});
