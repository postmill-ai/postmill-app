-- Durable per-charge operator refund cancellation choice. Keyed by provider +
-- charge so the async charge.refunded webhook can honor an explicit opt-out
-- (cancelSubscription=false) and recognize an already-completed HTTP cancel.
CREATE TABLE "PaymentRefundDecision" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "chargeId" TEXT NOT NULL,
    "organizationId" TEXT,
    "cancelSubscription" BOOLEAN NOT NULL,
    "pending" BOOLEAN NOT NULL DEFAULT false,
    "attemptId" TEXT,
    "cancelled" BOOLEAN NOT NULL DEFAULT false,
    "cancellationError" TEXT,
    "subscriptionId" TEXT,
    "providerSubscriptionRef" TEXT,
    "subscriptionIdentifier" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentRefundDecision_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PaymentRefundDecision_provider_chargeId_key" ON "PaymentRefundDecision"("provider", "chargeId");
CREATE INDEX "PaymentRefundDecision_organizationId_idx" ON "PaymentRefundDecision"("organizationId");
