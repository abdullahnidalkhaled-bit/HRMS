-- Phase 3, migration 1: the MANAGER ASSIGNMENT HISTORY table - append-only, Organization-scoped, and consistent by construction.
--
-- A MANAGER belongs to exactly one unit (the "orgUnitId" of their account). This table is the TIMELINE of that assignment: one row for the
-- first unit a manager was given, and one for every real change after it. It is separate from "AuditLog" (which records that somebody did
-- something) and from any employee transfer history (a later phase): it answers "which unit did this manager manage, from when, who put them
-- there and why", and it stays when the manager is deactivated or no longer a manager.
--
-- A row:  managerId, organizationId, previousUnitId (NULL for the first assignment), newUnitId, effectiveAt, actorId (NULL: the system / a
-- baseline), reason, createdAt.  Rows are never updated or deleted. Nothing writes them but PostgreSQL itself, in the same statement that
-- changes the manager's account (migration manager_assignment_recording): the application sets who and why for the transaction, it does
-- not insert rows. What THIS migration guarantees about every row, whoever inserts it:
--
--   * it is about a MANAGER, and says where that manager is NOW (newUnitId = their current "orgUnitId");
--   * previousUnitId is the newUnitId of the manager's last row (NULL for the first): the history has no gaps and no forks;
--   * the unit really changed (previousUnitId <> newUnitId): a no-op never leaves a row;
--   * effectiveAt moves strictly forward for one manager (unique, and checked): the order of the rows is the order of the assignments;
--   * manager, previous unit and new unit belong to the Organization of the row (composite foreign keys, the pattern of Phase 1): a manager of
--     one Organization can never be recorded in a unit of another;
--   * UPDATE and DELETE are refused for everybody (trigger, SQLSTATE 42501, like "AuditLog"), TRUNCATE for the application role (privilege);
--   * the row of a manager, of a unit, or of an Organization that appears in the history cannot be deleted (ON DELETE RESTRICT).
--
-- Concurrency: the guard locks the manager's account row (FOR NO KEY UPDATE) before it reads the last row, so two writers of one manager's
-- history are serialized and the second one sees what the first committed (READ COMMITTED).
--
-- The application role gets SELECT and INSERT only (the trigger runs as the invoker, like every other trigger of this project).
--
-- Recovery: DROP TABLE "ManagerAssignmentHistory" (and its two functions) before any row matters; afterwards forward-only: never edit this
-- file once applied.

-- the target of the composite foreign key "manager and organization": an account's id is already unique, this pairs it with its Organization
CREATE UNIQUE INDEX "User_id_organizationId_key" ON "User" ("id", "organizationId");

CREATE TABLE "ManagerAssignmentHistory" (
    "id" TEXT NOT NULL,
    "managerId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "previousUnitId" TEXT,
    "newUnitId" TEXT NOT NULL,
    "effectiveAt" TIMESTAMP(6) NOT NULL,
    "actorId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ManagerAssignmentHistory_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ManagerAssignmentHistory_unit_changed_check" CHECK ("previousUnitId" IS DISTINCT FROM "newUnitId"),
    CONSTRAINT "ManagerAssignmentHistory_reason_check" CHECK ("reason" IS NULL OR char_length("reason") BETWEEN 1 AND 500)
);

-- one assignment per manager per instant: the order of a manager's rows is the order of their assignments
CREATE UNIQUE INDEX "ManagerAssignmentHistory_managerId_effectiveAt_key" ON "ManagerAssignmentHistory"("managerId", "effectiveAt");
-- the timeline of one Organization, newest first; and the foreign keys to units
CREATE INDEX "ManagerAssignmentHistory_organizationId_effectiveAt_idx" ON "ManagerAssignmentHistory"("organizationId", "effectiveAt" DESC);
CREATE INDEX "ManagerAssignmentHistory_newUnitId_idx" ON "ManagerAssignmentHistory"("newUnitId");
CREATE INDEX "ManagerAssignmentHistory_previousUnitId_idx" ON "ManagerAssignmentHistory"("previousUnitId");

ALTER TABLE "ManagerAssignmentHistory" ADD CONSTRAINT "ManagerAssignmentHistory_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ManagerAssignmentHistory" ADD CONSTRAINT "ManagerAssignmentHistory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ManagerAssignmentHistory" ADD CONSTRAINT "ManagerAssignmentHistory_previousUnitId_fkey" FOREIGN KEY ("previousUnitId") REFERENCES "OrgUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ManagerAssignmentHistory" ADD CONSTRAINT "ManagerAssignmentHistory_newUnitId_fkey" FOREIGN KEY ("newUnitId") REFERENCES "OrgUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ManagerAssignmentHistory" ADD CONSTRAINT "ManagerAssignmentHistory_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Organization-scoped referential integrity: the manager and both units are in the Organization of the row (a NULL previous unit is not checked)
ALTER TABLE "ManagerAssignmentHistory"
  ADD CONSTRAINT "ManagerAssignmentHistory_manager_same_organization_fkey"
  FOREIGN KEY ("managerId", "organizationId") REFERENCES "User"("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ManagerAssignmentHistory"
  ADD CONSTRAINT "ManagerAssignmentHistory_previous_unit_same_organization_fkey"
  FOREIGN KEY ("previousUnitId", "organizationId") REFERENCES "OrgUnit"("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ManagerAssignmentHistory"
  ADD CONSTRAINT "ManagerAssignmentHistory_new_unit_same_organization_fkey"
  FOREIGN KEY ("newUnitId", "organizationId") REFERENCES "OrgUnit"("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- append-only, for everybody (the owner included): the same rule, and the same SQLSTATE, as "AuditLog"
CREATE FUNCTION "manager_assignment_history_is_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'ManagerAssignmentHistory is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$fn$;

CREATE TRIGGER "ManagerAssignmentHistory_append_only"
  BEFORE UPDATE OR DELETE ON "ManagerAssignmentHistory"
  FOR EACH ROW EXECUTE FUNCTION "manager_assignment_history_is_append_only"();

-- consistency of every inserted row (see the header)
CREATE FUNCTION "manager_assignment_history_guard"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  last_unit text;
  last_at timestamp;
BEGIN
  -- The manager's row is locked FIRST, so that two writers of this manager's history are one after the other.
  PERFORM 1 FROM "User"
    WHERE "id" = NEW."managerId" AND "role" = 'MANAGER' AND "orgUnitId" IS NOT DISTINCT FROM NEW."newUnitId"
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A manager assignment must describe the current unit of a MANAGER'
      USING ERRCODE = '23514', CONSTRAINT = 'ManagerAssignmentHistory_describes_current_unit';
  END IF;

  SELECT "newUnitId", "effectiveAt" INTO last_unit, last_at
    FROM "ManagerAssignmentHistory" WHERE "managerId" = NEW."managerId" ORDER BY "effectiveAt" DESC LIMIT 1;
  IF NEW."previousUnitId" IS DISTINCT FROM last_unit THEN
    RAISE EXCEPTION 'The previous unit of a manager assignment must be the unit of the manager''s last assignment'
      USING ERRCODE = '23514', CONSTRAINT = 'ManagerAssignmentHistory_continuous';
  END IF;
  IF last_at IS NOT NULL AND NEW."effectiveAt" <= last_at THEN
    RAISE EXCEPTION 'A manager assignment must take effect after the manager''s last assignment'
      USING ERRCODE = '23514', CONSTRAINT = 'ManagerAssignmentHistory_in_order';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "ManagerAssignmentHistory_guard"
  BEFORE INSERT ON "ManagerAssignmentHistory"
  FOR EACH ROW EXECUTE FUNCTION "manager_assignment_history_guard"();

-- the application role reads the history and (through the trigger of the next migration) adds to it; it never changes or removes a row
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE ALL ON "ManagerAssignmentHistory" FROM hr_app;
    GRANT SELECT, INSERT ON "ManagerAssignmentHistory" TO hr_app;
  END IF;
END
$grants$;
