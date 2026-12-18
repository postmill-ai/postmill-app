-- KAN-2486: retire the v2 stale-identity partial index now that the v3 index
-- above replaces it. Single-statement migration: CONCURRENTLY cannot run inside
-- a transaction.
DROP INDEX CONCURRENTLY IF EXISTS "File_storageIdentityKeys_current_idx";
