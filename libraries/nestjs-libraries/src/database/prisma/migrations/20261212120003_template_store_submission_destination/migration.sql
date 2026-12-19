-- Bind retained Template Store submissions to the store origin and seller
-- account that accepted them. Existing rows predate these columns and carry no
-- trustworthy record of their original destination: the organization's current
-- pairing may have changed since the row was created (for example, a re-pair to
-- another seller account). Leave legacy values NULL so upload and enrichment
-- require explicit reconciliation instead of certifying the mutable pairing.
ALTER TABLE "TemplateStoreSubmission" ADD COLUMN     "storeAccountId" TEXT,
ADD COLUMN     "storeOrigin" TEXT;
