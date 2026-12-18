-- KAN-2422: additive index for bot-wide comment queue nested-reply lookup.
-- SocialComment already holds comments across every organisation, and the
-- Telegram queue drain looks up parent comments by platformCommentId alone
-- (the only existing covering index is (integrationId, platformCommentId)).
-- Build CONCURRENTLY to avoid an ACCESS EXCLUSIVE lock on a potentially large
-- table. Single-statement migration: Prisma wraps multi-statement PostgreSQL
-- migrations in a transaction and CONCURRENTLY cannot run inside one.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "SocialComment_platformCommentId_idx" ON "SocialComment"("platformCommentId");
