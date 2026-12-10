-- Phase 4, migration 1: the EMPLOYEE UNIT HISTORY table - append-only, Organization-scoped, and consistent by construction.
--
-- An EMPLOYEE belongs to exactly one unit (the "orgUnitId" of their account). This table is the TIMELINE of that placement: one row for the unit an
-- employee was first given, and one for every real transfer after it. It is separate from "AuditLog" (which records that somebody did something) and from
-- "ManagerAssignmentHistory" (the timeline of MANAGERS, Phase 3): it answers "which unit did this employee belong to, from when, who moved them there and
-- why", and it stays when the employee is deactivated.
--
-- A row:  userId, organizationId, fromUnitId, toUnitId, effectiveAt, actorId (the account that made the change; NULL: the system / a statement made
-- directly in SQL), reason, createdAt.  Rows are never updated or deleted. Nothing writes them but PostgreSQL itself, in the same statement that changes the
-- employee's account (migration employee_unit_recording): the application says who and why for the transaction, it does not insert rows.
--
-- WHAT IS NOT HERE, on purpose: no row for an employee who existed before this migration. Their earlier placements were never recorded, so they are not
-- invented - not a "baseline", not a guessed date, not a guessed previous unit. The first row of such an employee is their first REAL transfer, and its
-- "fromUnitId" is the unit they were provably in just before it. (Phase 3 wrote a labelled baseline for managers; the approved rule for this history is the
-- stricter one.)
--
-- "fromUnitId" is NULL for the first placement of an account as an employee (created as one, or given the role of EMPLOYEE while it was something else); for a real
-- transfer it is the unit the employee was in. What THIS migration guarantees about every row, whoever inserts it:
--
--   * it is about an EMPLOYEE, and says where that employee is NOW (toUnitId = their current "orgUnitId");
--   * when the employee already has rows, fromUnitId is NULL (a new spell as employee: a MANAGER who is demoted) or the toUnitId of the last row: no forks;
--   * the unit really changed (fromUnitId <> toUnitId): a no-op never leaves a row;
--   * effectiveAt moves strictly forward for one employee (unique, and checked): the order of the rows is the order of the transfers;
--   * employee, source unit and destination unit belong to the Organization of the row (composite foreign keys, the pattern of Phase 1): an employee of one
--     Organization can never be recorded in a unit of another;
--   * UPDATE and DELETE are refused for everybody (trigger, SQLSTATE 42501, like "AuditLog"), TRUNCATE for the application role (privilege);
--   * the row of an employee, of a unit, or of an Organization that appears in the history cannot be deleted (ON DELETE RESTRICT).
--
-- Concurrency: the guard locks the employee's account row (FOR NO KEY UPDATE) before it reads the last row, so two writers of one employee's history are
-- serialized and the second one sees what the first committed (READ COMMITTED).
--
-- The application role gets SELECT and INSERT only (the trigger runs as the invoker, like every other trigger of this project).
--
-- Recovery: DROP TABLE "EmployeeUnitHistory" (and its two functions) before any row matters; afterwards forward-only: never edit this file once applied.
-- If an owner changed an employee's unit with the recording trigger switched off, the next transfer of that employee is refused by the guard
-- ("EmployeeUnitHistory_continuous") rather than recorded wrongly: put the unit back, or end the diverged history with a reasoned maintenance step.

CREATE TABLE "EmployeeUnitHistory" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "fromUnitId" TEXT,
    "toUnitId" TEXT NOT NULL,
    "effectiveAt" TIMESTAMP(6) NOT NULL,
    "actorId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmployeeUnitHistory_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmployeeUnitHistory_unit_changed_check" CHECK ("fromUnitId" IS DISTINCT FROM "toUnitId"),
    CONSTRAINT "EmployeeUnitHistory_reason_check" CHECK ("reason" IS NULL OR char_length("reason") BETWEEN 1 AND 500)
);

-- one placement per employee per instant: the order of an employee's rows is the order of their transfers
CREATE UNIQUE INDEX "EmployeeUnitHistory_userId_effectiveAt_key" ON "EmployeeUnitHistory"("userId", "effectiveAt");
-- the timeline of one Organization, newest first; and the foreign keys to units
CREATE INDEX "EmployeeUnitHistory_organizationId_effectiveAt_idx" ON "EmployeeUnitHistory"("organizationId", "effectiveAt" DESC);
CREATE INDEX "EmployeeUnitHistory_toUnitId_idx" ON "EmployeeUnitHistory"("toUnitId");
CREATE INDEX "EmployeeUnitHistory_fromUnitId_idx" ON "EmployeeUnitHistory"("fromUnitId");

ALTER TABLE "EmployeeUnitHistory" ADD CONSTRAINT "EmployeeUnitHistory_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeUnitHistory" ADD CONSTRAINT "EmployeeUnitHistory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeUnitHistory" ADD CONSTRAINT "EmployeeUnitHistory_fromUnitId_fkey" FOREIGN KEY ("fromUnitId") REFERENCES "OrgUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeUnitHistory" ADD CONSTRAINT "EmployeeUnitHistory_toUnitId_fkey" FOREIGN KEY ("toUnitId") REFERENCES "OrgUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EmployeeUnitHistory" ADD CONSTRAINT "EmployeeUnitHistory_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Organization-scoped referential integrity: the employee and both units are in the Organization of the row (a NULL source unit is not checked).
-- The targets exist already: "User"(id, organizationId) came with the manager history, "OrgUnit"(id, organizationId) with Phase 1.
ALTER TABLE "EmployeeUnitHistory"
  ADD CONSTRAINT "EmployeeUnitHistory_employee_same_organization_fkey"
  FOREIGN KEY ("userId", "organizationId") REFERENCES "User"("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "EmployeeUnitHistory"
  ADD CONSTRAINT "EmployeeUnitHistory_from_unit_same_organization_fkey"
  FOREIGN KEY ("fromUnitId", "organizationId") REFERENCES "OrgUnit"("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "EmployeeUnitHistory"
  ADD CONSTRAINT "EmployeeUnitHistory_to_unit_same_organization_fkey"
  FOREIGN KEY ("toUnitId", "organizationId") REFERENCES "OrgUnit"("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- append-only, for everybody (the owner included): the same rule, and the same SQLSTATE, as "AuditLog"
CREATE FUNCTION "employee_unit_history_is_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'EmployeeUnitHistory is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$fn$;

CREATE TRIGGER "EmployeeUnitHistory_append_only"
  BEFORE UPDATE OR DELETE ON "EmployeeUnitHistory"
  FOR EACH ROW EXECUTE FUNCTION "employee_unit_history_is_append_only"();

-- consistency of every inserted row (see the header)
CREATE FUNCTION "employee_unit_history_guard"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  last_unit text;
  last_at timestamp;
  has_last boolean;
BEGIN
  -- The employee's row is locked FIRST, so that two writers of this employee's history are one after the other.
  PERFORM 1 FROM "User"
    WHERE "id" = NEW."userId" AND "role" = 'EMPLOYEE' AND "orgUnitId" IS NOT DISTINCT FROM NEW."toUnitId"
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'An employee unit history row must describe the current unit of an EMPLOYEE'
      USING ERRCODE = '23514', CONSTRAINT = 'EmployeeUnitHistory_describes_current_unit';
  END IF;

  SELECT "toUnitId", "effectiveAt" INTO last_unit, last_at
    FROM "EmployeeUnitHistory" WHERE "userId" = NEW."userId" ORDER BY "effectiveAt" DESC LIMIT 1;
  has_last := FOUND;
  -- A source unit that is given must continue the employee's last row. NULL starts a new spell as an employee (the first placement, or a demoted manager);
  -- with no row yet there is nothing to continue: the first row of an employee who existed before the history names the unit they were really in.
  IF has_last AND NEW."fromUnitId" IS NOT NULL AND NEW."fromUnitId" IS DISTINCT FROM last_unit THEN
    RAISE EXCEPTION 'The source unit of an employee transfer must be the unit of the employee''s last recorded placement'
      USING ERRCODE = '23514', CONSTRAINT = 'EmployeeUnitHistory_continuous';
  END IF;
  IF has_last AND NEW."effectiveAt" <= last_at THEN
    RAISE EXCEPTION 'An employee transfer must take effect after the employee''s last recorded placement'
      USING ERRCODE = '23514', CONSTRAINT = 'EmployeeUnitHistory_in_order';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "EmployeeUnitHistory_guard"
  BEFORE INSERT ON "EmployeeUnitHistory"
  FOR EACH ROW EXECUTE FUNCTION "employee_unit_history_guard"();

-- the application role reads the history and (through the trigger of the next migration) adds to it; it never changes or removes a row
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE ALL ON "EmployeeUnitHistory" FROM hr_app;
    GRANT SELECT, INSERT ON "EmployeeUnitHistory" TO hr_app;
  END IF;
END
$grants$;
