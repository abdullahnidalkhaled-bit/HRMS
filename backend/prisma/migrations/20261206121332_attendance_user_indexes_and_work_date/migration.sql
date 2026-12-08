-- CreateIndex
CREATE INDEX "Attendance_userId_checkInAt_idx" ON "Attendance"("userId", "checkInAt" DESC);

-- CreateIndex
CREATE INDEX "Attendance_checkInAt_idx" ON "Attendance"("checkInAt" DESC);

-- CreateIndex
CREATE INDEX "User_createdAt_idx" ON "User"("createdAt" DESC);

-- DB-4: trigram indexes for the user search (GET /api/users?search=...). The search is an ILIKE '%text%' on name and
-- email, which no btree can serve; a GIN index on trigrams can. pg_trgm is a "trusted" extension (PostgreSQL 13+):
-- the database owner may create it. It is installed in the public schema and referenced as public.gin_trgm_ops, so
-- the index definitions do not depend on the search_path of whoever runs the migration. The advisory lock keeps two
-- concurrent migrations (for example parallel test schemas) from racing on CREATE EXTENSION.
SELECT pg_advisory_xact_lock(hashtext('hr_create_extensions'));
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE INDEX "User_name_trgm" ON "User" USING gin ("name" public.gin_trgm_ops);
CREATE INDEX "User_email_trgm" ON "User" USING gin ("email" public.gin_trgm_ops);

-- BIZ-2: the business calendar day of an attendance session.
--
-- "checkInAt" is stored as a UTC timestamp without time zone. The work date is the date in the COMPANY'S time zone
-- (COMPANY_TIMEZONE, an IANA name such as Asia/Riyadh): 22:30 UTC is already the next day in UTC+3. It is a function so
-- that the application, the tests and any report compute it identically; it is STABLE (not IMMUTABLE) because the
-- time-zone database can change. The server's own time zone is never used.
CREATE FUNCTION "hr_work_date"(checked_in timestamp without time zone, tz text) RETURNS date
LANGUAGE sql STABLE PARALLEL SAFE AS $fn$
  SELECT ((checked_in AT TIME ZONE 'UTC') AT TIME ZONE tz)::date
$fn$;
