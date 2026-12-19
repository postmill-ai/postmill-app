-- CreateTable
-- Additive durable ledger of completed webhook side effects keyed by vendor
-- event id + effect key. Defense in depth for crashes or ledger-write failures
-- between an applied event's side effects and its `appliedAt` marker.
CREATE TABLE "PaymentEventEffect" (
    "paymentEventId" TEXT NOT NULL,
    "effectKey" TEXT NOT NULL,
    "result" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentEventEffect_pkey" PRIMARY KEY ("paymentEventId","effectKey")
);
