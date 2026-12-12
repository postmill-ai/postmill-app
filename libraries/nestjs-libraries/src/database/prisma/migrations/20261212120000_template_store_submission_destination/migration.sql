-- Bind retained Template Store submissions to the store origin and seller
-- account that accepted them. Existing rows inherit their organization's
-- current pairing — the destination they would have used before this column
-- existed — so no retained work is worse off after the deploy. Organizations
-- with no pairing stay NULL and keep the mismatch refusal.
ALTER TABLE "TemplateStoreSubmission" ADD COLUMN     "storeAccountId" TEXT,
ADD COLUMN     "storeOrigin" TEXT;

UPDATE "TemplateStoreSubmission" s
SET "storeOrigin" = p."storeOrigin", "storeAccountId" = p."storeAccountId"
FROM "TemplateStorePairing" p
WHERE p."organizationId" = s."organizationId" AND s."storeOrigin" IS NULL;
