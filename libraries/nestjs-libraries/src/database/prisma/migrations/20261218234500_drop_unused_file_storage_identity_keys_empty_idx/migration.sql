-- KAN-2746: retire the unused empty-array partial index. Lookups use the v4
-- marker predicate instead, so the index has no reader but is maintained on
-- every File write. Single-statement migration: CONCURRENTLY cannot run inside
-- a transaction.
DROP INDEX CONCURRENTLY IF EXISTS "File_storageIdentityKeys_empty_idx";
