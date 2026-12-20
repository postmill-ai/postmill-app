-- KAN-2822: storageIdentityKeys now include the retained legacy-TIFF path
-- (metadata.originalTiffPath) in the v5 identity format. Partial index holds
-- only rows whose boot reconciliation has not yet been rewritten to the v5
-- marker.
-- Single-statement migration: CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "File_storageIdentityKeys_v5_current_idx" ON "File" ("id") WHERE NOT ("storageIdentityKeys" @> ARRAY['storage-identity:v5']::text[]);
