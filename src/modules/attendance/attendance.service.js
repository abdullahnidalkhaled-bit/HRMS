const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const { getVisibleUnitIds } = require("../../utils/orgTree");
const { toPrisma, buildMeta } = require("../../utils/pagination");
const { isStale, staleBefore, autoCheckOutAt } = require("./attendance.policy");

const ATTENDANCE_SELECT = {
  id: true,
  userId: true,
  workDate: true,
  checkInAt: true,
  checkOutAt: true,
  autoClosed: true, // closed by the system because the check-out was forgotten
  correctedAt: true, // set when an ADMIN corrected the session (details: AuditLog)
};

// Work date is the UTC calendar day of the check-in.
const startOfUtcDay = (date) =>
  new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );

// Closes a forgotten session on behalf of the system. The update is conditional ("still open"), so when
// the cleanup job, another check-in or an admin got there first it matches nothing and changes nothing.
// The original checkInAt is never touched.
async function closeAutomatically(db, session, now) {
  const { count } = await db.attendance.updateMany({
    where: { id: session.id, checkOutAt: null },
    data: { checkOutAt: autoCheckOutAt(session.checkInAt, now), autoClosed: true },
  });
  return count === 1;
}

// One transaction: a forgotten session is closed and the new one is opened, or nothing changes.
// Concurrent check-ins of the same employee are decided by the partial unique index (one open session
// per user): the loser gets P2002, its transaction rolls back, and it is answered with 409.
async function checkIn(userId, now = new Date()) {
  try {
    return await prisma.$transaction(async (tx) => {
      const open = await tx.attendance.findFirst({ where: { userId, checkOutAt: null } });
      if (open) {
        if (!isStale(open.checkInAt, now)) {
          throw new AppError(
            409,
            "ALREADY_CHECKED_IN",
            "You are already checked in",
            { checkInAt: open.checkInAt },
          );
        }
        await closeAutomatically(tx, open, now);
      }

      return tx.attendance.create({
        data: { userId, checkInAt: now, workDate: startOfUtcDay(now) },
        select: ATTENDANCE_SELECT,
      });
    });
  } catch (err) {
    if (err.code === "P2002")
      throw new AppError(
        409,
        "ALREADY_CHECKED_IN",
        "You are already checked in",
      );
    throw err;
  }
}

async function checkOut(userId, now = new Date()) {
  const notCheckedIn = () =>
    new AppError(409, "NOT_CHECKED_IN", "You have no open check-in");

  const open = await prisma.attendance.findFirst({
    where: { userId, checkOutAt: null },
  });
  if (!open) throw notCheckedIn();

  // A forgotten session is closed by the system, not stretched to "now" (that would record days of work).
  const forgotten = isStale(open.checkInAt, now);
  const data = forgotten
    ? { checkOutAt: autoCheckOutAt(open.checkInAt, now), autoClosed: true }
    : { checkOutAt: now };

  // Conditional update: a concurrent second check-out matches zero rows.
  const { count } = await prisma.attendance.updateMany({
    where: { id: open.id, checkOutAt: null },
    data,
  });
  if (count === 0) throw notCheckedIn();

  return prisma.attendance.findUnique({
    where: { id: open.id },
    select: ATTENDANCE_SELECT,
  });
}

const snapshot = (row) => ({
  checkInAt: row.checkInAt.toISOString(),
  checkOutAt: row.checkOutAt ? row.checkOutAt.toISOString() : null,
  autoClosed: row.autoClosed,
  correctedAt: row.correctedAt ? row.correctedAt.toISOString() : null,
});

const invalidInterval = (message, details) =>
  new AppError(400, "INVALID_ATTENDANCE_INTERVAL", message, details);

// ADMIN correction of a session's check-out (also how an admin closes a session that is still open).
// The update and its audit record are one transaction: either both exist or neither does.
// The update is a compare-and-swap on the values that were read, so two admins (or an admin and the
// employee, or the cleanup job) changing the same record cannot overwrite each other unnoticed:
// the one that lost gets 409 and has to look at the record again.
async function correctAttendance(actor, id, { checkOutAt, reason }, now = new Date()) {
  return prisma.$transaction(async (tx) => {
    const current = await tx.attendance.findUnique({ where: { id }, select: ATTENDANCE_SELECT });
    if (!current) throw new AppError(404, "NOT_FOUND", "Attendance record not found");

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
    // The audit time is taken AFTER the update succeeded: a correction that had to wait for another admin's
    // row lock is therefore always logged later than the one it waited for, whatever time the requests started.
    const loggedAt = new Date();
    await tx.auditLog.create({
      data: {
        actorId: actor.id,
        subjectUserId: current.userId,
        action: "ATTENDANCE_CORRECTED",
        entity: "Attendance",
        entityId: id,
        before: snapshot(current),
        after: snapshot(updated),
        reason,
        createdAt: loggedAt,
      },
    });
    return updated;
  });
}

// Housekeeping for the scheduled job (src/jobs/closeStaleAttendance.js): closes every forgotten session
// that nobody has checked in over yet. Safe to repeat and to run next to check-ins and corrections:
//  - every update is conditional ("still open"), so a session is closed at most once;
//  - a transaction-level advisory lock lets only one run work at a time (the others report locked).
const CLEANUP_LOCK_KEY = 71_540_201;
const BATCH_SIZE = 500;

async function closeStaleSessions(now = new Date()) {
  return prisma.$transaction(
    async (tx) => {
      const [{ locked }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(${CLEANUP_LOCK_KEY}) AS locked`;
      if (!locked) return { locked: false, found: 0, closed: 0, skipped: 0 };

      const summary = { locked: true, found: 0, closed: 0, skipped: 0 };
      let lastId = "";
      for (;;) {
        const batch = await tx.attendance.findMany({
          where: { checkOutAt: null, checkInAt: { lte: staleBefore(now) }, id: { gt: lastId } },
          orderBy: { id: "asc" },
          take: BATCH_SIZE,
          select: { id: true, checkInAt: true },
        });
        if (batch.length === 0) break;

        for (const session of batch) {
          summary.found += 1;
          if (await closeAutomatically(tx, session, now)) summary.closed += 1;
          else summary.skipped += 1; // somebody else closed it between the read and the update
        }
        lastId = batch.at(-1).id;
      }
      return summary;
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

async function findPage(where, query, include) {
  const [data, total] = await prisma.$transaction([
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

// ADMIN: everyone. MANAGER: self + users inside their unit tree.
async function listTeam(actor, query) {
  const conditions = [dateCondition(query)];

  if (actor.role === "MANAGER") {
    const visible = await getVisibleUnitIds(actor);
    conditions.push({
      OR: [{ userId: actor.id }, { user: { orgUnitId: { in: visible } } }],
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
