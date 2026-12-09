-- Phase 1, migration 4 of 6: the role-dependent Organization / unit rule of the approved model, enforced by PostgreSQL.
--
--   role         organizationId   orgUnitId
--   SUPER_ADMIN  NULL             NULL
--   ADMIN        required         NULL
--   MANAGER      required         required while the account is ACTIVE
--   EMPLOYEE     required         required while the account is ACTIVE
--
-- The only exception is the approved legacy one: an INACTIVE manager or employee may have no unit. Such an account can stay as
-- it is, but it cannot be re-activated without a unit (the CHECK refuses "isActive = true" while "orgUnitId" is NULL), and the
-- unit it is given must belong to the account's Organization (composite foreign key of the previous migration).
-- Nothing creates a placeholder unit to satisfy this rule.
--
-- This migration is separate because it names the 'SUPER_ADMIN' enum value (see the first Phase 1 migration).
--
-- Existing data is checked FIRST. If an account breaks the rule, the migration stops with the number of such accounts per kind
-- (never their names or e-mail addresses) and changes nothing: no account is edited, deactivated or assigned automatically.
--
-- Recovery: the migration is one transaction. To undo it later: ALTER TABLE "User" DROP CONSTRAINT "User_role_organization_unit_check".

DO $check$
DECLARE
  violations text;
BEGIN
  SELECT string_agg(format('%s: %s', reason, n), '; ')
    INTO violations
    FROM (
      SELECT 'ordinary user without an organization' AS reason, count(*) AS n
        FROM "User" WHERE "role" <> 'SUPER_ADMIN' AND "organizationId" IS NULL
      UNION ALL
      SELECT 'ADMIN with an organizational unit', count(*)
        FROM "User" WHERE "role" = 'ADMIN' AND "orgUnitId" IS NOT NULL
      UNION ALL
      SELECT 'active MANAGER or EMPLOYEE without a unit', count(*)
        FROM "User" WHERE "role" IN ('MANAGER', 'EMPLOYEE') AND "isActive" AND "orgUnitId" IS NULL
      UNION ALL
      SELECT 'SUPER_ADMIN with an organization or a unit', count(*)
        FROM "User" WHERE "role" = 'SUPER_ADMIN' AND ("organizationId" IS NOT NULL OR "orgUnitId" IS NOT NULL)
    ) v
   WHERE n > 0;
  IF violations IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot enforce the role / organization / unit rule: existing accounts break it (%). Fix those accounts and run the migration again.', violations;
  END IF;
END
$check$;

-- AddCheckConstraint (raw SQL: Prisma cannot express CHECK constraints)
ALTER TABLE "User"
  ADD CONSTRAINT "User_role_organization_unit_check"
  CHECK (
    ("role" = 'SUPER_ADMIN' AND "organizationId" IS NULL AND "orgUnitId" IS NULL)
    OR ("role" = 'ADMIN' AND "organizationId" IS NOT NULL AND "orgUnitId" IS NULL)
    OR ("role" IN ('MANAGER', 'EMPLOYEE') AND "organizationId" IS NOT NULL AND ("orgUnitId" IS NOT NULL OR NOT "isActive"))
  );
