-- Phase 5, migration 1: the attendance snapshot of the ORGANIZATION becomes mandatory, and the moment from which the snapshot of the UNIT is mandatory is written down.
--
-- WHAT THE HISTORY LOOKS LIKE (Phase 1, migration 6). Every existing session has "organizationId": it was backfilled from the employee's Organization, which is
-- provable (an employee has one Organization for life). "orgUnitId" is NULL for the existing sessions: the database has no reliable record of the unit an employee
-- belonged to on a past day, and it is NEVER filled in with the unit they have NOW. Nothing in this migration changes a value of any session.
--
-- 1. "organizationId" becomes NOT NULL. If a row without one exists the migration STOPS and reports how many (it never guesses an Organization); with the Phase 1
--    backfill there are none.
--
-- 2. THE CUTOVER. From Phase 5 on, the service writes the unit of the employee into every new session. The database makes that a rule, not a habit - but "the unit
--    must be set" cannot be a plain NOT NULL / CHECK: the historical rows legitimately have none, and a restore of an old backup into this schema must stay possible.
--    So the rule is about the sessions that are NEW, and "new" is a point in time kept in the one place where this installation keeps its authoritative settings:
--        "SystemConfiguration"."attendanceSnapshotsSince"  = the moment of this migration (the database clock, UTC)
--    A session checked in at or after that moment must carry a complete, current snapshot (the next migration enforces it with a trigger); a session checked in before
--    it - which is every historical row, and any old data restored later - may have no unit. The column has no default: only a privileged role can change it, on purpose.
--    The ADD COLUMN fires no trigger and does not touch the business time zone or its "updatedAt".
--
-- 3. Two indexes for the queries this phase makes the common ones: the list of an Organization (an ADMIN's team list) and the list of the units a manager sees.
--
-- Recovery: DROP INDEX both; ALTER TABLE "SystemConfiguration" DROP COLUMN "attendanceSnapshotsSince"; ALTER TABLE "Attendance" ALTER COLUMN "organizationId" DROP NOT NULL.
-- Forward-only once applied: never edit this file.

DO $check$
DECLARE
  missing integer;
BEGIN
  SELECT count(*) INTO missing FROM "Attendance" WHERE "organizationId" IS NULL;
  IF missing > 0 THEN
    RAISE EXCEPTION 'Cannot make the Organization snapshot of attendance mandatory: % session(s) have none. Nothing was changed; the Organization of a session is never guessed.', missing;
  END IF;
END
$check$;

ALTER TABLE "Attendance" ALTER COLUMN "organizationId" SET NOT NULL;

-- the moment of this migration: the database clock, UTC (like every timestamp of this project); the default only fills the one existing row and is removed at once
ALTER TABLE "SystemConfiguration" ADD COLUMN "attendanceSnapshotsSince" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC');
ALTER TABLE "SystemConfiguration" ALTER COLUMN "attendanceSnapshotsSince" DROP DEFAULT;

-- no existing session may be "new" by this definition: it would have to carry a unit it cannot have (it cannot happen; the check makes the premise explicit)
DO $premise$
DECLARE
  offending integer;
BEGIN
  SELECT count(*) INTO offending FROM "Attendance" a, "SystemConfiguration" c
   WHERE c."id" = 1 AND a."orgUnitId" IS NULL AND a."checkInAt" >= c."attendanceSnapshotsSince";
  IF offending > 0 THEN
    RAISE EXCEPTION 'Cannot start the attendance snapshot rule now: % existing session(s) were checked in in the future of the database clock and have no unit. Nothing was changed.', offending;
  END IF;
END
$premise$;

CREATE INDEX "Attendance_organizationId_checkInAt_idx" ON "Attendance"("organizationId", "checkInAt" DESC);
CREATE INDEX "Attendance_orgUnitId_checkInAt_idx" ON "Attendance"("orgUnitId", "checkInAt" DESC);
