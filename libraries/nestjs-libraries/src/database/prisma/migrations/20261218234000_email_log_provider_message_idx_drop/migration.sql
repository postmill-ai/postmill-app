-- DropIndex
-- The unique constraint added in 20261218150000 covers the same
-- (provider, providerMessageId) prefix lookups as this old non-unique index.
-- NOTE (ops): `DROP INDEX CONCURRENTLY` avoids an ACCESS EXCLUSIVE lock on the
-- index. It is kept as a single-statement migration because Prisma wraps
-- multi-statement PostgreSQL migrations in a transaction, and `CONCURRENTLY`
-- cannot run inside a transaction.
DROP INDEX CONCURRENTLY IF EXISTS "EmailLog_provider_providerMessageId_idx";
