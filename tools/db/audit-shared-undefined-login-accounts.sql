-- Read-only audit for the shared Facebook/LinkedIn "undefined" login identity
-- (KAN-1511 / KAN-1608).
--
-- A rejected Facebook/LinkedIn token used to produce providerId = 'undefined'
-- (and the synthetic e-mail fb_undefined@facebook.login.postmill.local), so
-- every caller mapped to one shared account. Run this against production to
-- find it. It opens a READ ONLY transaction and always rolls back.
--
-- For the remediation path (unlink the identity, deactivate the account,
-- revoke sessions/API keys/OAuth grants, disable the login provider configs)
-- use the reviewed operator tool instead of hand-written UPDATEs:
--
--   DATABASE_URL=... node tools/db/disable-shared-undefined-login-accounts.mjs --apply --yes
--
-- Run inside the Postgres container, for example:
--   docker exec -i postmill-postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
--     < tools/db/audit-shared-undefined-login-accounts.sql

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL idle_in_transaction_session_timeout = '30s';

\echo '=== Matching users ==='
SELECT
  u.id,
  u.email,
  u."providerName"::text AS "providerName",
  u."providerId",
  u.activated,
  u."isSuperAdmin",
  u."createdAt",
  u."updatedAt"
FROM "User" u
WHERE (
  btrim(u."providerId") IN ('', 'undefined', 'null')
  OR lower(u.email) = 'fb_undefined@facebook.login.postmill.local'
  OR starts_with(lower(u.email), 'li_undefined@')
)
ORDER BY u."createdAt" ASC, u.id ASC;

\echo '=== Organizations, memberships and activity for those users ==='
WITH targets AS (
  SELECT u.id
  FROM "User" u
  WHERE (
    btrim(u."providerId") IN ('', 'undefined', 'null')
    OR lower(u.email) = 'fb_undefined@facebook.login.postmill.local'
    OR starts_with(lower(u.email), 'li_undefined@')
  )
)
SELECT
  u.id AS "userId",
  u.email,
  o.id AS "organizationId",
  o.name AS "organizationName",
  uo.disabled AS "membershipDisabled",
  (SELECT count(*) FROM "Post" p WHERE p."organizationId" = o.id) AS posts,
  (SELECT count(*) FROM "Integration" i WHERE i."organizationId" = o.id) AS channels,
  (SELECT count(*) FROM "ApiKey" k WHERE k."userId" = u.id) AS "apiKeys",
  (SELECT count(*) FROM "Session" s WHERE s."userId" = u.id AND s."revokedAt" IS NULL) AS "activeSessions",
  (SELECT count(*) FROM "OAuthAuthorization" a WHERE a."userId" = u.id AND a."revokedAt" IS NULL) AS "activeOauthGrants",
  (SELECT count(*) FROM "FederationGrant" f WHERE f."userId" = u.id AND f."revokedAt" IS NULL) AS "activeFederationGrants"
FROM targets t
JOIN "User" u ON u.id = t.id
LEFT JOIN "UserOrganization" uo ON uo."userId" = u.id
LEFT JOIN "Organization" o ON o.id = uo."organizationId"
ORDER BY u."createdAt" ASC, o."createdAt" ASC;

\echo '=== FACEBOOK / LINKEDIN login provider configs ==='
SELECT provider::text AS provider, version, enabled, "displayName"
FROM "AuthProviderConfig"
WHERE provider::text IN ('FACEBOOK', 'LINKEDIN')
ORDER BY provider::text ASC, version ASC;

ROLLBACK;
