-- RECORD of what was applied to hrms-system-db on 2026-12-14 (one transaction, rehearsed on a restored copy first). It is documentation, not a migration:
-- the database is changed directly (README, "Database"), and this file is never run again (its preconditions refuse a database that already has the change).
-- HRMS: onboarding lifecycle, subscriptions and modules, accidental-check-out void.
-- ONE transaction. Run as the owner role against exactly one database:   psql -v ON_ERROR_STOP=1 -v expected_db=<name> -f apply.sql
-- It changes nothing outside "public", drops nothing but one index that it re-creates narrower (Attendance_one_session_per_workdate), and deletes no data.
\set ON_ERROR_STOP on
\if :{?expected_db}
\else
  \echo 'expected_db is required (psql -v expected_db=<database name>)'
  \quit
\endif

BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- PRECONDITIONS: the database is the intended one, in the state this script was written for, and no part of it is applied yet.
-- ---------------------------------------------------------------------------------------------------------------------------------
SELECT set_config('hrms.expected_db', :'expected_db', true);
DO $pre$
BEGIN
  IF current_database() <> current_setting('hrms.expected_db') THEN
    RAISE EXCEPTION 'Connected to "%" but this run was told to change "%"', current_database(), current_setting('hrms.expected_db');
  END IF;
  IF current_schema() <> 'public' THEN
    RAISE EXCEPTION 'Expected the public schema, got %', current_schema();
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal) <> 20 THEN
    RAISE EXCEPTION 'Precondition: expected exactly the 20 known triggers';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'Organization' AND column_name = 'setupCompletedAt')
     OR to_regclass('public."Module"') IS NOT NULL
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'Attendance' AND column_name = 'voidedAt') THEN
    RAISE EXCEPTION 'Precondition: part of this change is already applied';
  END IF;
  IF to_regclass('public."Attendance_one_session_per_workdate"') IS NULL OR to_regclass('public."Attendance_one_open_per_user"') IS NULL THEN
    RAISE EXCEPTION 'Precondition: the attendance partial unique indexes are missing';
  END IF;
  IF EXISTS (SELECT 1 FROM "Organization" o WHERE NOT EXISTS (SELECT 1 FROM "OrgUnit" u WHERE u."organizationId" = o.id)) THEN
    RAISE EXCEPTION 'Precondition: an organization without any unit exists; the backfill below would mark it complete';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. ORGANIZATION ONBOARDING
--    setupCompletedAt NULL = the organization is being set up: it may have no unit yet. NOT NULL = operational: every integrity rule applies.
--    The DEFAULT keeps every writer that does not know the column (fixtures, hand SQL) fail-closed: such an organization counts as operational
--    and must have its unit by commit, exactly as before. Only POST /api/organizations writes NULL.
-- ---------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "Organization" ADD COLUMN "setupCompletedAt" timestamp(3);
UPDATE "Organization" SET "setupCompletedAt" = "createdAt" WHERE "setupCompletedAt" IS NULL;   -- existing organizations are operational: never locked out
ALTER TABLE "Organization" ALTER COLUMN "setupCompletedAt" SET DEFAULT CURRENT_TIMESTAMP;

-- The four organization/unit integrity functions become STATE-BASED: they protect an organization once its setup is complete.
CREATE OR REPLACE FUNCTION public.organization_requires_unit() RETURNS trigger LANGUAGE plpgsql AS $fn$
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
$fn$;

CREATE OR REPLACE FUNCTION public.organization_requires_active_unit() RETURNS trigger LANGUAGE plpgsql AS $fn$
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
$fn$;

CREATE OR REPLACE FUNCTION public.organization_keeps_unit() RETURNS trigger LANGUAGE plpgsql AS $fn$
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
$fn$;

CREATE OR REPLACE FUNCTION public.organization_keeps_active_unit() RETURNS trigger LANGUAGE plpgsql AS $fn$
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
$fn$;

-- The setup is ONE-WAY: once complete it never changes and never reverts.
CREATE FUNCTION public.organization_setup_is_one_way() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD."setupCompletedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'The setup of organization % is complete and cannot be changed or undone', OLD."id"
      USING ERRCODE = '23514', CONSTRAINT = 'Organization_setup_is_one_way';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER "Organization_setup_is_one_way" BEFORE UPDATE OF "setupCompletedAt" ON "Organization"
  FOR EACH ROW WHEN (OLD."setupCompletedAt" IS DISTINCT FROM NEW."setupCompletedAt") EXECUTE FUNCTION organization_setup_is_one_way();

-- Completing the setup requires an ACTIVE unit (checked at commit, under the same gate as every other unit/organization check).
CREATE FUNCTION public.organization_setup_requires_active_unit() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  PERFORM "organization_check_gate"(TG_TABLE_SCHEMA);
  IF EXISTS (SELECT 1 FROM "Organization" WHERE "id" = NEW."id")
     AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = NEW."id" AND "isActive") THEN
    RAISE EXCEPTION 'Organization % cannot complete its setup without an active organizational unit', NEW."id"
      USING ERRCODE = '23514', CONSTRAINT = 'Organization_setup_requires_active_unit';
  END IF;
  RETURN NULL;
END
$fn$;
CREATE CONSTRAINT TRIGGER "Organization_setup_requires_active_unit" AFTER UPDATE OF "setupCompletedAt" ON "Organization"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD."setupCompletedAt" IS NULL AND NEW."setupCompletedAt" IS NOT NULL)
  EXECUTE FUNCTION organization_setup_requires_active_unit();

-- A MANAGER or an EMPLOYEE belongs to an OPERATIONAL organization: nobody works in one that is still being set up.
CREATE FUNCTION public.user_member_requires_operational_organization() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM "Organization" WHERE "id" = NEW."organizationId" AND "setupCompletedAt" IS NULL) THEN
    RAISE EXCEPTION 'Organization % has not completed its setup: it cannot have managers or employees yet', NEW."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'User_member_requires_operational_organization';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER "User_member_requires_operational_organization" BEFORE INSERT OR UPDATE OF "role", "organizationId" ON "User"
  FOR EACH ROW WHEN (NEW."role" IN ('MANAGER', 'EMPLOYEE')) EXECUTE FUNCTION user_member_requires_operational_organization();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. SUBSCRIPTION PLANS AND MODULES   (plan entitlement  /  organization activation  /  exception: three separate facts)
--    Only OPTIONAL modules are rows (today: ATTENDANCE). The core capabilities (accounts, organization units, manager assignments) are
--    always available and have no row. Nothing here is ever deleted.
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE "Module" (
  "id" text NOT NULL,
  "code" text NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL,
  CONSTRAINT "Module_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Module_code_format_check" CHECK ("code" ~ '^[A-Z][A-Z0-9_]{1,63}$')
);
CREATE UNIQUE INDEX "Module_code_key" ON "Module" ("code");

CREATE TABLE "SubscriptionPlan" (
  "id" text NOT NULL,
  "code" text NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL,
  CONSTRAINT "SubscriptionPlan_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SubscriptionPlan_code_format_check" CHECK ("code" ~ '^[A-Z][A-Z0-9_]{1,63}$')
);
CREATE UNIQUE INDEX "SubscriptionPlan_code_key" ON "SubscriptionPlan" ("code");

-- Which optional modules a plan includes. A plan's composition is fixed when it is created (the application role cannot UPDATE or DELETE here).
CREATE TABLE "PlanModule" (
  "planId" text NOT NULL,
  "moduleId" text NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlanModule_pkey" PRIMARY KEY ("planId", "moduleId"),
  CONSTRAINT "PlanModule_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PlanModule_moduleId_fkey" FOREIGN KEY ("moduleId") REFERENCES "Module" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "PlanModule_moduleId_idx" ON "PlanModule" ("moduleId");

-- The plan of an organization (at most one; planId NULL = no plan). No expiry, no renewal.
CREATE TABLE "OrganizationSubscription" (
  "id" text NOT NULL,
  "organizationId" text NOT NULL,
  "planId" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL,
  CONSTRAINT "OrganizationSubscription_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OrganizationSubscription_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "OrganizationSubscription_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OrganizationSubscription_organizationId_key" ON "OrganizationSubscription" ("organizationId");
CREATE INDEX "OrganizationSubscription_planId_idx" ON "OrganizationSubscription" ("planId");

-- Whether an organization has ACTIVATED a module. Only a SUPER_ADMIN changes it. It is kept when the plan stops including the module.
CREATE TABLE "OrganizationModule" (
  "id" text NOT NULL,
  "organizationId" text NOT NULL,
  "moduleId" text NOT NULL,
  "isEnabled" boolean NOT NULL DEFAULT false,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamp(3) NOT NULL,
  CONSTRAINT "OrganizationModule_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OrganizationModule_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "OrganizationModule_moduleId_fkey" FOREIGN KEY ("moduleId") REFERENCES "Module" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OrganizationModule_organizationId_moduleId_key" ON "OrganizationModule" ("organizationId", "moduleId");
CREATE INDEX "OrganizationModule_moduleId_idx" ON "OrganizationModule" ("moduleId");

-- An explicit exception: the organization is ENTITLED to a module although its plan does not include it. It does not activate anything.
-- Every grant is a row that is never deleted; revoking it sets revokedAt/revokedById/revokeReason exactly once (a trigger refuses anything else).
CREATE TABLE "OrganizationModuleException" (
  "id" text NOT NULL,
  "organizationId" text NOT NULL,
  "moduleId" text NOT NULL,
  "reason" text NOT NULL,
  "grantedById" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt" timestamp(3),
  "revokedById" text,
  "revokeReason" text,
  CONSTRAINT "OrganizationModuleException_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OrganizationModuleException_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "OrganizationModuleException_moduleId_fkey" FOREIGN KEY ("moduleId") REFERENCES "Module" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "OrganizationModuleException_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "OrganizationModuleException_revokedById_fkey" FOREIGN KEY ("revokedById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "OrganizationModuleException_reason_check" CHECK (length(btrim("reason")) BETWEEN 3 AND 500),
  CONSTRAINT "OrganizationModuleException_revocation_check" CHECK (
    ("revokedAt" IS NULL AND "revokedById" IS NULL AND "revokeReason" IS NULL)
    OR ("revokedAt" IS NOT NULL AND "revokeReason" IS NOT NULL AND length(btrim("revokeReason")) BETWEEN 3 AND 500))
);
CREATE INDEX "OrganizationModuleException_organizationId_moduleId_idx" ON "OrganizationModuleException" ("organizationId", "moduleId");
CREATE INDEX "OrganizationModuleException_moduleId_idx" ON "OrganizationModuleException" ("moduleId");
CREATE INDEX "OrganizationModuleException_grantedById_idx" ON "OrganizationModuleException" ("grantedById");
CREATE INDEX "OrganizationModuleException_revokedById_idx" ON "OrganizationModuleException" ("revokedById");
-- At most ONE active (not revoked) exception per organization and module.
CREATE UNIQUE INDEX "OrganizationModuleException_one_active" ON "OrganizationModuleException" ("organizationId", "moduleId") WHERE ("revokedAt" IS NULL);

CREATE FUNCTION public.organization_module_exception_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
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
$fn$;
CREATE TRIGGER "OrganizationModuleException_guard" BEFORE UPDATE OR DELETE ON "OrganizationModuleException"
  FOR EACH ROW EXECUTE FUNCTION organization_module_exception_guard();

-- THE rule of availability, in ONE place: a module is available to an organization when it is ACTIVATED for it AND the organization is
-- ENTITLED to it (its plan includes the module, or an active exception grants it). Neither fact implies the other.
CREATE FUNCTION public.organization_module_effective(org text, module_code text) RETURNS boolean LANGUAGE sql STABLE AS $fn$
  SELECT EXISTS (
    SELECT 1
      FROM "Module" m
      JOIN "OrganizationModule" om ON om."moduleId" = m."id" AND om."organizationId" = org AND om."isEnabled"
     WHERE m."code" = module_code
       AND (
         EXISTS (SELECT 1 FROM "OrganizationSubscription" s JOIN "PlanModule" pm ON pm."planId" = s."planId"
                  WHERE s."organizationId" = org AND pm."moduleId" = m."id")
         OR EXISTS (SELECT 1 FROM "OrganizationModuleException" e
                     WHERE e."organizationId" = org AND e."moduleId" = m."id" AND e."revokedAt" IS NULL)
       )
  )
$fn$;

-- A NEW attendance session needs the ATTENDANCE module. (The history, from before the snapshot cutover, is never judged.)
CREATE FUNCTION public.attendance_module_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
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
$fn$;
CREATE TRIGGER "Attendance_new_session_module_enabled" BEFORE INSERT ON "Attendance"
  FOR EACH ROW EXECUTE FUNCTION attendance_module_guard();

-- Seed: the optional module, the plan that existing organizations keep, and each existing organization on it with the module ACTIVATED.
INSERT INTO "Module" ("id", "code", "name", "description", "updatedAt")
  VALUES (gen_random_uuid()::text, 'ATTENDANCE', 'Attendance', 'Check-in, check-out and attendance records', now() AT TIME ZONE 'UTC');
INSERT INTO "SubscriptionPlan" ("id", "code", "name", "description", "updatedAt")
  VALUES (gen_random_uuid()::text, 'LEGACY_FULL', 'Legacy full access', 'Every optional module. Assigned to the organizations that existed before subscriptions.', now() AT TIME ZONE 'UTC');
INSERT INTO "PlanModule" ("planId", "moduleId")
  SELECT p."id", m."id" FROM "SubscriptionPlan" p CROSS JOIN "Module" m WHERE p."code" = 'LEGACY_FULL';
INSERT INTO "OrganizationSubscription" ("id", "organizationId", "planId", "updatedAt")
  SELECT gen_random_uuid()::text, o."id", p."id", now() AT TIME ZONE 'UTC' FROM "Organization" o CROSS JOIN "SubscriptionPlan" p WHERE p."code" = 'LEGACY_FULL';
INSERT INTO "OrganizationModule" ("id", "organizationId", "moduleId", "isEnabled", "updatedAt")
  SELECT gen_random_uuid()::text, o."id", m."id", true, now() AT TIME ZONE 'UTC' FROM "Organization" o CROSS JOIN "Module" m WHERE m."code" = 'ATTENDANCE';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. ATTENDANCE: the accidental check-out
--    A session closed within the threshold (inclusive, millisecond precision) by its employee's own check-out is VOIDED: kept as an audit
--    record, excluded from every ordinary list and calculation. One void (and so one retry) per user and work date; a second short session
--    is an ordinary closed one; a voided session never changes again and is never deleted.
-- ---------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE "SystemConfiguration" ADD COLUMN "accidentalCheckoutSeconds" integer NOT NULL DEFAULT 10;
ALTER TABLE "SystemConfiguration" ADD CONSTRAINT "SystemConfiguration_accidental_checkout_range" CHECK ("accidentalCheckoutSeconds" BETWEEN 1 AND 60);

ALTER TABLE "Attendance" ADD COLUMN "voidedAt" timestamp(3);
ALTER TABLE "Attendance" ADD COLUMN "voidReason" text;
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_void_columns_together" CHECK (("voidedAt" IS NULL) = ("voidReason" IS NULL));
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_void_reason_check" CHECK ("voidReason" IS NULL OR "voidReason" = 'ACCIDENTAL_CHECK_OUT');
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_void_is_a_plain_closed_session" CHECK (
  "voidedAt" IS NULL OR ("checkOutAt" IS NOT NULL AND NOT "autoClosed" AND "correctedAt" IS NULL AND NOT "legacyMultiSessionExempt"));

-- One NON-voided session per user and work date (the Phase 1 rule), and at most one voided one.
DROP INDEX "Attendance_one_session_per_workdate";
CREATE UNIQUE INDEX "Attendance_one_session_per_workdate" ON "Attendance" ("userId", "workDate") WHERE (NOT "legacyMultiSessionExempt" AND "voidedAt" IS NULL);
CREATE UNIQUE INDEX "Attendance_one_void_per_workdate" ON "Attendance" ("userId", "workDate") WHERE ("voidedAt" IS NOT NULL);

CREATE FUNCTION public.attendance_void_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  threshold integer;
BEGIN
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
$fn$;
CREATE TRIGGER "Attendance_void_guard" BEFORE UPDATE OR DELETE ON "Attendance"
  FOR EACH ROW EXECUTE FUNCTION attendance_void_guard();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- POSTCONDITIONS (any failure rolls EVERYTHING back)
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM "Organization" WHERE "setupCompletedAt" IS NULL;
  IF n <> 0 THEN RAISE EXCEPTION 'Postcondition: % organizations left in setup after the backfill', n; END IF;
  SELECT count(*) INTO n FROM "Organization" o WHERE NOT EXISTS (SELECT 1 FROM "OrgUnit" u WHERE u."organizationId" = o.id AND u."isActive") AND o."isActive";
  IF n <> 0 THEN RAISE EXCEPTION 'Postcondition: % active organizations without an active unit', n; END IF;
  SELECT count(*) INTO n FROM "Organization" o WHERE NOT "organization_module_effective"(o.id, 'ATTENDANCE');
  IF n <> 0 THEN RAISE EXCEPTION 'Postcondition: % existing organizations lost attendance', n; END IF;
  IF (SELECT count(*) FROM "Module") <> 1 OR (SELECT count(*) FROM "SubscriptionPlan") <> 1 OR (SELECT count(*) FROM "PlanModule") <> 1 THEN
    RAISE EXCEPTION 'Postcondition: unexpected seed';
  END IF;
  IF (SELECT count(*) FROM "OrganizationSubscription") <> (SELECT count(*) FROM "Organization")
     OR (SELECT count(*) FROM "OrganizationModule" WHERE "isEnabled") <> (SELECT count(*) FROM "Organization") THEN
    RAISE EXCEPTION 'Postcondition: the backfill of subscriptions is incomplete';
  END IF;
  IF (SELECT count(*) FROM "Attendance" WHERE "voidedAt" IS NOT NULL) <> 0 THEN RAISE EXCEPTION 'Postcondition: a session was voided by the migration'; END IF;
  IF (SELECT "accidentalCheckoutSeconds" FROM "SystemConfiguration" WHERE "id" = 1) <> 10 THEN RAISE EXCEPTION 'Postcondition: threshold is not 10'; END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal) <> 20 + 6 THEN
    RAISE EXCEPTION 'Postcondition: expected 26 triggers (20 existing + 6 new)';
  END IF;
  IF to_regclass('public."Attendance_one_session_per_workdate"') IS NULL OR to_regclass('public."Attendance_one_void_per_workdate"') IS NULL
     OR to_regclass('public."Attendance_one_open_per_user"') IS NULL OR to_regclass('public."OrganizationModuleException_one_active"') IS NULL THEN
    RAISE EXCEPTION 'Postcondition: a partial unique index is missing';
  END IF;
END
$post$;

COMMIT;
\echo 'applied'
