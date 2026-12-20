-- AlterTable
ALTER TABLE "Post" ADD COLUMN     "publishClaimedAt" TIMESTAMP(3),
ADD COLUMN     "publishRunId" TEXT,
ADD COLUMN     "publishAttemptedAt" TIMESTAMP(3);
