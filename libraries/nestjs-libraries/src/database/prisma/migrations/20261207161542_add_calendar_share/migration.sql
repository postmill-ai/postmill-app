-- CreateEnum
CREATE TYPE "CalendarShareScope" AS ENUM ('CAMPAIGN', 'BRAND', 'ALL');

-- AlterTable
ALTER TABLE "Post" ADD COLUMN     "clientApprovedAt" TIMESTAMP(3),
ADD COLUMN     "clientApprovedBy" TEXT,
ADD COLUMN     "clientChangeNote" TEXT,
ADD COLUMN     "clientChangesRequestedAt" TIMESTAMP(3),
ADD COLUMN     "clientChangesRequestedBy" TEXT;

-- CreateTable
CREATE TABLE "CalendarShare" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "scope" "CalendarShareScope" NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "campaignId" TEXT,
    "brandId" TEXT,
    "token" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "approvalsEnabled" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CalendarShare_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CalendarShare_token_key" ON "CalendarShare"("token");

-- CreateIndex
CREATE INDEX "CalendarShare_organizationId_idx" ON "CalendarShare"("organizationId");

-- CreateIndex
CREATE INDEX "CalendarShare_expiresAt_idx" ON "CalendarShare"("expiresAt");

-- CreateIndex
CREATE INDEX "CalendarShare_campaignId_idx" ON "CalendarShare"("campaignId");

-- CreateIndex
CREATE INDEX "CalendarShare_brandId_idx" ON "CalendarShare"("brandId");

-- CreateIndex
CREATE UNIQUE INDEX "CalendarShare_organizationId_scopeKey_key" ON "CalendarShare"("organizationId", "scopeKey");

-- AddForeignKey
ALTER TABLE "CalendarShare" ADD CONSTRAINT "CalendarShare_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalendarShare" ADD CONSTRAINT "CalendarShare_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalendarShare" ADD CONSTRAINT "CalendarShare_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "AIBrandProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
