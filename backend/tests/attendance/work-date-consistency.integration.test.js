// An Attendance row's "workDate" must be the calendar date of its "checkInAt" in the time zone of its "timeZoneSnapshot" (trigger
// "Attendance_work_date_consistency", migration attendance_work_date_consistency). Without it, the unique index on
// ("userId", "workDate") could be sidestepped by writing a second session of the same day under another workDate.
//
// Every statement under test is run by the RESTRICTED application role, straight against the table (no service in between):
// the rule must hold for any writer. Fixtures (users) are built by the migration role. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const h = require("../support/db");

describe("attendance: workDate is consistent with checkInAt and the time zone snapshot", () => {
  let rt; // the application role

  before(async () => {
    await h.start({ app: false });
    rt = h.runtimeClient();
  });
  after(() => h.stop());

  // A fresh employee per test: the unique index is per user and day, so tests never interfere.
  const employee = async () => (await h.createUser("EMPLOYEE")).id;
  // checkIn is a UTC timestamp ("2026-12-10 21:30:00"), workDate a date, zone an IANA name.
  const insert = (userId, { checkIn, workDate, zone, checkOut = null }, client = rt) =>
    client.$executeRawUnsafe(
      `INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt", "checkOutAt", "timeZoneSnapshot", "createdAt")
       VALUES (gen_random_uuid()::text, $1, $2::date, $3::timestamp, $4::timestamp, $5, $3::timestamp)`,
      userId,
      workDate,
      checkIn,
      checkOut,
      zone,
    );
  const count = async (userId) => (await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1`, userId))[0].n;
  const MISMATCH = /workDate must be the date of checkInAt in the time zone of timeZoneSnapshot/;

  describe("1. a correct workDate and time zone is accepted", () => {
    const cases = [
      ["UTC", "2026-12-10 09:00:00", "2026-12-10"],
      ["Asia/Riyadh", "2026-12-10 10:00:00", "2026-12-10"],
      ["America/New_York", "2026-12-10 15:00:00", "2026-12-10"],
      ["Asia/Kolkata", "2026-12-10 12:00:00", "2026-12-10"], // a half-hour offset (+05:30)
      ["Asia/Kathmandu", "2026-12-10 12:00:00", "2026-12-10"], // a 45-minute offset (+05:45)
    ];
    for (const [zone, checkIn, workDate] of cases) {
      test(`${zone}: ${checkIn} UTC -> ${workDate}`, async () => {
        const userId = await employee();
        assert.equal(await h.failure(insert(userId, { checkIn, workDate, zone })), null);
        assert.equal(await count(userId), 1);
      });
    }

    test("the service's own statement (hr_work_date of the database clock, the company time zone) is accepted: it goes through the trigger", async () => {
      const userId = await employee();
      await rt.$executeRawUnsafe(
        `INSERT INTO "Attendance" ("id", "userId", "checkInAt", "workDate", "timeZoneSnapshot", "createdAt")
         VALUES (gen_random_uuid()::text, $1, (now() AT TIME ZONE 'UTC'), "hr_work_date"((now() AT TIME ZONE 'UTC'), 'Asia/Riyadh'), 'Asia/Riyadh', (now() AT TIME ZONE 'UTC'))`,
        userId,
      );
      assert.equal(await count(userId), 1);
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
        assert.match(error.message, MISMATCH);
        assert.equal(await count(userId), 0);
      });
    }

    test("a date that is right for ANOTHER zone than the snapshot says is refused", async () => {
      const userId = await employee();
      // 21:30 UTC is already the next day in Riyadh (UTC+3), but the row claims UTC
      const error = await h.failure(insert(userId, { checkIn: "2026-12-10 21:30:00", workDate: "2026-12-11", zone: "UTC" }));
      assert.equal(error?.code, "23514");
      assert.equal(await count(userId), 0);
    });

    test("an unknown time zone is refused (hr_work_date does not know it): nothing is stored", async () => {
      const userId = await employee();
      const error = await h.failure(insert(userId, { checkIn: "2026-12-10 09:00:00", workDate: "2026-12-10", zone: "Mars/Olympus_Mons" }));
      assert.equal(error?.code, "22023", "invalid_parameter_value");
      assert.equal(await count(userId), 0);
    });

    test("a row without a time zone snapshot is refused (the column is NOT NULL, and the rule cannot be skipped by omitting it)", async () => {
      const userId = await employee();
      const error = await h.failure(
        rt.$executeRawUnsafe(`INSERT INTO "Attendance" ("id", "userId", "workDate", "checkInAt") VALUES (gen_random_uuid()::text, $1, '2026-12-10', '2026-12-10 09:00')`, userId),
      );
      assert.ok(["23502", "23514"].includes(error?.code), `refused (got ${error?.code})`);
      assert.equal(await count(userId), 0);
    });
  });

  describe("3. time zone boundaries and midnight", () => {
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
        const userId = await employee();
        const [neighbours] = await h.sql(`SELECT ($1::date - 1)::text AS before, ($1::date + 1)::text AS after`, workDate);
        for (const wrong of [neighbours.before, neighbours.after]) {
          const error = await h.failure(insert(userId, { checkIn, workDate: wrong, zone }));
          assert.equal(error?.code, "23514", `${wrong} must be refused`);
        }
        assert.equal(await count(userId), 0, "the refused attempts left nothing");
        assert.equal(await h.failure(insert(userId, { checkIn, workDate, zone })), null);
        assert.equal(await count(userId), 1);
      });
    }
  });

  describe("4. a closed same-day session still blocks a second one; the mismatch is no way around it", () => {
    test("the second session of the day is refused by the unique index (23505), whether the first is closed or not", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-10 08:00:00", checkOut: "2026-12-10 09:00:00", workDate: "2026-12-10", zone: "UTC" });
      const second = await h.failure(insert(userId, { checkIn: "2026-12-10 12:00:00", workDate: "2026-12-10", zone: "UTC" }));
      assert.equal(second?.code, "23505");
      assert.equal(second.key, '"userId", "workDate"');
      assert.equal(await count(userId), 1);
    });

    test("THE LOOPHOLE IS CLOSED: a second session of the same day under ANOTHER workDate is refused by the consistency rule", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-10 08:00:00", checkOut: "2026-12-10 09:00:00", workDate: "2026-12-10", zone: "UTC" });
      // before this migration the unique index alone accepted this: it only compares workDate values
      const dodge = await h.failure(insert(userId, { checkIn: "2026-12-10 12:00:00", workDate: "2026-12-11", zone: "UTC" }));
      assert.equal(dodge?.code, "23514");
      assert.match(dodge.message, MISMATCH);
      assert.equal(await count(userId), 1);
    });

    test("the open-session rule is unchanged: a second OPEN session on another day is refused by its own index", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-10 08:00:00", workDate: "2026-12-10", zone: "UTC" });
      const error = await h.failure(insert(userId, { checkIn: "2026-12-11 08:00:00", workDate: "2026-12-11", zone: "UTC" }));
      assert.equal(error?.code, "23505");
      assert.equal(error.key, '"userId"');
    });
  });

  describe("5. changing an existing row", () => {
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

    test("moving a session to another work date, or its check-in to another day, or changing the zone to one that disagrees, is refused", async () => {
      const sessionId = await oneSession(await employee());
      const before = await stored(sessionId);
      for (const change of [
        `"workDate" = '2026-12-11'`,
        `"checkInAt" = '2026-12-11 08:00'`,
        `"timeZoneSnapshot" = 'Asia/Riyadh', "checkInAt" = '2026-12-10 22:00'`,
        `"timeZoneSnapshot" = 'Pacific/Pago_Pago'`, // 08:00 UTC is 21:00 on the 9th at UTC-11: the stored workDate (the 10th) disagrees
      ]) {
        const error = await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET ${change} WHERE "id" = $1`, sessionId));
        assert.equal(error?.code, "23514", change);
      }
      assert.deepEqual(await stored(sessionId), before, "nothing changed");
    });

    test("a change that keeps the row consistent is allowed (the same value, or a new zone together with the date it implies)", async () => {
      const sessionId = await oneSession(await employee());
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET "workDate" = "workDate" WHERE "id" = $1`, sessionId)), null);
      assert.equal(await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET "timeZoneSnapshot" = 'Asia/Riyadh' WHERE "id" = $1`, sessionId)), null, "08:00 UTC is still 2026-12-10 in Riyadh");
    });
  });

  describe("7. concurrent inserts", () => {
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

    test("eight concurrent attempts to dodge it with a MISMATCHED workDate: none is stored", async () => {
      const userId = await employee();
      await insert(userId, { checkIn: "2026-12-13 07:00:00", checkOut: "2026-12-13 07:30:00", workDate: "2026-12-13", zone: "UTC" });
      const clients = Array.from({ length: 8 }, () => h.runtimeClient());
      const results = await Promise.allSettled(
        clients.map((client, n) => insert(userId, { checkIn: `2026-12-13 ${String(8 + n).padStart(2, "0")}:00:00`, checkOut: `2026-12-13 ${String(8 + n).padStart(2, "0")}:30:00`, workDate: `2026-12-${14 + n}`, zone: "UTC" }, client)),
      );
      assert.ok(results.every((r) => r.status === "rejected" && r.reason.meta?.code === "23514"), "every dodge was refused by the consistency rule");
      assert.equal(await count(userId), 1);
    });
  });
});
