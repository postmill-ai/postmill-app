-- Single-owner lease for in-progress digest deliveries. Both columns are
-- nullable so the migration is safe on a live table; in-flight claims from
-- older replicas have no lease and are treated as abandonable on takeover.
ALTER TABLE "NotificationDigestQueue" ADD COLUMN "deliveryClaimToken" TEXT;
ALTER TABLE "NotificationDigestQueue" ADD COLUMN "deliveryLeaseUntil" TIMESTAMP(3);
