-- A notification row is organization-wide unless targetUserId is set, in which
-- case only that member sees it in the list and unread count. Nullable keeps
-- every existing row and sender backward compatible.
ALTER TABLE "Notifications" ADD COLUMN "targetUserId" TEXT;

CREATE INDEX "Notifications_organizationId_targetUserId_createdAt_idx"
  ON "Notifications"("organizationId", "targetUserId", "createdAt");
