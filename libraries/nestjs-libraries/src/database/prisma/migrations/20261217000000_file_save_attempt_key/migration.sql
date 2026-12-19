-- AlterTable
ALTER TABLE "File" ADD COLUMN "saveAttemptKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "File_organizationId_saveAttemptKey_key" ON "File"("organizationId", "saveAttemptKey");
