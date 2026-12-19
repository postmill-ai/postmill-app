-- KAN-2400: persist a purge claim before removing storage objects so a failed
-- or rolled-back purge cannot leave a restorable row pointing at missing bytes.
ALTER TABLE "File" ADD COLUMN "purgeClaimedAt" TIMESTAMP(3);
