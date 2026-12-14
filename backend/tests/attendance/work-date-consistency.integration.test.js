// An Attendance row's "workDate" must be the calendar date of its "checkInAt" in THE BUSINESS TIME ZONE OF THE INSTALLATION, and its
// "timeZoneSnapshot" must BE that zone (trigger "Attendance_work_date_consistency"). The zone is not brought by the writer: it is the
// one row of "SystemConfiguration" (migration business_time_zone), which the application role can read and cannot change. Without it
// the unique index on ("userId", "workDate") could be sidestepped by declaring another zone and a workDate that fits it.
//
// Every statement under test is run by the RESTRICTED application role, straight against the table (no service in between): the
// rule must hold for any writer. The business time zone is changed - as it would be in a deployment - by the MIGRATION role.
// Fixtures (users) are built by the migration role. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

describe("attendance: workDate and timeZoneSnapshot are consistent with the business time zone", () => {
  let rt; // the application role

  before(async () => {
    await h.start({ app: false });
    rt = h.runtimeClient();
  });
  after(() => h.stop());

  // Every test starts in the default business zone and may change it (and that is all it changes).
  const setZone = (zone) => h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = $1`, zone);
  beforeEach(() => setZone("UTC"));

  // A fresh employee per test: the unique index is per user and day, so tests never interfere.
  const employee = async () => (await h.createUser("EMPLOYEE")).id;
  // checkIn is a UTC timestamp ("2026-12-10 21:30:00"), workDate a date, zone the snapshot the ROW carries.
  const insert = (userId, { checkIn, workDate, zone, checkOut = null }, client = rt) =>
    client.$executeRawUnsafe(
      `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "workDate", "checkInAt", "checkOutAt", "timeZoneSnapshot", "createdAt")
       SELECT gen_random_uuid()::text, u."id", u."organizationId", u."orgUnitId", $2::date, $3::timestamp, $4::timestamp, $5, $3::timestamp FROM "User" u WHERE u."id" = $1`,
      userId,
      workDate,
      checkIn,
      checkOut,
      zone,
    );
  const count = async (userId) => (await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1`, userId))[0].n;
  const DATE_MISMATCH = /workDate must be the date of checkInAt in the time zone of timeZoneSnapshot/;
  const ZONE_MISMATCH = /timeZoneSnapshot must be the business time zone of the installation/;
  const FINAL = /workDate, checkInAt and timeZoneSnapshot of an existing session cannot be changed/;

  describe("1. the business zone and a correct workDate: accepted", () => {
    const cases = [
      ["UTC", "2026-12-10 09:00:00", "2026-12-10"],
      ["Asia/Riyadh", "2026-12-10 10:00:00", "2026-12-10"],
      ["America/New_York", "2026-12-10 15:00:00", "2026-12-10"],
      ["Asia/Kolkata", "2026-12-10 12:00:00", "2026-12-10"], // a half-hour offset (+05:30)
      ["Asia/Kathmandu", "2026-12-10 12:00:00", "2026-12-10"], // a 45-minute offset (+05:45)
    ];
    for (const [zone, checkIn, workDate] of cases) {
      test(`business zone ${zone}: ${checkIn} UTC -> ${workDate}`, async () => {
        await setZone(zone);
        const userId = await employee();
        assert.equal(await h.failure(insert(userId, { checkIn, workDate, zone })), null);
        assert.equal(await count(userId), 1);
      });
    }

    test("the service's own statement (the zone READ from SystemConfiguration in the same INSERT) is accepted: it goes through the trigger", async () => {
      await setZone("Asia/Riyadh");
      const userId = await employee();
      await rt.$executeRawUnsafe(
        `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "checkInAt", "workDate", "timeZoneSnapshot", "createdAt")
         SELECT gen_random_uuid()::text, u."id", u."organizationId", u."orgUnitId", (now() AT TIME ZONE 'UTC'), "hr_work_date"((now() AT TIME ZONE 'UTC'), c."businessTimeZone"), c."businessTimeZone", (now() AT TIME ZONE 'UTC')
           FROM "SystemConfiguration" c, "User" u WHERE c."id" = 1 AND u."id" = $1`,
        userId,
      );
      const [row] = await h.sql(`SELECT "timeZoneSnapshot" FROM "Attendance" WHERE "userId" = $1`, userId);
      assert.equal(row.timeZoneSnapshot, "Asia/Riyadh");
    });
  });

  describe("2. a workDate that does not match is refused (SQLSTATE 23514) and nothing is stored", () => {
    for (const [label, workDate] of [
      ["the day after", "2026-12-11"],
      ["the day before", "2026-12-09"],
      ["a date far away", "2020-01-01"],
    ]) {
      test(`${label}: ${workDate} for a check-in on 2026-12-10 in UTC`, async () => {
        const userId = await employee();
        const error = await h.failure(insert(userId, { checkIn: "2026-12-10 09:00:00", workDate, zone: "UTC" }));
        assert.equal(error?.code, "23514");
        assert.match(error.message, DATE_MISMATCH);
        assert.equal(await count(userId), 0);
      });
    }

    test("a row without a time zone snapshot is refused (the column is NOT NULL, and the rule cannot be skipped by omitting it)", async () => {
      const userId = await employee();
      const error = await h.failure(
        rt.$executeRawUnsafe(`INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt") VALUES (gen_random_uuid()::text, $1, '2026-12-10', '2026-12-10 09:00')`, userId),
      );
      assert.ok(["23502", "23514"].includes(error?.code), `refused (got ${error?.code})`);
      assert.equal(await count(userId), 0);
    });
  });

  describe("3. a correct workDate for ANOTHER zone than the business zone is refused (this is the loophole that the authoritative zone closes)", () => {
    test("the business zone is UTC; the row declares Asia/Riyadh and a workDate that is right for Riyadh: refused, nothing stored", async () => {
      const userId = await employee();
      // 21:30 UTC is already the NEXT day in Riyadh (UTC+3): the pair (zone, workDate) is consistent with itself, but it is not the policy
      const error = await h.failure(insert(userId, { checkIn: "2026-12-10 21:30:00", workDate: "2026-12-11", zone: "Asia/Riyadh" }));
      assert.equal(error?.code, "23514");
      assert.match(error.message, ZONE_MISMATCH);
      assert.equal(await count(userId), 0);
    });

    test("the other way round: the business zone is Asia/Riyadh; a row declaring UTC (with the UTC date) is refused", async () => {
      await setZone("Asia/Riyadh");
      const userId = await employee();
      const error = await h.failure(insert(userId, { checkIn: "2026-12-10 21:30:00", workDate: "2026-12-10", zone: "UTC" }));
      assert.equal(error?.code, "23514");
      assert.match(error.message, ZONE_MISMATCH);
      assert.equal(await count(userId), 0);
    });

    for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "America/New_York", "Mars/Olympus_Mons", "utc", "EST", ""]) {
      test(`declaring "${zone}" (a zone, a different spelling, an abbreviation, an unknown or an empty name) is refused whatever the workDate`, async () => {
        const userId = await employee();
        const [{ date }] = zone && !zone.startsWith("Mars") && zone !== "EST" ? await h.sql(`SELECT hr_work_date('2026-12-10 12:00'::timestamp, $1)::text AS date`, zone) : [{ date: "2026-12-10" }];
        const error = await h.failure(insert(userId, { checkIn: "2026-12-10 12:00:00", workDate: date, zone }));
        assert.equal(error?.code, "23514");
        assert.match(error.message, ZONE_MISMATCH);
        assert.equal(await count(userId), 0);
      });
    }

    test("THE DODGE IS CLOSED: a second session of the same day, declared in another zone with the date that zone gives, is refused", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-10 08:00:00", checkOut: "2026-12-10 09:00:00", workDate: "2026-12-10", zone: "UTC" });
      // Kiritimati is UTC+14: 12:00 UTC is 02:00 on the 11th there. Before the authoritative zone this passed both the old trigger and the unique index.
      const dodge = await h.failure(insert(userId, { checkIn: "2026-12-10 12:00:00", workDate: "2026-12-11", zone: "Pacific/Kiritimati" }));
      assert.equal(dodge?.code, "23514");
      assert.match(dodge.message, ZONE_MISMATCH);
      assert.equal(await count(userId), 1);
    });
  });

  describe("4. the authoritative zone cannot be changed by the application role, and only validly by the owner", () => {
    for (const [label, statement] of [
      ["UPDATE the zone", `UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Pacific/Kiritimati'`],
      ["INSERT a second row", `INSERT INTO "SystemConfiguration" ("id", "businessTimeZone") VALUES (2, 'UTC')`],
      ["DELETE the row", `DELETE FROM "SystemConfiguration"`],
      ["TRUNCATE the table", `TRUNCATE "SystemConfiguration"`],
    ]) {
      test(`the application role cannot ${label}: SQLSTATE 42501 (privilege), the zone is unchanged`, async () => {
        const error = await h.failure(rt.$executeRawUnsafe(statement));
        assert.equal(error?.code, "42501");
        assert.match(error.message, /permission denied for table/i);
        assert.equal((await h.sql(`SELECT "businessTimeZone" FROM "SystemConfiguration"`))[0].businessTimeZone, "UTC");
      });
    }

    test("the owner can change it, and the change is dated; a new session then follows the new zone", async () => {
      const [{ before }] = await h.sql(`SELECT "updatedAt"::text AS before FROM "SystemConfiguration"`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await setZone("Asia/Riyadh");
      const [{ zone, changed }] = await h.sql(`SELECT "businessTimeZone" AS zone, "updatedAt"::text <> $1 AS changed FROM "SystemConfiguration"`, before);
      assert.equal(zone, "Asia/Riyadh");
      assert.equal(changed, true);
      const userId = await employee();
      assert.equal(await h.failure(insert(userId, { checkIn: "2026-12-10 21:30:00", workDate: "2026-12-11", zone: "Asia/Riyadh" })), null);
    });

    for (const bad of ["utc", "asia/riyadh", "Mars/Olympus_Mons", "", "Asia/Riyadh ", "UTC+3", "+03:00"]) {
      test(`even the owner cannot set an invalid zone ("${bad}"): SQLSTATE 22023`, async () => {
        const error = await h.failure(h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = $1`, bad));
        assert.equal(error?.code, "22023");
        assert.equal((await h.sql(`SELECT "businessTimeZone" FROM "SystemConfiguration"`))[0].businessTimeZone, "UTC");
      });
    }

    test("it is a singleton for everybody: a second row is impossible, the row cannot be deleted (not even by the owner)", async () => {
      const second = await h.failure(h.exec(`INSERT INTO "SystemConfiguration" ("id", "businessTimeZone", "attendanceSnapshotsSince") VALUES (2, 'UTC', now())`));
      assert.equal(second?.code, "23514");
      assert.equal(second.constraint, "SystemConfiguration_singleton");
      const again = await h.failure(h.exec(`INSERT INTO "SystemConfiguration" ("id", "businessTimeZone", "attendanceSnapshotsSince") VALUES (1, 'UTC', now())`));
      assert.equal(again?.code, "23505");
      const deleted = await h.failure(h.exec(`DELETE FROM "SystemConfiguration"`));
      assert.equal(deleted?.code, "23514");
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "SystemConfiguration"`))[0].n, 1);
    });

    test("with NO configuration row (the owner disabled the guard and emptied it) no session can be written: the database never guesses a zone", async () => {
      const [{ since }] = await h.sql(`SELECT "attendanceSnapshotsSince" AS since FROM "SystemConfiguration"`); // restored below, exactly as it was
      await h.exec(`ALTER TABLE "SystemConfiguration" DISABLE TRIGGER "SystemConfiguration_guard"`);
      await h.exec(`DELETE FROM "SystemConfiguration"`);
      try {
        const userId = await employee();
        const error = await h.failure(insert(userId, { checkIn: "2026-12-10 09:00:00", workDate: "2026-12-10", zone: "UTC" }));
        assert.equal(error?.code, "23514");
        assert.match(error.message, /business time zone is not configured/);
        assert.equal(await count(userId), 0);
      } finally {
        await h.exec(`INSERT INTO "SystemConfiguration" ("id", "businessTimeZone", "attendanceSnapshotsSince") VALUES (1, 'UTC', $1::timestamp)`, since);
        await h.exec(`ALTER TABLE "SystemConfiguration" ENABLE TRIGGER "SystemConfiguration_guard"`);
      }
    });
  });

  describe("5. time zone boundaries and midnight (the business zone is set to the zone of each case)", () => {
    // [zone, check-in (UTC), the work date it must have]
    const boundaries = [
      ["UTC", "2026-12-10 00:00:00", "2026-12-10"], // exactly midnight
      ["UTC", "2026-12-10 23:59:59.999", "2026-12-10"],
      ["Asia/Riyadh", "2026-12-10 20:59:59.999", "2026-12-10"], // 23:59:59.999 in Riyadh
      ["Asia/Riyadh", "2026-12-10 21:00:00", "2026-12-11"], // exactly midnight in Riyadh
      ["America/New_York", "2026-12-10 04:59:59.999", "2026-12-09"], // 23:59:59.999 the evening before, UTC-5
      ["America/New_York", "2026-12-10 05:00:00", "2026-12-10"],
      ["Pacific/Kiritimati", "2026-12-09 10:00:00", "2026-12-10"], // UTC+14: the day ahead of UTC
      ["Pacific/Pago_Pago", "2026-12-10 10:59:59.999", "2026-12-09"], // UTC-11: the day behind UTC
      ["Europe/Berlin", "2026-10-24 22:30:00", "2026-10-25"], // CEST (+2) until the clocks go back on 2026-10-25
      ["Europe/Berlin", "2026-10-25 22:59:59.999", "2026-10-25"], // CET (+1) after it: 23:59:59.999
      ["Europe/Berlin", "2026-10-25 23:00:00", "2026-10-26"],
      ["America/New_York", "2026-03-08 06:59:59.999", "2026-03-08"], // 01:59:59.999 EST, one moment before the spring-forward
      ["America/New_York", "2026-03-08 07:00:00", "2026-03-08"], // 03:00 EDT
    ];
    for (const [zone, checkIn, workDate] of boundaries) {
      test(`${zone}: ${checkIn} UTC belongs to ${workDate}: accepted for it, refused for its neighbours`, async () => {
        await setZone(zone);
        const userId = await employee();
        const [neighbours] = await h.sql(`SELECT ($1::date - 1)::text AS before, ($1::date + 1)::text AS after`, workDate);
        for (const wrong of [neighbours.before, neighbours.after]) {
          const error = await h.failure(insert(userId, { checkIn, workDate: wrong, zone }));
          assert.equal(error?.code, "23514", `${wrong} must be refused`);
          assert.match(error.message, DATE_MISMATCH);
        }
        assert.equal(await count(userId), 0, "the refused attempts left nothing");
        assert.equal(await h.failure(insert(userId, { checkIn, workDate, zone })), null);
        assert.equal(await count(userId), 1);
      });
    }
  });

  describe("6. a closed same-day session still blocks a second one; the mismatch is no way around it", () => {
    test("the second session of the day is refused by the unique index (23505), whether the first is closed or not", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-10 08:00:00", checkOut: "2026-12-10 09:00:00", workDate: "2026-12-10", zone: "UTC" });
      const second = await h.failure(insert(userId, { checkIn: "2026-12-10 12:00:00", workDate: "2026-12-10", zone: "UTC" }));
      assert.equal(second?.code, "23505");
      assert.equal(second.key, '"userId", "workDate"');
      assert.equal(await count(userId), 1);
    });

    test("a second session of the same day under ANOTHER workDate is refused by the consistency rule", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-10 08:00:00", checkOut: "2026-12-10 09:00:00", workDate: "2026-12-10", zone: "UTC" });
      const dodge = await h.failure(insert(userId, { checkIn: "2026-12-10 12:00:00", workDate: "2026-12-11", zone: "UTC" }));
      assert.equal(dodge?.code, "23514");
      assert.match(dodge.message, DATE_MISMATCH);
      assert.equal(await count(userId), 1);
    });

    test("the open-session rule is unchanged: a second OPEN session on another day is refused (by its own index, and by the non-overlap rule: an open session runs to infinity)", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-10 08:00:00", workDate: "2026-12-10", zone: "UTC" });
      const error = await h.failure(insert(userId, { checkIn: "2026-12-11 08:00:00", workDate: "2026-12-11", zone: "UTC" }));
      // Two rules refuse it and PostgreSQL reports the first one it meets: the unique index "Attendance_one_open_per_user" (23505) or the exclusion constraint
      // "Attendance_no_overlap" (23P01). Either way nothing is stored, and the index is still there (asserted next), so the rule does not depend on the other.
      assert.ok(["23505", "23P01"].includes(error?.code), `refused with ${error?.code}`);
      const [{ n }] = await h.sql(`SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'Attendance_one_open_per_user' AND indexdef LIKE '%WHERE ("checkOutAt" IS NULL)%'`);
      assert.equal(n, 1, "the open-session index exists");
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1`, userId))[0].n, 1, "nothing was stored");
    });
  });

  describe("7. existing rows: closing and correcting work, re-dating does not (their date columns are final), and a later change of the zone leaves history alone", () => {
    async function oneSession(userId) {
      await insert(userId, { checkIn: "2026-12-10 08:00:00", checkOut: "2026-12-10 09:00:00", workDate: "2026-12-10", zone: "UTC" });
      return (await h.sql(`SELECT "id" FROM "Attendance" WHERE "userId" = $1`, userId))[0].id;
    }
    const stored = async (sessionId) => (await h.sql(`SELECT "workDate"::text AS "workDate", "checkInAt"::text AS "checkInAt", "timeZoneSnapshot", "checkOutAt"::text AS "checkOutAt" FROM "Attendance" WHERE "id" = $1`, sessionId))[0];

    test("closing or correcting a session (check-out, flags) is untouched by the rule", async () => {
      const sessionId = await oneSession(await employee());
      const error = await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = '2026-12-10 17:00', "autoClosed" = true, "correctedAt" = '2026-12-11 08:00' WHERE "id" = $1`, sessionId));
      assert.equal(error, null);
      assert.equal((await stored(sessionId)).checkOutAt, "2026-12-10 17:00:00");
    });

    test("moving a session to another work date, its check-in to another day, or its zone to another zone - even with the date that zone implies - is refused: the date columns are final", async () => {
      const sessionId = await oneSession(await employee());
      const before = await stored(sessionId);
      for (const change of [
        `"workDate" = '2026-12-11'`,
        `"checkInAt" = '2026-12-11 08:00'`,
        `"timeZoneSnapshot" = 'Asia/Riyadh'`, // 08:00 UTC is still the 10th in Riyadh: consistent with itself, but not the business zone
        `"timeZoneSnapshot" = 'Pacific/Pago_Pago', "workDate" = '2026-12-09'`, // 08:00 UTC is 21:00 on the 9th at UTC-11: a consistent re-dating
      ]) {
        // Since Phase 5 the application role has no UPDATE on these columns at all (42501, tested in tests/database/attendance-snapshot-integrity): these statements are made by the
        // OWNER, so that it is the trigger - the layer that holds for every other role - that is judged here, exactly as before.
        const error = await h.failure(h.ctx.prisma.$executeRawUnsafe(`UPDATE "Attendance" SET ${change} WHERE "id" = $1`, sessionId));
        assert.equal(error?.code, "23514", change);
        assert.match(error.message, FINAL, change);
      }
      assert.deepEqual(await stored(sessionId), before, "nothing changed");
    });

    test("a no-op assignment of the date columns is allowed (nothing changes, so nothing is checked)", async () => {
      const sessionId = await oneSession(await employee());
      assert.equal(await h.failure(h.ctx.prisma.$executeRawUnsafe(`UPDATE "Attendance" SET "workDate" = "workDate", "timeZoneSnapshot" = "timeZoneSnapshot" WHERE "id" = $1`, sessionId)), null);
    });

    test("changing the business zone later does not touch history: old sessions keep their snapshot, can still be closed, and cannot be re-dated into the new zone", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-10 21:30:00", workDate: "2026-12-10", zone: "UTC" }); // an OPEN historical session
      const [{ id: sessionId }] = await h.sql(`SELECT "id" FROM "Attendance" WHERE "userId" = $1`, userId);
      const before = await stored(sessionId);
      await setZone("Asia/Riyadh");
      assert.deepEqual(await stored(sessionId), before, "the history is exactly what it was");
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = '2026-12-10 22:30' WHERE "id" = $1`, sessionId)), null, "it can still be closed");
      // re-dating it into the NEW zone (21:30 UTC is the 11th in Riyadh) is refused, although the pair would be consistent with the new zone
      const redate = await h.failure(h.ctx.prisma.$executeRawUnsafe(`UPDATE "Attendance" SET "timeZoneSnapshot" = 'Asia/Riyadh', "workDate" = '2026-12-11' WHERE "id" = $1`, sessionId));
      assert.equal(redate?.code, "23514");
      assert.match(redate.message, FINAL);
      assert.equal((await stored(sessionId)).timeZoneSnapshot, "UTC");
      assert.equal((await stored(sessionId)).workDate, "2026-12-10");
    });
  });

  describe("8. concurrent inserts", () => {
    test("eight sessions of the same user and day at the same moment: exactly one is stored (unique index), the others get 23505", async () => {
      const userId = await employee();
      const clients = Array.from({ length: 8 }, () => h.runtimeClient()); // eight separate connections
      const results = await Promise.allSettled(
        clients.map((client, n) => insert(userId, { checkIn: `2026-12-12 ${String(8 + n).padStart(2, "0")}:00:00`, checkOut: `2026-12-12 ${String(8 + n).padStart(2, "0")}:30:00`, workDate: "2026-12-12", zone: "UTC" }, client)),
      );
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      const refused = results.filter((r) => r.status === "rejected");
      assert.equal(refused.length, 7);
      assert.ok(refused.every((r) => r.reason.meta?.code === "23505"), "every other attempt hit the unique index");
      assert.equal(await count(userId), 1);
    });

    test("eight concurrent attempts to dodge it - a MISMATCHED workDate, or ANOTHER zone - none is stored", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-13 07:00:00", checkOut: "2026-12-13 07:30:00", workDate: "2026-12-13", zone: "UTC" });
      const clients = Array.from({ length: 8 }, () => h.runtimeClient());
      const results = await Promise.allSettled(
        clients.map((client, n) =>
          n % 2 === 0
            ? insert(userId, { checkIn: `2026-12-13 ${String(8 + n).padStart(2, "0")}:00:00`, workDate: `2026-12-${14 + n}`, zone: "UTC" }, client) // a wrong date
            : insert(userId, { checkIn: `2026-12-13 ${String(8 + n).padStart(2, "0")}:00:00`, workDate: "2026-12-14", zone: "Pacific/Kiritimati" }, client), // another zone
        ),
      );
      assert.ok(results.every((r) => r.status === "rejected" && r.reason.meta?.code === "23514"), "every dodge was refused by the consistency rule");
      assert.equal(await count(userId), 1);
    });

    test("sessions of DIFFERENT users written at the same moment as the owner changes the zone: each is judged against one consistent zone (never a mixture)", async () => {
      const users = await Promise.all(Array.from({ length: 6 }, employee));
      const clients = users.map(() => h.runtimeClient());
      const owner = h.migrationClient("owner");
      const attempts = users.map((userId, n) =>
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, n * 5));
          // the row asks for Riyadh with the date Riyadh gives: it is right only once the owner's change has committed
          return h.failure(insert(userId, { checkIn: "2026-12-10 21:30:00", workDate: "2026-12-11", zone: "Asia/Riyadh" }, clients[n]));
        })(),
      );
      const change = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 12));
        await owner.$executeRawUnsafe(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'Asia/Riyadh'`);
      })();
      const outcomes = await Promise.all([...attempts, change]);
      for (const outcome of outcomes.slice(0, 6)) assert.ok(outcome === null || (outcome.code === "23514" && ZONE_MISMATCH.test(outcome.message)), `an accepted row, or a clean refusal: ${outcome?.message}`);
      for (const [n, userId] of users.entries()) assert.equal(await count(userId), outcomes[n] === null ? 1 : 0, "stored exactly when accepted");
      // once the change has committed, the very same request is accepted for everybody who was refused before it
      for (const [n, userId] of users.entries()) {
        if (outcomes[n] === null) continue;
        assert.equal(await h.failure(insert(userId, { checkIn: "2026-12-10 21:30:00", workDate: "2026-12-11", zone: "Asia/Riyadh" }, clients[n])), null);
        assert.equal(await count(userId), 1);
      }
    });
  });
});
