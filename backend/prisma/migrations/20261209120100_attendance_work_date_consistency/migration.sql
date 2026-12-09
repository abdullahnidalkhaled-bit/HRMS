-- Phase 1 remediation, migration 8: an Attendance row's "workDate" must be the calendar date of its "checkInAt" in the time zone
-- the row says it used ("timeZoneSnapshot").
--
-- WHY. "Attendance_one_session_per_workdate" makes ("userId", "workDate") unique for every row that is not a legacy duplicate.
-- That protects the rule "one session per user per DAY" only if "workDate" really is the day of the check-in. Until now nothing
-- tied them together: a writer could insert a second session of the same day with another "workDate" and the index would accept
-- it. The attendance service computes "workDate" with hr_work_date(), but a database rule must not depend on its caller.
--
-- THE RULE (for rows inserted from now on, and for any later change of these three columns):
--     "workDate" = hr_work_date("checkInAt", "timeZoneSnapshot")
-- hr_work_date (migration attendance_user_indexes_and_work_date) converts the UTC timestamp to the given IANA zone and takes the
-- date. The zone is the one global business time zone of the installation (COMPANY_TIMEZONE); the service writes it into
-- "timeZoneSnapshot" with every new session, so the database can verify the row against ITS OWN snapshot. The database does not
-- hold the company time zone itself (it is configuration of the application): a writer that also invents a wrong snapshot is not
-- caught by this rule, but it can no longer pick a "workDate" that disagrees with the snapshot it declares. An unknown zone name
-- is refused by hr_work_date itself (SQLSTATE 22023).
--
-- "timeZoneSnapshot" becomes NOT NULL: a new row without it would otherwise escape the rule. Every existing row has it (the Phase 1
-- backfill wrote 'UTC'); the migration verifies that first and stops, with a count, if one does not.
--
-- HISTORY IS NOT TOUCHED. No existing row is read for a decision or modified: no "workDate" is recalculated, no snapshot is
-- rewritten, no "legacyMultiSessionExempt" changes, and the trigger does not fire for the updates that close or correct a session
-- (it only watches "workDate", "checkInAt" and "timeZoneSnapshot"). The partial unique index is unchanged.
--
-- Recovery: DROP TRIGGER "Attendance_work_date_consistency" ON "Attendance"; DROP FUNCTION "attendance_work_date_matches_check_in"();
-- ALTER TABLE "Attendance" ALTER COLUMN "timeZoneSnapshot" DROP NOT NULL;

DO $check$
DECLARE
  without_snapshot integer;
BEGIN
  SELECT count(*) INTO without_snapshot FROM "Attendance" WHERE "timeZoneSnapshot" IS NULL;
  IF without_snapshot > 0 THEN
    RAISE EXCEPTION 'Cannot require a time-zone snapshot: % attendance row(s) have none. The Phase 1 backfill should have written one; investigate before migrating.', without_snapshot;
  END IF;
END
$check$;

ALTER TABLE "Attendance" ALTER COLUMN "timeZoneSnapshot" SET NOT NULL;

CREATE FUNCTION "attendance_work_date_matches_check_in"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW."workDate" IS DISTINCT FROM "hr_work_date"(NEW."checkInAt", NEW."timeZoneSnapshot") THEN
    RAISE EXCEPTION 'Attendance workDate must be the date of checkInAt in the time zone of timeZoneSnapshot'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_work_date_matches_check_in';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "Attendance_work_date_consistency"
  BEFORE INSERT OR UPDATE OF "workDate", "checkInAt", "timeZoneSnapshot" ON "Attendance"
  FOR EACH ROW EXECUTE FUNCTION "attendance_work_date_matches_check_in"();
