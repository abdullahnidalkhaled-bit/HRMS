-- A SNAPSHOT of the structure of the HRMS database, generated with pg_dump (schema only) from the live database "hrms-system-db" on 2026-12-14, after the
-- onboarding / subscription / module / accidental-check-out / attendance non-overlap / audit-trail truncate-protection changes. It is NOT a migration and has no history: it exists so that the integration tests can
-- build a disposable schema with the real tables, constraints, indexes, functions and triggers (tests/support/db.js, buildSchema), and as a readable record of
-- what the database holds. The database of the application is changed directly (README, "Database"); regenerate this file from it afterwards:
--   pg_dump --schema-only --no-owner --no-privileges -n public --exclude-table=_prisma_migrations ... and strip the "public." qualification.
-- The privileges of the application role are NOT here: prisma/db-roles.sql grants them (the tests run it, as a deployment does).
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

--
-- PostgreSQL database dump
--

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

--
-- Name: Role; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE "Role" AS ENUM (
    'SUPER_ADMIN',
    'ADMIN',
    'MANAGER',
    'EMPLOYEE'
);

--
-- Name: attendance_legacy_exemption_is_closed(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION attendance_legacy_exemption_is_closed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."legacyMultiSessionExempt" THEN
      RAISE EXCEPTION 'legacyMultiSessionExempt is reserved for historical rows and cannot be set on a new attendance row'
        USING ERRCODE = '42501';
    END IF;
  ELSIF NEW."legacyMultiSessionExempt" IS DISTINCT FROM OLD."legacyMultiSessionExempt" THEN
    RAISE EXCEPTION 'legacyMultiSessionExempt cannot be changed after the Phase 1 migration'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: attendance_module_guard(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION attendance_module_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  since timestamp;
BEGIN
  SELECT c."attendanceSnapshotsSince" INTO since FROM "SystemConfiguration" c WHERE c."id" = 1;
  IF since IS NOT NULL AND NEW."checkInAt" < since THEN
    RETURN NEW;
  END IF;
  IF NOT "organization_module_effective"(NEW."organizationId", 'ATTENDANCE') THEN
    RAISE EXCEPTION 'The attendance module is not available to organization %', NEW."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_new_session_module_enabled';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: attendance_snapshot_guard(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION attendance_snapshot_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

--
-- Name: attendance_snapshot_is_immutable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION attendance_snapshot_is_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF current_setting('hr.allow_attendance_snapshot_change', true) = 'on' THEN
    RETURN NEW; -- a declared maintenance operation: the other checks (the unit of the Organization, the date columns, the new-session guard) still apply
  END IF;
  RAISE EXCEPTION 'The employee and the organizational snapshot of an attendance session cannot be changed. A database maintenance operation must declare itself: SET LOCAL hr.allow_attendance_snapshot_change = ''on'''
    USING ERRCODE = '23514', CONSTRAINT = 'Attendance_snapshot_is_immutable';
END
$$;

--
-- Name: attendance_void_guard(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION attendance_void_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  threshold integer;
BEGIN
  -- A session is never CREATED voided: it is voided by the check-out that closes it, which is an UPDATE of an open session.
  IF TG_OP = 'INSERT' THEN
    IF NEW."voidedAt" IS NOT NULL OR NEW."voidReason" IS NOT NULL THEN
      RAISE EXCEPTION 'A session cannot be created voided: only the check-out that closes an open session can void it'
        USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_only_at_check_out';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD."voidedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'A voided attendance session is an audit record and cannot be deleted'
        USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_is_permanent';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD."voidedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'A voided attendance session is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_is_immutable';
  END IF;
  IF NEW."voidedAt" IS NULL THEN
    RETURN NEW; -- an ordinary change
  END IF;

  -- This statement VOIDS the session: only the check-out that closes it can, and only when it was accidentally short.
  IF OLD."checkOutAt" IS NOT NULL OR NEW."checkOutAt" IS NULL OR NEW."autoClosed" OR NEW."correctedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'Only the check-out of an open session can void it'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_only_at_check_out';
  END IF;
  SELECT "accidentalCheckoutSeconds" INTO threshold FROM "SystemConfiguration" WHERE "id" = 1;
  IF threshold IS NULL OR NEW."checkOutAt" - NEW."checkInAt" > make_interval(secs => threshold) THEN
    RAISE EXCEPTION 'Only an accidental (very short) session can be voided'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_void_only_accidental';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: attendance_work_date_matches_check_in(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION attendance_work_date_matches_check_in() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  business_zone text;
BEGIN
  -- An EXISTING session keeps its date columns for ever. Closing it, correcting its check-out and a no-op assignment are fine (the
  -- values do not change, nothing is read or checked); re-dating it - to another day, another check-in or, after the business zone
  -- was changed, into the NEW zone - is refused. Without this, "history keeps its own snapshot" would be only a convention.
  IF TG_OP = 'UPDATE' THEN
    IF NEW."workDate" IS DISTINCT FROM OLD."workDate"
       OR NEW."checkInAt" IS DISTINCT FROM OLD."checkInAt"
       OR NEW."timeZoneSnapshot" IS DISTINCT FROM OLD."timeZoneSnapshot" THEN
      RAISE EXCEPTION 'Attendance workDate, checkInAt and timeZoneSnapshot of an existing session cannot be changed'
        USING ERRCODE = '23514', CONSTRAINT = 'Attendance_date_columns_are_final';
    END IF;
    RETURN NEW;
  END IF;

  SELECT "businessTimeZone" INTO business_zone FROM "SystemConfiguration" WHERE "id" = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The business time zone is not configured (SystemConfiguration has no row)'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_business_time_zone';
  END IF;
  IF NEW."timeZoneSnapshot" IS DISTINCT FROM business_zone THEN
    RAISE EXCEPTION 'Attendance timeZoneSnapshot must be the business time zone of the installation'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_time_zone_is_business_zone';
  END IF;
  IF NEW."workDate" IS DISTINCT FROM "hr_work_date"(NEW."checkInAt", business_zone) THEN
    RAISE EXCEPTION 'Attendance workDate must be the date of checkInAt in the time zone of timeZoneSnapshot'
      USING ERRCODE = '23514', CONSTRAINT = 'Attendance_work_date_matches_check_in';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: audit_log_is_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION audit_log_is_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$$;

--
-- Name: catalog_code_is_stable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION catalog_code_is_stable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'The code of a % is its identifier and cannot change', TG_TABLE_NAME
    USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_code_is_stable';
END
$$;

--
-- Name: employee_unit_history_guard(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION employee_unit_history_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

--
-- Name: employee_unit_history_is_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION employee_unit_history_is_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'EmployeeUnitHistory is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$$;

--
-- Name: hr_work_date(timestamp without time zone, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION hr_work_date(checked_in timestamp without time zone, tz text) RETURNS date
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$
  SELECT ((checked_in AT TIME ZONE 'UTC') AT TIME ZONE tz)::date
$$;

--
-- Name: manager_assignment_history_guard(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION manager_assignment_history_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

--
-- Name: manager_assignment_history_is_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION manager_assignment_history_is_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'ManagerAssignmentHistory is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$$;

--
-- Name: organization_check_gate(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_check_gate(table_schema text) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Changing organizations and units is not supported in a REPEATABLE READ transaction: use READ COMMITTED'
      USING ERRCODE = '0A000';
  END IF;
  PERFORM pg_advisory_xact_lock(71540, hashtext(table_schema));
END
$$;

--
-- Name: organization_keeps_active_unit(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_keeps_active_unit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  currently_active boolean;
  completed timestamp;
BEGIN
  IF NOT OLD."isActive" THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."isActive" AND NEW."organizationId" = OLD."organizationId" THEN
    RETURN NULL;
  END IF;

  PERFORM "organization_check_gate"(TG_TABLE_SCHEMA);
  SELECT "isActive", "setupCompletedAt" INTO currently_active, completed FROM "Organization" WHERE "id" = OLD."organizationId";
  IF FOUND AND currently_active AND completed IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = OLD."organizationId" AND "isActive") THEN
    RAISE EXCEPTION 'Active organization % must keep at least one active organizational unit', OLD."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_keeps_unit_active';
  END IF;
  RETURN NULL;
END
$$;

--
-- Name: organization_keeps_admin(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_keeps_admin() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

--
-- Name: organization_keeps_unit(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_keeps_unit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."organizationId" = OLD."organizationId" THEN
    RETURN NULL; -- the unit stays: nothing to check, nothing to lock
  END IF;

  PERFORM "organization_check_gate"(TG_TABLE_SCHEMA);
  -- If the Organization row is gone (deleted in this transaction) there is nothing to protect; one still being set up has no rule yet.
  IF EXISTS (SELECT 1 FROM "Organization" WHERE "id" = OLD."organizationId" AND "setupCompletedAt" IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = OLD."organizationId") THEN
    RAISE EXCEPTION 'Organization % must keep at least one organizational unit', OLD."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_keeps_unit';
  END IF;
  RETURN NULL;
END
$$;

--
-- Name: organization_module_activation_requires_entitlement(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_module_activation_requires_entitlement() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  module_code text;
BEGIN
  IF NOT NEW."isEnabled" THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."isEnabled" THEN
    RETURN NEW;
  END IF;
  SELECT m."code" INTO module_code FROM "Module" m WHERE m."id" = NEW."moduleId";
  IF module_code IS NULL OR NOT "organization_module_entitled"(NEW."organizationId", module_code) THEN
    RAISE EXCEPTION 'The module cannot be activated: organization % is not entitled to it', NEW."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'OrganizationModule_activation_requires_entitlement';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: organization_module_effective(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_module_effective(org text, module_code text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT "organization_module_entitled"(org, module_code)
     AND EXISTS (
       SELECT 1 FROM "Module" m JOIN "OrganizationModule" om ON om."moduleId" = m."id" AND om."organizationId" = org AND om."isEnabled"
        WHERE m."code" = module_code
     )
$$;

--
-- Name: organization_module_entitled(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_module_entitled(org text, module_code text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT EXISTS (
    SELECT 1
      FROM "Organization" o
      JOIN "Module" m ON m."code" = module_code AND m."isActive"
      JOIN "OrganizationSubscription" s ON s."organizationId" = o."id" AND s."status" = 'ACTIVE' AND s."planId" IS NOT NULL
     WHERE o."id" = org AND o."isActive"
       AND (
         EXISTS (SELECT 1 FROM "PlanModule" pm WHERE pm."planId" = s."planId" AND pm."moduleId" = m."id" AND pm."isActive")
         OR EXISTS (SELECT 1 FROM "OrganizationModuleException" e WHERE e."organizationId" = o."id" AND e."moduleId" = m."id" AND e."revokedAt" IS NULL)
       )
  )
$$;

--
-- Name: organization_module_exception_guard(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_module_exception_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A module exception is a record and cannot be deleted' USING ERRCODE = '23514', CONSTRAINT = 'OrganizationModuleException_never_deleted';
  END IF;
  IF OLD."revokedAt" IS NOT NULL
     OR NEW."revokedAt" IS NULL
     OR NEW."id" IS DISTINCT FROM OLD."id" OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
     OR NEW."moduleId" IS DISTINCT FROM OLD."moduleId" OR NEW."reason" IS DISTINCT FROM OLD."reason"
     OR NEW."grantedById" IS DISTINCT FROM OLD."grantedById" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'A module exception can only be revoked, once; nothing else about it changes' USING ERRCODE = '23514', CONSTRAINT = 'OrganizationModuleException_revoke_once';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: organization_requires_active_unit(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_requires_active_unit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  currently_active boolean;
  completed timestamp;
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

  SELECT "isActive", "setupCompletedAt" INTO currently_active, completed FROM "Organization" WHERE "id" = NEW."id";
  IF FOUND AND currently_active AND completed IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = NEW."id" AND "isActive") THEN
    RAISE EXCEPTION 'Active organization % must contain at least one active organizational unit', NEW."id"
      USING ERRCODE = '23514', CONSTRAINT = 'Organization_requires_unit_active';
  END IF;
  RETURN NULL;
END
$$;

--
-- Name: organization_requires_unit(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_requires_unit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."setupCompletedAt" IS NULL THEN
    RETURN NULL; -- being set up: the first unit completes the setup (Organization_setup_requires_active_unit)
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = NEW."id") THEN
    RAISE EXCEPTION 'Organization % must contain at least one organizational unit', NEW."id"
      USING ERRCODE = '23514', CONSTRAINT = 'Organization_requires_unit';
  END IF;
  RETURN NULL;
END
$$;

--
-- Name: organization_setup_is_one_way(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_setup_is_one_way() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD."setupCompletedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'The setup of organization % is complete and cannot be changed or undone', OLD."id"
      USING ERRCODE = '23514', CONSTRAINT = 'Organization_setup_is_one_way';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: organization_setup_requires_active_unit(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_setup_requires_active_unit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM "organization_check_gate"(TG_TABLE_SCHEMA);
  IF EXISTS (SELECT 1 FROM "Organization" WHERE "id" = NEW."id")
     AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = NEW."id" AND "isActive") THEN
    RAISE EXCEPTION 'Organization % cannot complete its setup without an active organizational unit', NEW."id"
      USING ERRCODE = '23514', CONSTRAINT = 'Organization_setup_requires_active_unit';
  END IF;
  RETURN NULL;
END
$$;

--
-- Name: organization_subscription_requires_active_plan(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION organization_subscription_requires_active_plan() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."planId" IS NULL OR (TG_OP = 'UPDATE' AND NEW."planId" IS NOT DISTINCT FROM OLD."planId") THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "SubscriptionPlan" WHERE "id" = NEW."planId" AND "isActive") THEN
    RAISE EXCEPTION 'A subscription plan that is not active cannot be assigned'
      USING ERRCODE = '23514', CONSTRAINT = 'OrganizationSubscription_plan_must_be_active';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: orgunit_organization_is_immutable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION orgunit_organization_is_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF current_setting('hr.allow_unit_organization_change', true) = 'on' THEN
    RETURN NEW; -- a declared maintenance operation: the other checks (foreign keys, minimum-unit triggers, indexes) still decide
  END IF;
  RAISE EXCEPTION 'The Organization of an organizational unit cannot be changed (a unit never moves to another Organization). A database maintenance operation must declare itself: SET LOCAL hr.allow_unit_organization_change = ''on'''
    USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_is_immutable';
END
$$;

--
-- Name: orgunit_parent_is_acyclic(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION orgunit_parent_is_acyclic() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."parentId" IS NULL OR NEW."parentId" IS NOT DISTINCT FROM OLD."parentId" THEN
    RETURN NEW; -- not under anything, or not moved: nothing to check, nothing to lock
  END IF;
  PERFORM pg_advisory_xact_lock(71540210); -- the hierarchy lock of the service (HIERARCHY_LOCK)
  IF EXISTS (
    WITH RECURSIVE ancestors AS (
      SELECT "id", "parentId" FROM "OrgUnit" WHERE "id" = NEW."parentId"
      UNION
      SELECT o."id", o."parentId" FROM "OrgUnit" o JOIN ancestors a ON o."id" = a."parentId"
    )
    SELECT 1 FROM ancestors WHERE "id" = NEW."id"
  ) THEN
    RAISE EXCEPTION 'Organizational unit % cannot be moved under itself or under one of its descendants', NEW."id"
      USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_parent_is_acyclic';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: record_employee_unit(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION record_employee_unit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

--
-- Name: record_manager_assignment(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION record_manager_assignment() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

--
-- Name: system_configuration_guard(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION system_configuration_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SystemConfiguration is a singleton and its row cannot be deleted'
      USING ERRCODE = '23514', CONSTRAINT = 'SystemConfiguration_singleton';
  END IF;
  -- The exact, case-sensitive name of a zone of the IANA database that PostgreSQL ships (pg_timezone_names): 'Asia/Riyadh' and 'UTC'
  -- are, 'utc' and 'Asia/Riyadh ' (a space) are not. The legacy fixed-offset names of that database (such as 'EST') are in it too.
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE "name" = NEW."businessTimeZone") THEN
    RAISE EXCEPTION 'businessTimeZone must be the name of an IANA time zone known to PostgreSQL'
      USING ERRCODE = '22023';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW."updatedAt" := now();
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: system_keeps_super_admin(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION system_keeps_super_admin() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

--
-- Name: user_member_requires_operational_organization(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION user_member_requires_operational_organization() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Organization" WHERE "id" = NEW."organizationId" AND "setupCompletedAt" IS NULL) THEN
    RAISE EXCEPTION 'Organization % has not completed its setup: it cannot have managers or employees yet', NEW."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'User_member_requires_operational_organization';
  END IF;
  RETURN NEW;
END
$$;

--
-- Name: Attendance; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "Attendance" (
    id text NOT NULL,
    "userId" text NOT NULL,
    "workDate" date NOT NULL,
    "checkInAt" timestamp(3) without time zone NOT NULL,
    "checkOutAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "autoClosed" boolean DEFAULT false NOT NULL,
    "correctedAt" timestamp(3) without time zone,
    "organizationId" text NOT NULL,
    "orgUnitId" text,
    "timeZoneSnapshot" text NOT NULL,
    "legacyMultiSessionExempt" boolean DEFAULT false NOT NULL,
    "voidedAt" timestamp(3) without time zone,
    "voidReason" text,
    CONSTRAINT "Attendance_auto_closed_has_checkout" CHECK (((NOT "autoClosed") OR ("checkOutAt" IS NOT NULL))),
    CONSTRAINT "Attendance_checkout_after_checkin" CHECK ((("checkOutAt" IS NULL) OR ("checkOutAt" >= "checkInAt"))),
    CONSTRAINT "Attendance_void_columns_together" CHECK ((("voidedAt" IS NULL) = ("voidReason" IS NULL))),
    CONSTRAINT "Attendance_void_is_a_plain_closed_session" CHECK ((("voidedAt" IS NULL) OR (("checkOutAt" IS NOT NULL) AND (NOT "autoClosed") AND ("correctedAt" IS NULL) AND (NOT "legacyMultiSessionExempt")))),
    CONSTRAINT "Attendance_void_reason_check" CHECK ((("voidReason" IS NULL) OR ("voidReason" = 'ACCIDENTAL_CHECK_OUT'::text)))
);

--
-- Name: AuditLog; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "AuditLog" (
    id text NOT NULL,
    "actorId" text,
    "subjectUserId" text,
    action text NOT NULL,
    entity text NOT NULL,
    "entityId" text NOT NULL,
    before jsonb,
    after jsonb,
    reason text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "requestId" text,
    "organizationId" text,
    "ipAddress" text,
    CONSTRAINT "AuditLog_ipAddress_check" CHECK ((("ipAddress" IS NULL) OR ((char_length("ipAddress") >= 2) AND (char_length("ipAddress") <= 45))))
);

--
-- Name: EmployeeUnitHistory; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "EmployeeUnitHistory" (
    id text NOT NULL,
    "userId" text NOT NULL,
    "organizationId" text NOT NULL,
    "fromUnitId" text,
    "toUnitId" text NOT NULL,
    "effectiveAt" timestamp(6) without time zone NOT NULL,
    "actorId" text,
    reason text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "EmployeeUnitHistory_reason_check" CHECK (((reason IS NULL) OR ((char_length(reason) >= 1) AND (char_length(reason) <= 500)))),
    CONSTRAINT "EmployeeUnitHistory_unit_changed_check" CHECK (("fromUnitId" IS DISTINCT FROM "toUnitId"))
);

--
-- Name: ManagerAssignmentHistory; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "ManagerAssignmentHistory" (
    id text NOT NULL,
    "managerId" text NOT NULL,
    "organizationId" text NOT NULL,
    "previousUnitId" text,
    "newUnitId" text NOT NULL,
    "effectiveAt" timestamp(6) without time zone NOT NULL,
    "actorId" text,
    reason text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "ManagerAssignmentHistory_reason_check" CHECK (((reason IS NULL) OR ((char_length(reason) >= 1) AND (char_length(reason) <= 500)))),
    CONSTRAINT "ManagerAssignmentHistory_unit_changed_check" CHECK (("previousUnitId" IS DISTINCT FROM "newUnitId"))
);

--
-- Name: Module; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "Module" (
    id text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "isActive" boolean DEFAULT true NOT NULL,
    CONSTRAINT "Module_code_format_check" CHECK ((code ~ '^[A-Z][A-Z0-9_]{1,63}$'::text))
);

--
-- Name: OrgUnit; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "OrgUnit" (
    id text NOT NULL,
    name text NOT NULL,
    "parentId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "organizationId" text NOT NULL,
    "isActive" boolean DEFAULT true NOT NULL
);

--
-- Name: Organization; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "Organization" (
    id text NOT NULL,
    name text NOT NULL,
    "isActive" boolean DEFAULT true NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "setupCompletedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP
);

--
-- Name: OrganizationModule; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "OrganizationModule" (
    id text NOT NULL,
    "organizationId" text NOT NULL,
    "moduleId" text NOT NULL,
    "isEnabled" boolean DEFAULT false NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "activatedAt" timestamp(3) without time zone,
    "changedById" text,
    CONSTRAINT "OrganizationModule_activated_has_time" CHECK (((NOT "isEnabled") OR ("activatedAt" IS NOT NULL)))
);

--
-- Name: OrganizationModuleException; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "OrganizationModuleException" (
    id text NOT NULL,
    "organizationId" text NOT NULL,
    "moduleId" text NOT NULL,
    reason text NOT NULL,
    "grantedById" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "revokedAt" timestamp(3) without time zone,
    "revokedById" text,
    "revokeReason" text,
    CONSTRAINT "OrganizationModuleException_reason_check" CHECK (((length(btrim(reason)) >= 3) AND (length(btrim(reason)) <= 500))),
    CONSTRAINT "OrganizationModuleException_revocation_check" CHECK (((("revokedAt" IS NULL) AND ("revokedById" IS NULL) AND ("revokeReason" IS NULL)) OR (("revokedAt" IS NOT NULL) AND ("revokeReason" IS NOT NULL) AND ((length(btrim("revokeReason")) >= 3) AND (length(btrim("revokeReason")) <= 500)))))
);

--
-- Name: OrganizationSubscription; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "OrganizationSubscription" (
    id text NOT NULL,
    "organizationId" text NOT NULL,
    "planId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    status text DEFAULT 'ACTIVE'::text NOT NULL,
    "assignedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "assignedById" text,
    "statusChangedAt" timestamp(3) without time zone,
    "statusChangedById" text,
    CONSTRAINT "OrganizationSubscription_status_check" CHECK ((status = ANY (ARRAY['ACTIVE'::text, 'SUSPENDED'::text])))
);

--
-- Name: PasswordResetToken; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "PasswordResetToken" (
    id text NOT NULL,
    "userId" text NOT NULL,
    "tokenHash" text NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "usedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: PlanModule; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "PlanModule" (
    "planId" text NOT NULL,
    "moduleId" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "isActive" boolean DEFAULT true NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

--
-- Name: SubscriptionPlan; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "SubscriptionPlan" (
    id text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "isActive" boolean DEFAULT true NOT NULL,
    CONSTRAINT "SubscriptionPlan_code_format_check" CHECK ((code ~ '^[A-Z][A-Z0-9_]{1,63}$'::text))
);

--
-- Name: SystemConfiguration; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "SystemConfiguration" (
    id integer DEFAULT 1 NOT NULL,
    "businessTimeZone" text NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "attendanceSnapshotsSince" timestamp(3) without time zone NOT NULL,
    "accidentalCheckoutSeconds" integer DEFAULT 10 NOT NULL,
    CONSTRAINT "SystemConfiguration_accidental_checkout_range" CHECK ((("accidentalCheckoutSeconds" >= 1) AND ("accidentalCheckoutSeconds" <= 60))),
    CONSTRAINT "SystemConfiguration_singleton" CHECK ((id = 1))
);

--
-- Name: User; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "User" (
    id text NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    "passwordHash" text NOT NULL,
    role "Role" DEFAULT 'EMPLOYEE'::"Role" NOT NULL,
    "isActive" boolean DEFAULT true NOT NULL,
    "orgUnitId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "mustChangePassword" boolean DEFAULT false NOT NULL,
    "tokenVersion" integer DEFAULT 0 NOT NULL,
    "organizationId" text,
    CONSTRAINT "User_role_organization_unit_check" CHECK ((((role = 'SUPER_ADMIN'::"Role") AND ("organizationId" IS NULL) AND ("orgUnitId" IS NULL)) OR ((role = 'ADMIN'::"Role") AND ("organizationId" IS NOT NULL) AND ("orgUnitId" IS NULL)) OR ((role = ANY (ARRAY['MANAGER'::"Role", 'EMPLOYEE'::"Role"])) AND ("organizationId" IS NOT NULL) AND (("orgUnitId" IS NOT NULL) OR (NOT "isActive")))))
);

--
-- Name: Attendance Attendance_no_overlap; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "Attendance"
    ADD CONSTRAINT "Attendance_no_overlap" EXCLUDE USING gist ("userId" WITH =, tsrange("checkInAt", COALESCE("checkOutAt", 'infinity'::timestamp without time zone), '[)'::text) WITH &&) WHERE ((("voidedAt" IS NULL) AND (NOT "legacyMultiSessionExempt")));

--
-- Name: Attendance Attendance_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "Attendance"
    ADD CONSTRAINT "Attendance_pkey" PRIMARY KEY (id);

--
-- Name: AuditLog AuditLog_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "AuditLog"
    ADD CONSTRAINT "AuditLog_pkey" PRIMARY KEY (id);

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "EmployeeUnitHistory"
    ADD CONSTRAINT "EmployeeUnitHistory_pkey" PRIMARY KEY (id);

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "ManagerAssignmentHistory"
    ADD CONSTRAINT "ManagerAssignmentHistory_pkey" PRIMARY KEY (id);

--
-- Name: Module Module_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "Module"
    ADD CONSTRAINT "Module_pkey" PRIMARY KEY (id);

--
-- Name: OrgUnit OrgUnit_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrgUnit"
    ADD CONSTRAINT "OrgUnit_pkey" PRIMARY KEY (id);

--
-- Name: OrganizationModuleException OrganizationModuleException_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationModuleException"
    ADD CONSTRAINT "OrganizationModuleException_pkey" PRIMARY KEY (id);

--
-- Name: OrganizationModule OrganizationModule_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationModule"
    ADD CONSTRAINT "OrganizationModule_pkey" PRIMARY KEY (id);

--
-- Name: OrganizationSubscription OrganizationSubscription_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationSubscription"
    ADD CONSTRAINT "OrganizationSubscription_pkey" PRIMARY KEY (id);

--
-- Name: Organization Organization_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "Organization"
    ADD CONSTRAINT "Organization_pkey" PRIMARY KEY (id);

--
-- Name: PasswordResetToken PasswordResetToken_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "PasswordResetToken"
    ADD CONSTRAINT "PasswordResetToken_pkey" PRIMARY KEY (id);

--
-- Name: PlanModule PlanModule_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "PlanModule"
    ADD CONSTRAINT "PlanModule_pkey" PRIMARY KEY ("planId", "moduleId");

--
-- Name: SubscriptionPlan SubscriptionPlan_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "SubscriptionPlan"
    ADD CONSTRAINT "SubscriptionPlan_pkey" PRIMARY KEY (id);

--
-- Name: SystemConfiguration SystemConfiguration_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "SystemConfiguration"
    ADD CONSTRAINT "SystemConfiguration_pkey" PRIMARY KEY (id);

--
-- Name: User User_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "User"
    ADD CONSTRAINT "User_pkey" PRIMARY KEY (id);

--
-- Name: Attendance_checkInAt_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Attendance_checkInAt_idx" ON "Attendance" USING btree ("checkInAt" DESC);

--
-- Name: Attendance_one_open_per_user; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Attendance_one_open_per_user" ON "Attendance" USING btree ("userId") WHERE ("checkOutAt" IS NULL);

--
-- Name: Attendance_one_session_per_workdate; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Attendance_one_session_per_workdate" ON "Attendance" USING btree ("userId", "workDate") WHERE ((NOT "legacyMultiSessionExempt") AND ("voidedAt" IS NULL));

--
-- Name: Attendance_one_void_per_workdate; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Attendance_one_void_per_workdate" ON "Attendance" USING btree ("userId", "workDate") WHERE ("voidedAt" IS NOT NULL);

--
-- Name: Attendance_orgUnitId_checkInAt_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Attendance_orgUnitId_checkInAt_idx" ON "Attendance" USING btree ("orgUnitId", "checkInAt" DESC);

--
-- Name: Attendance_organizationId_checkInAt_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Attendance_organizationId_checkInAt_idx" ON "Attendance" USING btree ("organizationId", "checkInAt" DESC);

--
-- Name: Attendance_userId_checkInAt_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Attendance_userId_checkInAt_idx" ON "Attendance" USING btree ("userId", "checkInAt" DESC);

--
-- Name: Attendance_userId_workDate_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Attendance_userId_workDate_idx" ON "Attendance" USING btree ("userId", "workDate");

--
-- Name: AuditLog_actorId_createdAt_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "AuditLog_actorId_createdAt_idx" ON "AuditLog" USING btree ("actorId", "createdAt");

--
-- Name: AuditLog_entity_entityId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "AuditLog_entity_entityId_idx" ON "AuditLog" USING btree (entity, "entityId");

--
-- Name: AuditLog_requestId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "AuditLog_requestId_idx" ON "AuditLog" USING btree ("requestId");

--
-- Name: AuditLog_subjectUserId_createdAt_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "AuditLog_subjectUserId_createdAt_idx" ON "AuditLog" USING btree ("subjectUserId", "createdAt");

--
-- Name: EmployeeUnitHistory_fromUnitId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "EmployeeUnitHistory_fromUnitId_idx" ON "EmployeeUnitHistory" USING btree ("fromUnitId");

--
-- Name: EmployeeUnitHistory_organizationId_effectiveAt_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "EmployeeUnitHistory_organizationId_effectiveAt_idx" ON "EmployeeUnitHistory" USING btree ("organizationId", "effectiveAt" DESC);

--
-- Name: EmployeeUnitHistory_toUnitId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "EmployeeUnitHistory_toUnitId_idx" ON "EmployeeUnitHistory" USING btree ("toUnitId");

--
-- Name: EmployeeUnitHistory_userId_effectiveAt_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "EmployeeUnitHistory_userId_effectiveAt_key" ON "EmployeeUnitHistory" USING btree ("userId", "effectiveAt");

--
-- Name: ManagerAssignmentHistory_managerId_effectiveAt_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "ManagerAssignmentHistory_managerId_effectiveAt_key" ON "ManagerAssignmentHistory" USING btree ("managerId", "effectiveAt");

--
-- Name: ManagerAssignmentHistory_newUnitId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "ManagerAssignmentHistory_newUnitId_idx" ON "ManagerAssignmentHistory" USING btree ("newUnitId");

--
-- Name: ManagerAssignmentHistory_organizationId_effectiveAt_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "ManagerAssignmentHistory_organizationId_effectiveAt_idx" ON "ManagerAssignmentHistory" USING btree ("organizationId", "effectiveAt" DESC);

--
-- Name: ManagerAssignmentHistory_previousUnitId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "ManagerAssignmentHistory_previousUnitId_idx" ON "ManagerAssignmentHistory" USING btree ("previousUnitId");

--
-- Name: Module_code_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Module_code_key" ON "Module" USING btree (code);

--
-- Name: OrgUnit_id_organizationId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "OrgUnit_id_organizationId_key" ON "OrgUnit" USING btree (id, "organizationId");

--
-- Name: OrgUnit_org_root_name_active_ci; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "OrgUnit_org_root_name_active_ci" ON "OrgUnit" USING btree ("organizationId", lower(name)) WHERE (("parentId" IS NULL) AND "isActive");

--
-- Name: OrgUnit_organizationId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrgUnit_organizationId_idx" ON "OrgUnit" USING btree ("organizationId");

--
-- Name: OrgUnit_parentId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrgUnit_parentId_idx" ON "OrgUnit" USING btree ("parentId");

--
-- Name: OrgUnit_sibling_name_active_ci; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "OrgUnit_sibling_name_active_ci" ON "OrgUnit" USING btree ("parentId", lower(name)) WHERE (("parentId" IS NOT NULL) AND "isActive");

--
-- Name: OrganizationModuleException_grantedById_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrganizationModuleException_grantedById_idx" ON "OrganizationModuleException" USING btree ("grantedById");

--
-- Name: OrganizationModuleException_moduleId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrganizationModuleException_moduleId_idx" ON "OrganizationModuleException" USING btree ("moduleId");

--
-- Name: OrganizationModuleException_one_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "OrganizationModuleException_one_active" ON "OrganizationModuleException" USING btree ("organizationId", "moduleId") WHERE ("revokedAt" IS NULL);

--
-- Name: OrganizationModuleException_organizationId_moduleId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrganizationModuleException_organizationId_moduleId_idx" ON "OrganizationModuleException" USING btree ("organizationId", "moduleId");

--
-- Name: OrganizationModuleException_revokedById_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrganizationModuleException_revokedById_idx" ON "OrganizationModuleException" USING btree ("revokedById");

--
-- Name: OrganizationModule_changedById_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrganizationModule_changedById_idx" ON "OrganizationModule" USING btree ("changedById");

--
-- Name: OrganizationModule_moduleId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrganizationModule_moduleId_idx" ON "OrganizationModule" USING btree ("moduleId");

--
-- Name: OrganizationModule_organizationId_moduleId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "OrganizationModule_organizationId_moduleId_key" ON "OrganizationModule" USING btree ("organizationId", "moduleId");

--
-- Name: OrganizationSubscription_assignedById_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrganizationSubscription_assignedById_idx" ON "OrganizationSubscription" USING btree ("assignedById");

--
-- Name: OrganizationSubscription_organizationId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "OrganizationSubscription_organizationId_key" ON "OrganizationSubscription" USING btree ("organizationId");

--
-- Name: OrganizationSubscription_planId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrganizationSubscription_planId_idx" ON "OrganizationSubscription" USING btree ("planId");

--
-- Name: OrganizationSubscription_statusChangedById_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrganizationSubscription_statusChangedById_idx" ON "OrganizationSubscription" USING btree ("statusChangedById");

--
-- Name: PasswordResetToken_tokenHash_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "PasswordResetToken_tokenHash_key" ON "PasswordResetToken" USING btree ("tokenHash");

--
-- Name: PasswordResetToken_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "PasswordResetToken_userId_idx" ON "PasswordResetToken" USING btree ("userId");

--
-- Name: PlanModule_moduleId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "PlanModule_moduleId_idx" ON "PlanModule" USING btree ("moduleId");

--
-- Name: SubscriptionPlan_code_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "SubscriptionPlan_code_key" ON "SubscriptionPlan" USING btree (code);

--
-- Name: User_createdAt_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "User_createdAt_idx" ON "User" USING btree ("createdAt" DESC);

--
-- Name: User_email_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "User_email_key" ON "User" USING btree (email);

--
-- Name: User_email_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "User_email_trgm" ON "User" USING gin (email public.gin_trgm_ops);

--
-- Name: User_id_organizationId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "User_id_organizationId_key" ON "User" USING btree (id, "organizationId");

--
-- Name: User_name_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "User_name_trgm" ON "User" USING gin (name public.gin_trgm_ops);

--
-- Name: User_orgUnitId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "User_orgUnitId_idx" ON "User" USING btree ("orgUnitId");

--
-- Name: User_organizationId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "User_organizationId_idx" ON "User" USING btree ("organizationId");

--
-- Name: Attendance Attendance_legacy_exemption_guard; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "Attendance_legacy_exemption_guard" BEFORE INSERT OR UPDATE OF "legacyMultiSessionExempt" ON "Attendance" FOR EACH ROW EXECUTE FUNCTION attendance_legacy_exemption_is_closed();

--
-- Name: Attendance Attendance_new_session_module_enabled; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "Attendance_new_session_module_enabled" BEFORE INSERT ON "Attendance" FOR EACH ROW EXECUTE FUNCTION attendance_module_guard();

--
-- Name: Attendance Attendance_snapshot_guard; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "Attendance_snapshot_guard" BEFORE INSERT ON "Attendance" FOR EACH ROW EXECUTE FUNCTION attendance_snapshot_guard();

--
-- Name: Attendance Attendance_snapshot_is_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "Attendance_snapshot_is_immutable" BEFORE UPDATE OF "userId", "organizationId", "orgUnitId" ON "Attendance" FOR EACH ROW WHEN (((old."userId" IS DISTINCT FROM new."userId") OR (old."organizationId" IS DISTINCT FROM new."organizationId") OR (old."orgUnitId" IS DISTINCT FROM new."orgUnitId"))) EXECUTE FUNCTION attendance_snapshot_is_immutable();

--
-- Name: Attendance Attendance_void_guard; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "Attendance_void_guard" BEFORE INSERT OR DELETE OR UPDATE ON "Attendance" FOR EACH ROW EXECUTE FUNCTION attendance_void_guard();

--
-- Name: Attendance Attendance_work_date_consistency; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "Attendance_work_date_consistency" BEFORE INSERT OR UPDATE OF "workDate", "checkInAt", "timeZoneSnapshot" ON "Attendance" FOR EACH ROW EXECUTE FUNCTION attendance_work_date_matches_check_in();

--
-- Name: AuditLog AuditLog_append_only; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "AuditLog_append_only" BEFORE DELETE OR UPDATE ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only();

ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_append_only";

--
-- Name: AuditLog AuditLog_no_truncate; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "AuditLog_no_truncate" BEFORE TRUNCATE ON "AuditLog" FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only();

ALTER TABLE "AuditLog" ENABLE ALWAYS TRIGGER "AuditLog_no_truncate";

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_append_only; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "EmployeeUnitHistory_append_only" BEFORE DELETE OR UPDATE ON "EmployeeUnitHistory" FOR EACH ROW EXECUTE FUNCTION employee_unit_history_is_append_only();

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_guard; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "EmployeeUnitHistory_guard" BEFORE INSERT ON "EmployeeUnitHistory" FOR EACH ROW EXECUTE FUNCTION employee_unit_history_guard();

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_append_only; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "ManagerAssignmentHistory_append_only" BEFORE DELETE OR UPDATE ON "ManagerAssignmentHistory" FOR EACH ROW EXECUTE FUNCTION manager_assignment_history_is_append_only();

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_guard; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "ManagerAssignmentHistory_guard" BEFORE INSERT ON "ManagerAssignmentHistory" FOR EACH ROW EXECUTE FUNCTION manager_assignment_history_guard();

--
-- Name: Module Module_code_is_stable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "Module_code_is_stable" BEFORE UPDATE OF code ON "Module" FOR EACH ROW WHEN ((old.code IS DISTINCT FROM new.code)) EXECUTE FUNCTION catalog_code_is_stable();

--
-- Name: OrgUnit OrgUnit_organization_is_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "OrgUnit_organization_is_immutable" BEFORE UPDATE OF "organizationId" ON "OrgUnit" FOR EACH ROW WHEN ((old."organizationId" IS DISTINCT FROM new."organizationId")) EXECUTE FUNCTION orgunit_organization_is_immutable();

--
-- Name: OrgUnit OrgUnit_organization_keeps_unit; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER "OrgUnit_organization_keeps_unit" AFTER DELETE OR UPDATE OF "organizationId" ON "OrgUnit" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION organization_keeps_unit();

--
-- Name: OrgUnit OrgUnit_organization_keeps_unit_active; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER "OrgUnit_organization_keeps_unit_active" AFTER DELETE OR UPDATE OF "isActive", "organizationId" ON "OrgUnit" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION organization_keeps_active_unit();

--
-- Name: OrgUnit OrgUnit_parent_is_acyclic; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "OrgUnit_parent_is_acyclic" BEFORE UPDATE OF "parentId" ON "OrgUnit" FOR EACH ROW EXECUTE FUNCTION orgunit_parent_is_acyclic();

--
-- Name: OrganizationModuleException OrganizationModuleException_guard; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "OrganizationModuleException_guard" BEFORE DELETE OR UPDATE ON "OrganizationModuleException" FOR EACH ROW EXECUTE FUNCTION organization_module_exception_guard();

--
-- Name: OrganizationModule OrganizationModule_activation_requires_entitlement; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "OrganizationModule_activation_requires_entitlement" BEFORE INSERT OR UPDATE OF "isEnabled" ON "OrganizationModule" FOR EACH ROW EXECUTE FUNCTION organization_module_activation_requires_entitlement();

--
-- Name: OrganizationSubscription OrganizationSubscription_plan_must_be_active; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "OrganizationSubscription_plan_must_be_active" BEFORE INSERT OR UPDATE OF "planId" ON "OrganizationSubscription" FOR EACH ROW EXECUTE FUNCTION organization_subscription_requires_active_plan();

--
-- Name: Organization Organization_requires_unit; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER "Organization_requires_unit" AFTER INSERT ON "Organization" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION organization_requires_unit();

--
-- Name: Organization Organization_requires_unit_active; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER "Organization_requires_unit_active" AFTER INSERT OR UPDATE OF "isActive" ON "Organization" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION organization_requires_active_unit();

--
-- Name: Organization Organization_setup_is_one_way; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "Organization_setup_is_one_way" BEFORE UPDATE OF "setupCompletedAt" ON "Organization" FOR EACH ROW WHEN ((old."setupCompletedAt" IS DISTINCT FROM new."setupCompletedAt")) EXECUTE FUNCTION organization_setup_is_one_way();

--
-- Name: Organization Organization_setup_requires_active_unit; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER "Organization_setup_requires_active_unit" AFTER UPDATE OF "setupCompletedAt" ON "Organization" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((old."setupCompletedAt" IS NULL) AND (new."setupCompletedAt" IS NOT NULL))) EXECUTE FUNCTION organization_setup_requires_active_unit();

--
-- Name: SubscriptionPlan SubscriptionPlan_code_is_stable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "SubscriptionPlan_code_is_stable" BEFORE UPDATE OF code ON "SubscriptionPlan" FOR EACH ROW WHEN ((old.code IS DISTINCT FROM new.code)) EXECUTE FUNCTION catalog_code_is_stable();

--
-- Name: SystemConfiguration SystemConfiguration_guard; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "SystemConfiguration_guard" BEFORE INSERT OR DELETE OR UPDATE ON "SystemConfiguration" FOR EACH ROW EXECUTE FUNCTION system_configuration_guard();

--
-- Name: User User_member_requires_operational_organization; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "User_member_requires_operational_organization" BEFORE INSERT OR UPDATE OF role, "organizationId" ON "User" FOR EACH ROW WHEN ((new.role = ANY (ARRAY['MANAGER'::"Role", 'EMPLOYEE'::"Role"]))) EXECUTE FUNCTION user_member_requires_operational_organization();

--
-- Name: User User_organization_keeps_admin; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER "User_organization_keeps_admin" AFTER DELETE OR UPDATE OF role, "isActive", "organizationId" ON "User" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION organization_keeps_admin();

--
-- Name: User User_record_employee_unit; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "User_record_employee_unit" AFTER INSERT OR UPDATE OF role, "orgUnitId" ON "User" FOR EACH ROW EXECUTE FUNCTION record_employee_unit();

--
-- Name: User User_record_manager_assignment; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "User_record_manager_assignment" AFTER INSERT OR UPDATE OF role, "orgUnitId" ON "User" FOR EACH ROW EXECUTE FUNCTION record_manager_assignment();

--
-- Name: User User_system_keeps_super_admin; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER "User_system_keeps_super_admin" AFTER DELETE OR UPDATE OF role, "isActive" ON "User" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION system_keeps_super_admin();

--
-- Name: Attendance Attendance_organizationId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "Attendance"
    ADD CONSTRAINT "Attendance_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: Attendance Attendance_unit_same_organization_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "Attendance"
    ADD CONSTRAINT "Attendance_unit_same_organization_fkey" FOREIGN KEY ("orgUnitId", "organizationId") REFERENCES "OrgUnit"(id, "organizationId") ON UPDATE RESTRICT ON DELETE RESTRICT;

--
-- Name: Attendance Attendance_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "Attendance"
    ADD CONSTRAINT "Attendance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: AuditLog AuditLog_actorId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "AuditLog"
    ADD CONSTRAINT "AuditLog_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: AuditLog AuditLog_organizationId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "AuditLog"
    ADD CONSTRAINT "AuditLog_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: AuditLog AuditLog_subjectUserId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "AuditLog"
    ADD CONSTRAINT "AuditLog_subjectUserId_fkey" FOREIGN KEY ("subjectUserId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_actorId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "EmployeeUnitHistory"
    ADD CONSTRAINT "EmployeeUnitHistory_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_employee_same_organization_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "EmployeeUnitHistory"
    ADD CONSTRAINT "EmployeeUnitHistory_employee_same_organization_fkey" FOREIGN KEY ("userId", "organizationId") REFERENCES "User"(id, "organizationId") ON UPDATE RESTRICT ON DELETE RESTRICT;

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_fromUnitId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "EmployeeUnitHistory"
    ADD CONSTRAINT "EmployeeUnitHistory_fromUnitId_fkey" FOREIGN KEY ("fromUnitId") REFERENCES "OrgUnit"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_from_unit_same_organization_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "EmployeeUnitHistory"
    ADD CONSTRAINT "EmployeeUnitHistory_from_unit_same_organization_fkey" FOREIGN KEY ("fromUnitId", "organizationId") REFERENCES "OrgUnit"(id, "organizationId") ON UPDATE RESTRICT ON DELETE RESTRICT;

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_organizationId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "EmployeeUnitHistory"
    ADD CONSTRAINT "EmployeeUnitHistory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_toUnitId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "EmployeeUnitHistory"
    ADD CONSTRAINT "EmployeeUnitHistory_toUnitId_fkey" FOREIGN KEY ("toUnitId") REFERENCES "OrgUnit"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_to_unit_same_organization_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "EmployeeUnitHistory"
    ADD CONSTRAINT "EmployeeUnitHistory_to_unit_same_organization_fkey" FOREIGN KEY ("toUnitId", "organizationId") REFERENCES "OrgUnit"(id, "organizationId") ON UPDATE RESTRICT ON DELETE RESTRICT;

--
-- Name: EmployeeUnitHistory EmployeeUnitHistory_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "EmployeeUnitHistory"
    ADD CONSTRAINT "EmployeeUnitHistory_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_actorId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "ManagerAssignmentHistory"
    ADD CONSTRAINT "ManagerAssignmentHistory_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_managerId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "ManagerAssignmentHistory"
    ADD CONSTRAINT "ManagerAssignmentHistory_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_manager_same_organization_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "ManagerAssignmentHistory"
    ADD CONSTRAINT "ManagerAssignmentHistory_manager_same_organization_fkey" FOREIGN KEY ("managerId", "organizationId") REFERENCES "User"(id, "organizationId") ON UPDATE RESTRICT ON DELETE RESTRICT;

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_newUnitId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "ManagerAssignmentHistory"
    ADD CONSTRAINT "ManagerAssignmentHistory_newUnitId_fkey" FOREIGN KEY ("newUnitId") REFERENCES "OrgUnit"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_new_unit_same_organization_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "ManagerAssignmentHistory"
    ADD CONSTRAINT "ManagerAssignmentHistory_new_unit_same_organization_fkey" FOREIGN KEY ("newUnitId", "organizationId") REFERENCES "OrgUnit"(id, "organizationId") ON UPDATE RESTRICT ON DELETE RESTRICT;

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_organizationId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "ManagerAssignmentHistory"
    ADD CONSTRAINT "ManagerAssignmentHistory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_previousUnitId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "ManagerAssignmentHistory"
    ADD CONSTRAINT "ManagerAssignmentHistory_previousUnitId_fkey" FOREIGN KEY ("previousUnitId") REFERENCES "OrgUnit"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: ManagerAssignmentHistory ManagerAssignmentHistory_previous_unit_same_organization_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "ManagerAssignmentHistory"
    ADD CONSTRAINT "ManagerAssignmentHistory_previous_unit_same_organization_fkey" FOREIGN KEY ("previousUnitId", "organizationId") REFERENCES "OrgUnit"(id, "organizationId") ON UPDATE RESTRICT ON DELETE RESTRICT;

--
-- Name: OrgUnit OrgUnit_organizationId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrgUnit"
    ADD CONSTRAINT "OrgUnit_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrgUnit OrgUnit_parentId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrgUnit"
    ADD CONSTRAINT "OrgUnit_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "OrgUnit"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrgUnit OrgUnit_parent_same_organization_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrgUnit"
    ADD CONSTRAINT "OrgUnit_parent_same_organization_fkey" FOREIGN KEY ("parentId", "organizationId") REFERENCES "OrgUnit"(id, "organizationId") ON UPDATE RESTRICT ON DELETE RESTRICT;

--
-- Name: OrganizationModuleException OrganizationModuleException_grantedById_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationModuleException"
    ADD CONSTRAINT "OrganizationModuleException_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationModuleException OrganizationModuleException_moduleId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationModuleException"
    ADD CONSTRAINT "OrganizationModuleException_moduleId_fkey" FOREIGN KEY ("moduleId") REFERENCES "Module"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationModuleException OrganizationModuleException_organizationId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationModuleException"
    ADD CONSTRAINT "OrganizationModuleException_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationModuleException OrganizationModuleException_revokedById_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationModuleException"
    ADD CONSTRAINT "OrganizationModuleException_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationModule OrganizationModule_changedById_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationModule"
    ADD CONSTRAINT "OrganizationModule_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationModule OrganizationModule_moduleId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationModule"
    ADD CONSTRAINT "OrganizationModule_moduleId_fkey" FOREIGN KEY ("moduleId") REFERENCES "Module"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationModule OrganizationModule_organizationId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationModule"
    ADD CONSTRAINT "OrganizationModule_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationSubscription OrganizationSubscription_assignedById_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationSubscription"
    ADD CONSTRAINT "OrganizationSubscription_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationSubscription OrganizationSubscription_organizationId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationSubscription"
    ADD CONSTRAINT "OrganizationSubscription_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationSubscription OrganizationSubscription_planId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationSubscription"
    ADD CONSTRAINT "OrganizationSubscription_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: OrganizationSubscription OrganizationSubscription_statusChangedById_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "OrganizationSubscription"
    ADD CONSTRAINT "OrganizationSubscription_statusChangedById_fkey" FOREIGN KEY ("statusChangedById") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: PasswordResetToken PasswordResetToken_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "PasswordResetToken"
    ADD CONSTRAINT "PasswordResetToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: PlanModule PlanModule_moduleId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "PlanModule"
    ADD CONSTRAINT "PlanModule_moduleId_fkey" FOREIGN KEY ("moduleId") REFERENCES "Module"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: PlanModule PlanModule_planId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "PlanModule"
    ADD CONSTRAINT "PlanModule_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: User User_orgUnitId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "User"
    ADD CONSTRAINT "User_orgUnitId_fkey" FOREIGN KEY ("orgUnitId") REFERENCES "OrgUnit"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: User User_organizationId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "User"
    ADD CONSTRAINT "User_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: User User_unit_same_organization_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "User"
    ADD CONSTRAINT "User_unit_same_organization_fkey" FOREIGN KEY ("orgUnitId", "organizationId") REFERENCES "OrgUnit"(id, "organizationId") ON UPDATE RESTRICT ON DELETE RESTRICT;

--
-- PostgreSQL database dump complete
--

-- Reference data that the application needs in every installation (the same rows that the live database has):
-- the business time zone and the cutover of the unit snapshot of attendance (a new installation: from now on), the optional module and the plan of the
-- organizations that existed before subscriptions.
INSERT INTO "SystemConfiguration" ("id", "businessTimeZone", "attendanceSnapshotsSince", "updatedAt")
  VALUES (1, 'UTC', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC');
INSERT INTO "Module" ("id", "code", "name", "description", "updatedAt")
  VALUES (gen_random_uuid()::text, 'ATTENDANCE', 'Attendance', 'Check-in, check-out and attendance records', now() AT TIME ZONE 'UTC');
INSERT INTO "SubscriptionPlan" ("id", "code", "name", "description", "updatedAt")
  VALUES (gen_random_uuid()::text, 'LEGACY_FULL', 'Legacy full access', 'Every optional module. Assigned to the organizations that existed before subscriptions.', now() AT TIME ZONE 'UTC');
INSERT INTO "PlanModule" ("planId", "moduleId", "updatedAt")
  SELECT p."id", m."id", now() AT TIME ZONE 'UTC' FROM "SubscriptionPlan" p CROSS JOIN "Module" m WHERE p."code" = 'LEGACY_FULL';
