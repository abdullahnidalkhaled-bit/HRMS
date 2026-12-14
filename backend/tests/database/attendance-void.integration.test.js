// THE ACCIDENTAL CHECK-OUT, as PostgreSQL enforces it (Phase 10). A session that its employee closed within SystemConfiguration.accidentalCheckoutSeconds - INCLUSIVE, to the
// MILLISECOND - is VOIDED by that very check-out: the row stays as an audit record. The rules below are the database's, whoever writes (the owner, the restricted application
// role): the exact boundary, the threshold and its range, what can and cannot be voided, the immutability and permanence of a voided row, the two partial unique indexes that make
// "one void, so one retry, per user and work date" a fact, and the privileges of the application role. The clock cannot be pinned through the API, so the boundary is proved here,
// by direct SQL with fixed instants. Needs TEST_DATABASE_URL (see README, "Testing").
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("../support/db");

const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
// A fixed instant inside a day, later than the cutover of the snapshots (the schema of a test is built "now"): a NEW session in every respect.
const T = "2027-03-10 09:00:00";

const ONLY_ACCIDENTAL = /Only an accidental \(very short\) session can be voided/;
const ONLY_AT_CHECK_OUT = /Only the check-out of an open session can void it/;
const IMMUTABLE = /voided attendance session is immutable/;
const PERMANENT = /voided attendance session is an audit record and cannot be deleted/;

describe("accidental check-out: what the database enforces", () => {
  let rt; // the restricted application role
  let w; // { organization, unit }

  before(async () => {
    await h.start({ app: false });
    rt = h.runtimeClient("void-rt");
  });
  after(() => h.stop());
  beforeEach(async () => {
    await h.truncateTables(`"AuditLog", "Attendance", "User", "OrgUnit", "Organization"`);
    await h.exec(`UPDATE "SystemConfiguration" SET "businessTimeZone" = 'UTC', "accidentalCheckoutSeconds" = 10`);
    w = await h.createOrganization(`Org ${id("o")}`, "HQ"); // operational, with the ATTENDANCE module available
  });

  const employee = () => h.createUser("EMPLOYEE", w.unit.id, { organizationId: w.organization.id });
  const manager = () => h.createUser("MANAGER", w.unit.id, { organizationId: w.organization.id });

  // A session written the way the service writes it (the snapshot complete and current). `out`: a Postgres interval literal ("5 seconds") closes it at check-in + out.
  // `voided`: also writes voidedAt / voidReason (a direct INSERT of a voided row). `extra`: more columns, as { "autoClosed": "true" }.
  async function insertSession(client, user, at = T, { out = null, voided = false, extra = {} } = {}) {
    const sid = id("att");
    const cols = ['"id"', '"userId"', '"organizationId"', '"orgUnitId"', '"workDate"', '"checkInAt"', '"timeZoneSnapshot"'];
    const vals = ["$1", "$2", "$3", "$4", `"hr_work_date"($5::timestamp, c."businessTimeZone")`, "$5::timestamp", `c."businessTimeZone"`];
    if (out) {
      cols.push('"checkOutAt"');
      vals.push(`$5::timestamp + interval '${out}'`);
    }
    if (voided) {
      cols.push('"voidedAt"', '"voidReason"');
      vals.push("$5::timestamp", "'ACCIDENTAL_CHECK_OUT'");
    }
    for (const [column, value] of Object.entries(extra)) {
      cols.push(`"${column}"`);
      vals.push(value);
    }
    await client.$executeRawUnsafe(
      `INSERT INTO "Attendance" (${cols.join(", ")}) SELECT ${vals.join(", ")} FROM "SystemConfiguration" c WHERE c."id" = 1`,
      sid,
      user.id,
      w.organization.id,
      w.unit.id,
      at,
    );
    return sid;
  }
  const open = (user, at = T, client = h.ctx.prisma) => insertSession(client, user, at);

  // The check-out of an open session: closed at check-in + `offset`; with `voided` the same statement voids it (what the service's check-out does).
  const close = (sid, offset, { voided = false, set = "", client = h.ctx.prisma } = {}) =>
    client.$executeRawUnsafe(
      `UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + $2::interval${voided ? `, "voidedAt" = "checkInAt" + $2::interval, "voidReason" = 'ACCIDENTAL_CHECK_OUT'` : ""}${set} WHERE "id" = $1`,
      sid,
      offset,
    );
  const row = async (sid) => (await h.sql(`SELECT "checkInAt", "checkOutAt", "voidedAt", "voidReason", "autoClosed", "correctedAt" FROM "Attendance" WHERE "id" = $1`, sid))[0];
  const exists = async (sid) => (await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "id" = $1`, sid))[0].n === 1;
  const setThreshold = (seconds) => h.exec(`UPDATE "SystemConfiguration" SET "accidentalCheckoutSeconds" = ${seconds}`);

  // a refusal by a trigger of the database: SQLSTATE 23514 and the message of the rule
  function refusedBy(error, pattern, label = "") {
    assert.ok(error, `refused ${label}`);
    assert.equal(error.code, "23514", `${label}: ${error.message}`);
    assert.match(error.message, pattern, label);
  }
  // a refusal by a CHECK constraint: 23514 and the constraint's name
  function refusedByCheck(error, name, label = "") {
    assert.ok(error, `refused ${label}`);
    assert.equal(error.code, "23514", `${label}: ${error.message}`);
    assert.equal(error.constraint, name, `${label}: ${error.message}`);
  }

  describe("the boundary: inclusive, to the millisecond", () => {
    test("a check-out at EXACTLY check-in + 10.000 s may be voided", async () => {
      const sid = await open(await employee());
      assert.equal(await h.failure(close(sid, "10.000 seconds", { voided: true })), null);
      const r = await row(sid);
      assert.equal(r.voidReason, "ACCIDENTAL_CHECK_OUT");
      assert.ok(r.voidedAt);
      assert.equal(r.checkOutAt.getTime() - r.checkInAt.getTime(), 10_000);
    });

    test("a check-out at check-in + 10.001 s may NOT be voided: refused (23514, Attendance_void_only_accidental), the session stays open", async () => {
      const sid = await open(await employee());
      refusedBy(await h.failure(close(sid, "10.001 seconds", { voided: true })), ONLY_ACCIDENTAL);
      const r = await row(sid);
      assert.equal(r.checkOutAt, null, "the refused statement changed nothing");
      assert.equal(r.voidedAt, null);
    });

    test("... and the SAME check-out at 10.001 s closes the session as an ordinary one", async () => {
      const sid = await open(await employee());
      assert.equal(await h.failure(close(sid, "10.001 seconds")), null);
      const r = await row(sid);
      assert.equal(r.checkOutAt.getTime() - r.checkInAt.getTime(), 10_001);
      assert.equal(r.voidedAt, null);
      assert.equal(r.voidReason, null);
    });

    test("every shorter session may be voided: 0 s (check-out at the check-in instant), 1 ms, 9.999 s", async () => {
      for (const offset of ["0 seconds", "0.001 seconds", "9.999 seconds"]) {
        const sid = await open(await employee());
        assert.equal(await h.failure(close(sid, offset, { voided: true })), null, offset);
        assert.ok((await row(sid)).voidedAt, offset);
      }
    });

    test("milliseconds are the precision: the value is compared as the column holds it (timestamp(3)) - 10.0004 s is 10.000 (voids), 10.0006 s is 10.001 (does not)", async () => {
      const a = await open(await employee());
      assert.equal(await h.failure(close(a, "10.0004 seconds", { voided: true })), null, "rounds to 10.000 s");
      assert.equal((await row(a)).checkOutAt.getTime() - (await row(a)).checkInAt.getTime(), 10_000);
      const b = await open(await employee());
      refusedBy(await h.failure(close(b, "10.0006 seconds", { voided: true })), ONLY_ACCIDENTAL, "rounds to 10.001 s");
    });

    test("the boundary moves with a check-in that has milliseconds of its own: 09:00:00.250 + 10.000 s voids, + 10.001 s does not", async () => {
      const a = await open(await employee(), "2027-03-10 09:00:00.250");
      assert.equal(await h.failure(close(a, "10.000 seconds", { voided: true })), null);
      const b = await open(await employee(), "2027-03-10 09:00:00.250");
      refusedBy(await h.failure(close(b, "10.001 seconds", { voided: true })), ONLY_ACCIDENTAL);
    });
  });

  describe("the threshold is data of the database (SystemConfiguration.accidentalCheckoutSeconds), bounded 1..60", () => {
    test("with 30: exactly 30.000 s voids, 30.001 s does not - and 10.001 s now does", async () => {
      await setThreshold(30);
      const a = await open(await employee());
      assert.equal(await h.failure(close(a, "30.000 seconds", { voided: true })), null);
      const b = await open(await employee());
      refusedBy(await h.failure(close(b, "30.001 seconds", { voided: true })), ONLY_ACCIDENTAL);
      const c = await open(await employee());
      assert.equal(await h.failure(close(c, "10.001 seconds", { voided: true })), null);
    });

    test("with 1: 1.000 s voids, 1.001 s does not; with 60: 60.000 s voids, 60.001 s does not", async () => {
      for (const [limit, ok, tooLong] of [[1, "1.000 seconds", "1.001 seconds"], [60, "60.000 seconds", "60.001 seconds"]]) {
        await setThreshold(limit);
        const a = await open(await employee());
        assert.equal(await h.failure(close(a, ok, { voided: true })), null, `${limit}: ${ok}`);
        const b = await open(await employee());
        refusedBy(await h.failure(close(b, tooLong, { voided: true })), ONLY_ACCIDENTAL, `${limit}: ${tooLong}`);
      }
    });

    test("the threshold is read when the session is VOIDED: lowered to 5, a 6 s session cannot be voided; raised back to 10 it can", async () => {
      await setThreshold(5);
      const sid = await open(await employee());
      refusedBy(await h.failure(close(sid, "6 seconds", { voided: true })), ONLY_ACCIDENTAL);
      await setThreshold(10);
      assert.equal(await h.failure(close(sid, "6 seconds", { voided: true })), null);
    });

    test("0, negative and 61 seconds are refused by SystemConfiguration_accidental_checkout_range; 1 and 60 are accepted", async () => {
      for (const bad of [0, -5, 61, 3600]) {
        refusedByCheck(await h.failure(setThreshold(bad)), "SystemConfiguration_accidental_checkout_range", String(bad));
      }
      for (const good of [1, 60, 10]) assert.equal(await h.failure(setThreshold(good)), null, String(good));
      assert.equal((await h.sql(`SELECT "accidentalCheckoutSeconds" AS s FROM "SystemConfiguration"`))[0].s, 10);
    });

    test("NULL is refused (the column is NOT NULL), and the application role cannot change the threshold (42501)", async () => {
      const nul = await h.failure(h.exec(`UPDATE "SystemConfiguration" SET "accidentalCheckoutSeconds" = NULL`));
      assert.equal(nul?.code, "23502");
      const denied = await h.failure(rt.$executeRawUnsafe(`UPDATE "SystemConfiguration" SET "accidentalCheckoutSeconds" = 60`));
      assert.equal(denied?.code, "42501");
      assert.equal((await h.sql(`SELECT "accidentalCheckoutSeconds" AS s FROM "SystemConfiguration"`))[0].s, 10);
    });
  });

  describe("only the check-out of an open session can void it", () => {
    test("a session that is ALREADY closed cannot be voided afterwards (Attendance_void_only_at_check_out)", async () => {
      const sid = await open(await employee());
      assert.equal(await h.failure(close(sid, "5 seconds")), null);
      refusedBy(
        await h.failure(h.exec(`UPDATE "Attendance" SET "voidedAt" = "checkOutAt", "voidReason" = 'ACCIDENTAL_CHECK_OUT' WHERE "id" = $1`, sid)),
        ONLY_AT_CHECK_OUT,
      );
      assert.equal((await row(sid)).voidedAt, null);
    });

    test("a session closed by the SYSTEM (autoClosed) is never voided", async () => {
      const sid = await open(await employee());
      refusedBy(await h.failure(close(sid, "5 seconds", { voided: true, set: `, "autoClosed" = true` })), ONLY_AT_CHECK_OUT);
      assert.equal((await row(sid)).checkOutAt, null);
    });

    test("a CORRECTION is never a void: a check-out with correctedAt set cannot void", async () => {
      const sid = await open(await employee());
      refusedBy(await h.failure(close(sid, "5 seconds", { voided: true, set: `, "correctedAt" = now()` })), ONLY_AT_CHECK_OUT);
      assert.equal((await row(sid)).checkOutAt, null);
    });

    test("a void without a check-out (the session still open) is refused", async () => {
      const sid = await open(await employee());
      refusedBy(
        await h.failure(h.exec(`UPDATE "Attendance" SET "voidedAt" = "checkInAt", "voidReason" = 'ACCIDENTAL_CHECK_OUT' WHERE "id" = $1`, sid)),
        ONLY_AT_CHECK_OUT,
      );
    });

    test("the legacy marker cannot be set at all, so a session of the history can never be touched by a void (42501)", async () => {
      const user = await employee();
      const created = await h.failure(insertSession(h.ctx.prisma, user, T, { extra: { legacyMultiSessionExempt: "true" } }));
      assert.equal(created?.code, "42501");
      const sid = await open(user);
      const changed = await h.failure(h.exec(`UPDATE "Attendance" SET "legacyMultiSessionExempt" = true WHERE "id" = $1`, sid));
      assert.equal(changed?.code, "42501");
    });

    test("an OPEN voided row cannot be INSERTED directly, from the owner or from the application role (the guard: a session is never created voided)", async () => {
      for (const [label, client] of [["owner", h.ctx.prisma], ["application role", rt]]) {
        const error = await h.failure(insertSession(client, await employee(), T, { voided: true }));
        refusedBy(error, /cannot be created voided/, label);
      }
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "voidedAt" IS NOT NULL`))[0].n, 0);
    });

    // The guard also judges an INSERT (a second change to the database, found by this very test file: before it, a CLOSED voided row of any length could be created directly, by the owner
    // and by the application role, which has INSERT on "Attendance"). A session is only ever voided by the check-out that closes it, which is an UPDATE.
    for (const [label, out] of [["short (5 s)", "5 seconds"], ["long (2 hours)", "2 hours"]]) {
      test(`a CLOSED voided row, ${label}, cannot be INSERTED directly by the owner`, async () => {
        const error = await h.failure(insertSession(h.ctx.prisma, await employee(), T, { voided: true, out }));
        assert.ok(error, "a voided row was accepted by a plain INSERT");
        assert.equal(error.code, "23514", error.message);
      });
      test(`a CLOSED voided row, ${label}, cannot be INSERTED directly by the application role`, async () => {
        const error = await h.failure(insertSession(rt, await employee(), T, { voided: true, out }));
        assert.ok(error, "a voided row was accepted by a plain INSERT");
        assert.equal(error.code, "23514", error.message);
      });
    }
  });

  describe("the CHECK constraints of a voided row", () => {
    test("voidedAt and voidReason come together (Attendance_void_columns_together)", async () => {
      const a = await open(await employee());
      refusedByCheck(await h.failure(h.exec(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '5 seconds', "voidedAt" = "checkInAt" WHERE "id" = $1`, a)), "Attendance_void_columns_together", "voidedAt alone");
      const b = await open(await employee());
      refusedByCheck(await h.failure(h.exec(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '5 seconds', "voidReason" = 'ACCIDENTAL_CHECK_OUT' WHERE "id" = $1`, b)), "Attendance_void_columns_together", "voidReason alone");
    });

    test("the only reason is the code ACCIDENTAL_CHECK_OUT (Attendance_void_reason_check)", async () => {
      const sid = await open(await employee());
      refusedByCheck(
        await h.failure(h.exec(`UPDATE "Attendance" SET "checkOutAt" = "checkInAt" + interval '5 seconds', "voidedAt" = "checkInAt", "voidReason" = 'BECAUSE' WHERE "id" = $1`, sid)),
        "Attendance_void_reason_check",
      );
    });

    // open, auto-closed or corrected - and voided
    const NOT_PLAIN = [
      ["open", { voidedAt: "$5::timestamp", voidReason: "'ACCIDENTAL_CHECK_OUT'" }],
      ["autoClosed", { autoClosed: "true", checkOutAt: "$5::timestamp + interval '5 seconds'", voidedAt: "$5::timestamp", voidReason: "'ACCIDENTAL_CHECK_OUT'" }],
      ["corrected", { correctedAt: "now()", checkOutAt: "$5::timestamp + interval '5 seconds'", voidedAt: "$5::timestamp", voidReason: "'ACCIDENTAL_CHECK_OUT'" }],
    ];

    test("such a row cannot be INSERTED: the guard refuses a session created voided, whatever else it is", async () => {
      for (const [label, extra] of NOT_PLAIN) {
        const error = await h.failure(insertSession(h.ctx.prisma, await employee(), T, { extra }));
        refusedBy(error, /cannot be created voided/, label);
      }
    });

    test("a voided session is a plain, closed one (CHECK Attendance_void_is_a_plain_closed_session): the constraint refuses it even when no trigger runs", async () => {
      for (const [label, extra] of NOT_PLAIN) {
        const user = await employee();
        // the owner role may switch the triggers off for a transaction (session_replication_role = replica); the CHECK constraints stay, and are the second line of defence
        const error = await h.failure(
          h.ctx.prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
            return insertSession(tx, user, T, { extra });
          }),
        );
        refusedByCheck(error, "Attendance_void_is_a_plain_closed_session", label);
      }
    });
  });

  describe("a voided session is IMMUTABLE and PERMANENT - for every role", () => {
    async function voided(client = h.ctx.prisma) {
      const user = await employee();
      const sid = await open(user, T, client);
      assert.equal(await h.failure(close(sid, "4 seconds", { voided: true, client })), null);
      return { sid, user };
    }

    test("no column can be changed any more: a later check-out, auto-close, correction, a new void time or reason - not even a statement that changes nothing (Attendance_void_is_immutable)", async () => {
      const { sid } = await voided();
      for (const set of [
        `"checkOutAt" = "checkOutAt" + interval '1 second'`,
        `"checkOutAt" = "checkInAt" + interval '1 second'`,
        `"autoClosed" = true`,
        `"correctedAt" = now()`,
        `"voidedAt" = "voidedAt" + interval '1 second'`,
        `"voidReason" = 'ACCIDENTAL_CHECK_OUT'`, // the very same value
        `"autoClosed" = "autoClosed"`,
      ]) {
        refusedBy(await h.failure(h.exec(`UPDATE "Attendance" SET ${set} WHERE "id" = $1`, sid)), IMMUTABLE, set);
      }
      const r = await row(sid);
      assert.equal(r.checkOutAt.getTime() - r.checkInAt.getTime(), 4000);
      assert.equal(r.autoClosed, false);
      assert.equal(r.correctedAt, null);
    });

    test("it cannot be UN-voided (the way back to an ordinary session does not exist)", async () => {
      const { sid } = await voided();
      refusedBy(await h.failure(h.exec(`UPDATE "Attendance" SET "voidedAt" = NULL, "voidReason" = NULL WHERE "id" = $1`, sid)), IMMUTABLE);
      assert.ok((await row(sid)).voidedAt);
    });

    test("it cannot be DELETED, not even by the owner role (Attendance_void_is_permanent); an ordinary closed session can be (control)", async () => {
      const { sid } = await voided();
      refusedBy(await h.failure(h.exec(`DELETE FROM "Attendance" WHERE "id" = $1`, sid)), PERMANENT);
      assert.equal(await exists(sid), true);
      const ordinary = await open(await employee());
      await close(ordinary, "2 hours");
      assert.equal(await h.failure(h.exec(`DELETE FROM "Attendance" WHERE "id" = $1`, ordinary)), null);
      assert.equal(await exists(ordinary), false);
    });

    test("a statement that updates SEVERAL rows is refused as a whole as soon as one of them is voided", async () => {
      const { sid, user } = await voided();
      const other = await open(await employee());
      await close(other, "3 hours");
      const error = await h.failure(h.exec(`UPDATE "Attendance" SET "autoClosed" = "autoClosed" WHERE "id" IN ($1, $2)`, sid, other));
      refusedBy(error, IMMUTABLE);
      assert.ok(user);
    });
  });

  describe("one void - so one retry - per user and work date: the two partial unique indexes", () => {
    test("the indexes exist with exactly these definitions (the contract the tests below rely on)", async () => {
      const defs = Object.fromEntries((await h.sql(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'Attendance'`)).map((r) => [r.indexname, r.indexdef]));
      assert.match(defs.Attendance_one_session_per_workdate, /CREATE UNIQUE INDEX .* \("userId", "workDate"\) WHERE \(\(NOT "legacyMultiSessionExempt"\) AND \("voidedAt" IS NULL\)\)/);
      assert.match(defs.Attendance_one_void_per_workdate, /CREATE UNIQUE INDEX .* \("userId", "workDate"\) WHERE \("voidedAt" IS NOT NULL\)/);
      assert.match(defs.Attendance_one_open_per_user, /CREATE UNIQUE INDEX .* \("userId"\) WHERE \("checkOutAt" IS NULL\)/);
    });

    test("after a void the SAME work date accepts one more session (the retry), which closes as an ordinary one", async () => {
      const user = await employee();
      const first = await open(user, T);
      assert.equal(await h.failure(close(first, "5 seconds", { voided: true })), null);
      const retry = await open(user, "2027-03-10 09:01:00");
      assert.equal(await exists(retry), true, "the retry is allowed");
      assert.equal(await h.failure(close(retry, "4 hours")), null);
      assert.equal((await row(retry)).voidedAt, null);
    });

    test("a SECOND void for that user and work date is refused: unique violation on Attendance_one_void_per_workdate (23505); the second short session stays an ordinary one", async () => {
      const user = await employee();
      const first = await open(user, T);
      await close(first, "5 seconds", { voided: true });
      const second = await open(user, "2027-03-10 09:01:00");
      const error = await h.failure(close(second, "5 seconds", { voided: true }));
      assert.equal(error?.code, "23505");
      assert.equal(error.key, '"userId", "workDate"'); // Attendance_one_void_per_workdate: the only index on these columns that a void can collide with
      assert.equal((await row(second)).checkOutAt, null, "nothing was changed by the refused statement");
      assert.equal(await h.failure(close(second, "5 seconds")), null, "closed as an ordinary session");
      assert.equal((await row(second)).voidedAt, null);
    });

    test("a THIRD session for that work date is refused: only one NON-voided session per user and day (Attendance_one_session_per_workdate, 23505)", async () => {
      const user = await employee();
      const first = await open(user, T);
      await close(first, "5 seconds", { voided: true });
      const second = await open(user, "2027-03-10 09:01:00");
      await close(second, "5 seconds");
      const error = await h.failure(open(user, "2027-03-10 09:02:00"));
      assert.equal(error?.code, "23505");
      assert.equal(error.key, '"userId", "workDate"'); // Attendance_one_session_per_workdate
    });

    test("without any void, a second session on the same work date is still refused (the Phase 1 rule is intact)", async () => {
      const user = await employee();
      const first = await open(user, T);
      await close(first, "3 hours");
      const error = await h.failure(open(user, "2027-03-10 14:00:00"));
      assert.equal(error?.code, "23505");
      assert.equal(error.key, '"userId", "workDate"'); // Attendance_one_session_per_workdate
    });

    test("a voided session does not count as THE session of the day, but while the retry is OPEN nothing else can be opened: one open session per user (Attendance_one_open_per_user)", async () => {
      const user = await employee();
      const first = await open(user, T);
      await close(first, "5 seconds", { voided: true });
      const retry = await open(user, "2027-03-10 09:01:00");
      const error = await h.failure(open(user, "2027-03-11 09:00:00")); // another day: the per-day rule cannot refuse it, the open-session rule and the non-overlap rule do
      // PostgreSQL reports the first of the two it meets: the unique index "Attendance_one_open_per_user" (23505, key "userId") or "Attendance_no_overlap" (23P01: an open session runs
      // to infinity). The open-session index is asserted to exist below, so neither rule depends on the other.
      assert.ok(["23505", "23P01"].includes(error?.code), `refused with ${error?.code}`);
      if (error.code === "23505") assert.equal(error.key, '"userId"'); // Attendance_one_open_per_user
      assert.ok(retry);
    });

    test("the allowance is per user: another employee may void on the same work date", async () => {
      const [a, b] = [await employee(), await employee()];
      for (const user of [a, b]) {
        const sid = await open(user, T);
        assert.equal(await h.failure(close(sid, "5 seconds", { voided: true })), null);
      }
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "voidedAt" IS NOT NULL`))[0].n, 2);
    });

    test("... and per work date: the same employee may void once on each day", async () => {
      const user = await employee();
      for (const at of ["2027-03-10 09:00:00", "2027-03-11 09:00:00", "2027-03-12 09:00:00"]) {
        const sid = await open(user, at);
        assert.equal(await h.failure(close(sid, "5 seconds", { voided: true })), null, at);
      }
      assert.equal((await h.sql(`SELECT count(*)::int AS n FROM "Attendance" WHERE "voidedAt" IS NOT NULL`))[0].n, 3);
    });

    test("the work date is the business date of the check-in: a void at 23:59:55 and one at 00:00:30 the next UTC day are two work dates", async () => {
      const user = await employee();
      const late = await open(user, "2027-03-10 23:59:50");
      assert.equal(await h.failure(close(late, "5 seconds", { voided: true })), null);
      const early = await open(user, "2027-03-11 00:00:30");
      assert.equal(await h.failure(close(early, "5 seconds", { voided: true })), null);
    });

    test("MANAGERs have the same rules as EMPLOYEEs", async () => {
      const user = await manager();
      const first = await open(user, T);
      assert.equal(await h.failure(close(first, "10.000 seconds", { voided: true })), null);
      const second = await open(user, "2027-03-10 09:01:00");
      assert.equal((await h.failure(close(second, "5 seconds", { voided: true })))?.code, "23505");
    });
  });

  describe("the application role", () => {
    test("it voids exactly like the service: the check-out UPDATE of an open short session is accepted, a long one is refused by the same trigger", async () => {
      const short = await open(await employee());
      assert.equal(await h.failure(close(short, "9.999 seconds", { voided: true, client: rt })), null);
      assert.ok((await row(short)).voidedAt);
      const long = await open(await employee());
      refusedBy(await h.failure(close(long, "10.001 seconds", { voided: true, client: rt })), ONLY_ACCIDENTAL);
      assert.equal((await row(long)).checkOutAt, null);
    });

    test("it cannot DELETE attendance at all (42501)", async () => {
      const sid = await open(await employee());
      await close(sid, "2 hours");
      const error = await h.failure(rt.$executeRawUnsafe(`DELETE FROM "Attendance" WHERE "id" = $1`, sid));
      assert.equal(error?.code, "42501");
      assert.equal(await exists(sid), true);
    });

    test("it cannot UPDATE voidedAt / voidReason of a voided row, although it may write them on an open one (the trigger decides)", async () => {
      const user = await employee();
      const sid = await open(user, T, rt);
      assert.equal(await h.failure(close(sid, "4 seconds", { voided: true, client: rt })), null);
      for (const set of [`"voidedAt" = NULL, "voidReason" = NULL`, `"voidReason" = 'ACCIDENTAL_CHECK_OUT'`, `"voidedAt" = "voidedAt" + interval '1 second'`]) {
        refusedBy(await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET ${set} WHERE "id" = $1`, sid)), IMMUTABLE, set);
      }
    });

    test("it has no UPDATE on whose session it is or when it started: userId, checkInAt, workDate, orgUnitId are not updatable (42501)", async () => {
      const sid = await open(await employee());
      for (const set of [`"checkInAt" = "checkInAt"`, `"userId" = "userId"`, `"workDate" = "workDate"`, `"orgUnitId" = "orgUnitId"`, `"organizationId" = "organizationId"`, `"timeZoneSnapshot" = "timeZoneSnapshot"`]) {
        const error = await h.failure(rt.$executeRawUnsafe(`UPDATE "Attendance" SET ${set} WHERE "id" = $1`, sid));
        assert.equal(error?.code, "42501", set);
      }
    });

    test("it cannot create an OPEN voided row by INSERT (the closed case is covered above)", async () => {
      const error = await h.failure(insertSession(rt, await employee(), T, { voided: true }));
      assert.equal(error?.code, "23514");
    });
  });
});
