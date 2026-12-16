-- §6.2 crash-recovery: durable extra-artifact fan-out plan on the completed primary job.
-- Nullable/defaulted so the migration is safe on the live table.
ALTER TABLE "AIMediaJob" ADD COLUMN "extraArtifactsJson" TEXT;
ALTER TABLE "AIMediaJob" ADD COLUMN "extraBatchPending" BOOLEAN NOT NULL DEFAULT false;

-- Only outstanding batches are true, so the sweep's lookup stays tiny.
CREATE INDEX "AIMediaJob_extraBatchPending_updatedAt_idx" ON "AIMediaJob"("extraBatchPending", "updatedAt");
