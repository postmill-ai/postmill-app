-- KAN-2092: persisted canonical storage-object identity keys for File rows so
-- refused save-media cleanup can check references with a bounded indexed query
-- instead of scanning every File row. Additive defaulted column keeps existing
-- rows valid; BackfillService populates them once on boot.
ALTER TABLE "File" ADD COLUMN "storageIdentityKeys" TEXT[] DEFAULT ARRAY[]::TEXT[];
