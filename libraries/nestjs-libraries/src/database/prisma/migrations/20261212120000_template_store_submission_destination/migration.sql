-- Bind retained Template Store submissions to the store origin and seller
-- account that accepted them. Nullable so existing rows migrate safely; the
-- application refuses to upload an unbound retained submission.
ALTER TABLE "TemplateStoreSubmission" ADD COLUMN     "storeAccountId" TEXT,
ADD COLUMN     "storeOrigin" TEXT;
