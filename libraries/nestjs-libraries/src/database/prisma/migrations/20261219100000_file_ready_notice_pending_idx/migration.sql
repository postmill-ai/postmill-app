-- KAN-2718: partial index for the media-job ready-notice sweep marker.
-- File holds every upload of every organisation, and the minutely media-jobs
-- sweep only ever selects rows whose metadata.readyNoticePending is JSON true
-- or a 'claimed:...' lease. Index only those rows (normally zero) by createdAt
-- so the sweep is an index scan instead of a full File table scan per minute.
-- Build CONCURRENTLY to avoid an ACCESS EXCLUSIVE lock on File. Single-statement
-- migration: Prisma wraps multi-statement PostgreSQL migrations in a transaction
-- and CONCURRENTLY cannot run inside one.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "File_readyNoticePending_createdAt_idx"
ON "File" ("createdAt")
WHERE "deletedAt" IS NULL
  AND (
    "metadata" -> 'readyNoticePending' = 'true'::jsonb
    OR "metadata" ->> 'readyNoticePending' LIKE 'claimed:%'
  );
