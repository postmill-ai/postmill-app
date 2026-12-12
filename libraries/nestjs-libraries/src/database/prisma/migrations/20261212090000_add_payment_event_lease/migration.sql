-- AlterTable
-- Additive and nullable: existing ledger rows (and reminder/expiry rows) read as
-- done because a null lease marks a completed/terminal event.
ALTER TABLE "StripeEvent" ADD COLUMN "leaseUntil" TIMESTAMP(3);
