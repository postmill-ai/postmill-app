-- Store the vendor subscription reference on the subscription row so a delayed
-- cancel/update/sale for a replaced subscription can be ignored. Additive and
-- nullable: legacy rows learn the ref from their next vendor event.
ALTER TABLE "Subscription" ADD COLUMN "providerSubscriptionRef" TEXT;

-- Native/store binding uses the vendor subscription ref as Organization.paymentId,
-- so existing PayPal/Apple/Google rows can be backfilled exactly. Stripe's
-- paymentId is the customer id (shared by every subscription), so its legacy rows
-- stay null and fall back to the app purchase identifier until the next event.
UPDATE "Subscription" AS s
SET "providerSubscriptionRef" = o."paymentId"
FROM "Organization" AS o
WHERE s."organizationId" = o."id"
  AND s."provider" IN ('paypal', 'apple', 'google')
  AND o."paymentId" IS NOT NULL;
