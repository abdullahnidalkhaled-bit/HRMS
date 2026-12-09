-- Phase 1 final correction, migration 12: organizational units are DEACTIVATED, never physically deleted - the names of units are
-- unique among ACTIVE units only, and the application role loses DELETE on "OrgUnit".
--
-- THE RULE (approved architecture): a unit is never deleted; users, attendance and the audit trail keep pointing at it. The existing
-- endpoint DELETE /api/org-units/:id therefore DEACTIVATES the unit ("isActive" = false) and, for every endpoint of the API, a
-- deactivated unit is simply gone (the tree, reads, parents, assignment of users): see the service. That has one consequence in the
-- database. When a unit really disappeared, its name was free again; the two partial unique indexes on the NAMES of units still
-- counted every row, so "delete Sales, create Sales" would have failed with a duplicate that nobody can see. They are replaced by
-- the same indexes restricted to active units:
--
--     OrgUnit_org_root_name_ci   (organizationId, lower(name))  WHERE parentId IS NULL        (roots: unique per Organization)
--     OrgUnit_sibling_name_ci    (parentId, lower(name))        WHERE parentId IS NOT NULL    (siblings: unique per parent)
--   become
--     OrgUnit_org_root_name_active_ci, OrgUnit_sibling_name_active_ci      the same, AND "isActive"
--
-- The new indexes are created BEFORE the old ones are dropped, so there is no unprotected moment, and creating them cannot fail:
-- every set of rows that was unique under the old rule is unique under the narrower one. Nothing in the data is touched. Among ACTIVE
-- units nothing changes: two active siblings still cannot share a name (ignoring case). A later phase that RE-ACTIVATES a unit will
-- be refused (23505) when an active sibling took its name meanwhile: that is the right answer, and it belongs to that phase.
--
-- PRIVILEGES. No legitimate runtime operation deletes an OrgUnit any more (the only caller was the service of the endpoint above, now
-- an UPDATE). Same convention as the earlier migrations: only if the role "hr_app" exists, REVOKE ALL and the exact grant. The
-- complete model for any role is prisma/db-roles.sql: "OrgUnit" SELECT, INSERT, UPDATE. The foreign keys (ON DELETE RESTRICT) stay
-- as the last line of defence for the owner. This migration does not stop the owner, or a superuser, from running DELETE.
--
-- Recovery: CREATE UNIQUE INDEX "OrgUnit_org_root_name_ci" ON "OrgUnit" ("organizationId", lower("name")) WHERE "parentId" IS NULL;
-- CREATE UNIQUE INDEX "OrgUnit_sibling_name_ci" ON "OrgUnit" ("parentId", lower("name")) WHERE "parentId" IS NOT NULL; (they succeed
-- only while no two units share a name, active or not); then DROP the two "_active_ci" indexes; GRANT DELETE ON "OrgUnit" TO hr_app
-- if you ever must (not recommended).

CREATE UNIQUE INDEX "OrgUnit_org_root_name_active_ci"
  ON "OrgUnit" ("organizationId", lower("name")) WHERE "parentId" IS NULL AND "isActive";

CREATE UNIQUE INDEX "OrgUnit_sibling_name_active_ci"
  ON "OrgUnit" ("parentId", lower("name")) WHERE "parentId" IS NOT NULL AND "isActive";

-- migration-safety: allow replaced by the index "OrgUnit_org_root_name_active_ci" created above (a narrower rule: the same names stay unique among active units)
DROP INDEX "OrgUnit_org_root_name_ci";

-- migration-safety: allow replaced by the index "OrgUnit_sibling_name_active_ci" created above (a narrower rule: the same names stay unique among active units)
DROP INDEX "OrgUnit_sibling_name_ci";

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE ALL ON "OrgUnit" FROM hr_app;
    GRANT SELECT, INSERT, UPDATE ON "OrgUnit" TO hr_app;
  END IF;
END
$grants$;
