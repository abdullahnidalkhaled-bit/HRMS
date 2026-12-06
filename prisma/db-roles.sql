-- The restricted database role of the RUNNING application (least privilege).
--
-- Run it as a SUPERUSER of the server (normally `postgres`, which is also the migration account), AFTER
-- `prisma migrate deploy`. A superuser is required: since PostgreSQL 16 even the `ALTER ROLE ... NOSUPERUSER ...` line
-- below is refused to a role that is not one ("Only roles with the SUPERUSER attribute may change the SUPERUSER
-- attribute"), so an owner with only CREATEROLE cannot run this file. The password is NOT in this file: it is passed on
-- the command line, so it is never committed:
--
--   psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -v app_pw="$(openssl rand -base64 32)" -f prisma/db-roles.sql
--
-- Put the same password in DATABASE_URL (a secret store, not a file in git). Optional variables:
--   -v app_role=hr_app       the name of the role (default hr_app)
--   -v db_name=hr_system     the database to allow it to connect to (default: the one you are connected to)
--
-- Safe to run again: it creates the role once, and every run sets the password given on the command line
-- (that is how the password is rotated) and re-applies the privileges below.
\set ON_ERROR_STOP on

\if :{?app_pw}
\else
  -- An ERROR (not \quit, which ends psql with exit code 0) so that ON_ERROR_STOP makes psql fail and a deploy script notices.
  \echo 'app_pw is required: psql -v app_pw="$(openssl rand -base64 32)" -f prisma/db-roles.sql'
  DO $$ BEGIN RAISE EXCEPTION 'app_pw is required: pass the application role password with psql -v app_pw=...'; END $$;
\endif
\if :{?app_role}
\else
  \set app_role hr_app
\endif
\if :{?db_name}
\else
  SELECT current_database() AS db_name \gset
\endif

-- ---- the role --------------------------------------------------------------------------------------
SELECT format('CREATE ROLE %I LOGIN', :'app_role')
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'app_role') \gexec

-- A login role that can do nothing but use the application's tables.
ALTER ROLE :"app_role" WITH LOGIN PASSWORD :'app_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Limits that apply to every session of the role (not to the migration owner):
--   a statement that runs longer than 5 s is cancelled, a wait for a lock longer than 3 s gives up, and a transaction
--   left open and idle for 10 s is rolled back, so a stuck request cannot hold locks or connections for long.
ALTER ROLE :"app_role" SET statement_timeout = '5s';
ALTER ROLE :"app_role" SET lock_timeout = '3s';
ALTER ROLE :"app_role" SET idle_in_transaction_session_timeout = '10s';

-- ---- where it may go -------------------------------------------------------------------------------
GRANT CONNECT ON DATABASE :"db_name" TO :"app_role";

-- Nobody but the owner creates objects in the public schema (PostgreSQL 14 and older let every role do it).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO :"app_role";

-- ---- what it may do: only what the application code really needs ---------------------------------------
GRANT SELECT, INSERT, UPDATE         ON "User"               TO :"app_role"; -- users are deactivated, never deleted
GRANT SELECT, INSERT, UPDATE         ON "Attendance"         TO :"app_role"; -- attendance history is never deleted
GRANT SELECT, INSERT, UPDATE, DELETE ON "OrgUnit"            TO :"app_role"; -- empty units can be deleted
GRANT SELECT, INSERT, UPDATE, DELETE ON "PasswordResetToken" TO :"app_role"; -- created, marked used, cleaned up
GRANT SELECT, INSERT                 ON "AuditLog"           TO :"app_role"; -- append-only: no UPDATE, no DELETE
-- (nothing on "_prisma_migrations": the application never reads or changes the migration history)

-- ---- tables created by FUTURE migrations ------------------------------------------------------------
-- The owner that runs this script is the one that runs the migrations, so tables it creates later in public get the
-- everyday rights automatically (no DELETE: grant that, and append-only tables like the audit log, explicitly in the
-- migration that creates the table). Without this line a new table would be invisible to the application until
-- somebody remembered a GRANT.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO :"app_role";

-- The audit trail must stay append-only whatever the defaults above say.
REVOKE UPDATE, DELETE, TRUNCATE ON "AuditLog" FROM :"app_role";
