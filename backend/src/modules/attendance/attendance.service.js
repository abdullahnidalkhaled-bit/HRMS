const { Prisma } = require("@prisma/client");
const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const audit = require("../../utils/audit");
const { getVisibleUnitIds } = require("../../utils/orgTree");
const permissions = require("../../utils/permissions");
const { ATTENDANCE, assertModuleAvailable } = require("../../utils/modules");
const { toPrisma, buildMeta } = require("../../utils/pagination");
const { isStaleAt, autoCheckOutAt, policy } = require("./attendance.rules");

// What the API shows of a session. "orgUnitId" is the unit the session was RECORDED in (the snapshot at check-in): NULL for a session of the history, whose unit was never
// recorded and is never guessed. "timeZoneSnapshot" is the zone its workDate was computed in.
const ATTENDANCE_SELECT = {
  id: true,
  userId: true,
  workDate: true,
  checkInAt: true,
  checkOutAt: true,
  autoClosed: true, // closed by the system because the check-out was forgotten
  correctedAt: true, // set when an ADMIN corrected the session (details: AuditLog)
  orgUnitId: true,
  timeZoneSnapshot: true,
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
const COLUMNS = Prisma.sql`"id", "userId", "organizationId", "workDate", "checkInAt", "checkOutAt", "autoClosed", "correctedAt", "orgUnitId", "timeZoneSnapshot"`;
// What a check-out reads back: the same, and whether this very check-out VOIDED the session.
const CHECK_OUT_COLUMNS = Prisma.sql`${COLUMNS}, "voidedAt", "voidReason"`;

// THE ACCIDENTAL CHECK-OUT. A session that its own employee closes within "SystemConfiguration"."accidentalCheckoutSeconds" (inclusive, to the millisecond: 10.000 s is voided,
// 10.001 s is not) is VOIDED by that very check-out: the row stays as an audit record, and every ordinary list and calculation leaves it out. The decision is taken INSIDE the
// check-out statement (a failed statement would abort the transaction, so there is no "try to void, fall back"); PostgreSQL repeats the rules whoever writes (trigger
// "Attendance_void_guard": only the check-out of an open session, only when short, immutable afterwards) and allows at most one voided session per user and work date (partial
// unique index "Attendance_one_void_per_workdate": one retry; a second short session is an ordinary closed one, and a third check-in is refused like any other second session).
const ACCIDENTAL_CHECK_OUT = "ACCIDENTAL_CHECK_OUT";

// The rules for a session that was left open (BIZ-1): see attendance.rules.js (stale = open at least 16 h, inclusive; closed at check-in + 8 h).
const IS_STALE = isStaleAt(NOW);
const AUTO_CHECK_OUT = autoCheckOutAt(NOW);
const AUTO_CLOSE_HOURS = policy.autoCloseAfterMs / (60 * 60 * 1000);

const alreadyCheckedIn = (details) => new AppError(409, "ALREADY_CHECKED_IN", "You are already checked in", details);
const alreadyRecorded = (details) =>
  new AppError(409, "ALREADY_RECORDED_FOR_DATE", "You already have an attendance session for this work date: only one session per day is recorded, even after check-out", details);
const notCheckedIn = () => new AppError(409, "NOT_CHECKED_IN", "You have no open check-in");

const dateOnly = (date) => date.toISOString().slice(0, 10);
const iso = (date) => (date ? date.toISOString() : null);

// A session as the audit trail records it (the fields the allowlist of utils/audit.js knows). The snapshot (unit, zone) is in both the "before" and the "after" of every
// event, so that the trail itself shows that an operation never changed it.
const view = (row) => ({
  workDate: dateOnly(row.workDate),
  checkInAt: iso(row.checkInAt),
  checkOutAt: iso(row.checkOutAt),
  autoClosed: row.autoClosed,
  correctedAt: iso(row.correctedAt),
  orgUnitId: row.orgUnitId,
  timeZoneSnapshot: row.timeZoneSnapshot,
  ...(row.voidedAt ? { voidedAt: iso(row.voidedAt), voidReason: row.voidReason } : {}), // only a voided session has them: the other audit rows are as they were
});
// What the API answers: the session without the Organization (an ADMIN's answers never name it; a member does not need it).
const present = ({ organizationId: _organization, ...visible }) => visible;

// The answer to a check-out: the session, and whether this check-out VOIDED it (it was accidental: the employee may check in again). Who may see a voided session is the
// policy's (voidedAttendanceVisibility): an employee sees their own - the session, when and why - and gets it here; a manager does NOT (interpretation I2: not even their own), so
// a manager whose check-out was voided learns ONLY that it did not count ({ voided: true }): no id, no time, nothing of the session, which for them does not exist.
function presentCheckOut(actor, row) {
  const { voidedAt, voidReason, ...session } = present(row);
  if (voidedAt == null) return { ...session, voided: false };
  if (!permissions.voidedAttendanceVisibility(actor)) return { voided: true };
  return { ...session, voided: true, voidedAt, voidReason };
}

// The database's wall clock, as a UTC Date.
async function databaseClock(db) {
  const [{ now }] = await db.$queryRaw`SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS "now"`;
  return now;
}

// ---- the system closes a forgotten session ----------------------------------------------------------
// The audit event of an automatic closure: done by the SYSTEM (no actor), about the employee, with the way it was found in the reason. Nothing is written for a session that
// was not closed by this very statement, so a repeated run, or a concurrent one, can never audit the same closure twice.
function autoClosedEvent(row, found, at) {
  return {
    action: "ATTENDANCE_AUTO_CLOSED",
    entity: "Attendance",
    entityId: row.id,
    organizationId: row.organizationId,
    actorId: null,
    subjectUserId: row.userId,
    before: { ...view(row), checkOutAt: null, autoClosed: false },
    after: view(row),
    reason: `Forgotten check-out: closed automatically at check-in + ${AUTO_CLOSE_HOURS} hours (${found})`,
    at,
  };
}

// ONE conditional statement that closes this employee's forgotten session (conditional on "still open": whoever gets there first - this request, the cleanup job, an admin -
// closes it, the others find nothing to do). It answers the sessions it really closed.
function closeForgotten(db, userId) {
  return db.$queryRaw`
    UPDATE "Attendance"
       SET "checkOutAt" = ${AUTO_CHECK_OUT}, "autoClosed" = true
     WHERE "userId" = ${userId} AND "checkOutAt" IS NULL AND ${IS_STALE}
    RETURNING ${COLUMNS}`;
}

// ---- check-in ---------------------------------------------------------------------------------------
// WHO and WHERE the session is recorded. The account is locked FOR SHARE and so are its unit and Organization (an employee transfer, a deactivation of the unit or of the
// Organization wait for this transaction, or it waits for them): the snapshot that is written is the assignment as it really is at that moment. Lock order: account, unit,
// Organization - the transfer of an employee takes the unit first and then asks for the account's row, which waits for this share lock and never the other way round.
// A refusal here is a DECISION of the policy (a 403 that is audited): an inactive account, a unit or an Organization that is not active, an account that has no unit.
async function lockedScope(tx, userId) {
  const [account] = await tx.$queryRaw`SELECT "id", "role", "isActive", "organizationId", "orgUnitId" FROM "User" WHERE "id" = ${userId} FOR SHARE`;
  if (!account || !account.isActive) throw permissions.deny(403, "FORBIDDEN", "An inactive account cannot check in", "INACTIVE_ACCOUNT");
  permissions.assertCanRecordAttendance(account);
  if (!account.organizationId || !account.orgUnitId) throw permissions.deny(403, "FORBIDDEN", "You do not belong to a unit: there is nowhere to record your attendance", "NO_UNIT");

  const [place] = await tx.$queryRaw`
    SELECT ou."isActive" AS "unitActive", o."isActive" AS "organizationActive"
      FROM "OrgUnit" ou JOIN "Organization" o ON o."id" = ou."organizationId"
     WHERE ou."id" = ${account.orgUnitId} AND ou."organizationId" = ${account.organizationId}
       FOR SHARE OF ou, o`;
  if (!place) throw permissions.deny(403, "FORBIDDEN", "Your unit was not found in your organization", "NO_UNIT");
  if (!place.organizationActive) throw permissions.deny(403, "FORBIDDEN", "Your organization is not active: attendance cannot be recorded", "INACTIVE_ORGANIZATION");
  if (!place.unitActive) throw permissions.deny(403, "FORBIDDEN", "Your unit is not active: attendance cannot be recorded", "INACTIVE_UNIT");

  const [config] = await tx.$queryRaw`SELECT "businessTimeZone" FROM "SystemConfiguration" WHERE "id" = 1`;
  if (!config) throw new Error("The business time zone is not configured (the SystemConfiguration row is missing)");
  return { userId, organizationId: account.organizationId, orgUnitId: account.orgUnitId };
}

// The session, with its snapshot, in ONE statement. The business time zone is DATA OF THE DATABASE, "SystemConfiguration" ("businessTimeZone"), which this role can only
// read: the same statement reads it, derives the workDate from it (SQL function hr_work_date) and stores it with the session ("timeZoneSnapshot"). The triggers of the
// table check the pair and the snapshot again, whoever writes. ON CONFLICT DO NOTHING (no target: any unique index) turns "an open session exists" and "this work date
// already has its session" into an empty answer instead of an error that would end the transaction.
async function insertSession(tx, scope) {
  const rows = await tx.$queryRaw`
    INSERT INTO "Attendance" ("id", "userId", "organizationId", "orgUnitId", "checkInAt", "workDate", "timeZoneSnapshot", "createdAt")
    SELECT gen_random_uuid()::text, ${scope.userId}, ${scope.organizationId}, ${scope.orgUnitId}, ${NOW}, "hr_work_date"(${NOW}, c."businessTimeZone"), c."businessTimeZone", ${NOW}
      FROM "SystemConfiguration" c WHERE c."id" = 1
    ON CONFLICT DO NOTHING
    RETURNING ${COLUMNS}`;
  return rows[0] ?? null;
}

// Why the INSERT was refused: the employee has an open session (409 ALREADY_CHECKED_IN, with its check-in time), or already has their session for this work date (409
// ALREADY_RECORDED_FOR_DATE: the one-session-per-day rule of Phase 1, even when the first one is closed or was closed automatically), or - two requests at the same moment
// whose first one has not committed yet - something else that is worth a retry.
async function explainRefusal(tx, userId) {
  const [open] = await tx.$queryRaw`SELECT "checkInAt" FROM "Attendance" WHERE "userId" = ${userId} AND "checkOutAt" IS NULL`;
  if (open) return alreadyCheckedIn({ checkInAt: open.checkInAt });
  // A VOIDED session does not count: it is the accidental check-out that the retry exists for.
  const [recorded] = await tx.$queryRaw`
    SELECT a."workDate" FROM "Attendance" a JOIN "SystemConfiguration" c ON c."id" = 1
     WHERE a."userId" = ${userId} AND NOT a."legacyMultiSessionExempt" AND a."voidedAt" IS NULL AND a."workDate" = "hr_work_date"(${NOW}, c."businessTimeZone") LIMIT 1`;
  if (recorded) return alreadyRecorded({ workDate: dateOnly(recorded.workDate) });
  return new AppError(409, "CONFLICT", "The check-in conflicted with a concurrent request, please retry", { retryable: true });
}

// ONE transaction: the scope (locked), the INSERT and its audit row - or, when the INSERT is refused, the closure of a forgotten session (audited), a second INSERT, and the
// reason when that is refused as well. A forgotten session that was closed STAYS closed even when the check-in is then refused (closing it is correct on its own, and the cleanup
// job would do the same): the refusal is returned as a value, so that the transaction commits it, and thrown afterwards.
async function checkIn(actor) {
  const denied = { action: "ATTENDANCE_CHECK_IN_DENIED", entity: "User", entityId: actor.id, subjectUserId: actor.id }; // no session exists: the entity is the caller
  const outcome = await audit.guarded(actor, denied, async () => {
    permissions.assertCanRecordAttendance(actor);
    return prisma.$transaction(async (tx) => {
      const scope = await lockedScope(tx, actor.id);
      // The route already asked; the module is asked AGAIN here, inside the transaction, under the Organization's row lock that lockedScope took (the changes of the subscription
      // and of the modules lock the same row: one that is in flight is waited for), and the database asks a third time for the new session itself (trigger
      // "Attendance_new_session_module_enabled"). It fails closed: a failed lookup is an error, never access.
      await assertModuleAvailable(tx, scope.organizationId, ATTENDANCE);
      let row = await insertSession(tx, scope);
      if (!row) {
        const closed = await closeForgotten(tx, actor.id);
        if (closed.length > 0) {
          const at = await databaseClock(tx);
          await audit.recordMany(tx, closed.map((session) => autoClosedEvent(session, "found at the employee's next check-in", at)));
          row = await insertSession(tx, scope); // the old session was closed (or closed meanwhile by someone else)
        }
      }
      if (!row) return { refusal: await explainRefusal(tx, actor.id) };
      await audit.record(tx, {
        action: "ATTENDANCE_CHECKED_IN",
        entity: "Attendance",
        entityId: row.id,
        organizationId: row.organizationId,
        actorId: actor.id,
        subjectUserId: row.userId,
        after: view(row),
        at: await databaseClock(tx),
      });
      return { row };
    });
  });
  if (outcome.refusal) throw outcome.refusal;
  return present(outcome.row);
}

// ---- check-out --------------------------------------------------------------------------------------
// ONE conditional statement closes this employee's open session and returns it - and its audit row is written in the same transaction. A forgotten session is closed by the
// system (autoClosed, at check-in + 8 h) instead of being stretched to "now", which would record days of work; that is audited as the automatic closure it is, not as a check-out.
async function checkOut(actor) {
  const denied = { action: "ATTENDANCE_CHECK_OUT_DENIED", entity: "User", entityId: actor.id, subjectUserId: actor.id };
  return audit.guarded(actor, denied, async () => {
    permissions.assertCanRecordAttendance(actor);
    return prisma.$transaction(async (tx) => {
      // The module gate again, inside the transaction and under the Organization's row lock (FOR SHARE: the changes of the subscription and of the modules take it FOR NO KEY UPDATE):
      // a service called directly cannot skip what the route asks, and an operation never runs on a stale answer.
      await assertModuleAvailable(tx, actor.organizationId, ATTENDANCE, { lock: true });
      // The open session is locked and judged in ONE statement, and closed by the next: a second check-out of the same session waits for the lock, finds it closed and
      // changes nothing (NOT_CHECKED_IN). "void" is true only for a check-out that is NOT the system's closure of a forgotten session, of a session that is not an exempt legacy
      // one, within the threshold (the value the row will hold, rounded as the column holds it: milliseconds), and only while the employee has no voided session for this
      // work date yet - the first accidental session of a day is the one that is voided, never a second.
      const rows = await tx.$queryRaw`
        WITH target AS (
          SELECT a."id" AS "attendanceId",
                 (CASE WHEN ${IS_STALE} THEN ${AUTO_CHECK_OUT} ELSE GREATEST(a."checkInAt", ${NOW}) END) AS "closeAt",
                 (${IS_STALE}) AS "stale",
                 (    NOT (${IS_STALE})
                  AND NOT a."legacyMultiSessionExempt"
                  AND ((GREATEST(a."checkInAt", ${NOW}))::timestamp(3) - a."checkInAt")
                        <= make_interval(secs => (SELECT c."accidentalCheckoutSeconds" FROM "SystemConfiguration" c WHERE c."id" = 1))
                  AND NOT EXISTS (SELECT 1 FROM "Attendance" v WHERE v."userId" = a."userId" AND v."workDate" = a."workDate" AND v."voidedAt" IS NOT NULL)
                 ) AS "void"
            FROM "Attendance" a
           WHERE a."userId" = ${actor.id} AND a."checkOutAt" IS NULL
             FOR UPDATE
        )
        UPDATE "Attendance" s
           SET "checkOutAt" = t."closeAt",
               "autoClosed" = t."stale",
               "voidedAt" = CASE WHEN t."void" THEN ${NOW} END,
               "voidReason" = CASE WHEN t."void" THEN ${ACCIDENTAL_CHECK_OUT} END
          FROM target t
         WHERE s."id" = t."attendanceId"
        RETURNING ${CHECK_OUT_COLUMNS}`;
      if (rows.length === 0) throw notCheckedIn();
      const row = rows[0];
      const at = await databaseClock(tx);
      if (row.autoClosed) {
        await audit.record(tx, autoClosedEvent(row, "found at the employee's check-out", at));
      } else if (row.voidedAt) {
        // an accidental check-out: ONE event, the void - the session is kept, as the record of what happened
        await audit.record(tx, {
          action: "ATTENDANCE_VOIDED",
          entity: "Attendance",
          entityId: row.id,
          organizationId: row.organizationId,
          actorId: actor.id,
          subjectUserId: row.userId,
          before: { ...view(row), checkOutAt: null, voidedAt: undefined, voidReason: undefined },
          after: view(row),
          reason: row.voidReason,
          at,
        });
      } else {
        await audit.record(tx, {
          action: "ATTENDANCE_CHECKED_OUT",
          entity: "Attendance",
          entityId: row.id,
          organizationId: row.organizationId,
          actorId: actor.id,
          subjectUserId: row.userId,
          before: { ...view(row), checkOutAt: null },
          after: view(row),
          at,
        });
      }
      return presentCheckOut(actor, row);
    });
  });
}

const invalidInterval = (message, details) => new AppError(400, "INVALID_ATTENDANCE_INTERVAL", message, details);
const voidedSession = () => new AppError(409, "ATTENDANCE_VOIDED", "A voided attendance session cannot be corrected");

// ---- correction ---------------------------------------------------------------------------------------
// An ADMIN (of their own Organization; SUPER_ADMIN has no attendance access) corrects the check-out of a session - which is also how an administrator closes a session that is still open. A session of
// ANOTHER Organization does not exist for an ADMIN: the answer is the same 404 as for an unknown id, and the attempt is audited as a refusal. The Organization that decides is the one the
// session was RECORDED in. What a correction changes is "checkOutAt", "autoClosed" (it is no longer the system's closure) and "correctedAt"; whose session it is, its day, its zone
// and its snapshot are never touched (the application role has no UPDATE on them, and the database refuses it for every role).
// The update and its audit record are one transaction: either both exist or neither does. The update is a compare-and-swap on the values that were read, so two admins (or an admin
// and the employee, or the cleanup job) changing the same record cannot overwrite each other unnoticed: the one that lost gets 409 and has to look at the record again.
async function correctAttendance(actor, id, { checkOutAt, reason }) {
  const target = await prisma.attendance.findUnique({ where: { id }, select: { userId: true, organizationId: true, voidedAt: true } });
  if (!target) throw new AppError(404, "NOT_FOUND", "Attendance record not found");
  const denied = { action: "ATTENDANCE_CORRECTION_DENIED", entity: "Attendance", entityId: id, subjectUserId: target.userId };
  await audit.guarded(actor, denied, () => permissions.assertCanCorrectAttendance(actor, target));
  await audit.guarded(actor, denied, () => assertModuleAvailable(prisma, actor.organizationId, ATTENDANCE)); // an unavailable module blocks every operation of it
  if (target.voidedAt) throw voidedSession();

  return prisma.$transaction(async (tx) => {
    await assertModuleAvailable(tx, actor.organizationId, ATTENDANCE, { lock: true }); // and again in the transaction, under the Organization's row lock
    const now = await databaseClock(tx);
    const current = await tx.attendance.findUnique({ where: { id }, select: { ...ATTENDANCE_SELECT, organizationId: true, voidedAt: true, voidReason: true } });
    if (!current) throw new AppError(404, "NOT_FOUND", "Attendance record not found");
    permissions.assertCanCorrectAttendance(actor, current); // the decision again, on the row this transaction reads
    if (current.voidedAt) throw voidedSession(); // a voided session is the record of an accidental check-out: it never changes (PostgreSQL refuses it as well)

    if (checkOutAt < current.checkInAt) {
      throw invalidInterval("checkOutAt cannot be earlier than the check-in", {
        checkInAt: current.checkInAt,
      });
    }
    if (checkOutAt > now) {
      throw invalidInterval("checkOutAt cannot be in the future");
    }
    // Sessions of one employee must not overlap: stay at or before the next check-in. (A voided session is not a session: it is left out of every calculation.)
    const next = await tx.attendance.findFirst({
      where: { userId: current.userId, checkInAt: { gt: current.checkInAt }, voidedAt: null },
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

    let count;
    try {
      ({ count } = await tx.attendance.updateMany({
        where: {
          id,
          checkOutAt: current.checkOutAt,
          autoClosed: current.autoClosed,
          correctedAt: current.correctedAt,
        },
        data: { checkOutAt, autoClosed: false, correctedAt: now },
      }));
    } catch (err) {
      // The look at the next session above sees only what was COMMITTED. A check-in that committed in between is caught by the database (exclusion constraint
      // "Attendance_no_overlap"): the same answer as the service's own check, never the database's text. The failed statement ends the transaction, so nothing is written.
      if (/Attendance_no_overlap/.test(String(err?.message))) throw invalidInterval("checkOutAt would overlap the employee's next session");
      throw err;
    }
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
      organizationId: current.organizationId,
      subjectUserId: current.userId,
      before: view(current),
      after: view(updated),
      reason,
      at: await databaseClock(tx),
    });
    return updated;
  });
}

// ---- housekeeping -----------------------------------------------------------------------------------
// For the cleanup job (src/jobs/closeStaleAttendance.js): closes every forgotten session that nobody has checked in over yet. Safe to repeat and to run next to check-ins and
// corrections:
//  - every update is conditional ("still open"), so a session is closed at most once - and audited exactly once: the audit rows are written from what the UPDATE returned, in
//    the same transaction;
//  - rows another transaction is working on right now are skipped (SKIP LOCKED): that transaction deals with them;
//  - a transaction-level advisory lock (keyed by the schema of the installation) lets only one run work at a time (the others report locked);
//  - the work is done in batches, so no single statement runs long (the application role has a statement timeout);
//  - it never creates a session and never changes a day: workDate, the zone and the snapshot stay as they were recorded.
// It does not look at the Organization: a session of a DEACTIVATED Organization is preserved by its deactivation and closed by this job like any other when it is forgotten.
const CLEANUP_LOCK_KEY = 71_540_201;
const BATCH_SIZE = 500;

async function closeStaleSessions() {
  return prisma.$transaction(
    async (tx) => {
      // One run at a time PER INSTALLATION: an advisory lock belongs to the whole database, the sessions it protects belong to a schema, so the key is (this constant, the schema) - the
      // pattern of the Organization check gate. A deployment has one schema, so for it nothing changes; two installations in one database (the test harness runs several in parallel)
      // no longer make each other's run report "locked" and close nothing.
      const [{ locked }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(${CLEANUP_LOCK_KEY}::int, hashtext(current_schema())) AS locked`;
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
          RETURNING a."id", a."userId", a."organizationId", a."orgUnitId", a."workDate", a."checkInAt", a."checkOutAt", a."autoClosed", a."correctedAt", a."timeZoneSnapshot"`;
        if (batch.length > 0) {
          const at = await databaseClock(tx);
          await audit.recordMany(tx, batch.map((session) => autoClosedEvent(session, "found by the cleanup job", at)));
        }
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

// The page and its total come from ONE SNAPSHOT: a list and its total must never contradict each other (a page with more rows than "total"), not even while sessions are
// being written. Two statements in one REPEATABLE READ transaction see exactly the same committed state (read-only: it takes no row lock, and the organization/unit constraint
// checks that refuse REPEATABLE READ are about writes). `withVoided` says that the rows being read may be voided ones and that the answer therefore carries voidedAt and
// voidReason (only then: an ordinary list never has them).
async function findPage(where, query, include, withVoided = false) {
  const [data, total] = await prisma.$transaction(
    [
      prisma.attendance.findMany({
        where,
        select: { ...ATTENDANCE_SELECT, ...(withVoided ? { voidedAt: true, voidReason: true } : {}), ...include },
        // The id is the tie-breaker: sessions that share a check-in instant (imported or system-made data) must still have ONE place in the order, or page 2 repeats rows of page 1
        // and skips others (found by the reads tests): the pages partition the set.
        orderBy: [{ checkInAt: "desc" }, { id: "desc" }],
        ...toPrisma(query),
      }),
      prisma.attendance.count({ where }),
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return { data, meta: buildMeta(query, total) };
}

// A VOIDED session is excluded - from the rows, from the count, from every total - unless the caller may see voided sessions AND asked for them (`includeVoided`). Who may is the
// policy's (permissions.voidedAttendanceVisibility); for everybody else the parameter is simply ignored: no error, no voided row, nothing that tells them one exists.
const showsVoided = (actor, query, scope) => query.includeVoided === true && permissions.voidedAttendanceVisibility(actor) === scope;
const voidedCondition = (included) => (included ? {} : { voidedAt: null });

// Your own attendance: a MANAGER or an EMPLOYEE (the route says so; an ADMIN or a SUPER_ADMIN has none). An EMPLOYEE may ask for their own voided sessions.
async function listMine(actor, query) {
  if (!permissions.MEMBER_ROLES.includes(actor?.role)) {
    throw permissions.deny(403, "FORBIDDEN", "You are not allowed to view attendance", "NOT_A_MEMBER");
  }
  await assertModuleAvailable(prisma, actor.organizationId, ATTENDANCE); // historical reads obey the gate too
  const withVoided = showsVoided(actor, query, "own");
  return findPage({ userId: actor.id, ...voidedCondition(withVoided), ...dateCondition(query) }, query, undefined, withVoided);
}

// ADMIN: everyone of their own Organization (the voided sessions too, when asked). MANAGER: their own sessions + the sessions of the EMPLOYEES recorded in the units of their CURRENT
// subtree (MANAGER_TEAM_ATTENDANCE_ROLES, interpretation I1), never a voided one. The Organization that decides is the one the session was RECORDED in. A SUPER_ADMIN has no
// access to any Organization's attendance: permissions.organizationScope refuses it (403), so no query is ever built for it.
async function listTeam(actor, query) {
  permissions.assertCanListTeamAttendance(actor);
  const conditions = [dateCondition(query)];

  conditions.push(permissions.organizationScope(actor)); // the caller's own Organization, from the database user
  if (query.organizationId) permissions.resolveOrganization(actor, query.organizationId); // naming another Organization is refused (403)
  await assertModuleAvailable(prisma, actor.organizationId, ATTENDANCE); // historical reads obey the gate too (after the role: a role that may not read is told so)

  if (actor.role === permissions.MANAGER) {
    // THE APPROVED RULE (Phase 5): a manager sees a session when the unit it was RECORDED in (the snapshot, never altered) is in the manager's CURRENT subtree. So a manager keeps no
    // access to a unit they were once assigned to and left, and an employee's transfer neither moves their past to the new manager nor takes it from the old one. A session
    // with NO unit snapshot (every row of the history: the unit was never recorded) is NOT visible to a manager - it is never judged by where its employee is now; that fallback of
    // Phase 4 is gone. An ADMIN reads it, within their Organization. A manager's OWN sessions are always theirs (GET /api/attendance/me says the same); the sessions of the
    // OTHER managers of the subtree are not part of "the employees in my scope" (I1).
    const visible = await getVisibleUnitIds(actor);
    conditions.push({
      OR: [{ userId: actor.id }, { orgUnitId: { in: visible }, user: { role: { in: permissions.MANAGER_TEAM_ATTENDANCE_ROLES } } }],
    });
  }
  if (query.userId) conditions.push({ userId: query.userId });

  const withVoided = showsVoided(actor, query, "organization");
  conditions.push(voidedCondition(withVoided));
  return findPage({ AND: conditions }, query, { user: { select: { id: true, name: true, orgUnitId: true } } }, withVoided);
}

module.exports = {
  presentCheckOut, // pure; exported for the unit tests of what a check-out answers
  checkIn,
  checkOut,
  correctAttendance,
  closeStaleSessions,
  CLEANUP_LOCK_KEY,
  listMine,
  listTeam,
};
