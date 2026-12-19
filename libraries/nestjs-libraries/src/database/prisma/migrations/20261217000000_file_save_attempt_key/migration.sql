-- AlterTable
-- Keep this migration to the column add only. The unique index is built
-- concurrently in 20261219000000_file_save_attempt_key_concurrent_idx so the
-- ACCESS EXCLUSIVE lock taken here is not held through a full-table index build.
ALTER TABLE "File" ADD COLUMN "saveAttemptKey" TEXT;
