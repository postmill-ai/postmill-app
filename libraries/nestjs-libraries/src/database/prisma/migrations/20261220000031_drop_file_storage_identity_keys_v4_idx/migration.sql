-- KAN-2822: retire the superseded v4 stale-identity partial index now that the
-- v5 index replaces it. Single-statement migration: CONCURRENTLY cannot run
-- inside a transaction.
DROP INDEX CONCURRENTLY IF EXISTS "File_storageIdentityKeys_v4_current_idx";
