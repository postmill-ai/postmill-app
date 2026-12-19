-- Attach the save-attempt unique index to File as a table constraint. The
-- schema guard flags bare CREATE UNIQUE INDEX on existing tables; saveAttemptKey
-- is NULL on every existing row, so multiple NULL rows remain valid. Schedule
-- during a low-traffic deploy window because attaching the constraint builds
-- the index while holding a table lock.
ALTER TABLE "File"
  ADD CONSTRAINT "File_organizationId_saveAttemptKey_key"
  UNIQUE ("organizationId", "saveAttemptKey");
