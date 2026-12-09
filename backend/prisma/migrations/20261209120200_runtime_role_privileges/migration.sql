-- Phase 1 remediation, migration 9: explicit privileges of the application role where the Phase 1 migrations relied on luck.
--
-- Two gaps found by the verification of Phase 1:
--   1. The "Organization" table was added without any GRANT. It worked on the development database only because that database
--      has default privileges (ALTER DEFAULT PRIVILEGES) that hand every new table to the application role.
--   2. The application role of that database holds UPDATE and DELETE on "AuditLog" (the append-only trigger still refuses them, but
--      the privileges should be refused as well: defence in depth). Migration security_tokens_audit_and_password_reset revoked
--      them, but only if the role existed when it ran.
--
-- Same convention as the earlier migrations: it acts only if the application role "hr_app" exists. The COMPLETE, declarative
-- permission model (every table, the timeouts, a check of the result) is prisma/db-roles.sql; this migration only makes sure
-- that a plain `prisma migrate deploy` leaves the two tables above right. REVOKE ALL first, then the exact grant, so a privilege
-- that came from default privileges disappears.
--
--   "Organization": SELECT, INSERT, UPDATE. SELECT: reading it. INSERT: the first-run seed (and, later, creating Organizations).
--                   UPDATE: row locks (SELECT ... FOR NO KEY UPDATE needs it) taken by the "at least one (active) unit" triggers.
--                   No DELETE: Organizations are deactivated, never deleted.
--   "AuditLog":     SELECT, INSERT. No UPDATE, no DELETE, no TRUNCATE.
--   "_prisma_migrations": nothing. The application never reads or writes the migration history.
--
-- Nothing is granted to anybody else, and no data is touched. Recovery: GRANT again what you need (not recommended).
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE ALL ON "Organization" FROM hr_app;
    GRANT SELECT, INSERT, UPDATE ON "Organization" TO hr_app;

    REVOKE ALL ON "AuditLog" FROM hr_app;
    GRANT SELECT, INSERT ON "AuditLog" TO hr_app;

    REVOKE ALL ON "_prisma_migrations" FROM hr_app;
  END IF;
END
$grants$;
