-- Phase 1, migration 6 of 6: the Attendance foundation (snapshot columns) and the one-session-per-work-date rule.
--
-- SNAPSHOT COLUMNS (preparation for Phase 5; the attendance service does not write them yet):
--   "organizationId"      the Organization the employee belonged to at check-in.
--   "orgUnitId"           the unit at check-in. UNKNOWN for historical rows: the database has no reliable record of which unit
--                         an employee belonged to on a past day, so it stays NULL instead of being filled with the CURRENT unit.
--   "timeZoneSnapshot"    the IANA time zone used to compute "workDate".
-- They stay NULLABLE in THIS migration because the service still inserted rows without them when it was written. (Later, the
-- migration attendance_work_date_consistency makes "timeZoneSnapshot" NOT NULL, and the service writes it with every new session;
-- Phase 5 fills "organizationId" and can make it NOT NULL too, since every historical row is backfilled below.) Only "orgUnitId"
-- keeps a legitimate historical NULL. Making the snapshots immutable is also a Phase 5 task.
--   Backfill: "organizationId" = the employee's Organization (the single default one for the existing installation).
--   "timeZoneSnapshot" = 'UTC' for every historical row. This is EVIDENCE, NOT PROOF. Historical UTC is strongly supported by the
--   available source code, configuration and data (the first versions of the attendance service computed the work date with
--   startOfUtcDay(); the later database function defaults to COMPANY_TIMEZONE = UTC, which the installation's configuration also
--   states; every stored "workDate" is the UTC date of its check-in), but it cannot be conclusively proven for every historical
--   record: the process environment at the time of each write is unavailable, and the stored values alone cannot tell UTC from a
--   zone between UTC+0 and UTC+3. What this migration VERIFIES is CONSISTENCY WITH UTC, nothing more: if any existing "workDate"
--   differs from the UTC date of its "checkInAt", the history cannot have been computed in UTC and the migration stops (it never
--   guesses a time zone). "workDate" itself is never recalculated, and no snapshot is ever rewritten by a later migration.
--
-- ONE SESSION PER USER PER WORK DATE (approved policy): a user cannot get a second session for a work date, even when the first
-- one is closed or was closed automatically. A UNIQUE index enforces it for every row that is not marked as legacy:
--   "Attendance_one_session_per_workdate"  UNIQUE ("userId", "workDate") WHERE NOT "legacyMultiSessionExempt"
-- HISTORY ALREADY BREAKS THE RULE (several sessions in one day exist), and history must not be deleted, merged or rewritten.
-- So for every (user, work date) with more than one row, ONE existing row (the first: earliest check-in, then creation time,
-- then id) stays NON-exempt as the canonical row, and only the OTHER historical rows get "legacyMultiSessionExempt" = true.
-- Consequences, all verified by tests: every row survives with its values untouched; the canonical row occupies the unique
-- index, so a NEW session for that user and date is refused exactly as for any other date; a user-day with a single row is
-- covered the same way.
-- The marker cannot be abused: a trigger refuses to create a row with the marker set, and to change it afterwards, so nothing
-- (not even a direct write by the application role) can use it to bypass the rule. It is not part of any API.
--
-- The existing "Attendance_one_open_per_user" index and the 16 h / 8 h forgotten-check-out policy are not touched.
--
-- Recovery: one transaction. To undo: drop the trigger, the unique index and the four columns; no historical value is changed
-- by this migration (only the new columns are filled).

-- AlterTable
ALTER TABLE "Attendance"
  ADD COLUMN "organizationId" TEXT,
  ADD COLUMN "orgUnitId" TEXT,
  ADD COLUMN "timeZoneSnapshot" TEXT,
  ADD COLUMN "legacyMultiSessionExempt" BOOLEAN NOT NULL DEFAULT false;

-- The historical time zone must really be UTC (see the header): verify, never assume.
DO $tz$
DECLARE
  mismatches integer;
BEGIN
  SELECT count(*) INTO mismatches FROM "Attendance" WHERE "workDate" IS DISTINCT FROM ("checkInAt")::date;
  IF mismatches > 0 THEN
    RAISE EXCEPTION 'Cannot snapshot the time zone as UTC: % attendance row(s) have a workDate that differs from the UTC date of their check-in, so the history was not computed in UTC. Decide the historical time zone before migrating.', mismatches;
  END IF;
END
$tz$;

-- Backfill the snapshot columns that can be established exactly. "orgUnitId" stays NULL (unknown), see the header.
UPDATE "Attendance" a
   SET "organizationId" = u."organizationId",
       "timeZoneSnapshot" = 'UTC'
  FROM "User" u
 WHERE u."id" = a."userId";

-- Mark the HISTORICAL extra sessions of a user and work date; the first one stays the canonical, non-exempt row.
WITH ranked AS (
  SELECT "id",
         row_number() OVER (PARTITION BY "userId", "workDate" ORDER BY "checkInAt", "createdAt", "id") AS position
    FROM "Attendance"
)
UPDATE "Attendance" a
   SET "legacyMultiSessionExempt" = true
  FROM ranked r
 WHERE r."id" = a."id" AND r.position > 1;

-- AddForeignKey
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A snapshot unit must belong to the snapshot Organization (composite foreign key; skipped while "orgUnitId" is NULL).
ALTER TABLE "Attendance"
  ADD CONSTRAINT "Attendance_unit_same_organization_fkey"
  FOREIGN KEY ("orgUnitId", "organizationId") REFERENCES "OrgUnit"("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- CreateIndex (raw SQL: Prisma cannot express partial indexes)
CREATE UNIQUE INDEX "Attendance_one_session_per_workdate"
  ON "Attendance"("userId", "workDate") WHERE NOT "legacyMultiSessionExempt";

-- The legacy marker can never be set by new data (created AFTER the backfill above, which is the only legitimate writer).
CREATE FUNCTION "attendance_legacy_exemption_is_closed"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."legacyMultiSessionExempt" THEN
      RAISE EXCEPTION 'legacyMultiSessionExempt is reserved for historical rows and cannot be set on a new attendance row'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW."legacyMultiSessionExempt" IS DISTINCT FROM OLD."legacyMultiSessionExempt" THEN
    RAISE EXCEPTION 'legacyMultiSessionExempt cannot be changed after the Phase 1 migration'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "Attendance_legacy_exemption_guard"
  BEFORE INSERT OR UPDATE OF "legacyMultiSessionExempt" ON "Attendance"
  FOR EACH ROW EXECUTE FUNCTION "attendance_legacy_exemption_is_closed"();
