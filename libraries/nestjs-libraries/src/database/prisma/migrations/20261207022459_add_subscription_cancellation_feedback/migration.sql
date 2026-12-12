-- CreateTable
CREATE TABLE "SubscriptionCancellationFeedback" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "plan" "SubscriptionTier" NOT NULL,
    "reason" TEXT NOT NULL,
    "feedback" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriptionCancellationFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SubscriptionCancellationFeedback_organizationId_createdAt_idx" ON "SubscriptionCancellationFeedback"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "SubscriptionCancellationFeedback_userId_idx" ON "SubscriptionCancellationFeedback"("userId");

-- AddForeignKey
ALTER TABLE "SubscriptionCancellationFeedback" ADD CONSTRAINT "SubscriptionCancellationFeedback_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionCancellationFeedback" ADD CONSTRAINT "SubscriptionCancellationFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
