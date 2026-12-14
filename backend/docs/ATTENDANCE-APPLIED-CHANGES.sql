-- RECORD of the FOURTH change applied to hrms-system-db on 2026-12-14 (Attendance: sessions of one user never overlap; one transaction, rehearsed on a restored copy after a verified pg_dump).
-- Documentation, not a migration: the database is changed directly (README, "Database"); this file is never run again (its preconditions refuse a database that already has the change).
-- HRMS Attendance: the sessions of ONE user never overlap, enforced by PostgreSQL. ONE transaction. Run as the owner role against exactly one database:
--   psql -v ON_ERROR_STOP=1 -v expected_db=<name> -f apply4-attendance-overlap.sql
-- Until now only the correction service looked at it ("checkOutAt would overlap the employee's next session"); a race between a correction and a check-in, or any writer that
-- skipped the service, could store two overlapping sessions. A session is the range [checkInAt, checkOutAt) - an OPEN one runs to infinity - and the sessions of one user that
-- count (not VOIDED, not the legacy extra sessions that predate the one-session-per-day rule) must not overlap: back-to-back (check-out = the next check-in) is fine.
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
BEGIN
  IF current_database() <> current_setting('hrms.expected_db') THEN
    RAISE EXCEPTION 'Connected to "%" but this run was told to change "%"', current_database(), current_setting('hrms.expected_db');
  END IF;
  IF current_schema() <> 'public' THEN RAISE EXCEPTION 'Expected the public schema, got %', current_schema(); END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Attendance_no_overlap' AND conrelid = '"Attendance"'::regclass) THEN
    RAISE EXCEPTION 'Precondition: this change is already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'btree_gist') THEN
    RAISE EXCEPTION 'Precondition: the extension btree_gist is not available on this server';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal) <> 30 THEN
    RAISE EXCEPTION 'Precondition: expected exactly the 30 known triggers';
  END IF;
  -- the data must already satisfy the rule, or the constraint would be refused: say so clearly instead
  IF EXISTS (
    SELECT 1 FROM "Attendance" a JOIN "Attendance" b ON a."userId" = b."userId" AND a."id" < b."id"
     WHERE a."voidedAt" IS NULL AND b."voidedAt" IS NULL AND NOT a."legacyMultiSessionExempt" AND NOT b."legacyMultiSessionExempt"
       AND tsrange(a."checkInAt", COALESCE(a."checkOutAt", 'infinity'::timestamp), '[)') && tsrange(b."checkInAt", COALESCE(b."checkOutAt", 'infinity'::timestamp), '[)')
  ) THEN
    RAISE EXCEPTION 'Precondition: overlapping sessions of one user exist in Attendance; they must be reviewed before this rule can be applied';
  END IF;
END
$pre$;

-- trigger-free equality on text inside a GiST exclusion constraint needs the contrib operator classes (a trusted extension; created once, in "public", like pg_trgm)
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_no_overlap"
  EXCLUDE USING gist ("userId" WITH =, tsrange("checkInAt", COALESCE("checkOutAt", 'infinity'::timestamp), '[)') WITH &&)
  WHERE ("voidedAt" IS NULL AND NOT "legacyMultiSessionExempt");

DO $post$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Attendance_no_overlap' AND contype = 'x') THEN
    RAISE EXCEPTION 'Postcondition: the exclusion constraint is missing';
  END IF;
  IF (SELECT count(*) FROM "Attendance") <> 4 THEN RAISE EXCEPTION 'Postcondition: the number of sessions changed'; END IF;
END
$post$;

COMMIT;
\echo 'applied'
