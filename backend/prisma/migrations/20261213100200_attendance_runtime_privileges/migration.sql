-- Phase 5, migration 3: the application role may change THREE columns of an attendance session, and no other.
--
-- Until now the application role had UPDATE on the whole "Attendance" table. What the application really updates is the end of a session: "checkOutAt" (a check-out, an
-- automatic closure, a correction), "autoClosed" (the closure was the system's) and "correctedAt" (an administrator corrected it). It never changes WHOSE session it is, when it
-- started, the day it belongs to, the zone that day was computed in, or the snapshot of the employee's Organization and unit. This migration says so in the privileges, the layer
-- that no bug of the application can get around (SQLSTATE 42501): the triggers of the previous migration and of Phase 1 stay as the second layer, for every other role.
--
-- Like every privilege statement of this project it is conditional on the role "hr_app" existing, and prisma/db-roles.sql (which takes the name of the role from the
-- environment) says the same for installations that call it something else. Nothing about a row changes.
--
-- Recovery: GRANT UPDATE ON "Attendance" TO hr_app. Forward-only once applied: never edit this file.

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE UPDATE ON "Attendance" FROM hr_app; -- also takes away any column-level UPDATE it had
    GRANT UPDATE ("checkOutAt", "autoClosed", "correctedAt") ON "Attendance" TO hr_app;
  END IF;
END
$grants$;
