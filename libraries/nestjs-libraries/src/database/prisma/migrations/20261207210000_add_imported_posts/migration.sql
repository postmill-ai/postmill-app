ALTER TYPE "CreationMethod" ADD VALUE 'IMPORT';

WITH ranked AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "integrationId", "releaseId"
      ORDER BY ("deletedAt" IS NULL) DESC, "createdAt" ASC, "id" ASC
    ) AS occurrence
  FROM "Post"
  WHERE "releaseId" IS NOT NULL AND "releaseId" <> 'missing'
)
UPDATE "Post"
SET "deletedAt" = COALESCE("deletedAt", CURRENT_TIMESTAMP)
WHERE "id" IN (SELECT "id" FROM ranked WHERE occurrence > 1);

CREATE UNIQUE INDEX "Post_integrationId_releaseId_key"
ON "Post"("integrationId", "releaseId")
WHERE "releaseId" IS NOT NULL AND "releaseId" <> 'missing';
