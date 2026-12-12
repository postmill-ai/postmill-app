-- Federation deployments must hold exactly ONE signing identity. The row id is an
-- independent random UUID and `kid` is unique per generated key, so two replicas
-- serving their first JWKS/token request concurrently both used to insert
-- successfully with different keys — each process then signed and advertised its
-- own key. Anchor every insert on a single fixed unique key so the loser collides
-- and adopts the winner's row instead.

ALTER TABLE "InstanceIdentity" ADD COLUMN "singletonKey" TEXT;

-- Existing deployments may already hold divergent rows from that race. Keep the
-- oldest identity as the singleton (deterministic, and the one most likely already
-- cached by running replicas). Any other rows keep NULL and are ignored by readers;
-- NULLs do not collide in a unique index, so this is safe on any row count.
UPDATE "InstanceIdentity"
SET "singletonKey" = 'instance'
WHERE "id" = (
  SELECT "id"
  FROM "InstanceIdentity"
  ORDER BY "createdAt" ASC, "id" ASC
  LIMIT 1
);

-- Default for inserts from a replica still running the previous release during a
-- rolling deploy — it does not know the column, so the DB fills it in and the
-- insert collides with an identity that already exists.
ALTER TABLE "InstanceIdentity" ALTER COLUMN "singletonKey" SET DEFAULT 'instance';

CREATE UNIQUE INDEX "InstanceIdentity_singletonKey_key" ON "InstanceIdentity"("singletonKey");
