-- One-off repair for Template Store submissions caught by the pre-cleanupErrorCode
-- cleanup bug.
--
-- Older builds replaced a failed submission's original error code with
-- 'cleanup_pending'. A later successful cleanup could then settle the row as
-- 'failed' with no error code at all, hiding Resume for a handler_unavailable
-- submission. cleanup preserves errorMessage, so its stable prefix identifies
-- the rows whose original code can be determined.
--
-- The app's ledger-gated boot step ('template store cleanup errors') performs
-- this same repair automatically on the first boot after the migration that adds
-- cleanupErrorCode. Run this script only when you need to repair the data without
-- restarting the new image. It is idempotent.
--
-- Apply after the cleanupErrorCode migration, as the database owner:
--   docker exec -i postmill-postgres psql -U postmill-user -d postmill-db-local \
--     -f /path/to/backfill-template-store-cleanup-errors.sql

BEGIN;

-- Still waiting for cleanup: preserve the original code so the fixed cleanup
-- restores it after removing the submission's artifacts.
UPDATE "TemplateStoreSubmission"
SET "cleanupErrorCode" = 'handler_unavailable'
WHERE "status" = 'failed'
  AND "errorCode" = 'cleanup_pending'
  AND "cleanupErrorCode" IS NULL
  AND "errorMessage" LIKE 'The submission never started processing.%';

-- Already settled by cleanup with no code: restore it directly.
UPDATE "TemplateStoreSubmission"
SET "errorCode" = 'handler_unavailable'
WHERE "status" = 'failed'
  AND "errorCode" IS NULL
  AND "errorMessage" LIKE 'The submission never started processing.%';

COMMIT;
