-- RECORD of the FIFTH change applied to hrms-system-db on 2026-12-14 (AuditLog: TRUNCATE is refused for every role; both append-only triggers are ENABLE ALWAYS).
-- One transaction, rehearsed on a restored copy after a verified pg_dump (Desktop\HRMS-DB-Backups\hrms-system-db-before-auditlog-*). Before the change, measured on that copy (rolled back):
-- the OWNER could TRUNCATE "AuditLog" directly and through TRUNCATE "User" / "OrgUnit" / "Organization" CASCADE, and in session_replication_role = replica even DELETE and UPDATE were
-- not intercepted; the application role (hr_app) was refused everywhere except INSERT and SELECT. After: every one of those owner routes is refused (42501), hr_app is unchanged.
-- Verified on the live database with non-destructive checks only: 31 triggers, both AuditLog triggers enabled = 'A', 57 audit rows with the same checksum as before, hr_app privileges unchanged.
-- Documentation, not a migration: the database is changed directly (README, "Database"); this file is never run again (its preconditions refuse a database that already has the change).
-- HRMS AuditLog: TRUNCATE is refused for every role, and the append-only triggers also fire when a session switches triggers off. ONE transaction. Run as the owner role against exactly one database:
--   psql -v ON_ERROR_STOP=1 -v expected_db=<name> -f apply5-auditlog-truncate.sql
-- Until now the audit trail was protected against UPDATE and DELETE by a ROW-level trigger ("AuditLog_append_only"), which a TRUNCATE never fires: the owner role could empty the trail with one
-- statement, and so could a cascade ("TRUNCATE "User" CASCADE" reaches "AuditLog" through its foreign keys). The application role never could (it has no such privilege: unchanged).
--   1. a STATEMENT-level BEFORE TRUNCATE trigger refuses it (PostgreSQL fires it for every table a cascade touches). It reuses the function of the row-level trigger (SQLSTATE 42501).
--   2. both triggers are ENABLE ALWAYS: they also fire in a session that set session_replication_role = replica (what a superuser does to bypass ordinary triggers).
-- What this does NOT do (documented in docs/AUDIT-PROTECTION.md): the table owner and a superuser can still DROP the trigger, ALTER TABLE ... DISABLE TRIGGER, or DROP the table. No PostgreSQL
-- privilege or trigger can stop the role that owns the table; the protection is against accident, against every other role, and against the cascade and replica-role routes.
-- No row of "AuditLog" is read for its content, written or removed: the rows are only counted and checksummed before and after.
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
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '"AuditLog"'::regclass AND tgname = 'AuditLog_append_only' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'Precondition: the row-level trigger AuditLog_append_only is missing or not in its expected (origin) state';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '"AuditLog"'::regclass AND tgname = 'AuditLog_no_truncate') THEN
    RAISE EXCEPTION 'Precondition: this change is already applied';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal) <> 30 THEN
    RAISE EXCEPTION 'Precondition: expected exactly the 30 known triggers';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'audit_log_is_append_only' AND pronamespace = 'public'::regnamespace) THEN
    RAISE EXCEPTION 'Precondition: the function audit_log_is_append_only is missing';
  END IF;
  -- what must be unchanged afterwards: how many rows the trail has and a checksum over all of them (ids in order)
  PERFORM set_config('hrms.audit_rows', (SELECT count(*)::text FROM "AuditLog"), true);
  PERFORM set_config('hrms.audit_digest', (SELECT coalesce(md5(string_agg("id"::text || ':' || "action" || ':' || "createdAt"::text, ',' ORDER BY "createdAt", "id")), 'empty') FROM "AuditLog"), true);
  PERFORM set_config('hrms.hr_app_privs', (SELECT coalesce(string_agg(privilege_type, ',' ORDER BY privilege_type), 'none') FROM information_schema.table_privileges WHERE grantee = 'hr_app' AND table_schema = 'public' AND table_name = 'AuditLog'), true);
END
$pre$;

CREATE TRIGGER "AuditLog_no_truncate" BEFORE TRUNCATE ON "AuditLog" FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only();
ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_no_truncate";
ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_append_only";

DO $post$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '"AuditLog"'::regclass AND tgname = 'AuditLog_no_truncate' AND tgenabled = 'A' AND (tgtype & 1) = 0 AND (tgtype & 2) <> 0 AND (tgtype & 32) <> 0) THEN
    RAISE EXCEPTION 'Postcondition: AuditLog_no_truncate is not an ALWAYS-enabled statement-level BEFORE TRUNCATE trigger';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '"AuditLog"'::regclass AND tgname = 'AuditLog_append_only' AND tgenabled = 'A' AND (tgtype & 1) = 1) THEN
    RAISE EXCEPTION 'Postcondition: AuditLog_append_only is not an ALWAYS-enabled row-level trigger';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal) <> 31 THEN
    RAISE EXCEPTION 'Postcondition: expected 31 triggers';
  END IF;
  IF (SELECT count(*)::text FROM "AuditLog") <> current_setting('hrms.audit_rows') THEN RAISE EXCEPTION 'Postcondition: the number of audit rows changed'; END IF;
  IF (SELECT coalesce(md5(string_agg("id"::text || ':' || "action" || ':' || "createdAt"::text, ',' ORDER BY "createdAt", "id")), 'empty') FROM "AuditLog") <> current_setting('hrms.audit_digest') THEN
    RAISE EXCEPTION 'Postcondition: the audit rows changed';
  END IF;
  IF (SELECT coalesce(string_agg(privilege_type, ',' ORDER BY privilege_type), 'none') FROM information_schema.table_privileges WHERE grantee = 'hr_app' AND table_schema = 'public' AND table_name = 'AuditLog') <> current_setting('hrms.hr_app_privs') THEN
    RAISE EXCEPTION 'Postcondition: the privileges of hr_app on AuditLog changed';
  END IF;
END
$post$;

COMMIT;
\echo 'applied'
