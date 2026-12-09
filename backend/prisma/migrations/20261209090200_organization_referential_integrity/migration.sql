-- Phase 1, migration 3 of 6: database-level Organization integrity for units and users (TIGHTEN step).
--
-- 1. OrgUnit."organizationId" becomes NOT NULL. Every unit was assigned by the previous migration; if a row without an
--    Organization exists, SET NOT NULL fails and nothing is changed (that is the intended safety net).
-- 2. A unique key on ("id", "organizationId") gives the composite foreign keys below something to point at.
-- 3. Plain foreign keys to Organization, ON DELETE RESTRICT like every relation of this project.
-- 4. COMPOSITE foreign keys, so that PostgreSQL itself (not only the application) guarantees:
--      * a child unit and its parent belong to the SAME Organization;
--      * a user's unit belongs to the SAME Organization as the user.
--    They use the default MATCH SIMPLE: a NULL in either column switches the check off, which is exactly what is wanted for
--    root units ("parentId" NULL), for users without a unit (ADMIN, SUPER_ADMIN, legacy inactive accounts) and for attendance
--    rows without a historical unit. Other migrations make sure NULLs only appear where the model allows them.
--    ON UPDATE RESTRICT: changing the Organization of a unit that is still referenced is refused (the single-column foreign
--    keys of the init migration, which stay in place, cascade key changes; ids never change).
-- 5. Unit names stay unique ignoring case, but ROOT unit names are now unique per Organization instead of globally:
--    the global index "OrgUnit_root_name_ci" is replaced by "OrgUnit_org_root_name_ci". The sibling index
--    ("parentId", lower("name")) stays as it is: a parent already implies the Organization (composite foreign key).
--    Nothing is renamed to resolve a conflict: if the new rule is broken by existing data, the migration stops and says where.
--
-- Prisma cannot describe composite foreign keys that mix a nullable and a required column, nor partial or expression indexes:
-- they exist only in this SQL (see the comments in schema.prisma).
--
-- Recovery: the migration is one transaction. The old global root-name index is dropped LAST, after its replacement exists.

-- AlterTable
ALTER TABLE "OrgUnit" ALTER COLUMN "organizationId" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "OrgUnit_id_organizationId_key" ON "OrgUnit"("id", "organizationId");

-- CreateIndex
CREATE INDEX "OrgUnit_organizationId_idx" ON "OrgUnit"("organizationId");

-- CreateIndex
CREATE INDEX "User_organizationId_idx" ON "User"("organizationId");

-- AddForeignKey
ALTER TABLE "OrgUnit" ADD CONSTRAINT "OrgUnit_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Same-Organization integrity (raw SQL: not expressible in schema.prisma)
ALTER TABLE "OrgUnit"
  ADD CONSTRAINT "OrgUnit_parent_same_organization_fkey"
  FOREIGN KEY ("parentId", "organizationId") REFERENCES "OrgUnit"("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "User"
  ADD CONSTRAINT "User_unit_same_organization_fkey"
  FOREIGN KEY ("orgUnitId", "organizationId") REFERENCES "OrgUnit"("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Root unit names: unique per Organization, ignoring case. Verify first that the data does not already break the new rule.
DO $check$
DECLARE
  duplicates text;
BEGIN
  SELECT string_agg(format('%L in organization %s (%s units)', name, "organizationId", n), ', ')
    INTO duplicates
    FROM (SELECT "organizationId", lower("name") AS name, count(*) AS n
            FROM "OrgUnit" WHERE "parentId" IS NULL GROUP BY 1, 2 HAVING count(*) > 1) d;
  IF duplicates IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot enforce unique root unit names per organization: duplicates (ignoring case): %. Rename them and run the migration again.', duplicates;
  END IF;
END
$check$;

CREATE UNIQUE INDEX "OrgUnit_org_root_name_ci" ON "OrgUnit" ("organizationId", lower("name")) WHERE "parentId" IS NULL;

-- migration-safety: allow replaced by the per-organization index "OrgUnit_org_root_name_ci" created just above (a weaker, scoped rule)
DROP INDEX "OrgUnit_root_name_ci";
