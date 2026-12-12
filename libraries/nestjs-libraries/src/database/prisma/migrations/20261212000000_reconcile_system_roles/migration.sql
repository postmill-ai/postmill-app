-- System-template roles have `organizationId = NULL`, so the ordinary
-- (organizationId, key) unique index treats every (NULL, key) row as distinct.
-- Concurrent backend boots could therefore both insert the same system role.
--
-- 1. Collapse any existing duplicate system roles onto the oldest row per key,
--    preserving permissions and membership ownership.
-- 2. Add a partial unique index so a duplicate can never be created again.

-- Map every duplicate system role to its canonical (oldest, id-tiebroken) row.
CREATE TEMP TABLE "_duplicate_system_roles" ON COMMIT DROP AS
WITH ranked AS (
  SELECT
    "id",
    first_value("id") OVER (
      PARTITION BY "key" ORDER BY "createdAt" ASC, "id" ASC
    ) AS "canonicalId",
    row_number() OVER (
      PARTITION BY "key" ORDER BY "createdAt" ASC, "id" ASC
    ) AS "rank"
  FROM "AppRole"
  WHERE "organizationId" IS NULL AND "isSystem" = true
)
SELECT "id" AS "duplicateId", "canonicalId"
FROM ranked
WHERE "rank" > 1;

-- Merge grants from a duplicate onto the canonical role (union, no duplication).
INSERT INTO "AppRolePermission" ("roleId", "permissionId")
SELECT duplicates."canonicalId", grants."permissionId"
FROM "_duplicate_system_roles" AS duplicates
JOIN "AppRolePermission" AS grants
  ON grants."roleId" = duplicates."duplicateId"
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- Preserve ownership: every membership on a duplicate role moves to the
-- canonical role instead of being deleted with it.
UPDATE "UserOrganization" AS memberships
SET "roleId" = duplicates."canonicalId",
    "updatedAt" = CURRENT_TIMESTAMP
FROM "_duplicate_system_roles" AS duplicates
WHERE memberships."roleId" = duplicates."duplicateId";

-- Delete the now-empty duplicate roles; their remaining grant rows cascade.
DELETE FROM "AppRole" AS roles
USING "_duplicate_system_roles" AS duplicates
WHERE roles."id" = duplicates."duplicateId";

-- One canonical system role per key, enforced at the database level.
CREATE UNIQUE INDEX "AppRole_system_key_unique"
ON "AppRole" ("key")
WHERE "organizationId" IS NULL AND "isSystem" = true;
