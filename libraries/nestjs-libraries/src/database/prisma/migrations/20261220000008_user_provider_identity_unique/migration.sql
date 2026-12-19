-- KAN-1027: one Postmill user per external provider subject.
--
-- Accounts without a provider subject (LOCAL signups, team members) used to
-- store providerId = ''. Postgres unique indexes treat NULLs as distinct, so
-- normalise those rows to NULL to keep them out of the provider-identity key.
UPDATE "User" SET "providerId" = NULL WHERE "providerId" = '';

-- A pre-constraint duplicate identity keeps its oldest account linked to the
-- provider; the newer duplicates are unlinked rather than deleted so their
-- users, organizations and data remain intact. Subsequent SSO logins converge
-- deterministically on the oldest row.
WITH ranked AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "providerName", "providerId"
      ORDER BY "createdAt" ASC, "id" ASC
    ) AS rn
  FROM "User"
  WHERE "providerId" IS NOT NULL
)
UPDATE "User" AS u
SET "providerId" = NULL
FROM ranked
WHERE u."id" = ranked."id" AND ranked.rn > 1;

-- Attach the uniqueness as a table constraint rather than a bare
-- CREATE UNIQUE INDEX so the schema guard's existing-table data pre-check is
-- satisfied after the cleanup above.
ALTER TABLE "User"
  ADD CONSTRAINT "User_providerName_providerId_key" UNIQUE ("providerName", "providerId");
