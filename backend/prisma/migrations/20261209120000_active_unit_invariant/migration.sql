-- Phase 1 remediation, migration 7: "an ACTIVE Organization always has at least one ACTIVE unit", enforced by PostgreSQL.
--
-- The rule (approved architecture decision):
--   - every Organization has at least one unit ROW                       (migration organization_requires_unit, unchanged)
--   - an Organization with isActive = true has at least one unit with isActive = true      (this migration)
--   - an Organization with isActive = false may have no active unit; its units and history stay untouched; deactivating the
--     Organization does NOT deactivate its units; it can be re-activated only while it has an active unit.
--
-- Every way to break it is covered by one of two DEFERRED CONSTRAINT TRIGGERS (they run at COMMIT, so a transaction may pass
-- through states the rule forbids, such as "create the Organization, then its first unit", or "activate another unit, then
-- deactivate this one"):
--
--   Organization_requires_unit_active          AFTER INSERT OR UPDATE OF "isActive" ON "Organization"
--       creating an active Organization, or re-activating one: it must have an active unit at commit.
--   OrgUnit_organization_keeps_unit_active     AFTER DELETE OR UPDATE OF "isActive", "organizationId" ON "OrgUnit"
--       an ACTIVE unit is deleted, deactivated or moved to another Organization: the Organization it leaves must still have an
--       active unit at commit, unless that Organization is inactive.
--
-- The trigger names end in "_active" on purpose: PostgreSQL fires triggers of one event in the alphabetical order of their names,
-- so the older "at least one unit" checks fire first and keep their own, more basic error messages.
--
-- CONCURRENCY. Two transactions that each remove a DIFFERENT active unit (or one re-activates the Organization while the other
-- deactivates its last unit) each see a state that is fine for themselves. So both triggers first take a row lock on the
-- Organization (SELECT ... FOR NO KEY UPDATE) and only THEN read the Organization and its units. The second transaction waits for
-- the first one to finish and, under READ COMMITTED (the isolation level of this project: nothing sets another), its next
-- statement sees the first one's committed work. That lock mode does not conflict with the KEY SHARE locks that inserts of
-- units take through their foreign key, so creating units never waits for it. A trigger event needs at most TWO Organization
-- locks (the one a unit leaves and the one it enters, taken in id order); the one lock a trigger takes is the last thing a
-- transaction does before it commits. Should two transactions still end up waiting for each other (several moves in opposite
-- directions), PostgreSQL's deadlock detection aborts one of them (SQLSTATE 40P01); the invariant is never broken.
-- REPEATABLE READ is NOT supported: its transaction snapshot would hide the other transaction's commit from the check.
--
-- LOCK ORDER OF THE OLDER TRIGGER. "OrgUnit_organization_keeps_unit" (migration organization_requires_unit) fires before the new
-- trigger and used to lock only the Organization a unit LEAVES. Two moves in opposite directions (A -> B and B -> A) then locked
-- A and B in opposite orders and deadlocked (found by the tests of this migration). Its function organization_keeps_unit() is
-- therefore replaced here (CREATE OR REPLACE: same trigger, same check, same message, same SQLSTATE) so that it locks the same
-- Organizations in the same id order as the new one. Nothing else about it changes.
--
-- PRIVILEGES. The trigger functions run with the rights of the role that changes the data (the application role): it needs
-- SELECT on "Organization" and "OrgUnit" and UPDATE on "Organization" (row locks need it); see prisma/db-roles.sql.
--
-- This migration changes no data. It first verifies that no active Organization already breaks the rule (the Phase 1 backfill
-- makes every existing unit active, so an installation migrated by Phase 1 passes) and stops with COUNTS only if one does.
-- Recovery: DROP TRIGGER "Organization_requires_unit_active" ON "Organization"; DROP TRIGGER
-- "OrgUnit_organization_keeps_unit_active" ON "OrgUnit"; then DROP FUNCTION the two functions. Nothing in the data depends on them.

DO $check$
DECLARE
  offenders integer;
BEGIN
  SELECT count(*) INTO offenders
    FROM "Organization" o
   WHERE o."isActive" AND NOT EXISTS (SELECT 1 FROM "OrgUnit" u WHERE u."organizationId" = o."id" AND u."isActive");
  IF offenders > 0 THEN
    RAISE EXCEPTION 'Cannot enforce "an active organization has at least one active unit": % active organization(s) have no active unit. Activate a unit of each of them (or deactivate the organization) and run the migration again.', offenders;
  END IF;
END
$check$;

-- The older "at least one unit row" check, with the lock order of this migration (see "LOCK ORDER OF THE OLDER TRIGGER").
CREATE OR REPLACE FUNCTION "organization_keeps_unit"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  locked record;
BEGIN
  -- Lock every Organization involved, in id order (the one the unit leaves and, for a move, the one it enters). If the Organization
  -- row is gone (deleted in this transaction) there is nothing to protect.
  FOR locked IN
    SELECT "id" FROM "Organization"
     WHERE "id" = OLD."organizationId" OR (TG_OP = 'UPDATE' AND "id" = NEW."organizationId")
     ORDER BY "id"
       FOR NO KEY UPDATE
  LOOP
    IF locked."id" = OLD."organizationId" AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = OLD."organizationId") THEN
      RAISE EXCEPTION 'Organization % must keep at least one organizational unit', OLD."organizationId"
        USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_keeps_unit';
    END IF;
  END LOOP;
  RETURN NULL;
END
$fn$;

CREATE FUNCTION "organization_requires_active_unit"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  currently_active boolean;
BEGIN
  -- Deactivating an Organization never needs a check (and is allowed with every unit still active).
  IF NOT NEW."isActive" THEN
    RETURN NULL;
  END IF;

  -- Lock first, then read: the state read AFTER the lock is the newest committed one (see the header).
  SELECT "isActive" INTO currently_active FROM "Organization" WHERE "id" = NEW."id" FOR NO KEY UPDATE;
  IF FOUND AND currently_active AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = NEW."id" AND "isActive") THEN
    RAISE EXCEPTION 'Active organization % must contain at least one active organizational unit', NEW."id"
      USING ERRCODE = '23514', CONSTRAINT = 'Organization_requires_unit_active';
  END IF;
  RETURN NULL;
END
$fn$;

CREATE CONSTRAINT TRIGGER "Organization_requires_unit_active"
  AFTER INSERT OR UPDATE OF "isActive" ON "Organization"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "organization_requires_active_unit"();

CREATE FUNCTION "organization_keeps_active_unit"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  locked record;
BEGIN
  -- Only a unit that WAS active and no longer counts for its Organization matters: deleted, deactivated or moved away.
  IF NOT OLD."isActive" THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."isActive" AND NEW."organizationId" = OLD."organizationId" THEN
    RETURN NULL;
  END IF;

  -- Every Organization involved is locked in id order (the same order for everybody), then checked. For a delete or a
  -- deactivation that is the one Organization of the unit; a move involves the two it leaves and enters.
  FOR locked IN
    SELECT "id", "isActive" FROM "Organization"
     WHERE "id" = OLD."organizationId" OR (TG_OP = 'UPDATE' AND "id" = NEW."organizationId")
     ORDER BY "id"
       FOR NO KEY UPDATE
  LOOP
    IF locked."isActive" AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = locked."id" AND "isActive") THEN
      RAISE EXCEPTION 'Active organization % must keep at least one active organizational unit', locked."id"
        USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_keeps_unit_active';
    END IF;
  END LOOP;
  RETURN NULL;
END
$fn$;

CREATE CONSTRAINT TRIGGER "OrgUnit_organization_keeps_unit_active"
  AFTER DELETE OR UPDATE OF "isActive", "organizationId" ON "OrgUnit"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "organization_keeps_active_unit"();
