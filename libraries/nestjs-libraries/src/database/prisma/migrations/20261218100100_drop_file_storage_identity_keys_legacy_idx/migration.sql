-- KAN-2486: retire the superseded v2 stale-identity partial index now that the
-- v4 index replaces it. Single-statement migration: CONCURRENTLY cannot run
-- inside a transaction.
DROP INDEX CONCURRENTLY IF EXISTS "File_storageIdentityKeys_current_idx";
