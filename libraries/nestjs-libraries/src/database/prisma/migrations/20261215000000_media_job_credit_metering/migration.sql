-- AlterTable
ALTER TABLE "AIMediaJob" ADD COLUMN "creditDueAt" TIMESTAMP(3);

-- AlterTable
-- jobId is NULL on every existing Credits row, so multiple NULL rows remain
-- valid under the unique constraint; adding it as a table constraint also
-- satisfies the schema guard's existing-table data pre-check.
ALTER TABLE "Credits"
  ADD COLUMN "jobId" TEXT,
  ADD CONSTRAINT "Credits_jobId_type_key" UNIQUE ("jobId", "type");

-- CreateIndex
CREATE INDEX "AIMediaJob_status_creditDueAt_idx" ON "AIMediaJob"("status", "creditDueAt");
