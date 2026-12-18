-- PayPal approval-gated revisions need a pending period alongside the pending
-- tier, and a separate pre-approval target so an abandoned approval is not
-- applied at renewal. All columns are nullable and additive.
ALTER TABLE "Subscription" ADD COLUMN "pendingPeriod" TEXT;
ALTER TABLE "Subscription" ADD COLUMN "pendingApprovalTier" "SubscriptionTier";
ALTER TABLE "Subscription" ADD COLUMN "pendingApprovalPeriod" TEXT;
