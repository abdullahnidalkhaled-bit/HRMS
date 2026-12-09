-- Phase 2, migration 2: the last active ADMIN of an Organization, and the last active SUPER_ADMIN of the system, cannot be removed.
--
-- The rules (approved architecture decision):
--   - an Organization must always have at least one active ADMIN;
--   - the system must always have at least one active SUPER_ADMIN.
-- The application checks them first, under a lock, to answer with a clear 409 (LAST_ADMIN, LAST_SUPER_ADMIN). This migration is what
-- makes them true whoever writes: it does not depend on any service doing its job.
--
-- WHAT IS ENFORCED, and what is not. Both rules are enforced as protections against LOSS, in the style of the unit rules of Phase 1: a
-- change that REMOVES an active ADMIN from an Organization (deactivating them, changing their role, moving them to another Organization,
-- deleting the row) is refused unless another active ADMIN of that Organization remains at commit; the same for the last active SUPER_ADMIN.
-- They are not "the Organization must have an ADMIN from the moment it exists": an Organization is created BEFORE its first administrator
-- in a plain SQL session, and existing data and fixtures are not rewritten by a migration. The API closes that gap itself (POST
-- /api/organizations creates the Organization, its first unit and its first ADMIN in one transaction), and the SUPER_ADMIN bootstrap
-- creates the first SUPER_ADMIN. An Organization or an installation that already has no active administrator is not touched by this
-- migration; it can be repaired by adding one, and it just cannot LOSE the last one.
--
-- Two DEFERRED CONSTRAINT TRIGGERS on "User" (they run at COMMIT, so a transaction may pass through states the rule forbids, such as
-- "promote the second ADMIN, then demote this one", or "deactivate an ADMIN and create their replacement"):
--
--   User_organization_keeps_admin        AFTER DELETE OR UPDATE OF "role", "isActive", "organizationId"
--   User_system_keeps_super_admin        AFTER DELETE OR UPDATE OF "role", "isActive"
--
-- CONCURRENCY. Two transactions that each remove a DIFFERENT administrator each see the other one as "the one that remains". Both
-- triggers therefore first take THE advisory lock of the Organization / unit checks (organization_check_gate, migration
-- organization_check_gate) and only then read: the second transaction waits for the first one to finish and, under READ COMMITTED,
-- sees its committed work. It is the one lock of all these checks, taken as the last thing a transaction does before it commits, so it
-- cannot take part in a deadlock; a REPEATABLE READ transaction is refused (0A000), exactly as for the unit checks. The triggers run as
-- the invoker and only read ("User", "Organization"): the application role needs nothing more than it has.
--
-- The functions are new (nothing existing is replaced); no table, column, constraint, index or row changes.
--
-- Recovery: DROP TRIGGER "User_organization_keeps_admin" ON "User"; DROP TRIGGER "User_system_keeps_super_admin" ON "User"; then drop the
-- two functions. Forward-only otherwise: never edit this file after it was applied.

CREATE FUNCTION "organization_keeps_admin"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  -- Only an ACTIVE ADMIN that stops being one OF THIS ORGANIZATION can break the rule.
  IF OLD."role" <> 'ADMIN' OR NOT OLD."isActive" THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW."role" = 'ADMIN' AND NEW."isActive" AND NEW."organizationId" IS NOT DISTINCT FROM OLD."organizationId" THEN
    RETURN NULL; -- still an active ADMIN of the same Organization: nothing to check, nothing to lock
  END IF;
  PERFORM "organization_check_gate"(TG_TABLE_SCHEMA);
  IF EXISTS (SELECT 1 FROM "Organization" WHERE "id" = OLD."organizationId")
     AND NOT EXISTS (
       SELECT 1 FROM "User" WHERE "organizationId" = OLD."organizationId" AND "role" = 'ADMIN' AND "isActive"
     ) THEN
    RAISE EXCEPTION 'Organization % must keep at least one active administrator', OLD."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'User_organization_keeps_admin';
  END IF;
  RETURN NULL;
END
$fn$;

CREATE CONSTRAINT TRIGGER "User_organization_keeps_admin"
  AFTER DELETE OR UPDATE OF "role", "isActive", "organizationId" ON "User"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "organization_keeps_admin"();

CREATE FUNCTION "system_keeps_super_admin"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD."role" <> 'SUPER_ADMIN' OR NOT OLD."isActive" THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."role" = 'SUPER_ADMIN' AND NEW."isActive" THEN
    RETURN NULL; -- still an active SUPER_ADMIN
  END IF;
  PERFORM "organization_check_gate"(TG_TABLE_SCHEMA);
  IF NOT EXISTS (SELECT 1 FROM "User" WHERE "role" = 'SUPER_ADMIN' AND "isActive") THEN
    RAISE EXCEPTION 'The system must keep at least one active SUPER_ADMIN'
      USING ERRCODE = '23514', CONSTRAINT = 'User_system_keeps_super_admin';
  END IF;
  RETURN NULL;
END
$fn$;

CREATE CONSTRAINT TRIGGER "User_system_keeps_super_admin"
  AFTER DELETE OR UPDATE OF "role", "isActive" ON "User"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "system_keeps_super_admin"();
