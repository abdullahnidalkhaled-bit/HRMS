-- Phase 1, migration 2 of 6: the Organization model, the default Organization, and the backfill (EXPAND step).
--
-- Everything added here is NULLABLE (or has a default), so the application that is still running keeps working while this
-- migration is applied. The constraints that tighten these columns come in the next migrations, after the backfill.
--
-- THE DEFAULT ORGANIZATION. The existing installation is ONE company. When the database already holds users or organizational
-- units, exactly one Organization ("Default Organization", a placeholder that can be renamed later) is created and EVERY
-- existing user and unit is assigned to it. Nothing is guessed from names or other signals, no ids change, the unit hierarchy
-- is untouched. No SUPER_ADMIN can exist yet (the enum value was added one migration ago), so every user is an ordinary one.
--   * An EMPTY database (a new installation) gets no Organization here: there is nothing to represent. `node prisma/seed.js`
--     creates the first Organization together with its first unit.
--   * Users but NO unit at all would produce an Organization without a unit, which the approved model forbids. The migration
--     stops with an explanation instead of inventing a unit; create the first unit, then run it again.
--
-- AuditLog gets a nullable "organizationId". Existing audit rows are NOT rewritten (the table is append-only, and its trigger
-- stays enabled): they keep NULL, which means "recorded before organizations existed".
--
-- Recovery: nothing here is destructive. The migration runs in one transaction, so a failure leaves the database unchanged.

-- CreateTable
CREATE TABLE "Organization" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Organization_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "OrgUnit" ADD COLUMN "organizationId" TEXT,
ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "User" ADD COLUMN "organizationId" TEXT;

-- AlterTable
ALTER TABLE "AuditLog" ADD COLUMN "organizationId" TEXT;

-- The default Organization and the backfill.
DO $backfill$
DECLARE
  organization_id text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "User") AND NOT EXISTS (SELECT 1 FROM "OrgUnit") THEN
    RETURN; -- a new installation: nothing to represent (the seed creates the first Organization and its first unit)
  END IF;

  IF NOT EXISTS (SELECT 1 FROM "OrgUnit") THEN
    RAISE EXCEPTION 'Cannot create the default Organization: the database has users but no organizational unit, and every Organization must contain at least one unit. Create the first organizational unit and run the migration again.';
  END IF;

  -- (now() AT TIME ZONE 'UTC'): the timestamp columns hold UTC without a time zone, whatever the session time zone is.
  INSERT INTO "Organization" ("id", "name", "isActive", "createdAt", "updatedAt")
  VALUES (gen_random_uuid()::text, 'Default Organization', true, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
  RETURNING "id" INTO organization_id;

  UPDATE "OrgUnit" SET "organizationId" = organization_id;
  UPDATE "User" SET "organizationId" = organization_id;
END
$backfill$;
