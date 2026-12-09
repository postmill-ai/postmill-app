-- CreateIndex
-- Additive index for the "handled by" audit lookup (index-only — no backfill).
-- NOTE (ops): `SocialComment` is the synced comments table and can be large, so a
-- plain `CREATE INDEX` would block comment writes (the sync) for the whole build.
-- It is kept as a single-statement migration because Prisma wraps multi-statement
-- PostgreSQL migrations in a transaction, and `CONCURRENTLY` cannot run inside one.
-- Schedule during a low-traffic deploy window.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "SocialComment_handledById_idx" ON "SocialComment"("handledById");
