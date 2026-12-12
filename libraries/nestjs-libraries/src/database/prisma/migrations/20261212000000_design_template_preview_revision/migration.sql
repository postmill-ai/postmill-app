-- AlterTable
-- Additive, defaulted column: existing templates start at revision 0 and their
-- in-flight previews (which carry no revision) are treated as stale.
ALTER TABLE "DesignTemplate" ADD COLUMN "previewRevision" INTEGER NOT NULL DEFAULT 0;
