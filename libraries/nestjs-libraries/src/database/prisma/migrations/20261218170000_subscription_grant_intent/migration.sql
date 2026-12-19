-- Durable recovery intent for operator plan grants. Additive nullable columns
-- plus an org-scoped row that is created before vendor cancellation and removed
-- once the manual subscription write succeeds.
CREATE TABLE "SubscriptionGrantIntent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tier" "SubscriptionTier" NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "previousPaymentId" TEXT,
    "previousPaymentProvider" TEXT,
    "previousTier" TEXT,
    "previousProvider" TEXT,
    "vendorProvider" TEXT,
    "vendorCustomerRef" TEXT,
    "vendorCanceledAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubscriptionGrantIntent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SubscriptionGrantIntent_organizationId_key" ON "SubscriptionGrantIntent"("organizationId");
CREATE INDEX "SubscriptionGrantIntent_status_idx" ON "SubscriptionGrantIntent"("status");

ALTER TABLE "SubscriptionGrantIntent" ADD CONSTRAINT "SubscriptionGrantIntent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
