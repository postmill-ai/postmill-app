-- A lifetime code may be redeemed exactly once. The application has always
-- checked `UsedCodes` before granting, but the check and the insert were not
-- serialized, so concurrent requests could both pass the check. Enforce the
-- invariant in the database: `UsedCodes.code` becomes unique.

-- Concurrent redemptions before this migration could leave one row per org for
-- the same code. Keep the earliest redemption per code so the unique index can
-- be created; the duplicate grants already exist and nothing reads the extra
-- rows.
DELETE FROM "UsedCodes" AS dupe
USING "UsedCodes" AS keep
WHERE dupe."code" = keep."code"
  AND (
    dupe."createdAt" > keep."createdAt"
    OR (dupe."createdAt" = keep."createdAt" AND dupe."id" > keep."id")
  );

-- The old non-unique lookup index is redundant once the unique index exists.
DROP INDEX "UsedCodes_code_idx";
CREATE UNIQUE INDEX "UsedCodes_code_key" ON "UsedCodes"("code");
