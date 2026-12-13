-- CreateTable
CREATE TABLE "BrandHashtagSet" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "brandProfileId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "hashtags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BrandHashtagSet_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BrandHashtagSet_brandProfileId_name_key" ON "BrandHashtagSet"("brandProfileId", "name");

-- CreateIndex
CREATE INDEX "BrandHashtagSet_organizationId_brandProfileId_idx" ON "BrandHashtagSet"("organizationId", "brandProfileId");

-- AddForeignKey
ALTER TABLE "BrandHashtagSet" ADD CONSTRAINT "BrandHashtagSet_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BrandHashtagSet" ADD CONSTRAINT "BrandHashtagSet_brandProfileId_fkey" FOREIGN KEY ("brandProfileId") REFERENCES "AIBrandProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
