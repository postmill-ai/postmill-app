ALTER TABLE "OAuthAuthorization" ADD COLUMN "previousRefreshToken" TEXT;

CREATE INDEX "OAuthAuthorization_previousRefreshToken_idx" ON "OAuthAuthorization"("previousRefreshToken");
