-- KAN-2486: retire any v3 stale-identity partial index left by an earlier
-- rollout of the scoped-identity change. Single-statement migration:
-- CONCURRENTLY cannot run inside a transaction.
DROP INDEX CONCURRENTLY IF EXISTS "File_storageIdentityKeys_v3_current_idx";
