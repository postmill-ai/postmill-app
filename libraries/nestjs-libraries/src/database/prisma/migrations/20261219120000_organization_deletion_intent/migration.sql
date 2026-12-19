-- CreateTable
CREATE TABLE "OrganizationDeletionIntent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "requestedByUserId" TEXT,
    "provider" TEXT,
    "customerRef" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "vendorCanceledAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganizationDeletionIntent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationDeletionIntent_organizationId_key" ON "OrganizationDeletionIntent"("organizationId");

-- CreateIndex
CREATE INDEX "OrganizationDeletionIntent_status_idx" ON "OrganizationDeletionIntent"("status");

-- AddForeignKey
ALTER TABLE "OrganizationDeletionIntent" ADD CONSTRAINT "OrganizationDeletionIntent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
