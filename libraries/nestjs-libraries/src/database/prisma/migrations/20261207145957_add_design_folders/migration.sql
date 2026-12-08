-- AlterTable
ALTER TABLE "Design" ADD COLUMN     "folderId" TEXT;

-- AddForeignKey
ALTER TABLE "Design" ADD CONSTRAINT "Design_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "FileFolder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
