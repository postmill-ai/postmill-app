-- KAN-2740: one Postmill user per real external provider subject.
--
-- Accounts without a provider subject (LOCAL signups, team members) used to
-- store providerId = ''. Postgres unique indexes treat NULLs as distinct, so
-- normalise those rows to NULL to keep them out of the provider-identity key.
-- Pre-v2 binaries keep writing providerId = '' for LOCAL accounts while a
-- rolling deploy serves them, so the unique index is partial and ignores blank
-- subjects; this migration also repairs any blanks written before it.
--
-- A pre-constraint duplicate identity keeps its oldest account linked to the
-- provider; the newer duplicates are unlinked rather than deleted so their
-- users, organizations and data remain intact. Subsequent SSO logins converge
-- deterministically on the oldest row.
--
-- Lock out writers while the cleanup and index build run so an old replica
-- cannot insert between them. The repeatable boot reconciliation in
-- BackfillService also nulls blanks left by old replicas after this migration.
LOCK TABLE "User" IN SHARE ROW EXCLUSIVE MODE;

UPDATE "User" SET "providerId" = NULL WHERE "providerId" = '';

-- Keep oldest provider identity linked and unlink newer duplicates instead of
-- deleting their users, organizations and data.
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

-- IF EXISTS keeps fresh upgrades safe now that the earlier pre-v2
-- provider-identity migration was folded into this one (KAN-2775); databases
-- that already applied the old migration still drop its plain index.
DROP INDEX IF EXISTS "User_providerName_providerId_key";

CREATE UNIQUE INDEX "User_providerName_providerId_key"
ON "User"("providerName", "providerId")
WHERE "providerId" IS NOT NULL AND "providerId" <> '';
