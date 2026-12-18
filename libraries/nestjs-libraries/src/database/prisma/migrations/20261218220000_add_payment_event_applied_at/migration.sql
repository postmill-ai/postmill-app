-- AlterTable
-- Additive and nullable: records that a webhook event's side effects have
-- committed. A completion failure or redelivery after this marker is set only
-- finalizes the ledger row instead of replaying the apply.
ALTER TABLE "StripeEvent" ADD COLUMN "appliedAt" TIMESTAMP(3);
