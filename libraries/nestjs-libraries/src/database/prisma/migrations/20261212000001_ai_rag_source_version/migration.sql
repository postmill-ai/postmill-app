-- Per-source monotonic version used to order concurrent Knowledge index jobs.
CREATE TABLE "AIRagSourceVersion" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "version" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AIRagSourceVersion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AIRagSourceVersion_organizationId_sourceType_sourceId_key"
    ON "AIRagSourceVersion"("organizationId", "sourceType", "sourceId");

CREATE INDEX "AIRagSourceVersion_organizationId_idx"
    ON "AIRagSourceVersion"("organizationId");

ALTER TABLE "AIRagSourceVersion"
    ADD CONSTRAINT "AIRagSourceVersion_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
