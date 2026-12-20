-- One EmailLog row per provider delivery identity (provider, message id,
-- recipient). Concurrent webhooks for an unknown message id used to both see
-- no row and insert one, fragmenting delivery history. Collapse any existing
-- duplicates onto the most advanced row before the unique index is built by
-- the following single-statement migration.
--
-- Recipient is part of the key because providers such as Mailgun reuse one
-- Message-ID across a batch's recipients; rows for different recipients must
-- stay distinct.
--
-- Split from the original combined migration (KAN-2676): this data-only pass
-- does not take a table-level write lock and leaves ordinary EmailLog writes
-- unblocked while it scans; only duplicate rows are locked for the merge. The
-- schema guard requires the unique constraint to be attached as a table
-- constraint, so 20261218150000 builds its index under a blocking table lock
-- on EmailLog; schedule the upgrade in a maintenance window.

-- Legacy sends without a provider id used synthetic sentinels: 'no-id' in the
-- send pipeline and Mailgun's 'Queued. Thank you.' response message. Nulling
-- them keeps those rows out of the delivery-identity unique index, which
-- permits multiple NULL message ids while still matching real provider ids.
UPDATE "EmailLog"
SET "providerMessageId" = NULL
WHERE "providerMessageId" IN ('no-id', 'Queued. Thank you.');

-- Lock every row that belongs to a duplicate delivery identity before taking
-- the ranking snapshot. This statement waits for any in-flight webhook update
-- to commit; the following statement then sees that update instead of deleting
-- the row from a stale snapshot. Updates arriving after the lock wait for the
-- migration transaction to finish.
SELECT "id"
FROM "EmailLog"
WHERE "providerMessageId" IS NOT NULL
  AND ("provider", "providerMessageId", "toAddress") IN (
    SELECT "provider", "providerMessageId", "toAddress"
    FROM "EmailLog"
    WHERE "providerMessageId" IS NOT NULL
    GROUP BY "provider", "providerMessageId", "toAddress"
    HAVING COUNT(*) > 1
  )
FOR UPDATE;

-- Rank only rows whose delivery identity actually occurs more than once. A
-- previous form ranked every identified row in a temp table and then ran the
-- metadata merge over the whole table, holding the lock for ~35 s on 1M rows.
-- ON COMMIT DROP avoids a DROP TABLE statement, which the schema guard treats
-- as destructive.
CREATE TEMP TABLE "_EmailLog_delivery_duplicates" ON COMMIT DROP AS
WITH ranked AS (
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
    ) AS "rn",
    COUNT(*) OVER (
      PARTITION BY "provider", "providerMessageId", "toAddress"
    ) AS "cnt"
  FROM "EmailLog"
  WHERE "providerMessageId" IS NOT NULL
)
SELECT * FROM ranked WHERE "cnt" > 1;

DELETE FROM "EmailLog" AS log
USING "_EmailLog_delivery_duplicates" AS ranked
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
  FROM "_EmailLog_delivery_duplicates"
  GROUP BY "provider", "providerMessageId", "toAddress"
) AS merged
WHERE log."id" = merged."survivorId";
