// THE SESSIONS OF ONE USER NEVER OVERLAP, enforced by PostgreSQL (exclusion constraint "Attendance_no_overlap", gist, extension btree_gist). A session is the range [checkInAt, checkOutAt):
// an OPEN session runs to infinity, back-to-back (check-out = the next check-in) is fine, a zero-length session overlaps nothing. The sessions that count are the ones that are not VOIDED and not
// the legacy extra sessions (legacyMultiSessionExempt). The one-session-per-workday index already refuses two sessions of ONE day, so an overlap needs sessions of DIFFERENT work dates:
// a session that crosses midnight, or a correction that stretches a session into the next day's. Every case here is proved by direct SQL, with the owner role AND with the restricted
// application role, and the API's answers to it are asserted (a correction: 400 INVALID_ATTENDANCE_INTERVAL; any other 23P01: 409 CONFLICT, never the database's text).
// Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const h = require("../support/db");

const OVERLAP = "Attendance_no_overlap";
// A WEEK of history: all of it is before the cutover of the unit snapshot ("attendanceSnapshotsSince" = the moment this schema was built), so a session of these days is a session
// of the HISTORY (the snapshot and module guards leave it alone) and every rule judged here is the non-overlap rule itself.
const D = (day, time) => `2026-11-${String(day).padStart(2, "0")} ${time}`;

describe("attendance: the sessions of one user never overlap (database)", () => {
  let rt; // the restricted application role

  before(async () => {
    await h.start();
    rt = h.runtimeClient("overlap");
  });
  after(h.stop);
  beforeEach(h.reset);

  const employee = () => h.createUser("EMPLOYEE");
  const nextId = () => randomUUID(); // a real UUID: the API's :id parameter is validated as one

  // A session of `userId` from `checkIn` to `checkOut` (null = open), written with `client` (the owner's by default) exactly as the service writes one: the work date is derived by the
  // database from the business time zone. `id` is returned so a test can name the session.
  async function insert(client, userId, checkIn, checkOut = null, { id = nextId() } = {}) {
    await client.$executeRawUnsafe(
      `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "checkInAt", "checkOutAt", "workDate", "timeZoneSnapshot")
       SELECT $1, $2, $3, $4, $5::timestamp, $6::timestamp, "hr_work_date"($5::timestamp, c."businessTimeZone"), c."businessTimeZone" FROM "SystemConfiguration" c WHERE c."id" = 1`,
      id,
      userId,
      h.ctx.organizationId,
      h.ctx.mainUnit.id,
      checkIn,
      checkOut,
    );
    return id;
  }
  const owner = () => h.ctx.prisma;
  const stored = async (userId) => (await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "userId" = $1`, userId))[0].n;
  const refusedByOverlap = (error, label = "") => {
    assert.ok(error, `${label}: refused`);
    assert.equal(error.code, "23P01", `${label}: exclusion_violation (${error.message})`);
    assert.match(error.message, new RegExp(OVERLAP), `${label}: names the constraint`);
  };

  describe("the constraint itself", () => {
    test("it is an exclusion constraint over the user and the session range, only for the sessions that count, and its extension is installed", async () => {
      const [row] = await h.sql(`SELECT contype::text AS type, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1 AND conrelid = '"Attendance"'::regclass`, OVERLAP);
      assert.equal(row?.type, "x", "an exclusion constraint");
      assert.match(row.def, /EXCLUDE USING gist/);
      assert.match(row.def, /"userId" WITH =/);
      assert.match(row.def, /tsrange\("checkInAt", COALESCE\("checkOutAt", 'infinity'::timestamp without time zone\), '\[\)'::text\) WITH &&/);
      assert.match(row.def, /WHERE \(\(\("voidedAt" IS NULL\) AND \(NOT "legacyMultiSessionExempt"\)\)\)/, "voided and legacy sessions do not take part");
      const [extension] = await h.sql(`SELECT extname FROM pg_extension WHERE extname = 'btree_gist'`);
      assert.equal(extension?.extname, "btree_gist");
    });

    test("it is NOT deferrable (a violation is refused by the statement itself, so ON CONFLICT DO NOTHING can answer it) and the other attendance rules are still there", async () => {
      const [row] = await h.sql(`SELECT condeferrable AS deferrable FROM pg_constraint WHERE conname = $1 AND conrelid = '"Attendance"'::regclass`, OVERLAP); // of THIS test's schema: every test file has one
      assert.equal(row.deferrable, false);
      const names = (await h.sql(`SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'Attendance'`)).map((r) => r.name);
      for (const name of ["Attendance_one_open_per_user", "Attendance_one_session_per_workdate", "Attendance_one_void_per_workdate", OVERLAP]) assert.ok(names.includes(name), `${name} exists`);
    });

    test("the restricted application role cannot drop or change it (it owns nothing)", async () => {
      const dropped = await h.failure(rt.$executeRawUnsafe(`ALTER TABLE "Attendance" DROP CONSTRAINT "${OVERLAP}"`));
      assert.equal(dropped?.code, "42501");
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = $1 AND conrelid = '"Attendance"'::regclass`, OVERLAP))[0].n, 1, "still there"); // THIS schema's table: other test files have schemas of their own
    });
  });

  // A night shift: the 10th 23:00 -> the 11th 02:00 (work date the 10th). Every other session below is of ANOTHER work date, which is what makes an overlap possible at all.
  for (const [who, client] of [
    ["the owner role", () => owner()],
    ["the restricted application role", () => rt],
  ]) {
    describe(`overlapping sessions of different work dates are refused (${who})`, () => {
      let user;
      beforeEach(async () => {
        user = await employee();
        await insert(client(), user.id, D(10, "23:00:00"), D(11, "02:00:00"));
      });

      test("a session of the NEXT work date that starts INSIDE it", async () => {
        refusedByOverlap(await h.failure(insert(client(), user.id, D(11, "01:00:00"), D(11, "03:00:00"))), "start inside");
        assert.equal(await stored(user.id), 1);
      });
      test("a session of the PREVIOUS work date that ends INSIDE it", async () => {
        refusedByOverlap(await h.failure(insert(client(), user.id, D(9, "22:00:00"), D(10, "23:30:00"))), "end inside");
      });
      test("a session that CONTAINS it", async () => {
        refusedByOverlap(await h.failure(insert(client(), user.id, D(9, "20:00:00"), D(11, "03:00:00"))), "contains");
      });
      test("a session of the same work date is still refused by the one-session-per-workday rule first (the older rule is unchanged)", async () => {
        const error = await h.failure(insert(client(), user.id, D(10, "08:00:00"), D(10, "09:00:00")));
        assert.equal(error?.code, "23505");
      });
      test("BACK TO BACK is fine: the next work date starts exactly when the night shift ended, and the previous one ended exactly when it began", async () => {
        await insert(client(), user.id, D(11, "02:00:00"), D(11, "03:00:00"));
        await insert(client(), user.id, D(9, "20:00:00"), D(10, "23:00:00"));
        assert.equal(await stored(user.id), 3);
      });
      test("a ZERO-LENGTH session overlaps nothing, not even a session that spans its instant", async () => {
        await insert(client(), user.id, D(11, "01:00:00"), D(11, "01:00:00"));
        assert.equal(await stored(user.id), 2);
      });
      test("ANOTHER user may work at the same time", async () => {
        const other = await employee();
        await insert(client(), other.id, D(10, "23:30:00"), D(11, "01:30:00"));
        assert.equal(await stored(other.id), 1);
      });
    });
  }

  describe("an OPEN session runs to infinity", () => {
    test("a later session of that user is refused - by the open-session index or by the overlap rule, whichever PostgreSQL meets first - and so is an earlier one that ends after it began", async () => {
      const user = await employee();
      await insert(owner(), user.id, D(10, "23:00:00"), null);
      const later = await h.failure(insert(owner(), user.id, D(11, "01:00:00"), D(11, "02:00:00")));
      refusedByOverlap(later, "a closed later session");
      const second = await h.failure(insert(owner(), user.id, D(12, "08:00:00"), null));
      assert.ok(["23505", "23P01"].includes(second?.code), `a second open session is refused (${second?.code})`);
      refusedByOverlap(await h.failure(insert(owner(), user.id, D(9, "22:00:00"), D(11, "00:00:00"))), "an earlier session that ends after the open one began");
      await insert(owner(), user.id, D(9, "20:00:00"), D(9, "21:00:00")); // one that ended before it began is fine
      assert.equal(await stored(user.id), 2);
    });

    test("closing the open session (what a check-out does) is allowed, and so is a LATER session afterwards", async () => {
      const user = await employee();
      const open = await insert(owner(), user.id, D(10, "23:00:00"), null);
      await owner().$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = $2::timestamp WHERE "id" = $1`, open, D(11, "00:30:00"));
      await insert(owner(), user.id, D(11, "01:00:00"), null);
      assert.equal(await stored(user.id), 2);
    });
  });

  describe("sessions that do not count do not take part", () => {
    test("a VOIDED session: the retry may start inside it (the accidental check-out and the immediate retry share a second)", async () => {
      const user = await employee();
      const first = await insert(owner(), user.id, D(12, "13:00:00"), null);
      await owner().$executeRawUnsafe(
        `UPDATE "Attendance" SET "checkOutAt" = $2::timestamp, "voidedAt" = $2::timestamp, "voidReason" = 'ACCIDENTAL_CHECK_OUT' WHERE "id" = $1`,
        first,
        D(12, "13:00:05"),
      );
      await insert(owner(), user.id, D(12, "13:00:03"), D(12, "14:00:00")); // starts INSIDE the voided session
      // ... and an ordinary session of ANOTHER work date still cannot overlap the retry
      refusedByOverlap(await h.failure(insert(owner(), user.id, D(11, "23:00:00"), D(12, "13:30:00"))), "overlapping the retry");
      assert.equal(await stored(user.id), 2);
    });

    test("a LEGACY extra session (legacyMultiSessionExempt, from before the one-session-per-day rule) does not take part: two of them may overlap", async () => {
      const user = await employee();
      // the guard that stops NEW data from carrying the legacy marker is stepped around for this one transaction, the way a data repair would
      await owner().$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE "Attendance" DISABLE TRIGGER "Attendance_legacy_exemption_guard"`);
        try {
          for (const [from, to] of [
            [D(5, "09:00:00"), D(5, "12:00:00")],
            [D(5, "10:00:00"), D(5, "13:00:00")],
          ]) {
            await tx.$executeRawUnsafe(
              `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "checkInAt", "checkOutAt", "workDate", "timeZoneSnapshot", "legacyMultiSessionExempt")
               SELECT $1, $2, $3, $4, $5::timestamp, $6::timestamp, "hr_work_date"($5::timestamp, c."businessTimeZone"), c."businessTimeZone", true FROM "SystemConfiguration" c WHERE c."id" = 1`,
              nextId(),
              user.id,
              h.ctx.organizationId,
              h.ctx.mainUnit.id,
              from,
              to,
            );
          }
        } finally {
          await tx.$executeRawUnsafe(`ALTER TABLE "Attendance" ENABLE TRIGGER "Attendance_legacy_exemption_guard"`);
        }
      });
      assert.equal(await stored(user.id), 2, "both legacy sessions were stored");
    });
  });

  describe("a correction that stretches a session into the next one", () => {
    test("UPDATE is refused with the owner role and with the restricted role; stretching it up to the next check-in is fine", async () => {
      for (const [label, client] of [
        ["owner", owner()],
        ["application role", rt],
      ]) {
        const user = await employee();
        const first = await insert(owner(), user.id, D(13, "20:00:00"), D(13, "21:00:00"));
        await insert(owner(), user.id, D(14, "01:00:00"), D(14, "02:00:00"));
        const refused = await h.failure(client.$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = $2::timestamp, "correctedAt" = now() WHERE "id" = $1`, first, D(14, "01:30:00")));
        refusedByOverlap(refused, `${label}: stretched into the next session`);
        const ok = await h.failure(client.$executeRawUnsafe(`UPDATE "Attendance" SET "checkOutAt" = $2::timestamp, "correctedAt" = now() WHERE "id" = $1`, first, D(14, "01:00:00")));
        assert.equal(ok, null, `${label}: up to the moment the next one starts is fine`);
      }
    });
  });

  describe("the statement the service uses to check in: INSERT ... ON CONFLICT DO NOTHING", () => {
    test("an overlapping session is answered with NO ROW and no error (the service then explains the refusal), and nothing is stored", async () => {
      const user = await employee();
      await insert(owner(), user.id, D(10, "23:00:00"), D(11, "02:00:00"));
      for (const [label, client] of [
        ["owner", owner()],
        ["application role", rt],
      ]) {
        const rows = await client.$queryRawUnsafe(
          `INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "checkInAt", "workDate", "timeZoneSnapshot")
           SELECT $1, $2, $3, $4, $5::timestamp, "hr_work_date"($5::timestamp, c."businessTimeZone"), c."businessTimeZone" FROM "SystemConfiguration" c WHERE c."id" = 1
           ON CONFLICT DO NOTHING RETURNING "id"`,
          nextId(),
          user.id,
          h.ctx.organizationId,
          h.ctx.mainUnit.id,
          D(11, "01:00:00"),
        );
        assert.deepEqual(rows, [], `${label}: no row`);
      }
      assert.equal(await stored(user.id), 1);
    });

    test("through the API: a check-in that would fall inside a stored session (data only a privileged writer can make: a check-out in the future) is a clean 409 and stores nothing", async () => {
      const user = await employee();
      // yesterday 23:00 -> tomorrow: the work date is yesterday's, so the one-session-per-day rule does not apply to today's check-in; only the overlap rule does
      const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      await insert(owner(), user.id, `${yesterday} 23:00:00`, `${tomorrow} 23:00:00`);
      const res = await h.req(user, "post", "/api/attendance/check-in");
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.ok(["CONFLICT", "ALREADY_RECORDED_FOR_DATE", "ALREADY_CHECKED_IN"].includes(res.body.error.code), res.body.error.code);
      assert.equal(await stored(user.id), 1, "nothing was stored");
    });
  });

  describe("what the API answers", () => {
    test("a correction that would overlap the next session: 400 INVALID_ATTENDANCE_INTERVAL (the service looks first), and nothing changes", async () => {
      const admin = await h.createUser("ADMIN");
      const user = await employee();
      const first = await insert(owner(), user.id, D(13, "20:00:00"), D(13, "21:00:00"));
      await insert(owner(), user.id, D(14, "01:00:00"), D(14, "02:00:00"));
      const res = await h.req(admin, "patch", `/api/attendance/${first}`, { checkOutAt: "2026-11-14T01:30:00Z", reason: "A correction that reaches into the next day" });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "INVALID_ATTENDANCE_INTERVAL");
      const [row] = await h.sql(`SELECT "checkOutAt", "correctedAt" FROM "Attendance" WHERE "id" = $1`, first);
      assert.equal(row.checkOutAt.toISOString(), "2026-11-13T21:00:00.000Z");
      assert.equal(row.correctedAt, null);
    });

    test("the RACE the service's own look cannot see - a session of the next day that appears between the look and the UPDATE - is refused by the database and answered the same: 400 INVALID_ATTENDANCE_INTERVAL, with no audit row and no change", async () => {
      const admin = await h.createUser("ADMIN");
      const user = await employee();
      const first = await insert(owner(), user.id, D(13, "20:00:00"), D(13, "21:00:00"));
      // The session that the other writer would commit in between is created BY the UPDATE itself (a test trigger, in the same transaction, right before the row is changed):
      // the service's look at "the next session" found nothing, and the database finds the overlap.
      await h.exec(`CREATE FUNCTION test_race_insert() RETURNS trigger AS $$ BEGIN
          IF NEW."id" = '${first}' AND NEW."checkOutAt" IS DISTINCT FROM OLD."checkOutAt" THEN
            INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "checkInAt", "checkOutAt", "workDate", "timeZoneSnapshot")
            SELECT 'ovl-raced', OLD."userId", OLD."organizationId", OLD."orgUnitId", '2026-11-14 01:00:00'::timestamp, '2026-11-14 02:00:00'::timestamp,
                   "hr_work_date"('2026-11-14 01:00:00'::timestamp, c."businessTimeZone"), c."businessTimeZone" FROM "SystemConfiguration" c WHERE c."id" = 1;
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`);
      await h.exec(`CREATE TRIGGER test_race_insert BEFORE UPDATE ON "Attendance" FOR EACH ROW EXECUTE FUNCTION test_race_insert()`);
      let res;
      try {
        res = await h.req(admin, "patch", `/api/attendance/${first}`, { checkOutAt: "2026-11-14T01:30:00Z", reason: "A correction racing a check-in" });
      } finally {
        await h.exec(`DROP TRIGGER test_race_insert ON "Attendance"`);
        await h.exec(`DROP FUNCTION test_race_insert()`);
      }
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "INVALID_ATTENDANCE_INTERVAL");
      assert.ok(!/Attendance_no_overlap|constraint|exclusion|SELECT|INSERT/i.test(JSON.stringify(res.body)), "no database text in the answer");
      const [row] = await h.sql(`SELECT "checkOutAt", "correctedAt" FROM "Attendance" WHERE "id" = $1`, first);
      assert.equal(row.checkOutAt.toISOString(), "2026-11-13T21:00:00.000Z", "the session is unchanged");
      assert.equal(row.correctedAt, null);
      assert.equal(await stored(user.id), 1, "the raced session was rolled back with the rest");
      assert.equal(
        (await h.sql(`SELECT count(*)::int AS n FROM "AuditLog" WHERE "entity" = 'Attendance' AND "entityId" = $1 AND "action" = 'ATTENDANCE_CORRECTED'`, first))[0].n,
        0,
        "no audit row says it succeeded",
      );
    });

    test("data the API creates never violates it: sessions of several users through check-in / check-out leave no overlap", async () => {
      const staff = await Promise.all([employee(), employee(), employee()]);
      for (const user of staff) {
        assert.equal((await h.req(user, "post", "/api/attendance/check-in")).status, 201);
        assert.equal((await h.req(user, "post", "/api/attendance/check-out")).status, 200);
      }
      const [{ n }] = await h.sql(
        `SELECT count(*)::int AS n FROM "Attendance" a JOIN "Attendance" b ON a."userId" = b."userId" AND a."id" < b."id" AND a."voidedAt" IS NULL AND b."voidedAt" IS NULL
          AND NOT a."legacyMultiSessionExempt" AND NOT b."legacyMultiSessionExempt"
          AND tsrange(a."checkInAt", COALESCE(a."checkOutAt", 'infinity'::timestamp), '[)') && tsrange(b."checkInAt", COALESCE(b."checkOutAt", 'infinity'::timestamp), '[)')`,
      );
      assert.equal(n, 0);
    });
  });

  describe("src/utils/toAppError: an exclusion violation is a CONFLICT, never a 500 and never the database's text", () => {
    const { toAppError } = require(path.join(h.ROOT, "src", "utils", "toAppError.js"));
    const LEAKS = /Attendance_no_overlap|exclusion|PostgresError|23P01|INSERT|userId|\$1/i;

    test("a MODEL call refused by the constraint (Prisma wraps it in an error that has the SQLSTATE only in its text)", async () => {
      const user = await employee();
      await insert(owner(), user.id, D(10, "23:00:00"), D(11, "02:00:00"));
      let error;
      try {
        await h.ctx.prisma.attendance.create({
          data: {
            userId: user.id,
            organizationId: h.ctx.organizationId,
            orgUnitId: h.ctx.mainUnit.id,
            workDate: new Date("2026-11-11T00:00:00Z"),
            timeZoneSnapshot: "UTC",
            checkInAt: new Date("2026-11-11T01:00:00Z"),
            checkOutAt: new Date("2026-11-11T03:00:00Z"),
          },
        });
      } catch (err) {
        error = err;
      }
      assert.ok(error, "the database refused it");
      const mapped = toAppError(error);
      assert.ok(mapped, "it is classified, so not a generic 500");
      assert.equal(mapped.status, 409);
      assert.equal(mapped.code, "CONFLICT");
      assert.doesNotMatch(mapped.message, LEAKS, "the message is ours");
    });

    test("a RAW statement refused by the constraint (Prisma reports P2010 with the SQLSTATE in meta.code)", async () => {
      const user = await employee();
      await insert(owner(), user.id, D(10, "23:00:00"), D(11, "02:00:00"));
      let error;
      try {
        await insert(owner(), user.id, D(11, "01:00:00"), D(11, "03:00:00"));
      } catch (err) {
        error = err;
      }
      assert.ok(error);
      const mapped = toAppError(error);
      assert.equal(mapped?.status, 409);
      assert.equal(mapped?.code, "CONFLICT");
      assert.doesNotMatch(mapped.message, LEAKS);
    });

    test("the mapping is pure and never throws: a synthetic error with the SQLSTATE, a P2010 with meta.code, and unrelated errors stay as they were", () => {
      const synthetic = Object.assign(new Error('Raw query failed. PostgresError { code: "23P01", message: "conflicting key value violates exclusion constraint \\"Attendance_no_overlap\\"" }'), {
        name: "PrismaClientUnknownRequestError",
      });
      assert.equal(toAppError(synthetic)?.status, 409);
      assert.equal(toAppError(Object.assign(new Error("x"), { code: "P2010", meta: { code: "23P01", message: "conflicting key value" } }))?.status, 409);
      assert.equal(toAppError(Object.assign(new Error("x"), { code: "P2010", meta: { code: "23514" } })), null, "another SQLSTATE is not swallowed into a conflict");
      assert.equal(toAppError(new Error("something else")), null, "an unclassified error stays unexpected (500)");
    });
  });
});
