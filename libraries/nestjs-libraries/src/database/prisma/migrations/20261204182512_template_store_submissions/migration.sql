-- CreateTable
CREATE TABLE "TemplateStoreSubmission" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "designId" TEXT,
    "submittedByUserId" TEXT NOT NULL,
    "sourceName" TEXT NOT NULL,
    "sourceDoc" JSONB NOT NULL,
    "metadataJson" TEXT NOT NULL,
    "sellerAgreementVersion" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "storeTemplateId" TEXT,
    "archivePath" TEXT,
    "archiveSha256" TEXT,
    "archiveBytes" INTEGER NOT NULL DEFAULT 0,
    "listingJson" JSONB,
    "listingEnrichedAt" TIMESTAMP(3),
    "renders" JSONB NOT NULL DEFAULT '[]',
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TemplateStoreSubmission_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TemplateStoreSubmission_organizationId_designId_createdAt_idx" ON "TemplateStoreSubmission"("organizationId", "designId", "createdAt");

-- CreateIndex
CREATE INDEX "TemplateStoreSubmission_status_updatedAt_idx" ON "TemplateStoreSubmission"("status", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "TemplateStoreSubmission_organizationId_idempotencyKey_key" ON "TemplateStoreSubmission"("organizationId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "TemplateStoreSubmission" ADD CONSTRAINT "TemplateStoreSubmission_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TemplateStoreSubmission" ADD CONSTRAINT "TemplateStoreSubmission_designId_fkey" FOREIGN KEY ("designId") REFERENCES "Design"("id") ON DELETE SET NULL ON UPDATE CASCADE;
