-- Provider activation used to clear the current active row(s) and then set the
-- target in a separate write. These partial unique indexes are the database
-- backstop for the code-level transaction + per-org lock: at most one active
-- configuration can exist per organization in each provider domain.
--
-- Deactivate duplicate active rows first (keeping the most recently updated
-- one) so the indexes can be created on databases that already carry a pair
-- produced by the old non-atomic activation path. Lock out writers while the
-- cleanup and index creation run so a concurrent activation cannot insert a
-- duplicate between the two steps.
LOCK TABLE "AIOrgProviderConfig" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "MediaProviderConfig" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "OrgShortLinkConfig" IN SHARE ROW EXCLUSIVE MODE;

WITH "ranked_ai" AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "organizationId"
      ORDER BY "updatedAt" DESC, "createdAt" DESC, "id" ASC
    ) AS "rn"
  FROM "AIOrgProviderConfig"
  WHERE "isActive" = true
)
UPDATE "AIOrgProviderConfig" AS "config"
SET "isActive" = false
FROM "ranked_ai" AS "ranked"
WHERE "config"."id" = "ranked"."id"
  AND "ranked"."rn" > 1;

WITH "ranked_media" AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "organizationId"
      ORDER BY "updatedAt" DESC, "createdAt" DESC, "id" ASC
    ) AS "rn"
  FROM "MediaProviderConfig"
  WHERE "isActive" = true
)
UPDATE "MediaProviderConfig" AS "config"
SET "isActive" = false
FROM "ranked_media" AS "ranked"
WHERE "config"."id" = "ranked"."id"
  AND "ranked"."rn" > 1;

WITH "ranked_shortlink" AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "organizationId"
      ORDER BY "updatedAt" DESC, "createdAt" DESC, "id" ASC
    ) AS "rn"
  FROM "OrgShortLinkConfig"
  WHERE "isActive" = true
)
UPDATE "OrgShortLinkConfig" AS "config"
SET "isActive" = false
FROM "ranked_shortlink" AS "ranked"
WHERE "config"."id" = "ranked"."id"
  AND "ranked"."rn" > 1;

CREATE UNIQUE INDEX "AIOrgProviderConfig_organizationId_active_key"
ON "AIOrgProviderConfig" ("organizationId")
WHERE "isActive" = true;

CREATE UNIQUE INDEX "MediaProviderConfig_organizationId_active_key"
ON "MediaProviderConfig" ("organizationId")
WHERE "isActive" = true;

CREATE UNIQUE INDEX "OrgShortLinkConfig_organizationId_active_key"
ON "OrgShortLinkConfig" ("organizationId")
WHERE "isActive" = true;
