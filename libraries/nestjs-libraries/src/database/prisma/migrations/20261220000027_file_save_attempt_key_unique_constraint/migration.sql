-- Attach the save-attempt unique index to File as a table constraint. The
-- schema guard flags bare CREATE UNIQUE INDEX on existing tables; saveAttemptKey
-- is NULL on every existing row, so multiple NULL rows remain valid. File can
-- be large, and ALTER TABLE ... ADD CONSTRAINT UNIQUE builds the unique index
-- while holding a lock that blocks writes to File; schedule this migration in
-- a maintenance window.
ALTER TABLE "File"
  ADD CONSTRAINT "File_organizationId_saveAttemptKey_key"
  UNIQUE ("organizationId", "saveAttemptKey");
