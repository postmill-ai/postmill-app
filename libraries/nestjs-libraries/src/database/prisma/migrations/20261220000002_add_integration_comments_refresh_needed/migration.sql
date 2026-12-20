-- AlterTable
ALTER TABLE "Integration" ADD COLUMN     "commentsRefreshNeeded" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "Integration_commentsRefreshNeeded_idx" ON "Integration"("commentsRefreshNeeded");
