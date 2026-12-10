-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "expiryCheckedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Subscription_expiryCheckedAt_idx" ON "Subscription"("expiryCheckedAt");
