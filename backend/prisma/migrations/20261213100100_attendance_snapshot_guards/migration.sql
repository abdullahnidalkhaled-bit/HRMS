-- Phase 5, migration 2: PostgreSQL enforces what a NEW attendance session must look like, and that the snapshot of a session never changes.
--
-- 1. THE GUARD ("Attendance_snapshot_guard", BEFORE INSERT). For every row, whoever inserts it:
--      * the Organization snapshot is the Organization of the employee of the row (an employee has one Organization for life; the composite foreign key of Phase 1 then
--        keeps the unit inside it).
--    For a session checked in AT OR AFTER "SystemConfiguration"."attendanceSnapshotsSince" (a NEW session; the previous migration says why that moment exists), also:
--      * the account is an active MANAGER or EMPLOYEE (an ADMIN and a SUPER_ADMIN do not record attendance), in an ACTIVE Organization and an ACTIVE unit;
--      * the unit snapshot is set, and it is the unit the employee belongs to RIGHT NOW: the snapshot represents the real assignment when the session is created.
--    A session checked in BEFORE that moment - every historical row, a restore of old data, a back-dated fixture - is not required to have a unit: the unit of the past is
--    never invented, and it is never filled in with the current one. (An unknown unit is NULL for ever.)
--    The guard READS the rows it judges and takes no lock: the service locks them (FOR SHARE) before it inserts, so the two cannot disagree; a writer that bypasses the
--    service is still judged on the committed state of the moment, which is all a trigger can know.
--
-- 2. THE SNAPSHOT IS FINAL ("Attendance_snapshot_is_immutable", BEFORE UPDATE). "userId", "organizationId" and "orgUnitId" of an existing session cannot change - not an
--    employee transfer, not a correction, not a historical NULL that "could now be filled in". ("workDate", "checkInAt" and "timeZoneSnapshot" were already final: migration
--    attendance_work_date_consistency.) The only exception is a database MAINTENANCE operation that declares itself, exactly as for the Organization of a unit (Phase 4):
--          BEGIN;
--          SET LOCAL hr.allow_attendance_snapshot_change = 'on';
--          UPDATE "Attendance" SET ... ;
--          COMMIT;
--    It is for an administrator of the database repairing data after an investigation; it is deliberate and transaction-local; no code of src/ makes it. The application role
--    could not use it anyway: the migration after this one takes away its UPDATE on those columns.
--
-- Nothing here reads or changes an existing session: both triggers act on future statements only.
--
-- Recovery: DROP TRIGGER "Attendance_snapshot_guard" ON "Attendance"; DROP TRIGGER "Attendance_snapshot_is_immutable" ON "Attendance"; DROP both functions.
-- Forward-only once applied: never edit this file.

CREATE FUNCTION "attendance_snapshot_guard"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  account record;
  since timestamp;
  unit_active boolean;
  organization_active boolean;
BEGIN
  SELECT u."organizationId", u."orgUnitId", u."isActive", u."role" INTO account FROM "User" u WHERE u."id" = NEW."userId";
  IF NOT FOUND OR account."organizationId" IS DISTINCT FROM NEW."organizationId" THEN
    RAISE EXCEPTION 'The Organization snapshot of an attendance session must be the Organization of its employee'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_snapshot_organization';
  END IF;

  SELECT c."attendanceSnapshotsSince" INTO since FROM "SystemConfiguration" c WHERE c."id" = 1;
  IF since IS NOT NULL AND NEW."checkInAt" < since THEN
    RETURN NEW; -- history: the unit of the past may be unknown (NULL) and is never guessed
  END IF;

  -- a NEW session
  IF account."role" NOT IN ('MANAGER', 'EMPLOYEE') THEN
    RAISE EXCEPTION 'Only a MANAGER or an EMPLOYEE can have an attendance session'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_new_session_member_role';
  END IF;
  IF NOT account."isActive" THEN
    RAISE EXCEPTION 'An inactive account cannot have a new attendance session'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_new_session_active_employee';
  END IF;
  IF NEW."orgUnitId" IS NULL THEN
    RAISE EXCEPTION 'A new attendance session must record the unit of its employee'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_new_session_unit';
  END IF;
  IF NEW."orgUnitId" IS DISTINCT FROM account."orgUnitId" THEN
    RAISE EXCEPTION 'The unit snapshot of a new attendance session must be the unit its employee belongs to now'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_snapshot_is_current_assignment';
  END IF;
  SELECT ou."isActive", o."isActive" INTO unit_active, organization_active
    FROM "OrgUnit" ou JOIN "Organization" o ON o."id" = ou."organizationId" WHERE ou."id" = NEW."orgUnitId";
  IF unit_active IS NOT TRUE THEN
    RAISE EXCEPTION 'A new attendance session cannot be recorded in an inactive unit'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_new_session_active_unit';
  END IF;
  IF organization_active IS NOT TRUE THEN
    RAISE EXCEPTION 'A new attendance session cannot be recorded in an inactive Organization'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_new_session_active_organization';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER "Attendance_snapshot_guard"
  BEFORE INSERT ON "Attendance"
  FOR EACH ROW EXECUTE FUNCTION "attendance_snapshot_guard"();

CREATE FUNCTION "attendance_snapshot_is_immutable"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF current_setting('hr.allow_attendance_snapshot_change', true) = 'on' THEN
    RETURN NEW; -- a declared maintenance operation: the other checks (the unit of the Organization, the date columns, the new-session guard) still apply
  END IF;
  RAISE EXCEPTION 'The employee and the organizational snapshot of an attendance session cannot be changed. A database maintenance operation must declare itself: SET LOCAL hr.allow_attendance_snapshot_change = ''on'''
    USING ERRCODE = '23514', CONSTRAINT = 'Attendance_snapshot_is_immutable';
END
$fn$;

CREATE TRIGGER "Attendance_snapshot_is_immutable"
  BEFORE UPDATE OF "userId", "organizationId", "orgUnitId" ON "Attendance"
  FOR EACH ROW WHEN (
    OLD."userId" IS DISTINCT FROM NEW."userId"
    OR OLD."organizationId" IS DISTINCT FROM NEW."organizationId"
    OR OLD."orgUnitId" IS DISTINCT FROM NEW."orgUnitId"
  )
  EXECUTE FUNCTION "attendance_snapshot_is_immutable"();
