-- AlterTable
ALTER TABLE "File" ADD COLUMN     "lastUsedAt" TIMESTAMP(3),
ADD COLUMN     "usageCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "FileUsageEvent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actionId" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileUsageEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FileUsageEvent_organizationId_fileId_idx" ON "FileUsageEvent"("organizationId", "fileId");

-- CreateIndex
CREATE INDEX "FileUsageEvent_fileId_idx" ON "FileUsageEvent"("fileId");

-- CreateIndex
CREATE UNIQUE INDEX "FileUsageEvent_organizationId_actionId_key" ON "FileUsageEvent"("organizationId", "actionId");

-- CreateIndex
CREATE INDEX "File_organizationId_lastUsedAt_idx" ON "File"("organizationId", "lastUsedAt");

-- CreateIndex
CREATE INDEX "File_organizationId_usageCount_idx" ON "File"("organizationId", "usageCount");

-- AddForeignKey
ALTER TABLE "FileUsageEvent" ADD CONSTRAINT "FileUsageEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FileUsageEvent" ADD CONSTRAINT "FileUsageEvent_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File"("id") ON DELETE CASCADE ON UPDATE CASCADE;
