-- DB-1: organizational unit names are unique per parent, ignoring case, ENFORCED BY POSTGRESQL.
--
-- The old unique index ("parentId", "name") did not protect root units (PostgreSQL treats NULL parents as all
-- different) and compared names case-sensitively, while the application compared them case-insensitively. Two
-- partial indexes replace it:
--   "OrgUnit_root_name_ci"     root units:   unique lower(name)                  WHERE parentId IS NULL
--   "OrgUnit_sibling_name_ci"  child units:  unique (parentId, lower(name))      WHERE parentId IS NOT NULL
-- Prisma cannot express partial or expression indexes, so they live only here and are protected by
-- scripts/check-migrations.js (see README, "Migrations").

-- Nothing is renamed or deleted automatically. If the data already breaks the rule, this migration stops here with
-- the names to fix (the whole file runs in one transaction, so nothing has been changed).
DO $check$
DECLARE
  duplicates text;
BEGIN
  SELECT string_agg(format('%L (%s units)', name, n), ', ')
    INTO duplicates
    FROM (SELECT lower("name") AS name, count(*) AS n FROM "OrgUnit" WHERE "parentId" IS NULL GROUP BY 1 HAVING count(*) > 1) d;
  IF duplicates IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot enforce unique names: duplicate ROOT unit names (ignoring case): %. Rename them and run the migration again.', duplicates;
  END IF;

  SELECT string_agg(format('%L under parent %s (%s units)', name, "parentId", n), ', ')
    INTO duplicates
    FROM (SELECT "parentId", lower("name") AS name, count(*) AS n FROM "OrgUnit" WHERE "parentId" IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1) d;
  IF duplicates IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot enforce unique names: duplicate sibling unit names (ignoring case): %. Rename them and run the migration again.', duplicates;
  END IF;
END
$check$;

-- DropIndex
DROP INDEX "OrgUnit_parentId_name_key";

CREATE UNIQUE INDEX "OrgUnit_root_name_ci" ON "OrgUnit" (lower("name")) WHERE "parentId" IS NULL;
CREATE UNIQUE INDEX "OrgUnit_sibling_name_ci" ON "OrgUnit" ("parentId", lower("name")) WHERE "parentId" IS NOT NULL;
