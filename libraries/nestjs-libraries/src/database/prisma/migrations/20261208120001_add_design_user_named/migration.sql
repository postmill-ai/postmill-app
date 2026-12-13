-- AlterTable
-- Postgres 11+ stores a constant default as metadata, so this does not rewrite
-- the table. Existing rows read `true` (they were either renamed or are the
-- legacy "Untitled Design" rows that the sweep still matches by name), and new
-- rows get `false` from the default reset below.
ALTER TABLE "Design" ADD COLUMN     "isUserNamed" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Design" ALTER COLUMN "isUserNamed" SET DEFAULT false;
