-- Phase 2, migration 1: the application role may UPDATE an Organization.
--
-- Phase 1 took UPDATE on "Organization" away from the application role (migration organization_check_gate): nothing in the application
-- changed an Organization, and the checks of the units no longer lock its row. Phase 2 adds what a SUPER_ADMIN does to an Organization -
-- rename it, deactivate it, re-activate it (PATCH and DELETE /api/organizations/:id) - and that is an UPDATE, made by the application role.
--
-- What changes: "Organization" for the role is now SELECT, INSERT, UPDATE (the model of prisma/db-roles.sql says the same). What does NOT
-- change: never DELETE (Organizations are deactivated, like units and users), and nothing on any other table. The deferred constraint
-- trigger "Organization_requires_unit_active" still refuses to re-activate an Organization that has no active unit, for this role as for
-- every other, and the triggers still run as the invoker and only read.
--
-- Nothing is touched in the data and no structure changes: a privilege only. Conditional on the role: where "hr_app" does not exist
-- (a test database, a fresh install that runs prisma/db-roles.sql afterwards) it does nothing.
--
-- Recovery: REVOKE UPDATE ON "Organization" FROM hr_app (and take the Organization endpoints out of service). Forward-only otherwise:
-- never edit this file after it was applied.
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE ALL ON "Organization" FROM hr_app;
    GRANT SELECT, INSERT, UPDATE ON "Organization" TO hr_app;
  END IF;
END
$grants$;
