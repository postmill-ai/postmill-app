DO $$
DECLARE
  role_row RECORD;
  candidate TEXT;
  suffix INTEGER;
BEGIN
  FOR role_row IN
    SELECT "id", "organizationId", "key"
    FROM "AppRole"
    WHERE "isSystem" = false
      AND "key" IN ('owner', 'admin', 'editor', 'member', 'viewer')
    ORDER BY "id"
  LOOP
    candidate := 'custom-' || role_row."key";
    suffix := 0;

    WHILE EXISTS (
      SELECT 1
      FROM "AppRole"
      WHERE "organizationId" IS NOT DISTINCT FROM role_row."organizationId"
        AND "key" = candidate
        AND "id" <> role_row."id"
    ) LOOP
      suffix := suffix + 1;
      candidate := 'custom-' || role_row."key" || '-' || suffix;
    END LOOP;

    UPDATE "AppRole"
    SET "key" = candidate, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = role_row."id";
  END LOOP;
END $$;
