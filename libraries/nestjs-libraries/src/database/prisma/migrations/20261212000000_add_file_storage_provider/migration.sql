-- File-level storage provenance (KAN-1171).
-- A File row now records the StorageProviderConfig that holds its bytes.
-- NULL means the platform base storage. Resolution must prefer this column over
-- the folder ancestry, which can be re-parented or detached from its mount.

ALTER TABLE "File" ADD COLUMN "storageProviderId" TEXT;

CREATE INDEX "File_storageProviderId_idx" ON "File"("storageProviderId");

ALTER TABLE "File" ADD CONSTRAINT "File_storageProviderId_fkey"
  FOREIGN KEY ("storageProviderId") REFERENCES "StorageProviderConfig"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill legacy rows from their folder's mount-root provider. Upload/import
-- paths have always resolved their write adapter from the folder, so the
-- closest ancestor with a storageProviderId is where the bytes live.
WITH RECURSIVE ancestry AS (
  SELECT
    f."id" AS folder_id,
    f."parentId" AS parent_id,
    f."storageProviderId" AS provider_id,
    0 AS depth
  FROM "FileFolder" f
  UNION ALL
  SELECT
    a.folder_id,
    p."parentId",
    p."storageProviderId",
    a.depth + 1
  FROM ancestry a
  JOIN "FileFolder" p ON p."id" = a.parent_id
  WHERE a.depth < 100
)
, resolved AS (
  SELECT DISTINCT ON (a.folder_id) a.folder_id, a.provider_id
  FROM ancestry a
  WHERE a.provider_id IS NOT NULL
  ORDER BY a.folder_id, a.depth ASC
)
UPDATE "File" file
SET "storageProviderId" = resolved.provider_id
FROM resolved
WHERE file."folderId" = resolved.folder_id
  AND EXISTS (
    SELECT 1
    FROM "StorageProviderConfig" config
    WHERE config."id" = resolved.provider_id
      AND config."organizationId" = file."organizationId"
  );

-- Generation rows have always stamped the backend that actually received the
-- bytes into metadata.storageProviderId. That value is authoritative even when
-- the client folder was attached to a different backend (the bug this fixes),
-- so it overrides the folder-derived value above. A JSON null means platform.
UPDATE "File" file
SET "storageProviderId" = NULL
WHERE file."metadata" IS NOT NULL
  AND jsonb_typeof(file."metadata") = 'object'
  AND file."metadata" ? 'storageProviderId'
  AND jsonb_typeof(file."metadata" -> 'storageProviderId') = 'null';

UPDATE "File" file
SET "storageProviderId" = file."metadata" ->> 'storageProviderId'
WHERE file."metadata" IS NOT NULL
  AND jsonb_typeof(file."metadata") = 'object'
  AND file."metadata" ? 'storageProviderId'
  AND jsonb_typeof(file."metadata" -> 'storageProviderId') = 'string'
  AND EXISTS (
    SELECT 1
    FROM "StorageProviderConfig" config
    WHERE config."id" = file."metadata" ->> 'storageProviderId'
      AND config."organizationId" = file."organizationId"
  );
