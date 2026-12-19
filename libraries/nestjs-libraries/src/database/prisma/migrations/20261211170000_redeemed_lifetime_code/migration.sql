-- A redeemed lifetime code must stay used forever, including after its
-- organization is deleted. This table records every code ever redeemed. It has
-- no organization link, so deleting the org cannot free the code.
CREATE TABLE "RedeemedLifetimeCode" (
    "code" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RedeemedLifetimeCode_pkey" PRIMARY KEY ("code")
);

-- Backfill codes redeemed before this table existed. Keep the earliest
-- redemption time per code; duplicate legacy rows already minted their grants.
INSERT INTO "RedeemedLifetimeCode" ("code", "createdAt")
SELECT "code", MIN("createdAt")
FROM "UsedCodes"
GROUP BY "code"
ON CONFLICT ("code") DO NOTHING;
