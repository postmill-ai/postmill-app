-- Explicit proof that the account's email address was verified. `activated`
-- is not proof: non-LOCAL (OAuth) users are created activated, LOCAL users are
-- activated without an emailed link when delivery is off, and providers can
-- return no address (the user then types one). Default false for existing rows
-- because no prior assertion was stored — conservative by design.
ALTER TABLE "User" ADD COLUMN "emailVerified" BOOLEAN NOT NULL DEFAULT false;
