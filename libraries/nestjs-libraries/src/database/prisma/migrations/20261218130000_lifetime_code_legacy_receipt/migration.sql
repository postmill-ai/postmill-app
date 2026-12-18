-- v1.7.0 replicas check only UsedCodes when redeeming a lifetime code and
-- write only UsedCodes in that transaction. During a rolling upgrade, a v2.0.0
-- organization teardown must therefore leave the legacy-visible UsedCodes row
-- behind rather than deleting it: old replicas would otherwise see no receipt
-- and grant the same code a second time. Allow the receipt to be detached by
-- setting orgId to NULL while the organization row goes away.
ALTER TABLE "UsedCodes" ALTER COLUMN "orgId" DROP NOT NULL;

-- v1.7.0 replicas that redeemed a code after 20261211170000_redeemed_lifetime_code
-- wrote only UsedCodes, leaving no permanent tombstone. Backfill every existing
-- receipt into RedeemedLifetimeCode so cleaning up detached rows can never free
-- a legacy-written code.
INSERT INTO "RedeemedLifetimeCode" ("code", "createdAt")
SELECT "code", "createdAt"
FROM "UsedCodes"
ON CONFLICT ("code") DO NOTHING;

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

-- Every receipt must also have a permanent tombstone, including receipts
-- written by a v1.7.0 replica during the rolling upgrade that does not write
-- RedeemedLifetimeCode itself. Mirror every UsedCodes insert into
-- RedeemedLifetimeCode; v2.0.0 already inserts the tombstone first, so this is
-- a no-op for new replicas.
CREATE OR REPLACE FUNCTION "mirror_used_code_to_tombstone"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO "RedeemedLifetimeCode" ("code", "createdAt")
  VALUES (NEW."code", NEW."createdAt")
  ON CONFLICT ("code") DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "UsedCodes_mirror_to_tombstone_after_insert"
AFTER INSERT ON "UsedCodes"
FOR EACH ROW
EXECUTE FUNCTION "mirror_used_code_to_tombstone"();
