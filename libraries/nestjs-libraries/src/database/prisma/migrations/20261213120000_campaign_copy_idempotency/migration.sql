-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "copyIdempotencyKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Campaign_organizationId_copyIdempotencyKey_key" ON "Campaign"("organizationId", "copyIdempotencyKey");
