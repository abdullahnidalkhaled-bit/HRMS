-- Phase 4, migration 3: a unit NEVER changes Organization - for the application, and for everybody who does not say so on purpose.
--
-- The approved rule: a unit belongs to one Organization for its whole life (it is never moved to another one). The API has always honoured it (a unit
-- update has no "organizationId" field), but PostgreSQL did not: the composite foreign keys of Phase 1 refuse to move a unit that still has children,
-- users, sessions or history - they do NOT refuse an empty root unit - and the application role had the privilege to run
-- UPDATE "OrgUnit" SET "organizationId" = ... on its own (a test of Phase 1 even documented that it works). Two layers close that, and neither replaces the other:
--
--   1. PRIVILEGE (the application role). It loses the table-level UPDATE on "OrgUnit" and gets UPDATE on exactly the four columns the application writes -
--      "name", "parentId", "isActive" and "updatedAt" (rename, move, deactivate). It can no longer change "organizationId" (or "id", or "createdAt") at all:
--      SQLSTATE 42501, before anything else is looked at. prisma/db-roles.sql says the same, for installations where this role has another name.
--
--   2. TRIGGER (every role, the owner and the superusers included). Any change of "organizationId" is refused (SQLSTATE 23514, constraint
--      "OrgUnit_organization_is_immutable") UNLESS the transaction declares a MAINTENANCE operation first:
--          BEGIN;
--          SET LOCAL hr.allow_unit_organization_change = 'on';
--          UPDATE "OrgUnit" SET "organizationId" = '...' WHERE "id" = '...';
--          COMMIT;
--      The declaration is for an administrator of the database repairing data (a restore, a merge of two installations): it is deliberate, it is
--      transaction-local when SET LOCAL is used, and it only lifts THIS check - the composite foreign keys, the "an Organization keeps a unit" triggers, the
--      name indexes and the hierarchy trigger all still apply, so the operation is refused unless the data is consistent afterwards. The application never makes the
--      declaration (no code of src/ does), and could not use it: layer 1 stops its UPDATE before the trigger is reached. Switching the trigger off
--      (ALTER TABLE ... DISABLE TRIGGER) stays possible for the owner, as for every trigger of this project; it is DDL, not an operation.
--
-- A statement that sets "organizationId" to the value it already has is not a change and is not refused.
--
-- Recovery: DROP TRIGGER "OrgUnit_organization_is_immutable" ON "OrgUnit"; DROP FUNCTION "orgunit_organization_is_immutable"(); and, if the application role must
-- have its old privilege back, GRANT UPDATE ON "OrgUnit" TO hr_app. Forward-only once applied: never edit this file.

CREATE FUNCTION "orgunit_organization_is_immutable"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF current_setting('hr.allow_unit_organization_change', true) = 'on' THEN
    RETURN NEW; -- a declared maintenance operation: the other checks (foreign keys, minimum-unit triggers, indexes) still decide
  END IF;
  RAISE EXCEPTION 'The Organization of an organizational unit cannot be changed (a unit never moves to another Organization). A database maintenance operation must declare itself: SET LOCAL hr.allow_unit_organization_change = ''on'''
    USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_is_immutable';
END
$fn$;

CREATE TRIGGER "OrgUnit_organization_is_immutable"
  BEFORE UPDATE OF "organizationId" ON "OrgUnit"
  FOR EACH ROW WHEN (OLD."organizationId" IS DISTINCT FROM NEW."organizationId")
  EXECUTE FUNCTION "orgunit_organization_is_immutable"();

-- layer 1: the application role may rename, move and deactivate a unit - nothing else about it (conditional on the role, like every grant of this project)
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE UPDATE ON "OrgUnit" FROM hr_app; -- also takes away any column-level UPDATE it had
    GRANT UPDATE ("name", "parentId", "isActive", "updatedAt") ON "OrgUnit" TO hr_app;
  END IF;
END
$grants$;
