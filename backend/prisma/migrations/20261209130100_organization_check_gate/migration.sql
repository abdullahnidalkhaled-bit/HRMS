-- Phase 1 remediation, migration 11: ONE lock order for the "at least one (active) unit" checks, so that no number of Organizations
-- and units in any number of transactions can make them wait for each other in a circle.
--
-- BEFORE (migrations organization_requires_unit and active_unit_invariant). Each check took a row lock (FOR NO KEY UPDATE) on every
-- Organization it concerned, in id order WITHIN one check. A transaction with SEVERAL changes runs several checks at commit, one
-- per change, in the order of the changes, so across checks the order was not global: T1 locked B then (for a later change) A while
-- T2 locked A then B. Two transactions that each made two moves could deadlock. The row locks also forced the application role to
-- hold UPDATE on "Organization" (FOR NO KEY UPDATE needs it; a column-level UPDATE on any one column is enough, which was measured),
-- although nothing in the application updates an Organization.
--
-- NOW. Every check that must not race takes the SAME single lock first: the advisory transaction lock (71540, hashtext(schema)),
-- through the function "organization_check_gate"(schema). One lock cannot be acquired in two different orders, so no cycle can be
-- formed with it. The second key is the SCHEMA OF THE TABLE being changed (TG_TABLE_SCHEMA, not the search_path of the session): the
-- units and Organizations of one schema are one world, so one lock per schema is exactly the scope of the rule (in a deployment
-- that is the one schema "public", i.e. one lock; the test suite has one schema per test file and so no contention between files):
--   * the gate is the only lock any of these triggers takes; the checks themselves only READ (MVCC reads never wait for a row lock),
--     so a transaction that holds the gate is never waiting for anything and always finishes;
--   * the gate is held until the transaction ends, i.e. until its changes are visible: the next transaction in the queue reads,
--     after getting the gate, a state that contains them (READ COMMITTED: every statement of the check sees the newest commit);
--   * the application takes its own locks BEFORE (the hierarchy lock, the administrator lock: both plain advisory locks of another
--     key space) and never takes them after the gate; a writer that does not use them (direct SQL) only ever takes the gate.
-- Which events take it (and so wait): deleting, deactivating or moving an ACTIVE unit, deleting or moving a unit out of its
-- Organization, and RE-activating an Organization. Everything else (creating Organizations and units, renaming, activating a unit,
-- deactivating an Organization, unit changes that do not leave an Organization) takes no lock at all.
-- Creating an Organization with its first unit needs no lock either: nobody else can see or reference the new Organization before it
-- commits (the foreign keys cannot be satisfied by an uncommitted row), so nothing can race with it.
--
-- Because nothing takes a row lock on "Organization" any more, the application role needs only SELECT and INSERT on it (INSERT:
-- the first-run seed). The UPDATE privilege it had is withdrawn below (for hr_app, if it exists) and is not in prisma/db-roles.sql.
--
-- WHAT STILL CAN DEADLOCK (and is not new): two transactions that take the row locks of their OWN statements in opposite orders
-- (for example both update the same two units, or two Organization rows, in opposite orders) - and a transaction that runs the checks
-- early with SET CONSTRAINTS ... IMMEDIATE and then keeps changing rows while another one waits for the gate. PostgreSQL's deadlock
-- detector aborts one of them (SQLSTATE 40P01) and the invariant stays intact. The checks themselves never deadlock.
--
-- ISOLATION. The checks rely on READ COMMITTED (the level of this project: nothing sets another one). Under REPEATABLE READ a
-- transaction judges the units by its snapshot, which cannot contain the commit it waited for: two transactions then both pass
-- (measured: an active Organization was left with no active unit). The gate therefore REFUSES to run in a REPEATABLE READ
-- transaction (SQLSTATE 0A000) instead of silently allowing it. SERIALIZABLE is not part of the design; in the measured scenario
-- PostgreSQL aborts the second transaction with 40001.
--
-- The three functions below keep their names, triggers, checks, messages and SQLSTATEs; only the locking and the early exits
-- (unchanged column values need no check, no lock) differ. Nothing in the data is touched.
-- Recovery: restore the bodies of organization_keeps_unit, organization_requires_active_unit and organization_keeps_active_unit
-- from the migrations organization_requires_unit/active_unit_invariant; DROP FUNCTION "organization_check_gate"(text);
-- GRANT UPDATE ON "Organization" TO hr_app if the application ever needs it.

CREATE FUNCTION "organization_check_gate"(table_schema text) RETURNS void
LANGUAGE plpgsql AS $fn$
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Changing organizations and units is not supported in a REPEATABLE READ transaction: use READ COMMITTED'
      USING ERRCODE = '0A000';
  END IF;
  PERFORM pg_advisory_xact_lock(71540, hashtext(table_schema));
END
$fn$;

-- "Every Organization has at least one unit ROW": a unit is deleted or moved out of its Organization.
CREATE OR REPLACE FUNCTION "organization_keeps_unit"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."organizationId" = OLD."organizationId" THEN
    RETURN NULL; -- the unit stays: nothing to check, nothing to lock
  END IF;

  PERFORM "organization_check_gate"(TG_TABLE_SCHEMA);
  -- If the Organization row is gone (deleted in this transaction) there is nothing to protect.
  IF EXISTS (SELECT 1 FROM "Organization" WHERE "id" = OLD."organizationId")
     AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = OLD."organizationId") THEN
    RAISE EXCEPTION 'Organization % must keep at least one organizational unit', OLD."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_keeps_unit';
  END IF;
  RETURN NULL;
END
$fn$;

-- "An ACTIVE Organization has an ACTIVE unit": an Organization is created active (no lock needed) or RE-activated.
CREATE OR REPLACE FUNCTION "organization_requires_active_unit"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  currently_active boolean;
BEGIN
  IF NOT NEW."isActive" THEN
    RETURN NULL; -- deactivating (or staying inactive) never needs a check
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD."isActive" THEN
      RETURN NULL; -- it was active already: the unit triggers keep it valid
    END IF;
    PERFORM "organization_check_gate"(TG_TABLE_SCHEMA); -- a re-activation can race with the deactivation of its last active unit
  END IF;

  SELECT "isActive" INTO currently_active FROM "Organization" WHERE "id" = NEW."id";
  IF FOUND AND currently_active AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = NEW."id" AND "isActive") THEN
    RAISE EXCEPTION 'Active organization % must contain at least one active organizational unit', NEW."id"
      USING ERRCODE = '23514', CONSTRAINT = 'Organization_requires_unit_active';
  END IF;
  RETURN NULL;
END
$fn$;

-- "An ACTIVE Organization has an ACTIVE unit": an active unit is deleted, deactivated or moved out of its Organization.
-- The Organization it ENTERS only gains a unit and needs no check.
CREATE OR REPLACE FUNCTION "organization_keeps_active_unit"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  currently_active boolean;
BEGIN
  IF NOT OLD."isActive" THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."isActive" AND NEW."organizationId" = OLD."organizationId" THEN
    RETURN NULL;
  END IF;

  PERFORM "organization_check_gate"(TG_TABLE_SCHEMA);
  SELECT "isActive" INTO currently_active FROM "Organization" WHERE "id" = OLD."organizationId";
  IF FOUND AND currently_active AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = OLD."organizationId" AND "isActive") THEN
    RAISE EXCEPTION 'Active organization % must keep at least one active organizational unit', OLD."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_keeps_unit_active';
  END IF;
  RETURN NULL;
END
$fn$;

-- The row lock needed UPDATE on "Organization"; the gate does not. Nothing else about the privileges of hr_app changes.
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE UPDATE ON "Organization" FROM hr_app;
  END IF;
END
$grants$;
