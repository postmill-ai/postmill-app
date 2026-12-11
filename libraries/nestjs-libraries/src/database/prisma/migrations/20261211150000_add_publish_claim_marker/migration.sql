-- AlterTable
ALTER TABLE "Post" ADD COLUMN     "publishClaimedAt" TIMESTAMP(3),
ADD COLUMN     "publishRunId" TEXT;

-- KAN-948: rows already in flight when this ships were claimed without a marker.
-- Treat them as potentially published so the next recovery sweep reviews them
-- instead of putting them back on the automatic publish path.
UPDATE "Post"
SET "publishClaimedAt" = "updatedAt"
WHERE "state" = 'PUBLISHING' AND "publishClaimedAt" IS NULL;
