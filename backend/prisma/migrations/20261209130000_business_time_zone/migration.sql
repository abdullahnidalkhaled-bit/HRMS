-- Phase 1 remediation, migration 10: the business time zone becomes DATA OF THE DATABASE, not a value that the writer brings.
--
-- THE GAP. Migration attendance_work_date_consistency made the database check workDate = hr_work_date(checkInAt, timeZoneSnapshot).
-- But "timeZoneSnapshot" was supplied by whoever wrote the row, so a writer could declare another zone and a workDate that is
-- consistent with THAT zone, and the one-session-per-day index would accept a second session of the same day. The approved policy
-- is ONE global business time zone per installation; the database must know it, and the application role must not be able to change it.
--
-- THE SOURCE OF TRUTH. A singleton table "SystemConfiguration" (one row, id = 1: a CHECK and the primary key make a second row
-- impossible, a trigger refuses deleting the row):
--     "businessTimeZone"   an IANA zone name that PostgreSQL knows (pg_timezone_names), checked by a trigger on every change
-- It is changed by the migration role only (an UPDATE, see README "Time zone and clock"): the application role gets SELECT and nothing
-- else (granted below for "hr_app", and by prisma/db-roles.sql for any role). It is not a settings framework: one row, one value.
--
-- THE RULE. For every row inserted from now on:
--     1. "timeZoneSnapshot" = the business time zone of the installation, and
--     2. "workDate" = hr_work_date("checkInAt", that zone).
-- And once written, "workDate", "checkInAt" and "timeZoneSnapshot" of a session are FINAL: an UPDATE that changes any of them is
-- refused (the zone is changeable by the owner, so without this a session could be re-dated into the new zone by direct SQL).
-- Nothing in the application changes them: closing a session and an admin correction touch the check-out only.
-- The attendance service now reads the zone from the same table in the same INSERT, so it always writes the right pair; if the row
-- is missing, no session can be written (the trigger refuses: it never guesses a zone). COMPANY_TIMEZONE of the environment is no
-- longer read.
--
-- INITIAL VALUE. The zone of the NEWEST existing session ("timeZoneSnapshot" of the latest check-in), or 'UTC' when there is none.
-- For this installation that is 'UTC': the 28 historical sessions carry 'UTC' (strongly supported by the evidence, not provable for
-- each record: see the header of attendance_snapshots_and_one_session_per_workdate). An installation whose company zone is another
-- one must set it BEFORE the application is used (README); until then a check-in is refused, never recorded in the wrong zone.
--
-- HISTORY IS NOT TOUCHED. No Attendance row is read for a decision about itself or changed by this migration, and afterwards the
-- date columns of every existing session are final (above): history keeps its own snapshot even after the business zone is changed
-- later. Changing the zone affects NEW sessions only. (The owner can still correct data on purpose by disabling the trigger: that is
-- a deliberate act of a privileged role, visible in the database log, like dropping the audit trigger.)
--
-- Recovery: DROP TRIGGER "SystemConfiguration_guard" ON "SystemConfiguration"; DROP TABLE "SystemConfiguration" (nothing references
-- it); restore the previous body of "attendance_work_date_matches_check_in" from migration attendance_work_date_consistency.

CREATE TABLE "SystemConfiguration" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "businessTimeZone" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SystemConfiguration_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SystemConfiguration_singleton" CHECK ("id" = 1)
);

CREATE FUNCTION "system_configuration_guard"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SystemConfiguration is a singleton and its row cannot be deleted'
      USING ERRCODE = '23514', CONSTRAINT = 'SystemConfiguration_singleton';
  END IF;
  -- The exact, case-sensitive name of a zone of the IANA database that PostgreSQL ships (pg_timezone_names): 'Asia/Riyadh' and 'UTC'
  -- are, 'utc' and 'Asia/Riyadh ' (a space) are not. The legacy fixed-offset names of that database (such as 'EST') are in it too.
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE "name" = NEW."businessTimeZone") THEN
    RAISE EXCEPTION 'businessTimeZone must be the name of an IANA time zone known to PostgreSQL'
      USING ERRCODE = '22023';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW."updatedAt" := now();
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "SystemConfiguration_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "SystemConfiguration"
  FOR EACH ROW EXECUTE FUNCTION "system_configuration_guard"();

INSERT INTO "SystemConfiguration" ("id", "businessTimeZone")
SELECT 1, coalesce((SELECT "timeZoneSnapshot" FROM "Attendance" ORDER BY "checkInAt" DESC, "id" DESC LIMIT 1), 'UTC');

-- The same trigger function name as before (the trigger "Attendance_work_date_consistency" is not touched): only the rule changes.
CREATE OR REPLACE FUNCTION "attendance_work_date_matches_check_in"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  business_zone text;
BEGIN
  -- An EXISTING session keeps its date columns for ever. Closing it, correcting its check-out and a no-op assignment are fine (the
  -- values do not change, nothing is read or checked); re-dating it - to another day, another check-in or, after the business zone
  -- was changed, into the NEW zone - is refused. Without this, "history keeps its own snapshot" would be only a convention.
  IF TG_OP = 'UPDATE' THEN
    IF NEW."workDate" IS DISTINCT FROM OLD."workDate"
       OR NEW."checkInAt" IS DISTINCT FROM OLD."checkInAt"
       OR NEW."timeZoneSnapshot" IS DISTINCT FROM OLD."timeZoneSnapshot" THEN
      RAISE EXCEPTION 'Attendance workDate, checkInAt and timeZoneSnapshot of an existing session cannot be changed'
        USING ERRCODE = '23514', CONSTRAINT = 'Attendance_date_columns_are_final';
    END IF;
    RETURN NEW;
  END IF;

  SELECT "businessTimeZone" INTO business_zone FROM "SystemConfiguration" WHERE "id" = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The business time zone is not configured (SystemConfiguration has no row)'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_business_time_zone';
  END IF;
  IF NEW."timeZoneSnapshot" IS DISTINCT FROM business_zone THEN
    RAISE EXCEPTION 'Attendance timeZoneSnapshot must be the business time zone of the installation'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_time_zone_is_business_zone';
  END IF;
  IF NEW."workDate" IS DISTINCT FROM "hr_work_date"(NEW."checkInAt", business_zone) THEN
    RAISE EXCEPTION 'Attendance workDate must be the date of checkInAt in the time zone of timeZoneSnapshot'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_work_date_matches_check_in';
  END IF;
  RETURN NEW;
END
$fn$;

-- The application role may READ the zone and nothing else (REVOKE ALL first: on a database with default privileges the new table
-- was handed over in full). Same convention as migration runtime_role_privileges: only if the role exists; the complete model
-- for any role is prisma/db-roles.sql.
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE ALL ON "SystemConfiguration" FROM hr_app;
    GRANT SELECT ON "SystemConfiguration" TO hr_app;
  END IF;
END
$grants$;
