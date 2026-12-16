-- KAN-2092: additive index for refused save-media reference lookup.
-- File holds every upload of every organisation, so build CONCURRENTLY to avoid an
-- ACCESS EXCLUSIVE lock. Single-statement migration: Prisma wraps multi-statement
-- PostgreSQL migrations in a transaction and CONCURRENTLY cannot run inside one.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "File_storageIdentityKeys_idx" ON "File" USING GIN ("storageIdentityKeys");
