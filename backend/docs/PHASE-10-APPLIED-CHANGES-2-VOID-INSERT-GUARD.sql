-- RECORD of the SECOND change applied to hrms-system-db on 2026-12-14 (one transaction, rehearsed on a restored copy first, after a fresh pg_dump). Documentation, not a migration:
-- the database is changed directly (README, "Database"); this file is never run again (its preconditions refuse a database that already has the change).
-- HRMS Phase 10, second change: "Attendance_void_guard" also judges an INSERT.
-- FINDING (test worker D1): the guard fired only on UPDATE and DELETE, so a CLOSED row that already carried voidedAt / voidReason could be INSERTED directly - by the owner
-- role and by the application role (which has INSERT on "Attendance") - and be hidden from every list, whatever its length. A session is voided ONLY by the check-out that
-- closes it (an UPDATE); it is never created voided. Run as the owner role against exactly one database:
--   psql -v ON_ERROR_STOP=1 -v expected_db=<name> -f apply2-void-insert.sql
\set ON_ERROR_STOP on
\if :{?expected_db}
\else
  \echo 'expected_db is required (psql -v expected_db=<database name>)'
  \quit
\endif

BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';

SELECT set_config('hrms.expected_db', :'expected_db', true);
DO $pre$
DECLARE
  def text;
BEGIN
  IF current_database() <> current_setting('hrms.expected_db') THEN
    RAISE EXCEPTION 'Connected to "%" but this run was told to change "%"', current_database(), current_setting('hrms.expected_db');
  END IF;
  SELECT pg_get_triggerdef(t.oid) INTO def FROM pg_trigger t WHERE t.tgname = 'Attendance_void_guard' AND t.tgrelid = '"Attendance"'::regclass AND NOT t.tgisinternal;
  IF def IS NULL THEN RAISE EXCEPTION 'Precondition: the trigger Attendance_void_guard does not exist'; END IF;
  IF def ILIKE '%INSERT%' THEN RAISE EXCEPTION 'Precondition: Attendance_void_guard already fires on INSERT (this change is applied)'; END IF;
  IF (SELECT count(*) FROM "Attendance" WHERE "voidedAt" IS NOT NULL) <> 0 THEN
    RAISE EXCEPTION 'Precondition: voided sessions exist; this change must be reviewed against them first';
  END IF;
END
$pre$;

CREATE OR REPLACE FUNCTION public.attendance_void_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  threshold integer;
BEGIN
  -- A session is never CREATED voided: it is voided by the check-out that closes it, which is an UPDATE of an open session.
  IF TG_OP = 'INSERT' THEN
    IF NEW."voidedAt" IS NOT NULL OR NEW."voidReason" IS NOT NULL THEN
      RAISE EXCEPTION 'A session cannot be created voided: only the check-out that closes an open session can void it'
        USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_only_at_check_out';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD."voidedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'A voided attendance session is an audit record and cannot be deleted'
        USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_is_permanent';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD."voidedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'A voided attendance session is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_is_immutable';
  END IF;
  IF NEW."voidedAt" IS NULL THEN
    RETURN NEW; -- an ordinary change
  END IF;

  -- This statement VOIDS the session: only the check-out that closes it can, and only when it was accidentally short.
  IF OLD."checkOutAt" IS NOT NULL OR NEW."checkOutAt" IS NULL OR NEW."autoClosed" OR NEW."correctedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'Only the check-out of an open session can void it'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_only_at_check_out';
  END IF;
  SELECT "accidentalCheckoutSeconds" INTO threshold FROM "SystemConfiguration" WHERE "id" = 1;
  IF threshold IS NULL OR NEW."checkOutAt" - NEW."checkInAt" > make_interval(secs => threshold) THEN
    RAISE EXCEPTION 'Only an accidental (very short) session can be voided'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_only_accidental';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER "Attendance_void_guard" ON "Attendance";
CREATE TRIGGER "Attendance_void_guard" BEFORE INSERT OR UPDATE OR DELETE ON "Attendance"
  FOR EACH ROW EXECUTE FUNCTION attendance_void_guard();

DO $post$
DECLARE
  def text;
BEGIN
  SELECT pg_get_triggerdef(t.oid) INTO def FROM pg_trigger t WHERE t.tgname = 'Attendance_void_guard' AND t.tgrelid = '"Attendance"'::regclass AND NOT t.tgisinternal;
  IF def IS NULL OR def NOT ILIKE '%INSERT%' OR def NOT ILIKE '%UPDATE%' OR def NOT ILIKE '%DELETE%' THEN
    RAISE EXCEPTION 'Postcondition: Attendance_void_guard must fire on INSERT, UPDATE and DELETE (got: %)', def;
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal) <> 26 THEN
    RAISE EXCEPTION 'Postcondition: expected the 26 triggers to remain';
  END IF;
END
$post$;

COMMIT;
\echo 'applied'
