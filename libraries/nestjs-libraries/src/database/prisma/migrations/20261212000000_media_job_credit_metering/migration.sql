-- AlterTable
ALTER TABLE "AIMediaJob" ADD COLUMN "creditDueAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Credits" ADD COLUMN "jobId" TEXT;

-- CreateIndex
CREATE INDEX "AIMediaJob_status_creditDueAt_idx" ON "AIMediaJob"("status", "creditDueAt");

-- CreateIndex
CREATE UNIQUE INDEX "Credits_jobId_type_key" ON "Credits"("jobId", "type");
