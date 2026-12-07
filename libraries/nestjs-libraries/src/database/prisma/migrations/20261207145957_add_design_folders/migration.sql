-- AlterTable
ALTER TABLE "Design" ADD COLUMN     "folderId" TEXT;

-- CreateIndex
CREATE INDEX "Design_folderId_idx" ON "Design"("folderId");

-- AddForeignKey
ALTER TABLE "Design" ADD CONSTRAINT "Design_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "FileFolder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
