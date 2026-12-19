-- CreateIndex
-- `File` holds every organisation's uploads, so build the provenance index with
-- `CREATE INDEX CONCURRENTLY IF NOT EXISTS` to avoid an ACCESS EXCLUSIVE lock.
-- Single-statement migration: Prisma wraps multi-statement PostgreSQL migrations
-- in a transaction, and `CONCURRENTLY` cannot run inside a transaction. Keep the
-- index name matching Prisma's generated name so the schema drift check passes.
-- Schedule during a low-traffic deploy window.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "File_storageProviderId_idx" ON "File"("storageProviderId");
