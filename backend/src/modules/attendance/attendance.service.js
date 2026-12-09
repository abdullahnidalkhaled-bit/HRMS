const { Prisma } = require("@prisma/client");
const prisma = require("../../config/db");
const { attendance: policy } = require("../../config/env");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const { getVisibleUnitIds } = require("../../utils/orgTree");
const permissions = require("../../utils/permissions");
const { toPrisma, buildMeta } = require("../../utils/pagination");

const ATTENDANCE_SELECT = {
  id: true,
  userId: true,
  workDate: true,
  checkInAt: true,
  checkOutAt: true,
  autoClosed: true, // closed by the system because the check-out was forgotten
  correctedAt: true, // set when an ADMIN corrected the session (details: AuditLog)
};

// ---- ONE clock: PostgreSQL (BIZ-3) ----------------------------------------------------------------
// Check-in and check-out times are produced by the database, never by this Node.js process. With several application
// instances (or a clock that was stepped) two Node.js clocks can disagree by seconds; a check-out earlier than its
// check-in then violates the CHECK constraint. The database clock is the same for everybody.
//
// The columns are "timestamp without time zone" holding UTC, so the database time is converted to UTC explicitly:
// (now() AT TIME ZONE 'UTC') does not depend on the time zone setting of the session.
//   now()             = start of the current transaction (a single statement outside a transaction)
//   clock_timestamp() = the real time of the call
const NOW = Prisma.sql`(now() AT TIME ZONE 'UTC')`;
const COLUMNS = Prisma.sql`"id", "userId", "workDate", "checkInAt", "checkOutAt", "autoClosed", "correctedAt"`;

// The rules for a session that was left open (BIZ-1). Numbers come from the configuration (milliseconds).
//   stale:   it has been open at least STALE_AFTER hours; it no longer blocks a new check-in
//   closing: check-in + AUTO_CLOSE_AFTER hours, never before the check-in and never after the moment of closing
const STALE_MS = Prisma.sql`${policy.staleAfterMs}::double precision`;
const AUTO_MS = Prisma.sql`${policy.autoCloseAfterMs}::double precision`;
const IS_STALE = Prisma.sql`"checkInAt" <= ${NOW} - (${STALE_MS} * interval '1 millisecond')`;
const AUTO_CHECK_OUT = Prisma.sql`GREATEST("checkInAt", LEAST("checkInAt" + (${AUTO_MS} * interval '1 millisecond'), ${NOW}))`;

// Raw statements report a unique violation as P2010 with the SQLSTATE in meta (the Prisma API reports P2002).
const isUniqueViolation = (err) => err.code === "P2002" || (err.code === "P2010" && String(err.meta?.code) === "23505");

const alreadyCheckedIn = (details) => new AppError(409, "ALREADY_CHECKED_IN", "You are already checked in", details);
const notCheckedIn = () => new AppError(409, "NOT_CHECKED_IN", "You have no open check-in");

// The day an attendance session belongs to is the calendar day in the COMPANY's time zone (BIZ-2): see the SQL function
// hr_work_date (migration attendance_user_indexes_and_work_date). That zone is DATA OF THE DATABASE, "SystemConfiguration"
// ("businessTimeZone", migration business_time_zone), which this role can only read: the same statement reads it, derives the
// workDate from it and stores it with the session ("timeZoneSnapshot"). The trigger "Attendance_work_date_consistency" checks that
// pair again, whoever writes. No row (the table was emptied) means no session: the INSERT stores nothing and this throws.
async function insertSession(db, userId) {
  const rows = await db.$queryRaw`
    INSERT INTO "Attendance" ("id", "userId", "checkInAt", "workDate", "timeZoneSnapshot", "createdAt")
    SELECT gen_random_uuid()::text, ${userId}, ${NOW}, "hr_work_date"(${NOW}, c."businessTimeZone"), c."businessTimeZone", ${NOW}
      FROM "SystemConfiguration" c WHERE c."id" = 1
    RETURNING ${COLUMNS}`;
  if (rows.length === 0) throw new Error("The business time zone is not configured (the SystemConfiguration row is missing)");
  return rows[0];
}

// ONE statement that deals with the open session that refused an INSERT: it closes the session when it was forgotten
// (conditional on "still open": whoever gets there first - this request, the cleanup job, an admin - closes it, the
// others find nothing to do) and reports how many it closed and the check-in of the open session it saw. Both parts
// read the same snapshot, so `checkInAt` is the open session even when this very statement just closed it.
function closeForgotten(db, userId) {
  return db.$queryRaw`
    WITH closed AS (
      UPDATE "Attendance"
         SET "checkOutAt" = ${AUTO_CHECK_OUT}, "autoClosed" = true
       WHERE "userId" = ${userId} AND "checkOutAt" IS NULL AND ${IS_STALE}
      RETURNING "id"
    )
    SELECT (SELECT count(*) FROM closed)::int AS "closed",
           (SELECT "checkInAt" FROM "Attendance" WHERE "userId" = ${userId} AND "checkOutAt" IS NULL) AS "checkInAt"`;
}

// The normal case is ONE statement: the INSERT. The partial unique index (one open session per employee) is the
// only guard needed, and it is concurrency-proof. Only when it refuses (an open session exists) do we look closer,
// with one more statement: a forgotten session is closed and the INSERT is repeated; a session still in use is a 409.
// Closing the old session and opening the new one do not need to be one transaction: closing a forgotten session is
// correct on its own (the cleanup job does exactly that), and if another request opens a session first, the repeated
// INSERT is refused by the same index.
async function checkIn(userId) {
  try {
    return await insertSession(prisma, userId);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }

  const [open] = await closeForgotten(prisma, userId);
  if (open.closed === 0 && open.checkInAt) throw alreadyCheckedIn({ checkInAt: open.checkInAt });

  try {
    return await insertSession(prisma, userId); // the old session was closed (or closed meanwhile by someone else)
  } catch (err) {
    // two simultaneous check-ins: the other one won the index
    if (isUniqueViolation(err)) throw alreadyCheckedIn();
    throw err;
  }
}

// ONE conditional statement: closes this employee's open session and returns it. A forgotten session is closed by
// the system (autoClosed) instead of being stretched to "now", which would record days of work.
async function checkOut(userId) {
  const rows = await prisma.$queryRaw`
    UPDATE "Attendance"
       SET "checkOutAt" = CASE WHEN ${IS_STALE} THEN ${AUTO_CHECK_OUT} ELSE GREATEST("checkInAt", ${NOW}) END,
           "autoClosed" = (${IS_STALE})
     WHERE "userId" = ${userId} AND "checkOutAt" IS NULL
    RETURNING ${COLUMNS}`;
  if (rows.length === 0) throw notCheckedIn();
  return rows[0];
}

const snapshot = (row) => ({
  checkInAt: row.checkInAt.toISOString(),
  checkOutAt: row.checkOutAt ? row.checkOutAt.toISOString() : null,
  autoClosed: row.autoClosed,
  correctedAt: row.correctedAt ? row.correctedAt.toISOString() : null,
});

const invalidInterval = (message, details) =>
  new AppError(400, "INVALID_ATTENDANCE_INTERVAL", message, details);

// The database's wall clock, as a UTC Date.
async function databaseClock(db) {
  const [{ now }] = await db.$queryRaw`SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS "now"`;
  return now;
}

// ADMIN (or SUPER_ADMIN) correction of a session's check-out (also how an admin closes a session that is still open). A session of
// ANOTHER Organization does not exist for an ADMIN: the answer is the same 404 as for an unknown id.
// The update and its audit record are one transaction: either both exist or neither does.
// The update is a compare-and-swap on the values that were read, so two admins (or an admin and the
// employee, or the cleanup job) changing the same record cannot overwrite each other unnoticed:
// the one that lost gets 409 and has to look at the record again.
async function correctAttendance(actor, id, { checkOutAt, reason }) {
  return prisma.$transaction(async (tx) => {
    const now = await databaseClock(tx);
    const current = await tx.attendance.findUnique({ where: { id }, select: ATTENDANCE_SELECT });
    if (!current) throw new AppError(404, "NOT_FOUND", "Attendance record not found");
    const owner = await tx.user.findUnique({ where: { id: current.userId }, select: { organizationId: true } });
    permissions.assertSameOrganization(actor, owner.organizationId, "Attendance record not found");

    if (checkOutAt < current.checkInAt) {
      throw invalidInterval("checkOutAt cannot be earlier than the check-in", {
        checkInAt: current.checkInAt,
      });
    }
    if (checkOutAt > now) {
      throw invalidInterval("checkOutAt cannot be in the future");
    }
    // Sessions of one employee must not overlap: stay at or before the next check-in.
    const next = await tx.attendance.findFirst({
      where: { userId: current.userId, checkInAt: { gt: current.checkInAt } },
      orderBy: { checkInAt: "asc" },
      select: { checkInAt: true },
    });
    if (next && checkOutAt > next.checkInAt) {
      throw invalidInterval("checkOutAt would overlap the employee's next session", {
        nextCheckInAt: next.checkInAt,
      });
    }
    // Confirming an automatic closure with the same time is a real correction (it marks it as verified).
    if (current.checkOutAt?.getTime() === checkOutAt.getTime() && !current.autoClosed) {
      throw new AppError(400, "VALIDATION_ERROR", "Nothing to update");
    }

    const { count } = await tx.attendance.updateMany({
      where: {
        id,
        checkOutAt: current.checkOutAt,
        autoClosed: current.autoClosed,
        correctedAt: current.correctedAt,
      },
      data: { checkOutAt, autoClosed: false, correctedAt: now },
    });
    if (count === 0) {
      throw new AppError(
        409,
        "CONFLICT",
        "The attendance record was changed by someone else, reload it and try again",
      );
    }

    const updated = await tx.attendance.findUnique({ where: { id }, select: ATTENDANCE_SELECT });
    // The audit time is read from the database clock AFTER the update succeeded: a correction that had to wait for
    // another admin's row lock is therefore always logged later than the one it waited for.
    await audit.record(tx, {
      action: "ATTENDANCE_CORRECTED",
      entity: "Attendance",
      entityId: id,
      organizationId: owner.organizationId,
      subjectUserId: current.userId,
      before: snapshot(current),
      after: snapshot(updated),
      reason,
      at: await databaseClock(tx),
    });
    return updated;
  });
}

// Housekeeping for the cleanup job (src/jobs/closeStaleAttendance.js): closes every forgotten session that nobody
// has checked in over yet. Safe to repeat and to run next to check-ins and corrections:
//  - every update is conditional ("still open"), so a session is closed at most once;
//  - rows another transaction is working on right now are skipped (SKIP LOCKED): that transaction deals with them;
//  - a transaction-level advisory lock lets only one run work at a time (the others report locked);
//  - the work is done in batches, so no single statement runs long (the application role has a statement timeout).
const CLEANUP_LOCK_KEY = 71_540_201;
const BATCH_SIZE = 500;

async function closeStaleSessions() {
  return prisma.$transaction(
    async (tx) => {
      const [{ locked }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(${CLEANUP_LOCK_KEY}) AS locked`;
      if (!locked) return { locked: false, found: 0, closed: 0, skipped: 0 };

      let closed = 0;
      for (;;) {
        const batch = await tx.$queryRaw`
          WITH due AS (
            SELECT "id" FROM "Attendance"
             WHERE "checkOutAt" IS NULL AND ${IS_STALE}
             ORDER BY "id" LIMIT ${BATCH_SIZE}
               FOR UPDATE SKIP LOCKED
          )
          UPDATE "Attendance" a
             SET "checkOutAt" = ${AUTO_CHECK_OUT}, "autoClosed" = true
            FROM due WHERE a."id" = due."id"
          RETURNING a."id"`;
        closed += batch.length;
        if (batch.length < BATCH_SIZE) break;
      }
      return { locked: true, found: closed, closed, skipped: 0 };
    },
    { timeout: 5 * 60 * 1000, maxWait: 10 * 1000 },
  );
}

function dateCondition({ from, to }) {
  const workDate = {};
  if (from) workDate.gte = new Date(`${from}T00:00:00Z`);
  if (to) workDate.lte = new Date(`${to}T00:00:00Z`);
  return Object.keys(workDate).length ? { workDate } : {};
}

// The page and its total do not need to come from one snapshot: two independent reads, in parallel.
async function findPage(where, query, include) {
  const [data, total] = await Promise.all([
    prisma.attendance.findMany({
      where,
      select: { ...ATTENDANCE_SELECT, ...include },
      orderBy: { checkInAt: "desc" },
      ...toPrisma(query),
    }),
    prisma.attendance.count({ where }),
  ]);
  return { data, meta: buildMeta(query, total) };
}

function listMine(actor, query) {
  return findPage({ userId: actor.id, ...dateCondition(query) }, query);
}

// SUPER_ADMIN: everyone (or one Organization). ADMIN: everyone of their own Organization. MANAGER: self + users inside their unit tree.
async function listTeam(actor, query) {
  const conditions = [dateCondition(query)];

  const organizationId = permissions.resolveOrganization(actor, query.organizationId); // naming another Organization is refused (403)
  if (organizationId) conditions.push({ user: { organizationId } });

  if (actor.role === "MANAGER") {
    // A manager's access to HISTORY is decided by the CURRENT scope intersected with the unit recorded on the session: a session is visible when the unit it
    // was recorded in (the snapshot, never altered) is in the manager's CURRENT subtree - so a manager keeps no access to a unit they were once assigned to
    // and left, and loses none by the employee moving elsewhere afterwards. A session that has no snapshot (the column is written from Phase 5 on, and is
    // unknown for every older row) falls back to where its employee is NOW, which is what the rule was before the snapshot existed. Their own sessions
    // are always theirs.
    const visible = await getVisibleUnitIds(actor);
    conditions.push({
      OR: [
        { userId: actor.id },
        { orgUnitId: { in: visible } },
        { orgUnitId: null, user: { orgUnitId: { in: visible } } },
      ],
    });
  }
  if (query.userId) conditions.push({ userId: query.userId });

  return findPage({ AND: conditions }, query, {
    user: { select: { id: true, name: true, orgUnitId: true } },
  });
}

module.exports = {
  checkIn,
  checkOut,
  correctAttendance,
  closeStaleSessions,
  CLEANUP_LOCK_KEY,
  listMine,
  listTeam,
};
