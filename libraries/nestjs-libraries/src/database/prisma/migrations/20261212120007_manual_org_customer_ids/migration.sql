-- Operator grants used the granting user's id as Organization.paymentId, so
-- every org that user granted shared one manual customer ref and a lookup by
-- that ref could resolve the wrong organization. New grants bind
-- 'manual:<orgId>'; rewrite existing manual bindings to the same org-unique
-- form. Idempotent: rows already using manual:<orgId> are left untouched.
UPDATE "Organization"
SET "paymentId" = 'manual:' || "id"
WHERE "paymentProvider" = 'manual'
  AND "paymentId" IS NOT NULL
  AND "paymentId" <> 'manual:' || "id";
