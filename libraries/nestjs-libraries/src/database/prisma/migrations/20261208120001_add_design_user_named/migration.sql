-- AlterTable
ALTER TABLE "Design" ADD COLUMN     "isUserNamed" BOOLEAN NOT NULL DEFAULT false;

-- Backfill: any design that was already renamed from the legacy default is treated as user-named.
UPDATE "Design" SET "isUserNamed" = true WHERE name != 'Untitled Design';
