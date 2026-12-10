-- CreateIndex
-- 4.3c: additive unique guard for real platform release ids (index-only, migration-safe — no backfill).
-- NOTE (ops): `Post` can be large in production, so this migration uses `CREATE UNIQUE INDEX CONCURRENTLY`
-- to avoid an ACCESS EXCLUSIVE lock. It is kept as a single-statement migration because Prisma wraps
-- multi-statement PostgreSQL migrations in a transaction, and `CONCURRENTLY` cannot run inside a
-- transaction. Schedule during a low-traffic deploy window.
CREATE UNIQUE INDEX CONCURRENTLY "Post_integrationId_releaseId_key"
ON "Post"("integrationId", "releaseId")
WHERE "releaseId" IS NOT NULL AND "releaseId" <> 'missing';
