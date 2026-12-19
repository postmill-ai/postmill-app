-- AlterTable
-- Keep this migration to the column add only so the ACCESS EXCLUSIVE lock
-- taken here is not held through the unique-index build. The schema guard
-- requires the unique constraint to be attached as a table constraint, so
-- 20261220000027_file_save_attempt_key_unique_constraint builds the index
-- under a blocking table lock (maintenance window).
ALTER TABLE "File" ADD COLUMN "saveAttemptKey" TEXT;
