-- AlterTable
ALTER TABLE "AIMediaJob" ADD COLUMN "idempotencyKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "AIMediaJob_organizationId_idempotencyKey_key" ON "AIMediaJob"("organizationId", "idempotencyKey");
