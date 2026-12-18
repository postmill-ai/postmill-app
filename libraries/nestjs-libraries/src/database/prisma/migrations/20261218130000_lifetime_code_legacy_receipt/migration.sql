-- v1.7.0 replicas check only UsedCodes when redeeming a lifetime code and
-- write only UsedCodes in that transaction. During a rolling upgrade, a v2.0.0
-- organization teardown must therefore leave the legacy-visible UsedCodes row
-- behind rather than deleting it: old replicas would otherwise see no receipt
-- and grant the same code a second time. Allow the receipt to be detached by
-- setting orgId to NULL while the organization row goes away.
ALTER TABLE "UsedCodes" ALTER COLUMN "orgId" DROP NOT NULL;

-- v1.7.0's organization teardown explicitly deletes UsedCodes before deleting
-- the organization, and the existing ON DELETE CASCADE would remove any row
-- still attached during an org delete. Turn those deletes into a detach
-- instead so the receipt survives with orgId = NULL. Once detached, cleanup
-- can still remove the row after all v1.7.0 replicas are drained.
CREATE OR REPLACE FUNCTION "keep_used_code_receipt_before_delete"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."orgId" IS NOT NULL THEN
    UPDATE "UsedCodes" SET "orgId" = NULL WHERE "id" = OLD."id";
    RETURN NULL;
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER "UsedCodes_keep_receipt_before_delete"
BEFORE DELETE ON "UsedCodes"
FOR EACH ROW
EXECUTE FUNCTION "keep_used_code_receipt_before_delete"();
