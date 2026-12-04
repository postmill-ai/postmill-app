-- CreateTable
CREATE TABLE "TemplateStoreRegistration" (
    "id" TEXT NOT NULL,
    "storeOrigin" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "apiBase" TEXT NOT NULL,
    "authorizationEndpoint" TEXT NOT NULL,
    "tokenEndpoint" TEXT NOT NULL,
    "revocationEndpoint" TEXT NOT NULL,
    "registrationEndpoint" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "clientSecretEnc" TEXT NOT NULL,
    "registrationTokenEnc" TEXT NOT NULL,
    "registrationClientUri" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    "softwareVersion" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TemplateStoreRegistration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TemplateStorePairing" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "storeAccountId" TEXT NOT NULL,
    "storeAccountName" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    "accessTokenEnc" TEXT NOT NULL,
    "refreshTokenEnc" TEXT NOT NULL,
    "accessTokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "rotationVersion" INTEGER NOT NULL DEFAULT 0,
    "needsRepair" BOOLEAN NOT NULL DEFAULT false,
    "repairReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TemplateStorePairing_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TemplateStoreRegistration_storeOrigin_key" ON "TemplateStoreRegistration"("storeOrigin");

-- CreateIndex
CREATE UNIQUE INDEX "TemplateStoreRegistration_clientId_key" ON "TemplateStoreRegistration"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "TemplateStorePairing_organizationId_key" ON "TemplateStorePairing"("organizationId");

-- CreateIndex
CREATE INDEX "TemplateStorePairing_organizationId_needsRepair_idx" ON "TemplateStorePairing"("organizationId", "needsRepair");

-- AddForeignKey
ALTER TABLE "TemplateStorePairing" ADD CONSTRAINT "TemplateStorePairing_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
