-- AlterTable
ALTER TABLE "AuditLog" ADD COLUMN     "requestId" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "mustChangePassword" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "PasswordResetToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PasswordResetToken_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PasswordResetToken_tokenHash_key" ON "PasswordResetToken"("tokenHash");

-- CreateIndex
CREATE INDEX "PasswordResetToken_userId_idx" ON "PasswordResetToken"("userId");

-- CreateIndex
CREATE INDEX "AuditLog_requestId_idx" ON "AuditLog"("requestId");

-- AddForeignKey
ALTER TABLE "PasswordResetToken" ADD CONSTRAINT "PasswordResetToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- SEC-5: the audit trail is APPEND-ONLY.
--
-- 1. Privileges. The application role (hr_app, when it exists) may read and insert audit rows, never change or
--    remove them. The REVOKE is explicit so that a later "default privileges" setup can never widen it.
-- 2. A trigger refuses UPDATE and DELETE for EVERYBODY, the table owner included. Changing the history then needs a
--    deliberate DROP TRIGGER by a privileged person, which is itself visible in the database logs.
--    (TRUNCATE is not blocked here: it is a maintenance act of the owner, and hr_app has no TRUNCATE right.)
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_app') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON "AuditLog" FROM hr_app;
    GRANT SELECT, INSERT ON "AuditLog" TO hr_app;
    -- reset tokens: created, marked used, and cleaned up by the application
    GRANT SELECT, INSERT, UPDATE, DELETE ON "PasswordResetToken" TO hr_app;
  END IF;
END
$grants$;

CREATE FUNCTION "audit_log_is_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$fn$;

CREATE TRIGGER "AuditLog_append_only"
  BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION "audit_log_is_append_only"();
