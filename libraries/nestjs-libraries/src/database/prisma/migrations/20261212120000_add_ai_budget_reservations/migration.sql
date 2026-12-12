-- In-flight AI budget admission leases (KAN-1160). Additive only.
CREATE TABLE "AIBudgetReservation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "provider" TEXT,
    "scope" TEXT NOT NULL,
    "amountUsd" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AIBudgetReservation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AIBudgetReservation_organizationId_provider_expiresAt_idx"
    ON "AIBudgetReservation"("organizationId", "provider", "expiresAt");

CREATE INDEX "AIBudgetReservation_expiresAt_idx"
    ON "AIBudgetReservation"("expiresAt");

ALTER TABLE "AIBudgetReservation"
    ADD CONSTRAINT "AIBudgetReservation_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
