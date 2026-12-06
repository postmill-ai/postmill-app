-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "pausedAt" TIMESTAMP(3),
ADD COLUMN     "pausedById" TEXT;

-- AlterTable
ALTER TABLE "Post" ADD COLUMN     "pausedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Post_pausedAt_idx" ON "Post"("pausedAt");

-- AddForeignKey
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_pausedById_fkey" FOREIGN KEY ("pausedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
