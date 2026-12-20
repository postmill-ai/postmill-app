-- Track the digest batch that currently owns a queue row plus whether its
-- email/send event was already accepted. Both columns are nullable so the
-- migration is safe on a live table.
ALTER TABLE "NotificationDigestQueue" ADD COLUMN "deliveryId" TEXT;
ALTER TABLE "NotificationDigestQueue" ADD COLUMN "deliveryEnqueuedAt" TIMESTAMP(3);

CREATE INDEX "NotificationDigestQueue_deliveryId_idx" ON "NotificationDigestQueue"("deliveryId");
