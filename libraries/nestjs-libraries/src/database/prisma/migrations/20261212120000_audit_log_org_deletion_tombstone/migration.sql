-- An organization deletion must leave a durable `organization.delete` audit
-- event behind. The event is written inside the deletion transaction after the
-- organization row is gone, with a null organizationId and the erased org id in
-- entityId/details. Make the column nullable so that tombstone is insertable.
--
-- Non-destructive: existing audit rows and the cascade FK are unchanged; only
-- the nullability changes.
ALTER TABLE "AuditLog" ALTER COLUMN "organizationId" DROP NOT NULL;
