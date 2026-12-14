-- The complete permission model of the APPLICATION database role (least privilege). One statement, safe to run again.
--
-- WHO RUNS WHAT
--   owner role       owns the tables and changes the structure of the database directly, with SQL (MIGRATE_DATABASE_URL; README, "Database"). A
--                    superuser in development. (The Prisma migrations were retired on purpose: nothing here runs `prisma migrate`.)
--   application role connects as DATABASE_URL and runs every request. It owns nothing, cannot create objects, cannot change the
--                    structure and has only the privileges listed below. Default name: hr_app.
--
-- WHEN: after every change to the structure that adds a table or a column the application writes (a new table is invisible to the
-- application role until this has run: that is intentional, nothing depends on default privileges), as the owner role (it needs to be able
-- to GRANT and to ALTER ROLE):
--
--   npx prisma db execute --schema prisma/schema.prisma --file prisma/db-roles.sql   # role hr_app, in the database of MIGRATE_DATABASE_URL
--   PGOPTIONS="-c hr.app_role=my_role" psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/db-roles.sql    # another name
--
-- The role itself is created ONCE by an administrator, with a password that is never written in a file (README, "Database roles"):
--   CREATE ROLE hr_app LOGIN PASSWORD '...' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
--
-- WHAT IT DOES, in this order, and stops with a clear error (changing nothing: it is one transaction) when a check fails:
--   1. the role exists, is not a superuser, cannot create databases or roles, cannot bypass row security, is not the role that runs
--      this script, and owns nothing in this schema;
--   2. it takes away EVERY privilege the role has on the tables and sequences of the schema, and every default privilege that
--      would hand it future tables, then grants exactly the model below: connect to this database, use (never create in) the schema;
--   3. it sets the timeouts of the role for THIS database only (justification below);
--   4. it checks the result: the privileges the role really has on every table (including those it would inherit from another
--      role, or through column privileges) must be exactly the model. A table that is not in the model must have none.
--
-- THE MODEL (what the code really does; see src/modules and prisma/seed.js)
--   "User"                SELECT, INSERT, UPDATE           users are deactivated, never deleted
--   "OrgUnit"             SELECT, INSERT, UPDATE (columns)  units are DEACTIVATED, never deleted: DELETE /api/org-units/:id sets
--                                                          "isActive" = false (an UPDATE). No runtime operation deletes a unit. UPDATE is COLUMN-level
--                                                          (Phase 4): "name", "parentId", "isActive" and "updatedAt" - rename, move, deactivate. The
--                                                          application role can never change the "organizationId" of a unit (a unit never changes
--                                                          Organization; migration orgunit_organization_immutable), nor its id.
--   "Organization"        SELECT, INSERT, UPDATE           INSERT: the first-run seed and POST /api/organizations. UPDATE (Phase 2,
--                                                          migration organization_management_privilege): a SUPER_ADMIN renames,
--                                                          deactivates and re-activates Organizations. The "at least one (active)
--                                                          unit" and "at least one active ADMIN" triggers need none of it: they take
--                                                          one advisory lock (migration organization_check_gate), run as the invoker
--                                                          and only READ. Never DELETE: Organizations are deactivated.
--   "SystemConfiguration" SELECT                           the business time zone, which the attendance service READS and which the
--                                                          trigger of "Attendance" compares every new session with. Only the
--                                                          migration role changes it: the application role can NEVER change it.
--   "Attendance"          SELECT, INSERT, UPDATE (columns)  attendance history is never deleted. UPDATE is COLUMN-level (Phase 5): "checkOutAt", "autoClosed" and "correctedAt" - the end
--                                                          of a session - and (accidental check-out) "voidedAt" and "voidReason", written by the check-out that voids the session (the
--                                                          trigger "Attendance_void_guard" refuses anything that is not that, and every change to a voided session). The application
--                                                          role can never change whose session it is, when it started, its day, its zone or its snapshot.
--   "Module"              SELECT, UPDATE (columns)         the catalog of OPTIONAL modules (today ATTENDANCE): a release adds a row, the application never does. A SUPER_ADMIN changes
--                                                          "name", "description" and "isActive"; the code never changes (trigger) and nothing is deleted.
--   "SubscriptionPlan"    SELECT, INSERT, UPDATE (columns)  a SUPER_ADMIN creates plans and changes "name", "description" and "isActive"; the code never changes; nothing is deleted.
--   "PlanModule"          SELECT, INSERT, UPDATE (columns)  the modules a plan includes: an entitlement is switched on and off ("isActive"), never deleted.
--   "OrganizationSubscription" SELECT, INSERT, UPDATE (columns)  the plan and the state of an Organization's subscription ("planId", "status" and the columns that say when and by whom); never deleted.
--   "OrganizationModule"  SELECT, INSERT, UPDATE (columns)  whether a SUPER_ADMIN activated a module for an Organization ("isEnabled", "activatedAt", "changedById"); never deleted.
--   "OrganizationModuleException" SELECT, INSERT, UPDATE (columns)  a grant is a row that is never deleted; "revokedAt", "revokedById" and "revokeReason" are set once (a trigger
--                                                          refuses every other change).
--   "ManagerAssignmentHistory" SELECT, INSERT              APPEND-ONLY (Phase 3): the timeline of each manager's unit. PostgreSQL writes the rows (trigger
--                                                          "User_record_manager_assignment", as the invoker, so INSERT is needed) and a guard refuses any
--                                                          row that is not exactly that; no UPDATE, no DELETE, no TRUNCATE (a trigger refuses the first two
--                                                          for everybody, the privilege all three for this role).
--   "EmployeeUnitHistory" SELECT, INSERT                   APPEND-ONLY (Phase 4): the timeline of each employee's unit, written by the trigger
--                                                          "User_record_employee_unit" (as the invoker, so INSERT is needed) and guarded exactly like the
--                                                          manager history; no UPDATE, no DELETE, no TRUNCATE.
--   "AuditLog"            SELECT, INSERT                   APPEND-ONLY: no UPDATE, no DELETE, no TRUNCATE. Two triggers (ENABLE ALWAYS) refuse them for
--                                                          everybody as well, the owner included: "AuditLog_append_only" (row-level: UPDATE, DELETE) and
--                                                          "AuditLog_no_truncate" (statement-level: TRUNCATE, also by cascade); privilege and triggers
--                                                          are independent layers and all stay. Only the table's OWNER can switch a trigger off.
--   "PasswordResetToken"  SELECT, INSERT, UPDATE, DELETE   created, marked used, cleaned up
--   "_prisma_migrations"  nothing                          the application never reads or writes the migration history
--   everything else       nothing                          including TRUNCATE, REFERENCES and TRIGGER on every table
--
-- TIMEOUTS (set for the role in this database only; the migration role is not limited)
--   statement_timeout                    5 s   no request statement runs longer: the slowest are the user search (trigram index)
--                                              and the cleanup job, which works in batches of 500 for exactly this reason. It is also
--                                              the default timeout of a Prisma interactive transaction.
--   lock_timeout                         3 s   waiting for a lock (the hierarchy and administrator locks, the unit-check gate)
--                                              normally takes milliseconds; a longer wait means a stuck holder, and failing fast
--                                              is better than piling up requests.
--   idle_in_transaction_session_timeout  10 s  a transaction left open by a crashed or stuck client would hold locks; Prisma's own
--                                              limit is 5 s, so this only catches what that missed.
-- These were the values of the earlier role script (removed in cleanup 7/8); they were re-assessed against the current code and kept.
--
-- Nothing is granted to PUBLIC or to any other role, and no other role is changed.
DO $roles$
DECLARE
  app_role   text := coalesce(nullif(current_setting('hr.app_role', true), ''), 'hr_app');
  db         text := current_database();
  target     text := current_schema();
  model      jsonb := '{
    "User":               "SELECT, INSERT, UPDATE",
    "OrgUnit":            "SELECT, INSERT, UPDATE",
    "Organization":       "SELECT, INSERT, UPDATE",
    "SystemConfiguration": "SELECT",
    "Attendance":         "SELECT, INSERT, UPDATE",
    "AuditLog":           "SELECT, INSERT",
    "ManagerAssignmentHistory": "SELECT, INSERT",
    "EmployeeUnitHistory": "SELECT, INSERT",
    "PasswordResetToken": "SELECT, INSERT, UPDATE, DELETE",
    "Module":             "SELECT, UPDATE",
    "SubscriptionPlan":   "SELECT, INSERT, UPDATE",
    "PlanModule":         "SELECT, INSERT, UPDATE",
    "OrganizationSubscription": "SELECT, INSERT, UPDATE",
    "OrganizationModule": "SELECT, INSERT, UPDATE",
    "OrganizationModuleException": "SELECT, INSERT, UPDATE"
  }';
  -- Tables whose UPDATE is granted on COLUMNS only (the model above still says UPDATE: "on some column"). Everything else about them is the model's.
  column_updates jsonb := '{
    "OrgUnit": ["name", "parentId", "isActive", "updatedAt"],
    "Attendance": ["checkOutAt", "autoClosed", "correctedAt", "voidedAt", "voidReason"],
    "Module": ["name", "description", "isActive", "updatedAt"],
    "SubscriptionPlan": ["name", "description", "isActive", "updatedAt"],
    "PlanModule": ["isActive", "updatedAt"],
    "OrganizationSubscription": ["planId", "status", "assignedAt", "assignedById", "statusChangedAt", "statusChangedById", "updatedAt"],
    "OrganizationModule": ["isEnabled", "activatedAt", "changedById", "updatedAt"],
    "OrganizationModuleException": ["revokedAt", "revokedById", "revokeReason"]
  }';
  app_oid    oid;
  model_row  record;
  col        record;
  rel        record;
  allowed    text[];
  privilege  text;
  actual     boolean;
BEGIN
  IF target IS NULL THEN
    RAISE EXCEPTION 'No schema to grant on: the search_path of this connection is empty';
  END IF;

  -- 1. the role
  SELECT oid INTO app_oid FROM pg_roles WHERE rolname = app_role;
  IF app_oid IS NULL THEN
    RAISE EXCEPTION 'Role "%" does not exist. Create it first (README, "Database roles"); this script never creates a role or a password.', app_role;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid = app_oid AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Role "%" is not restricted (superuser, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS). The application must not use such a role.', app_role;
  END IF;
  IF app_role = current_user THEN
    RAISE EXCEPTION 'Role "%" is the role running this script. The application role and the migration role must be different roles.', app_role;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = to_regnamespace(quote_ident(target)) AND c.relowner = app_oid) THEN
    RAISE EXCEPTION 'Role "%" owns objects in schema "%". The application role must own nothing: the migration role owns the tables.', app_role, target;
  END IF;

  -- 2. take everything away, then grant exactly the model
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', target, app_role);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', target, app_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', target, app_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', target, app_role);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', db, app_role);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', target, app_role);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM %I', target, app_role);

  FOR model_row IN SELECT key AS table_name, value #>> '{}' AS privileges FROM jsonb_each(model) LOOP
    IF to_regclass(format('%I.%I', target, model_row.table_name)) IS NULL THEN
      RAISE EXCEPTION 'Table "%" does not exist in schema "%": apply the structure of the database first.', model_row.table_name, target;
    END IF;
    IF column_updates -> model_row.table_name IS NOT NULL THEN
      -- the table-level privileges of the model WITHOUT UPDATE, then UPDATE on the listed columns only
      EXECUTE format(
        'GRANT %s ON %I.%I TO %I',
        (SELECT string_agg(p, ', ') FROM unnest(string_to_array(replace(model_row.privileges, ' ', ''), ',')) AS p WHERE p <> 'UPDATE'),
        target, model_row.table_name, app_role);
      EXECUTE format(
        'GRANT UPDATE (%s) ON %I.%I TO %I',
        (SELECT string_agg(quote_ident(c), ', ') FROM jsonb_array_elements_text(column_updates -> model_row.table_name) AS c),
        target, model_row.table_name, app_role);
    ELSE
      EXECUTE format('GRANT %s ON %I.%I TO %I', model_row.privileges, target, model_row.table_name, app_role);
    END IF;
  END LOOP;

  -- 3. timeouts, for this database only (a role setting without IN DATABASE would follow the role into every database)
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET statement_timeout = %L', app_role, db, '5s');
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET lock_timeout = %L', app_role, db, '3s');
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET idle_in_transaction_session_timeout = %L', app_role, db, '10s');

  -- 4. verify what the role REALLY has (grants through PUBLIC, other roles and columns included)
  FOR rel IN
    SELECT c.oid, c.relname FROM pg_class c
     WHERE c.relnamespace = to_regnamespace(quote_ident(target)) AND c.relkind IN ('r', 'p')
  LOOP
    allowed := string_to_array(replace(coalesce(model ->> rel.relname, ''), ' ', ''), ',');
    FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES', 'DELETE', 'TRUNCATE', 'TRIGGER'] LOOP
      IF privilege IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') THEN
        actual := has_any_column_privilege(app_oid, rel.oid, privilege);  -- table or any column
      ELSE
        actual := has_table_privilege(app_oid, rel.oid, privilege);
      END IF;
      IF actual <> (privilege = ANY (allowed)) THEN
        RAISE EXCEPTION 'Privilege check failed: role "%" % % on table "%" (the model says %)',
          app_role, CASE WHEN actual THEN 'has' ELSE 'lacks' END, privilege, rel.relname,
          CASE WHEN privilege = ANY (allowed) THEN 'it must have it' ELSE 'it must not have it' END;
      END IF;
    END LOOP;

    -- a table whose UPDATE is column-level: no table-level UPDATE, and UPDATE on exactly the listed columns
    IF column_updates -> rel.relname IS NOT NULL THEN
      IF has_table_privilege(app_oid, rel.oid, 'UPDATE') THEN
        RAISE EXCEPTION 'Privilege check failed: role "%" has UPDATE on the whole table "%" (the model says: only on columns %)', app_role, rel.relname, column_updates -> rel.relname;
      END IF;
      FOR col IN SELECT a.attname FROM pg_attribute a WHERE a.attrelid = rel.oid AND a.attnum > 0 AND NOT a.attisdropped LOOP
        actual := has_column_privilege(app_oid, rel.oid, col.attname, 'UPDATE');
        IF actual <> EXISTS (SELECT 1 FROM jsonb_array_elements_text(column_updates -> rel.relname) AS listed WHERE listed = col.attname::text) THEN
          RAISE EXCEPTION 'Privilege check failed: role "%" % UPDATE on column "%"."%" (the model says %)',
            app_role, CASE WHEN actual THEN 'has' ELSE 'lacks' END, rel.relname, col.attname,
            CASE WHEN actual THEN 'it must not have it' ELSE 'it must have it' END;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END
$roles$;
