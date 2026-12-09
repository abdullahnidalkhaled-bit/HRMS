-- Phase 3, migration 3: the unit hierarchy can never contain a cycle - enforced by PostgreSQL, whoever moves a unit.
--
-- Until now "a unit cannot be its own parent or move under one of its descendants" was checked by the application, under the hierarchy lock
-- (src/modules/org-units/org-units.service.js). That holds for the API, and for nobody else. The parent of a unit and the unit are already in
-- the same Organization (composite foreign key "OrgUnit_parent_same_organization_fkey", Phase 1); this adds the other half of "the hierarchy is a
-- forest": a trigger that refuses, for every writer, a change of "parentId" that would close a loop - a unit under itself, under its child,
-- under any descendant.
--
-- HOW. Before a row's "parentId" changes to a non-NULL value, the trigger walks UP from the new parent through the committed state and the
-- changes of this transaction; if it meets the unit being moved, the change is a cycle: SQLSTATE 23514, constraint "OrgUnit_parent_is_acyclic".
-- The walk uses UNION, so it also terminates on a cycle that somehow exists already. Creating a unit never needs the check (a new unit has no
-- descendants yet). Moving a unit to the top (parentId NULL) or renaming it takes no lock and no walk.
--
-- CONCURRENCY. "A under B" and "B under A" at the same moment each see a tree without a cycle. So the trigger first takes THE hierarchy lock of the
-- service - the same advisory transaction lock, key 71540210 - and only then walks: the second transaction waits for the first one to finish
-- and then walks the first one's result (READ COMMITTED). The service holds that lock already when it moves a unit, so for the API this adds
-- nothing; for any other writer it is what serializes them. It is released at commit or rollback. A transaction that holds a row lock and then
-- asks for this lock can be a party to a deadlock that PostgreSQL detects (SQLSTATE 40P01): the invariant is never broken.
--
-- DATA CHECK. The migration stops, with a count only, if a cycle exists already: it would make every later walk meaningless, and no
-- migration should decide silently what to do with it.
--
-- Recovery: DROP TRIGGER "OrgUnit_parent_is_acyclic" ON "OrgUnit"; DROP FUNCTION "orgunit_parent_is_acyclic"(). Forward-only otherwise: never edit
-- this file once applied.

DO $check$
DECLARE
  cyclic integer;
BEGIN
  WITH RECURSIVE walk AS (
    SELECT "id" AS origin, "parentId" AS current, 1 AS depth FROM "OrgUnit" WHERE "parentId" IS NOT NULL
    UNION ALL
    SELECT w.origin, o."parentId", w.depth + 1
      FROM walk w JOIN "OrgUnit" o ON o."id" = w.current
     WHERE o."parentId" IS NOT NULL AND w.depth < 10000
  )
  SELECT count(DISTINCT origin) INTO cyclic FROM walk WHERE current = origin;
  IF cyclic > 0 THEN
    RAISE EXCEPTION 'Cannot enforce an acyclic unit hierarchy: % unit(s) are their own ancestor. Fix those units and run the migration again.', cyclic;
  END IF;
END
$check$;

CREATE FUNCTION "orgunit_parent_is_acyclic"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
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
$fn$;

CREATE TRIGGER "OrgUnit_parent_is_acyclic"
  BEFORE UPDATE OF "parentId" ON "OrgUnit"
  FOR EACH ROW EXECUTE FUNCTION "orgunit_parent_is_acyclic"();
