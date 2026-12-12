-- NotificationRead now records per-recipient delivery (not just read state):
--   readAt = NULL while unread, deletedAt = that recipient's own soft delete.
ALTER TABLE "NotificationRead" ALTER COLUMN "readAt" DROP NOT NULL;
ALTER TABLE "NotificationRead" ALTER COLUMN "readAt" DROP DEFAULT;
ALTER TABLE "NotificationRead" ADD COLUMN "deletedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "NotificationRead_userId_deletedAt_idx" ON "NotificationRead"("userId", "deletedAt");

-- Backfill delivery rows for existing notifications. Before this migration a
-- Notification row was visible to every member of its organization and only
-- readers had a NotificationRead row, so materialize a row for each current
-- organization member to preserve the pre-fix visibility. Existing read state
-- is kept as-is. New notifications only create rows for their actual recipients.
INSERT INTO "NotificationRead" ("id", "notificationId", "userId", "readAt")
SELECT gen_random_uuid()::text, n."id", uo."userId", nr."readAt"
FROM "Notifications" n
JOIN "UserOrganization" uo ON uo."organizationId" = n."organizationId"
LEFT JOIN "NotificationRead" nr
  ON nr."notificationId" = n."id" AND nr."userId" = uo."userId"
WHERE n."deletedAt" IS NULL
ON CONFLICT ("notificationId", "userId") DO NOTHING;
