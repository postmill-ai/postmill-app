-- KAN-2307: bounded indexed fail-closed check and paged reconciliation for
-- File rows whose storageIdentityKeys array lacks the current schema marker
-- (including legacy nonempty path/thumbnail-only arrays that predate generated
-- poster identities). Partial index only holds stale rows, so it is empty once
-- the boot reconciliation has healed every row.
-- Single-statement migration: CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "File_storageIdentityKeys_current_idx" ON "File" ("id") WHERE NOT ("storageIdentityKeys" @> ARRAY['storage-identity:v2']::text[]);
