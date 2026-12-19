-- KAN-2530: durable reconciliation state for post-completion side effects (ready notice and
-- video-thumbnail setup) on completed/uncertain async media jobs. Nullable so existing rows
-- carry no outstanding work.
ALTER TABLE "AIMediaJob" ADD COLUMN "postCompletionState" TEXT;

CREATE INDEX "AIMediaJob_postCompletionState_updatedAt_idx" ON "AIMediaJob"("postCompletionState", "updatedAt");
