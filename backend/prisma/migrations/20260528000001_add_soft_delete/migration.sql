-- Add soft delete support for User and Transaction models

-- Add deletedAt column to User table
ALTER TABLE "User" ADD COLUMN "deletedAt" TIMESTAMP(3);

-- Add deletedAt column to Transaction table
ALTER TABLE "Transaction" ADD COLUMN "deletedAt" TIMESTAMP(3);

-- Add indexes for soft delete filtering
CREATE INDEX "User_deletedAt_idx" ON "User"("deletedAt");
CREATE INDEX "Transaction_deletedAt_idx" ON "Transaction"("deletedAt");

-- Replace full unique constraints with partial unique indexes that ignore
-- soft-deleted rows, so a soft-deleted natural key can be re-created while
-- live duplicates still fail.

-- User: drop existing unique constraint on email (if present) and recreate as partial
ALTER TABLE "User" DROP CONSTRAINT IF EXISTS "User_email_key";
CREATE UNIQUE INDEX "User_email_active_key" ON "User"("email") WHERE "deletedAt" IS NULL;

-- Transaction: drop existing unique constraint on natural key (if present) and recreate as partial
ALTER TABLE "Transaction" DROP CONSTRAINT IF EXISTS "Transaction_naturalKey_key";
CREATE UNIQUE INDEX "Transaction_naturalKey_active_key" ON "Transaction"("naturalKey") WHERE "deletedAt" IS NULL;

-- Down migration (reversible): restore original full unique constraints and drop partial indexes
-- DROP INDEX IF EXISTS "User_email_active_key";
-- ALTER TABLE "User" ADD CONSTRAINT "User_email_key" UNIQUE ("email");
-- DROP INDEX IF EXISTS "Transaction_naturalKey_active_key";
-- ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_naturalKey_key" UNIQUE ("naturalKey");