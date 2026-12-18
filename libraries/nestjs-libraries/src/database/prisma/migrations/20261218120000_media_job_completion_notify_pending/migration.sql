-- §3.1 crash-recovery: durable marker for a completed job whose success notification
-- still needs to be delivered. Defaulted so the migration is safe on the live table.
ALTER TABLE "AIMediaJob" ADD COLUMN "completionNotifyPending" BOOLEAN NOT NULL DEFAULT false;

-- Only jobs with an outstanding success notification are true, so the sweep lookup stays tiny.
CREATE INDEX "AIMediaJob_completionNotifyPending_updatedAt_idx" ON "AIMediaJob"("completionNotifyPending", "updatedAt");
