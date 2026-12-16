-- File-level storage provenance (KAN-1171).
-- A File row now records the StorageProviderConfig that holds its bytes.
-- NULL means the platform base storage. Resolution must prefer this column over
-- the folder ancestry, which can be re-parented or detached from its mount.
--
-- Split from the backfill and the index on purpose: Prisma wraps a multi-statement
-- migration in one transaction, so combining them would hold the ACCESS EXCLUSIVE
-- lock taken here through the whole backfill and index build.
ALTER TABLE "File" ADD COLUMN "storageProviderId" TEXT;

ALTER TABLE "File" ADD CONSTRAINT "File_storageProviderId_fkey"
  FOREIGN KEY ("storageProviderId") REFERENCES "StorageProviderConfig"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
