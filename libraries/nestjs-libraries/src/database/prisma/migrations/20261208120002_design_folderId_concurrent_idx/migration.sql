-- CreateIndex
-- `Design` is written constantly by autosave, so this index is built
-- concurrently to avoid an ACCESS EXCLUSIVE lock. It is kept as a
-- single-statement migration because Prisma wraps multi-statement PostgreSQL
-- migrations in a transaction, and CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY "Design_folderId_idx" ON "Design"("folderId");
