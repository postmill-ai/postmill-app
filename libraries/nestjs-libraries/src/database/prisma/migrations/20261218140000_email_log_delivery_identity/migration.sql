-- One EmailLog row per provider delivery identity (provider, message id,
-- recipient). Concurrent webhooks for an unknown message id used to both see
-- no row and insert one, fragmenting delivery history. Collapse any existing
-- duplicates onto the most advanced row before enforcing the invariant.
--
-- Recipient is part of the key because providers such as Mailgun reuse one
-- Message-ID across a batch's recipients; rows for different recipients must
-- stay distinct.
LOCK TABLE "EmailLog" IN SHARE ROW EXCLUSIVE MODE;

-- Legacy sends without a provider id used synthetic sentinels: 'no-id' in the
-- send pipeline and Mailgun's 'Queued. Thank you.' response message. Nulling
-- them keeps those rows out of the delivery-identity unique index, which
-- permits multiple NULL message ids while still matching real provider ids.
UPDATE "EmailLog"
SET "providerMessageId" = NULL
WHERE "providerMessageId" IN ('no-id', 'Queued. Thank you.');

CREATE TEMP TABLE "_EmailLog_delivery_ranked" AS
SELECT
  "id",
  "provider",
  "providerMessageId",
  "toAddress",
  "campaignId",
  "organizationId",
  "replyTo",
  "fromAddress",
  "subject",
  "error",
  "deliveredAt",
  "sentAt",
  "status",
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
      CASE WHEN "campaignId" IS NOT NULL THEN 1 ELSE 0 END DESC,
      "updatedAt" DESC,
      "sentAt" ASC,
      "id" ASC
  ) AS "rn"
FROM "EmailLog"
WHERE "providerMessageId" IS NOT NULL;

DELETE FROM "EmailLog" AS log
USING "_EmailLog_delivery_ranked" AS ranked
WHERE log."id" = ranked."id" AND ranked."rn" > 1;

-- Merge non-null metadata from deleted duplicates onto the surviving row so a
-- webhook placeholder that outranked a send-path row does not discard its
-- campaign ownership, organization, sender, or delivery details.
UPDATE "EmailLog" AS log
SET
  "campaignId" = COALESCE(log."campaignId", merged."campaignId"),
  "organizationId" = COALESCE(log."organizationId", merged."organizationId"),
  "replyTo" = COALESCE(log."replyTo", merged."replyTo"),
  "fromAddress" = CASE
    WHEN log."fromAddress" IS NOT NULL AND log."fromAddress" <> 'unknown'
      THEN log."fromAddress"
    ELSE COALESCE(merged."realFromAddress", log."fromAddress")
  END,
  "subject" = CASE
    WHEN log."subject" IS NOT NULL AND log."subject" <> '(webhook event)'
      THEN log."subject"
    ELSE COALESCE(merged."realSubject", log."subject")
  END,
  "error" = COALESCE(log."error", merged."error"),
  "deliveredAt" = COALESCE(log."deliveredAt", merged."deliveredAt"),
  "sentAt" = LEAST(log."sentAt", merged."sentAt")
FROM (
  SELECT
    MAX("id") FILTER (WHERE "rn" = 1) AS "survivorId",
    MAX("campaignId") AS "campaignId",
    MAX("organizationId") AS "organizationId",
    MAX("replyTo") AS "replyTo",
    MAX("fromAddress") FILTER (
      WHERE "fromAddress" IS NOT NULL AND "fromAddress" <> 'unknown'
    ) AS "realFromAddress",
    MAX("subject") FILTER (
      WHERE "subject" IS NOT NULL AND "subject" <> '(webhook event)'
    ) AS "realSubject",
    MAX("error") AS "error",
    MAX("deliveredAt") AS "deliveredAt",
    MIN("sentAt") AS "sentAt"
  FROM "_EmailLog_delivery_ranked"
  GROUP BY "provider", "providerMessageId", "toAddress"
) AS merged
WHERE log."id" = merged."survivorId";

DROP TABLE "_EmailLog_delivery_ranked";

-- The unique index serves the same (provider, providerMessageId) prefix
-- lookups as the old non-unique index.
DROP INDEX "EmailLog_provider_providerMessageId_idx";
CREATE UNIQUE INDEX "EmailLog_provider_providerMessageId_toAddress_key"
ON "EmailLog"("provider", "providerMessageId", "toAddress");
