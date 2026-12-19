-- KAN-2740: keep blank provider subjects out of the provider-identity key.
--
-- 20261212000004_user_provider_identity_unique normalised existing blank
-- providerId values once and then created a plain unique (providerName,
-- providerId) index. Pre-v2 binaries keep writing providerId = '' for LOCAL
-- accounts while a rolling deploy serves them, so the first such registration
-- after the migration inserted (LOCAL, '') and every later one failed with
-- P2002. Replace the index with a partial one that ignores blank subjects,
-- and repair any blank rows the old binaries wrote after the earlier migration.
--
-- Lock out writers while the cleanup and index swap run so an old replica
-- cannot insert between them. The repeatable boot reconciliation in
-- BackfillService also nulls blanks left by old replicas after this migration.
LOCK TABLE "User" IN SHARE ROW EXCLUSIVE MODE;

UPDATE "User" SET "providerId" = NULL WHERE "providerId" = '';

-- Keep the dedup rule from 20261212000004_user_provider_identity_unique: the
-- oldest row keeps a duplicate provider identity, and newer duplicates are
-- unlinked rather than deleted so their users, organizations and data remain.
WITH ranked AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "providerName", "providerId"
      ORDER BY "createdAt" ASC, "id" ASC
    ) AS rn
  FROM "User"
  WHERE "providerId" IS NOT NULL AND "providerId" <> ''
)
UPDATE "User" AS u
SET "providerId" = NULL
FROM ranked
WHERE u."id" = ranked."id" AND ranked.rn > 1;

DROP INDEX "User_providerName_providerId_key";

CREATE UNIQUE INDEX "User_providerName_providerId_key"
ON "User"("providerName", "providerId")
WHERE "providerId" IS NOT NULL AND "providerId" <> '';
