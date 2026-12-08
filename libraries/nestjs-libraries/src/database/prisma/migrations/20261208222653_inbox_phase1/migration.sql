-- AlterTable
ALTER TABLE "SocialComment" ADD COLUMN     "handledAt" TIMESTAMP(3),
ADD COLUMN     "handledById" TEXT;

-- CreateTable
CREATE TABLE "InboxSavedReply" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "brandId" TEXT,
    "name" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdById" TEXT,
    "usageCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "InboxSavedReply_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InboxSavedReply_organizationId_idx" ON "InboxSavedReply"("organizationId");

-- CreateIndex
CREATE INDEX "InboxSavedReply_organizationId_brandId_idx" ON "InboxSavedReply"("organizationId", "brandId");

-- CreateIndex
CREATE INDEX "InboxSavedReply_deletedAt_idx" ON "InboxSavedReply"("deletedAt");

-- CreateIndex
CREATE INDEX "SocialComment_handledById_idx" ON "SocialComment"("handledById");

-- AddForeignKey
ALTER TABLE "SocialComment" ADD CONSTRAINT "SocialComment_handledById_fkey" FOREIGN KEY ("handledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxSavedReply" ADD CONSTRAINT "InboxSavedReply_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxSavedReply" ADD CONSTRAINT "InboxSavedReply_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "AIBrandProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboxSavedReply" ADD CONSTRAINT "InboxSavedReply_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
