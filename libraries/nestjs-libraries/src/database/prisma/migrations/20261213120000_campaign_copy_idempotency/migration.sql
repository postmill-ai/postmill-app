-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "copyIdempotencyKey" TEXT,
ADD COLUMN     "copyCompletedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "Campaign_organizationId_copyIdempotencyKey_key" ON "Campaign"("organizationId", "copyIdempotencyKey");
