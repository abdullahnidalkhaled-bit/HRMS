-- Phase 5, migration 4: an audit row can say from which network address the request came.
--
-- "AuditLog" already says WHO (actorId), WHAT (action, entity, entityId, before, after, reason), WHEN (createdAt) and which request ("requestId", which is also in the
-- application log). This adds WHERE FROM: "ipAddress", the address of the connection the request arrived on, written by the application (src/utils/audit.js) for every audit
-- row that a request causes, and left NULL for what is not caused by a request (the cleanup job, the bootstrap) and for every row written before this migration.
--
-- WHAT IT IS, AND IS NOT. It is the address Express reports for the connection (req.ip). The application is not configured to trust a proxy, so behind a reverse proxy it
-- is the proxy's address until the deployment sets "trust proxy" - the same limit the rate limiters have. It is never read from a header the client can write: a request
-- that sends X-Forwarded-For does not change it (a test proves it). It is stored only when it is a valid IPv4 / IPv6 address (the application checks, and the table CHECK
-- below refuses anything longer than an address can be). An IP address is personal data and this table is append-only: the column cannot be emptied later, which is why it
-- is nullable and why the README documents it.
--
-- NOTHING EXISTING IS TOUCHED: ADD COLUMN fires no row trigger and rewrites no row; the append-only trigger, the privileges (SELECT, INSERT only) and every existing row stay
-- as they are.
--
-- Recovery: ALTER TABLE "AuditLog" DROP COLUMN "ipAddress" (the CHECK goes with it). Forward-only once applied: never edit this file.

ALTER TABLE "AuditLog" ADD COLUMN "ipAddress" TEXT;
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_ipAddress_check" CHECK ("ipAddress" IS NULL OR char_length("ipAddress") BETWEEN 2 AND 45);
