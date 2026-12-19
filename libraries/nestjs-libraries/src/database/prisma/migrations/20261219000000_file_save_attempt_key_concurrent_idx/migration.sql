-- CreateIndex
-- `File` holds every organisation's uploads, so build the save-attempt index
-- with `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS` to avoid holding an
-- ACCESS EXCLUSIVE lock during a full-table build. Single-statement migration:
-- Prisma wraps multi-statement PostgreSQL migrations in a transaction, and
-- `CONCURRENTLY` cannot run inside a transaction. Keep the index name matching
-- Prisma's generated name so the schema drift check passes.
-- Schedule during a low-traffic deploy window.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "File_organizationId_saveAttemptKey_key" ON "File"("organizationId", "saveAttemptKey");
