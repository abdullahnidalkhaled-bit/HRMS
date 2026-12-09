-- Phase 3, migration 2: PostgreSQL RECORDS every manager assignment, in the same statement that makes it - and the baseline of the managers that already exist.
--
-- WHAT is recorded, and when. After an INSERT or an UPDATE of "role" or "orgUnitId" of an account, a row is written to
-- "ManagerAssignmentHistory" if and only if the account is now a MANAGER with a unit AND that unit is not the unit of the manager's last row:
--   * a MANAGER created with a unit, or an account promoted to MANAGER: the INITIAL assignment (previousUnitId NULL, or the unit of the
--     manager's last row when they were a manager before);
--   * a MANAGER whose unit changes: the REASSIGNMENT (previous = the unit of the last row);
--   * a legacy inactive MANAGER that was given a unit: an assignment, like any other;
--   * an update that leaves the unit as it is, a demotion, a deactivation, a promotion back into the unit of the last row: nothing. The history
--     of a manager is therefore also there after they are deactivated or no longer managers; it only grows when the unit really changes.
-- Because the trigger belongs to the "User" table, EVERY writer is covered - the API, a later phase's code, an operator's SQL - and none can forget it
-- or forge it: the guard of the previous migration refuses any row that is not exactly what this trigger would write.
--
-- WHO and WHY. The row says who did it and why from two transaction-local settings, "hr.actor_id" and "hr.assignment_reason", which the
-- service sets (set_config(..., true)) before it changes the account; a writer that sets nothing (a fixture, an operator) leaves NULL. They are
-- transaction-local, so they can never leak to another request on a pooled connection. An actor that is not an account is refused by the
-- foreign key; the reason is limited to 500 characters by a CHECK.
--
-- WHEN. effectiveAt is the DATABASE clock (UTC, like every timestamp of this project), forced to move strictly forward for one manager: if the
-- clock stepped back, the row is one microsecond after the previous one instead of before it.
--
-- BASELINE. The managers that exist when this migration runs have a unit, and no history. Each gets ONE row: previousUnitId NULL, newUnitId =
-- their current unit, actorId NULL, effectiveAt = the time of this migration, and a reason that says so. It is NOT the date they were really
-- assigned (nothing recorded that): the history of an existing manager starts here, honestly labelled; a manager without a unit (a legacy inactive
-- account) has no row until they are given one. The rows go in before the trigger exists, so the trigger cannot count them twice.
--
-- Recovery: DROP TRIGGER "User_record_manager_assignment" ON "User"; DROP FUNCTION "record_manager_assignment"(); the baseline rows are
-- history and stay (the table is append-only). Forward-only otherwise: never edit this file once applied.

INSERT INTO "ManagerAssignmentHistory" ("id", "managerId", "organizationId", "previousUnitId", "newUnitId", "effectiveAt", "actorId", "reason")
SELECT gen_random_uuid()::text, u."id", u."organizationId", NULL, u."orgUnitId", (clock_timestamp() AT TIME ZONE 'UTC'), NULL,
       'Baseline: the manager assignment history starts here. The assignment before this moment was not recorded.'
  FROM "User" u
 WHERE u."role" = 'MANAGER' AND u."orgUnitId" IS NOT NULL
 ORDER BY u."id";

CREATE FUNCTION "record_manager_assignment"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  last_unit text;
  last_at timestamp;
  moment timestamp;
BEGIN
  IF NEW."role" <> 'MANAGER' OR NEW."orgUnitId" IS NULL THEN
    RETURN NULL; -- not a manager with a unit: nothing to record
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."role" = NEW."role" AND OLD."orgUnitId" IS NOT DISTINCT FROM NEW."orgUnitId" THEN
    RETURN NULL; -- neither the role nor the unit changed
  END IF;

  SELECT "newUnitId", "effectiveAt" INTO last_unit, last_at
    FROM "ManagerAssignmentHistory" WHERE "managerId" = NEW."id" ORDER BY "effectiveAt" DESC LIMIT 1;
  IF FOUND AND last_unit = NEW."orgUnitId" THEN
    RETURN NULL; -- the unit did not change (for instance a promotion back into the unit of the last row): no row
  END IF;

  moment := (clock_timestamp() AT TIME ZONE 'UTC');
  IF last_at IS NOT NULL AND moment <= last_at THEN
    moment := last_at + interval '1 microsecond'; -- strictly forward for one manager, whatever the clock did
  END IF;

  INSERT INTO "ManagerAssignmentHistory" ("id", "managerId", "organizationId", "previousUnitId", "newUnitId", "effectiveAt", "actorId", "reason")
  VALUES (
    gen_random_uuid()::text, NEW."id", NEW."organizationId", last_unit, NEW."orgUnitId", moment,
    nullif(current_setting('hr.actor_id', true), ''),
    nullif(current_setting('hr.assignment_reason', true), '')
  );
  RETURN NULL;
END
$fn$;

CREATE TRIGGER "User_record_manager_assignment"
  AFTER INSERT OR UPDATE OF "role", "orgUnitId" ON "User"
  FOR EACH ROW EXECUTE FUNCTION "record_manager_assignment"();
