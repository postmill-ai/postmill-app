-- CreateIndex
-- KAN-31: additive index for the File Library "Recently used" sort. `File` holds every
-- upload of every organisation, so this migration builds the index with
-- `CREATE INDEX CONCURRENTLY IF NOT EXISTS` to avoid an ACCESS EXCLUSIVE lock.
-- Single-statement migration: Prisma wraps multi-statement PostgreSQL migrations in a
-- transaction, and `CONCURRENTLY` cannot run inside a transaction. Each new `File` index
-- lives in its own migration so the two build independently. Schedule during a
-- low-traffic deploy window.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "File_organizationId_lastUsedAt_idx" ON "File"("organizationId", "lastUsedAt");
