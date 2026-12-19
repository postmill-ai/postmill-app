-- AlterTable
-- Keep this migration to the column add only. The unique index is built
-- concurrently in 20261220000027_file_save_attempt_key_unique_constraint so the
-- ACCESS EXCLUSIVE lock taken here is not held through a full-table index build.
ALTER TABLE "File" ADD COLUMN "saveAttemptKey" TEXT;
