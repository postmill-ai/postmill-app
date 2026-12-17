-- Base replicas still read NotificationRead as a simple read-marker table
-- (readAt is NOT NULL with a DEFAULT), and they treat any row in it as "read".
-- During the staged rollout the migration therefore only adds an additive
-- deletedAt column (kept for legacy/imported tombstones); per-recipient
-- delivery is staged in NotificationDelivery by
-- 20261217000000_notification_deliveries and legacy rows are materialized by
-- BackfillService on boot.
ALTER TABLE "NotificationRead" ADD COLUMN "deletedAt" TIMESTAMP(3);
