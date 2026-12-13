// Helpers of the attendance tests (not a test file: its name matches no test pattern).
//
// Since Phase 10 a session that its employee closes within SystemConfiguration."accidentalCheckoutSeconds" (default 10 s) is VOIDED: kept as an audit record and left out of every
// list and calculation. A test that means an ORDINARY session - "check in, check out, and the day is recorded" - therefore has to make the session older than that before the check-out.
// The clock is the database's (now()), so a test cannot choose the instant through the API; it can only age the OPEN session in the database, with the owner role, the way the cleanup
// tests seed a forgotten one. The date columns of a session are final for everybody (trigger "Attendance_work_date_consistency"): this one statement steps around that guard and
// puts it back, in a transaction that holds the table, so nothing else can write in between.
const h = require("../support/db");

// The OPEN session of `user` starts `seconds` earlier than it did (default: a minute, well beyond the 10-second threshold). Returns the aged row.
async function ageOpenSession(user, seconds = 60) {
  const userId = typeof user === "string" ? user : user.id;
  const aged = await h.ctx.prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "Attendance" DISABLE TRIGGER "Attendance_work_date_consistency"`);
    try {
      const rows = await tx.$queryRawUnsafe(
        `UPDATE "Attendance" SET "checkInAt" = "checkInAt" - make_interval(secs => $2::double precision) WHERE "userId" = $1 AND "checkOutAt" IS NULL RETURNING "id", "checkInAt"`,
        userId,
        seconds,
      );
      return rows[0];
    } finally {
      await tx.$executeRawUnsafe(`ALTER TABLE "Attendance" ENABLE TRIGGER "Attendance_work_date_consistency"`);
    }
  });
  if (!aged) throw new Error("ageOpenSession: the user has no open session");
  return aged;
}

// check-in, a minute of work, check-out: an ORDINARY session through the real API (never voided). Returns { checkedIn, checkedOut } (the two responses).
async function ordinarySession(user, seconds = 60) {
  const checkedIn = await h.req(user, "post", "/api/attendance/check-in");
  if (checkedIn.status !== 201) return { checkedIn, checkedOut: null };
  await ageOpenSession(user, seconds);
  const checkedOut = await h.req(user, "post", "/api/attendance/check-out");
  return { checkedIn, checkedOut };
}

module.exports = { ageOpenSession, ordinarySession };
