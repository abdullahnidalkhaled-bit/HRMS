-- Phase 1, migration 5 of 6: "every Organization contains at least one organizational unit", enforced by PostgreSQL.
--
-- A CHECK constraint cannot require that a row exists in ANOTHER table, so this uses DEFERRED CONSTRAINT TRIGGERS: they run at
-- COMMIT, not at the statement, which lets the normal flow (to be implemented in Phase 2) create the Organization and its first
-- unit in ONE transaction, in either order.
--
--   Organization_requires_unit      AFTER INSERT on "Organization": at commit the new Organization must have a unit.
--   OrgUnit_organization_keeps_unit AFTER DELETE, or UPDATE of "organizationId", on "OrgUnit": at commit the Organization the
--                                   unit belonged to must still have a unit (unless the Organization itself was deleted in
--                                   the same transaction).
--
-- CONCURRENCY. Two transactions that each remove a DIFFERENT unit of a two-unit Organization both see "one unit left" in their
-- own snapshot. To prevent both from committing, the second trigger first locks the Organization row (FOR NO KEY UPDATE) and
-- only then counts. The second transaction waits for the first one to finish, re-reads, finds no unit and fails. That lock mode
-- does not conflict with the KEY SHARE locks that ordinary inserts take through foreign keys, so it cannot deadlock with them.
--
-- COMPATIBILITY. Phase 3 replaces physical unit deletion by deactivation (an UPDATE of "isActive", which these triggers do not
-- look at, and which keeps the row). Creating or renaming units is never affected. Moving a unit between Organizations is
-- already blocked by the composite foreign keys while it has children or users.
--
-- The Organization table is empty or already has units when this migration runs (the backfill guarantees it), and the migration
-- verifies that before creating the triggers.
--
-- Recovery: DROP TRIGGER "Organization_requires_unit" ON "Organization"; DROP TRIGGER "OrgUnit_organization_keeps_unit" ON "OrgUnit";
-- (then the two functions). Nothing in the data is changed by this migration.

DO $check$
DECLARE
  empty_organizations integer;
BEGIN
  SELECT count(*) INTO empty_organizations
    FROM "Organization" o WHERE NOT EXISTS (SELECT 1 FROM "OrgUnit" u WHERE u."organizationId" = o."id");
  IF empty_organizations > 0 THEN
    RAISE EXCEPTION 'Cannot enforce "an organization has at least one unit": % organization(s) have no unit. Create their first unit and run the migration again.', empty_organizations;
  END IF;
END
$check$;

CREATE FUNCTION "organization_requires_unit"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = NEW."id") THEN
    RAISE EXCEPTION 'Organization % must contain at least one organizational unit', NEW."id"
      USING ERRCODE = '23514', CONSTRAINT = 'Organization_requires_unit';
  END IF;
  RETURN NULL;
END
$fn$;

CREATE CONSTRAINT TRIGGER "Organization_requires_unit"
  AFTER INSERT ON "Organization"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "organization_requires_unit"();

CREATE FUNCTION "organization_keeps_unit"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  -- Serialize with every other transaction that removes a unit of the same Organization (see the header). If the
  -- Organization row is gone (deleted in this transaction) there is nothing to protect.
  PERFORM 1 FROM "Organization" WHERE "id" = OLD."organizationId" FOR NO KEY UPDATE;
  IF FOUND AND NOT EXISTS (SELECT 1 FROM "OrgUnit" WHERE "organizationId" = OLD."organizationId") THEN
    RAISE EXCEPTION 'Organization % must keep at least one organizational unit', OLD."organizationId"
      USING ERRCODE = '23514', CONSTRAINT = 'OrgUnit_organization_keeps_unit';
  END IF;
  RETURN NULL;
END
$fn$;

CREATE CONSTRAINT TRIGGER "OrgUnit_organization_keeps_unit"
  AFTER DELETE OR UPDATE OF "organizationId" ON "OrgUnit"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "organization_keeps_unit"();
