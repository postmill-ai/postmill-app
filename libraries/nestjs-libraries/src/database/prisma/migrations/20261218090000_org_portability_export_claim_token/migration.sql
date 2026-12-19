-- KAN-2490: fence organization export claims with a unique owner token so a stale
-- recovery can never complete, fail, or share temporary files with a live worker.
-- Nullable so in-flight rows from older replicas remain claimable by recovery.
ALTER TABLE "OrgPortabilityJob" ADD COLUMN "claimToken" TEXT;
