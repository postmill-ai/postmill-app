-- KAN-2092: bounded indexed fail-closed check for legacy File rows whose
-- storageIdentityKeys backfill has not run yet. Partial index only holds rows
-- with an empty key array, so the guard is effectively empty once healed.
-- Single-statement migration: CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "File_storageIdentityKeys_empty_idx" ON "File" ("id") WHERE cardinality("storageIdentityKeys") = 0;
