-- Record the identity of the subscription row cancelled at the vendor so a
-- vendor-cancelled deletion claim is not auto-released by that same local row.
-- Additive and nullable: legacy claims without a snapshot stay blocking until
-- the erasure completes or an operator releases them.
ALTER TABLE "OrganizationDeletionIntent"
  ADD COLUMN "canceledSubscriptionId" TEXT,
  ADD COLUMN "canceledSubscriptionProvider" TEXT,
  ADD COLUMN "canceledSubscriptionRef" TEXT,
  ADD COLUMN "canceledSubscriptionIdentifier" TEXT;
