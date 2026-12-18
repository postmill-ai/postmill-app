-- Stage claimed digest batches outside NotificationDigestQueue. Pre-claim
-- v1.7.0 workers query NotificationDigestQueue by userId/organizationId without
-- looking at the claim columns, so keeping a claimed batch in that table lets
-- an old worker select, send, and delete rows while a HEAD worker owns them.
-- Moving the batch into this additive table makes claimed rows invisible to
-- those workers for the entire claim/retry/cleanup lifecycle.
CREATE TABLE "NotificationDigestDelivery" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "html" TEXT,
    "category" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveryId" TEXT NOT NULL,
    "deliveryEnqueuedAt" TIMESTAMP(3),
    "deliveryClaimToken" TEXT,
    "deliveryLeaseUntil" TIMESTAMP(3),

    CONSTRAINT "NotificationDigestDelivery_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "NotificationDigestDelivery_userId_createdAt_idx" ON "NotificationDigestDelivery"("userId", "createdAt");
CREATE INDEX "NotificationDigestDelivery_organizationId_createdAt_idx" ON "NotificationDigestDelivery"("organizationId", "createdAt");
CREATE INDEX "NotificationDigestDelivery_deliveryId_idx" ON "NotificationDigestDelivery"("deliveryId");

ALTER TABLE "NotificationDigestDelivery" ADD CONSTRAINT "NotificationDigestDelivery_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotificationDigestDelivery" ADD CONSTRAINT "NotificationDigestDelivery_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Move any batches claimed by the previous HEAD release into the staged table
-- so their existing claim/idempotency key survives and old workers cannot see
-- them after this migration.
INSERT INTO "NotificationDigestDelivery" (
    "id",
    "userId",
    "organizationId",
    "title",
    "message",
    "html",
    "category",
    "createdAt",
    "deliveryId",
    "deliveryEnqueuedAt",
    "deliveryClaimToken",
    "deliveryLeaseUntil"
)
SELECT
    "id",
    "userId",
    "organizationId",
    "title",
    "message",
    "html",
    "category",
    "createdAt",
    "deliveryId",
    "deliveryEnqueuedAt",
    "deliveryClaimToken",
    "deliveryLeaseUntil"
FROM "NotificationDigestQueue"
WHERE "deliveryId" IS NOT NULL;

DELETE FROM "NotificationDigestQueue" WHERE "deliveryId" IS NOT NULL;
