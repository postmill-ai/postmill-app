-- Give org-scoped analytics configuration a lifetime owner. Before this
-- migration AnalyticsShare and AnalyticsAlertRule kept a bare organizationId
-- scalar, so deleting an organization left enabled shares and org-wide alert
-- rules behind (a stale public token could still generate a report).
--
-- Existing databases may already contain such orphans from past deletions.
-- Remove only rows whose organization no longer exists so the foreign keys can
-- be added without failing on production data.
DELETE FROM "AnalyticsShare"
WHERE NOT EXISTS (
  SELECT 1 FROM "Organization" WHERE "Organization"."id" = "AnalyticsShare"."organizationId"
);

DELETE FROM "AnalyticsAlertRule"
WHERE NOT EXISTS (
  SELECT 1 FROM "Organization" WHERE "Organization"."id" = "AnalyticsAlertRule"."organizationId"
);

-- AddForeignKey
ALTER TABLE "AnalyticsShare" ADD CONSTRAINT "AnalyticsShare_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsAlertRule" ADD CONSTRAINT "AnalyticsAlertRule_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
