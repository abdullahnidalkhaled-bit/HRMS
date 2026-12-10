-- Phase 4, migration 2: PostgreSQL RECORDS every employee placement and transfer, in the same statement that makes it. (No baseline: see migration 1.)
--
-- WHAT is recorded, and when. After an INSERT or an UPDATE of "role" or "orgUnitId" of an account, a row is written to "EmployeeUnitHistory" if and only
-- if the account is now an EMPLOYEE with a unit AND that unit is not the unit of the employee's last row:
--   * an EMPLOYEE created with a unit: the INITIAL placement (fromUnitId NULL);
--   * an account that becomes an EMPLOYEE (a demoted MANAGER): a new spell as an employee in its unit (fromUnitId NULL) - never a "transfer" the account did
--     not make as an employee;
--   * an EMPLOYEE whose unit changes: the TRANSFER (fromUnitId = the unit they were in, which is the unit of the OLD row, so it is provable even for an
--     employee that existed before this migration and has no earlier row);
--   * an update that leaves the unit as it is (a rename, a deactivation, a re-activation), a promotion to MANAGER (their placement as a manager is the
--     business of "ManagerAssignmentHistory"), a change of an ADMIN or a SUPER_ADMIN, a move back into the unit of the last row: nothing.
-- The history of an employee is therefore also there after they are deactivated; it only grows when the unit really changes. Because the trigger
-- belongs to the "User" table, EVERY writer is covered - the API (a transfer, an ordinary user update, a creation), a later phase's code, an operator's SQL
-- - and none can forget it or forge it: the guard of the previous migration refuses any row that is not exactly what this trigger would write.
--
-- WHO and WHY. The row says who did it and why from two transaction-local settings, "hr.actor_id" (the same one the manager history reads) and
-- "hr.transfer_reason", which the service sets (set_config(..., true)) before it changes the account; a writer that sets nothing (a fixture, an operator)
-- leaves NULL. They are transaction-local, so they can never leak to another request on a pooled connection. An actor that is not an account is refused by
-- the foreign key; the reason is limited to 500 characters by a CHECK.
--
-- WHEN. effectiveAt is the DATABASE clock (UTC, like every timestamp of this project), forced to move strictly forward for one employee: if the clock
-- stepped back, the row is one microsecond after the previous one instead of before it.
--
-- Recovery: DROP TRIGGER "User_record_employee_unit" ON "User"; DROP FUNCTION "record_employee_unit"(); the history table and its rows stay.
-- Forward-only once applied: never edit this file.

CREATE FUNCTION "record_employee_unit"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  last_unit text;
  last_at timestamp;
  from_unit text;
  moment timestamp;
BEGIN
  IF NEW."role" <> 'EMPLOYEE' OR NEW."orgUnitId" IS NULL THEN
    RETURN NULL; -- not an employee with a unit: nothing to record
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."role" = NEW."role" AND OLD."orgUnitId" IS NOT DISTINCT FROM NEW."orgUnitId" THEN
    RETURN NULL; -- neither the role nor the unit changed
  END IF;

  SELECT "toUnitId", "effectiveAt" INTO last_unit, last_at
    FROM "EmployeeUnitHistory" WHERE "userId" = NEW."id" ORDER BY "effectiveAt" DESC LIMIT 1;
  IF FOUND AND last_unit = NEW."orgUnitId" THEN
    RETURN NULL; -- the unit did not change (for instance a manager demoted back into the unit of the last row): no row
  END IF;

  -- Where the employee was just before is known only if they were an employee with a unit before this statement: a real transfer.
  IF TG_OP = 'UPDATE' AND OLD."role" = 'EMPLOYEE' AND OLD."orgUnitId" IS NOT NULL THEN
    from_unit := OLD."orgUnitId";
  ELSE
    from_unit := NULL;
  END IF;

  moment := (clock_timestamp() AT TIME ZONE 'UTC');
  IF last_at IS NOT NULL AND moment <= last_at THEN
    moment := last_at + interval '1 microsecond'; -- strictly forward for one employee, whatever the clock did
  END IF;

  INSERT INTO "EmployeeUnitHistory" ("id", "userId", "organizationId", "fromUnitId", "toUnitId", "effectiveAt", "actorId", "reason")
  VALUES (
    gen_random_uuid()::text, NEW."id", NEW."organizationId", from_unit, NEW."orgUnitId", moment,
    nullif(current_setting('hr.actor_id', true), ''),
    nullif(current_setting('hr.transfer_reason', true), '')
  );
  RETURN NULL;
END
$fn$;

CREATE TRIGGER "User_record_employee_unit"
  AFTER INSERT OR UPDATE OF "role", "orgUnitId" ON "User"
  FOR EACH ROW EXECUTE FUNCTION "record_employee_unit"();
