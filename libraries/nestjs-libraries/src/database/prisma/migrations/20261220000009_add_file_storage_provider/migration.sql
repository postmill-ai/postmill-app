-- File-level storage provenance (KAN-1171).
-- A File row now records the StorageProviderConfig that holds its bytes.
-- NULL means the platform base storage. Resolution must prefer this column over
-- the folder ancestry, which can be re-parented or detached from its mount.
--
-- The column and its foreign key are added in one statement with an explicit
-- constraint name: the new column is NULL on every existing row, and inline
-- REFERENCES avoids a separate ADD CONSTRAINT FOREIGN KEY pre-check. Split
-- from the backfill and the index on purpose so the ACCESS EXCLUSIVE lock taken
-- here is not held through either of them.
ALTER TABLE "File"
  ADD COLUMN "storageProviderId" TEXT
  CONSTRAINT "File_storageProviderId_fkey"
  REFERENCES "StorageProviderConfig"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
