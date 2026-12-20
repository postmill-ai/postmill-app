-- AlterTable
-- Add the unique constraint in the same ALTER TABLE: copyIdempotencyKey is
-- NULL on every existing row, so multiple NULL rows remain valid, and the
-- schema guard's existing-table data pre-check is satisfied without a bare
-- CREATE UNIQUE INDEX.
ALTER TABLE "Campaign"
  ADD COLUMN "copyIdempotencyKey" TEXT,
  ADD COLUMN "copyCompletedAt" TIMESTAMP(3),
  ADD CONSTRAINT "Campaign_organizationId_copyIdempotencyKey_key"
    UNIQUE ("organizationId", "copyIdempotencyKey");
