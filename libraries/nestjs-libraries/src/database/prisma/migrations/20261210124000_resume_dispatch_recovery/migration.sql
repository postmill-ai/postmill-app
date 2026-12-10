ALTER TABLE "Organization"
ADD COLUMN "resumeDispatchPausedAt" TIMESTAMP(3),
ADD COLUMN "resumeDispatchPendingAt" TIMESTAMP(3),
ADD COLUMN "resumeDispatchClaimedAt" TIMESTAMP(3);
