-- One EmailLog row per provider delivery identity (provider, message id,
-- recipient). Concurrent webhooks for an unknown message id used to both see
-- no row and insert one, fragmenting delivery history. Collapse any existing
-- duplicates onto the most advanced row before enforcing the invariant.
--
-- Recipient is part of the key because providers such as Mailgun reuse one
-- Message-ID across a batch's recipients; rows for different recipients must
-- stay distinct.
LOCK TABLE "EmailLog" IN SHARE ROW EXCLUSIVE MODE;

WITH ranked AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "provider", "providerMessageId", "toAddress"
      ORDER BY
        CASE "status"
          WHEN 'complained' THEN 9
          WHEN 'bounced' THEN 8
          WHEN 'clicked' THEN 7
          WHEN 'opened' THEN 6
          WHEN 'delivered' THEN 5
          WHEN 'failed' THEN 4
          WHEN 'sent' THEN 3
          WHEN 'queued' THEN 2
          ELSE 0
        END DESC,
        "updatedAt" DESC,
        "sentAt" ASC,
        "id" ASC
    ) AS "rn"
  FROM "EmailLog"
  WHERE "providerMessageId" IS NOT NULL
)
DELETE FROM "EmailLog" AS log
USING ranked
WHERE log."id" = ranked."id" AND ranked."rn" > 1;

-- The unique index serves the same (provider, providerMessageId) prefix
-- lookups as the old non-unique index.
DROP INDEX "EmailLog_provider_providerMessageId_idx";
CREATE UNIQUE INDEX "EmailLog_provider_providerMessageId_toAddress_key"
ON "EmailLog"("provider", "providerMessageId", "toAddress");
