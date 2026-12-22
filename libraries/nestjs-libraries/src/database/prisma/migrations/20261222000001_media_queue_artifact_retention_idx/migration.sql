-- Build the queue-retention index without blocking writes to File. This must
-- remain a single-statement migration because CONCURRENTLY cannot run in a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "File_queueArtifactExpiresAt_idx"
  ON "File"("queueArtifactExpiresAt")
  WHERE "queueArtifactExpiresAt" IS NOT NULL;
