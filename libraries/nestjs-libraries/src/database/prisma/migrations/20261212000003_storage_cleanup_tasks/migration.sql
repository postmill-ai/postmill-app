-- CreateTable
CREATE TABLE "StorageCleanupTask" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "baseStorage" BOOLEAN NOT NULL DEFAULT false,
    "providerType" "StorageProviderType" NOT NULL,
    "providerVersion" TEXT NOT NULL DEFAULT 'v1',
    "credentials" TEXT,
    "region" TEXT,
    "bucket" TEXT,
    "endpoint" TEXT,
    "publicUrl" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StorageCleanupTask_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StorageCleanupTask_dedupeKey_key" ON "StorageCleanupTask"("dedupeKey");

-- CreateIndex
CREATE INDEX "StorageCleanupTask_organizationId_idx" ON "StorageCleanupTask"("organizationId");

-- CreateIndex
CREATE INDEX "StorageCleanupTask_nextAttemptAt_idx" ON "StorageCleanupTask"("nextAttemptAt");
