-- CreateIndex
-- Add the unique delivery identity after 20261218140000 has normalized
-- sentinels and collapsed duplicates.
-- NOTE (ops): `EmailLog` can be large in production (one row per sent email),
-- so this migration uses `CREATE UNIQUE INDEX CONCURRENTLY` to avoid blocking
-- writes while the index builds. It is kept as a single-statement migration
-- because Prisma wraps multi-statement PostgreSQL migrations in a transaction,
-- and `CONCURRENTLY` cannot run inside a transaction. Schedule during a
-- low-traffic deploy window.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "EmailLog_provider_providerMessageId_toAddress_key"
ON "EmailLog"("provider", "providerMessageId", "toAddress");
