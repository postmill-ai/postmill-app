-- AlterTable
-- Additive and nullable: null marks a recorded effect intent whose side effect
-- may have committed; non-null marks a completed effect marker with its result.
ALTER TABLE "PaymentEventEffect" ADD COLUMN "completedAt" TIMESTAMP(3);
