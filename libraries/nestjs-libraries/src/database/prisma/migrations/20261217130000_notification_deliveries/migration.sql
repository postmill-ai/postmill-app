-- Stage per-recipient in-app delivery in a separate table. Base replicas only
-- know NotificationRead (where any row means "read") and Notifications, so
-- keeping unread delivery rows out of NotificationRead preserves unread state
-- for old readers while new readers use NotificationDelivery for recipient
-- scoping. Base writers create Notifications with the recipientScoped default
-- false; new writers set it true and create NotificationDelivery rows. Boot
-- reconciliation materializes deliveries for any legacy rows (including ones
-- base writers create during the rolling window).
ALTER TABLE "Notifications" ADD COLUMN "recipientScoped" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "NotificationDelivery" (
    "id" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "readAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "NotificationDelivery_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "NotificationDelivery_notificationId_userId_key" ON "NotificationDelivery"("notificationId", "userId");
CREATE INDEX "NotificationDelivery_userId_readAt_idx" ON "NotificationDelivery"("userId", "readAt");
CREATE INDEX "NotificationDelivery_notificationId_idx" ON "NotificationDelivery"("notificationId");

ALTER TABLE "NotificationDelivery" ADD CONSTRAINT "NotificationDelivery_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "Notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotificationDelivery" ADD CONSTRAINT "NotificationDelivery_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
