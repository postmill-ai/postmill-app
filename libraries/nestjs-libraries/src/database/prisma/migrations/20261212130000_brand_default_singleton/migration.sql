-- Brand-default transitions used to clear/set `isDefault` in separate writes and
-- derive first-brand status from a stale count, so an org could end up with zero
-- or multiple default brands. Runtime writes now serialize on the Organization
-- row (BrandsRepository._serialized). This one-time repair keeps the earliest
-- (createdAt, id) default per org and demotes the rest, then promotes the earliest
-- brand for orgs that have brands but no default. Idempotent.
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY "organizationId"
           ORDER BY "createdAt" ASC, "id" ASC
         ) AS rn
  FROM "AIBrandProfile"
  WHERE "isDefault" = true
)
UPDATE "AIBrandProfile" AS brand
SET "isDefault" = false
FROM ranked
WHERE brand.id = ranked.id
  AND ranked.rn > 1;

WITH ranked AS (
  SELECT b.id,
         ROW_NUMBER() OVER (
           PARTITION BY b."organizationId"
           ORDER BY b."createdAt" ASC, b.id ASC
         ) AS rn
  FROM "AIBrandProfile" b
  WHERE NOT EXISTS (
    SELECT 1 FROM "AIBrandProfile" d
    WHERE d."organizationId" = b."organizationId" AND d."isDefault" = true
  )
)
UPDATE "AIBrandProfile" AS brand
SET "isDefault" = true
FROM ranked
WHERE brand.id = ranked.id
  AND ranked.rn = 1;
