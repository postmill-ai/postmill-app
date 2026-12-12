-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "staleStripeCheckedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Subscription_staleStripeCheckedAt_idx" ON "Subscription"("staleStripeCheckedAt");
