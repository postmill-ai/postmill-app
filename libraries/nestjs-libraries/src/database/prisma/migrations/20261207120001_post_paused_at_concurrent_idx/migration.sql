-- CreateIndex
-- Additive index (index-only, migration-safe — no backfill).
-- NOTE (ops): `Post` is one of the largest tables in production, so this migration uses
-- `CREATE INDEX CONCURRENTLY` to avoid an ACCESS EXCLUSIVE lock while the index builds.
-- It is kept as a single-statement migration because Prisma wraps multi-statement
-- PostgreSQL migrations in a transaction, and `CONCURRENTLY` cannot run inside a
-- transaction. Schedule during a low-traffic deploy window.
CREATE INDEX CONCURRENTLY "Post_pausedAt_idx" ON "Post"("pausedAt");
