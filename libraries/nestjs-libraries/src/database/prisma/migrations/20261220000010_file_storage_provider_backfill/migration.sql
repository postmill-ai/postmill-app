-- Backfill legacy File.storageProviderId from the folder's mount-root provider
-- (KAN-1171). Upload/import paths have always resolved their write adapter from
-- the folder, so the closest ancestor with a storageProviderId is where the bytes
-- live for those rows.
--
-- Generated-media rows additionally carry metadata.storageProviderId from the
-- moment they were written, but release never rewrote that key when a file moved.
-- A metadata override here therefore cannot distinguish "generated into a folder
-- on another backend" (metadata is authoritative) from "moved after generation"
-- (metadata is stale), so it is NOT used. The app-level BackfillService runs a
-- one-time, ledger-gated full repair of non-NULL provenance rows from the stored
-- URL (path), which every move rewrites and is the only value that proves where
-- the bytes live now; it rewrites a row only when the path matches a different
-- owner and does not also match the current provider's own prefix. It also
-- reconciles NULL provenance rows on every boot, limited to organizations that
-- own at least one non-LOCAL StorageProviderConfig.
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
