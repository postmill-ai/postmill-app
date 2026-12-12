-- AlterTable
ALTER TABLE "AIMediaJob" ADD COLUMN     "designId" TEXT,
ADD COLUMN     "designTarget" TEXT;

-- CreateIndex
CREATE INDEX "AIMediaJob_organizationId_designId_createdAt_idx" ON "AIMediaJob"("organizationId", "designId", "createdAt");
