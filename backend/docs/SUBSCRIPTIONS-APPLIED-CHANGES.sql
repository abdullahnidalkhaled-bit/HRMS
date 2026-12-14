-- RECORD of the THIRD change applied to hrms-system-db on 2026-12-14 (Subscription & Module Management; one transaction, rehearsed on a restored copy after a verified pg_dump).
-- Documentation, not a migration: the database is changed directly (README, "Database"); this file is never run again (its preconditions refuse a database that already has the change).
-- HRMS: Subscription & Module Management, database part. ONE transaction. Run as the owner role against exactly one database:
--   psql -v ON_ERROR_STOP=1 -v expected_db=<name> -f apply3-subscriptions.sql
-- Drops nothing, deletes no row. Adds the status columns the domain needs, the ENTITLEMENT function (the one definition of "the organization may use the module"),
-- redefines "effective" as entitled AND activated, and adds the triggers that keep the catalog codes stable and refuse an activation without entitlement.
\set ON_ERROR_STOP on
\if :{?expected_db}
\else
  \echo 'expected_db is required (psql -v expected_db=<database name>)'
  \quit
\endif

BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';

SELECT set_config('hrms.expected_db', :'expected_db', true);
DO $pre$
BEGIN
  IF current_database() <> current_setting('hrms.expected_db') THEN
    RAISE EXCEPTION 'Connected to "%" but this run was told to change "%"', current_database(), current_setting('hrms.expected_db');
  END IF;
  IF current_schema() <> 'public' THEN RAISE EXCEPTION 'Expected the public schema, got %', current_schema(); END IF;
  IF to_regclass('public."OrganizationModuleException"') IS NULL OR to_regprocedure('public.organization_module_effective(text,text)') IS NULL THEN
    RAISE EXCEPTION 'Precondition: the Phase 10 subscription tables / function are missing';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'Module' AND column_name = 'isActive')
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'OrganizationSubscription' AND column_name = 'status') THEN
    RAISE EXCEPTION 'Precondition: this change is already applied';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal) <> 26 THEN
    RAISE EXCEPTION 'Precondition: expected exactly the 26 known triggers';
  END IF;
END
$pre$;

-- ---- columns ------------------------------------------------------------------------------------------------------------------------------
-- catalog status: a module or plan that is not active is not offered. (A deactivated MODULE is unavailable everywhere at once; a deactivated PLAN cannot be assigned any more
-- and leaves the organizations already on it as they are: see organization_module_entitled.)
ALTER TABLE "Module" ADD COLUMN "isActive" boolean NOT NULL DEFAULT true;
ALTER TABLE "SubscriptionPlan" ADD COLUMN "isActive" boolean NOT NULL DEFAULT true;

-- an entitlement of a plan is switched on and off (never deleted: the pair stays unique, and the history is the audit trail)
ALTER TABLE "PlanModule" ADD COLUMN "isActive" boolean NOT NULL DEFAULT true;
ALTER TABLE "PlanModule" ADD COLUMN "updatedAt" timestamp(3);
UPDATE "PlanModule" SET "updatedAt" = "createdAt";
ALTER TABLE "PlanModule" ALTER COLUMN "updatedAt" SET NOT NULL;

-- the subscription: its state, when and by whom the plan was assigned, when and by whom the state last changed
ALTER TABLE "OrganizationSubscription" ADD COLUMN "status" text NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE "OrganizationSubscription" ADD CONSTRAINT "OrganizationSubscription_status_check" CHECK ("status" IN ('ACTIVE', 'SUSPENDED'));
ALTER TABLE "OrganizationSubscription" ADD COLUMN "assignedAt" timestamp(3);
UPDATE "OrganizationSubscription" SET "assignedAt" = "createdAt";
ALTER TABLE "OrganizationSubscription" ALTER COLUMN "assignedAt" SET NOT NULL;
ALTER TABLE "OrganizationSubscription" ALTER COLUMN "assignedAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "OrganizationSubscription" ADD COLUMN "assignedById" text;
ALTER TABLE "OrganizationSubscription" ADD COLUMN "statusChangedAt" timestamp(3);
ALTER TABLE "OrganizationSubscription" ADD COLUMN "statusChangedById" text;
ALTER TABLE "OrganizationSubscription" ADD CONSTRAINT "OrganizationSubscription_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "OrganizationSubscription" ADD CONSTRAINT "OrganizationSubscription_statusChangedById_fkey" FOREIGN KEY ("statusChangedById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "OrganizationSubscription_assignedById_idx" ON "OrganizationSubscription" ("assignedById");
CREATE INDEX "OrganizationSubscription_statusChangedById_idx" ON "OrganizationSubscription" ("statusChangedById");

-- the activation: when the module was activated (kept when it is switched off: it is the time of the LAST activation) and who last changed it
ALTER TABLE "OrganizationModule" ADD COLUMN "activatedAt" timestamp(3);
UPDATE "OrganizationModule" SET "activatedAt" = "createdAt" WHERE "isEnabled";
ALTER TABLE "OrganizationModule" ADD COLUMN "changedById" text;
ALTER TABLE "OrganizationModule" ADD CONSTRAINT "OrganizationModule_activated_has_time" CHECK (NOT "isEnabled" OR "activatedAt" IS NOT NULL);
ALTER TABLE "OrganizationModule" ADD CONSTRAINT "OrganizationModule_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "OrganizationModule_changedById_idx" ON "OrganizationModule" ("changedById");

-- ---- the ONE definition of availability ---------------------------------------------------------------------------------------------------------
-- ENTITLED: the organization may use the module. The organization is active, the module is in the catalog and active, the organization has a subscription that is ACTIVE and
-- HAS A PLAN, and (the plan includes the module - the entitlement is active - or an active exception grants it). Anything missing means NO (it fails closed): no subscription,
-- no plan, a suspended subscription, an inactive module or organization, a revoked exception. A plan that is itself inactive is not consulted: it cannot be assigned any more, and
-- the organizations already on it keep what it entitles them to until they are moved.
CREATE FUNCTION public.organization_module_entitled(org text, module_code text) RETURNS boolean LANGUAGE sql STABLE AS $fn$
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
$fn$;

-- EFFECTIVE: entitled AND activated by a SUPER_ADMIN. Neither fact implies the other.
CREATE OR REPLACE FUNCTION public.organization_module_effective(org text, module_code text) RETURNS boolean LANGUAGE sql STABLE AS $fn$
  SELECT "organization_module_entitled"(org, module_code)
     AND EXISTS (
       SELECT 1 FROM "Module" m JOIN "OrganizationModule" om ON om."moduleId" = m."id" AND om."organizationId" = org AND om."isEnabled"
        WHERE m."code" = module_code
     )
$fn$;

-- ---- triggers -------------------------------------------------------------------------------------------------------------------------------
-- The codes of the catalog are identifiers: stable for ever.
CREATE FUNCTION public.catalog_code_is_stable() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'The code of a % is its identifier and cannot change', TG_TABLE_NAME
    USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_code_is_stable';
END
$fn$;
CREATE TRIGGER "Module_code_is_stable" BEFORE UPDATE OF "code" ON "Module"
  FOR EACH ROW WHEN (OLD."code" IS DISTINCT FROM NEW."code") EXECUTE FUNCTION catalog_code_is_stable();
CREATE TRIGGER "SubscriptionPlan_code_is_stable" BEFORE UPDATE OF "code" ON "SubscriptionPlan"
  FOR EACH ROW WHEN (OLD."code" IS DISTINCT FROM NEW."code") EXECUTE FUNCTION catalog_code_is_stable();

-- A plan that is assigned is an ACTIVE plan (an organization that is already on a plan that was deactivated keeps it: only a NEW assignment is checked).
CREATE FUNCTION public.organization_subscription_requires_active_plan() RETURNS trigger LANGUAGE plpgsql AS $fn$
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
$fn$;
CREATE TRIGGER "OrganizationSubscription_plan_must_be_active" BEFORE INSERT OR UPDATE OF "planId" ON "OrganizationSubscription"
  FOR EACH ROW EXECUTE FUNCTION organization_subscription_requires_active_plan();

-- A module is ACTIVATED only for an organization that is ENTITLED to it (switching it off is always allowed; so is any other change to an activation that stays on).
CREATE FUNCTION public.organization_module_activation_requires_entitlement() RETURNS trigger LANGUAGE plpgsql AS $fn$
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
$fn$;
CREATE TRIGGER "OrganizationModule_activation_requires_entitlement" BEFORE INSERT OR UPDATE OF "isEnabled" ON "OrganizationModule"
  FOR EACH ROW EXECUTE FUNCTION organization_module_activation_requires_entitlement();

-- ---- postconditions (any failure rolls EVERYTHING back) -----------------------------------------------------------------------------------------
DO $post$
DECLARE
  n integer;
BEGIN
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal) <> 26 + 4 THEN
    RAISE EXCEPTION 'Postcondition: expected 30 triggers (26 existing + 4 new)';
  END IF;
  SELECT count(*) INTO n FROM "Organization" o WHERE NOT "organization_module_effective"(o.id, 'ATTENDANCE');
  IF n <> 0 THEN RAISE EXCEPTION 'Postcondition: % existing organizations lost attendance', n; END IF;
  SELECT count(*) INTO n FROM "Organization" o WHERE NOT "organization_module_entitled"(o.id, 'ATTENDANCE');
  IF n <> 0 THEN RAISE EXCEPTION 'Postcondition: % existing organizations are not entitled', n; END IF;
  IF EXISTS (SELECT 1 FROM "Module" WHERE NOT "isActive") OR EXISTS (SELECT 1 FROM "SubscriptionPlan" WHERE NOT "isActive") OR EXISTS (SELECT 1 FROM "PlanModule" WHERE NOT "isActive") THEN
    RAISE EXCEPTION 'Postcondition: a catalog row was deactivated by the change';
  END IF;
  IF EXISTS (SELECT 1 FROM "OrganizationSubscription" WHERE "status" <> 'ACTIVE' OR "assignedAt" IS NULL) THEN RAISE EXCEPTION 'Postcondition: subscription backfill'; END IF;
  IF EXISTS (SELECT 1 FROM "OrganizationModule" WHERE "isEnabled" AND "activatedAt" IS NULL) THEN RAISE EXCEPTION 'Postcondition: activation backfill'; END IF;
END
$post$;

COMMIT;
\echo 'applied'
