-- KAN-2486: storageIdentityKeys now use the v3 scoped identity format (no
-- global basename or every-suffix keys). Partial index holds only rows whose
-- boot reconciliation has not yet been rewritten to the v3 marker.
-- Single-statement migration: CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "File_storageIdentityKeys_v3_current_idx" ON "File" ("id") WHERE NOT ("storageIdentityKeys" @> ARRAY['storage-identity:v3']::text[]);
