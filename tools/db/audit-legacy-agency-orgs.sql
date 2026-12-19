-- KAN-807: READ-ONLY audit of lifetime AGENCY organizations that may have been
-- created through the legacy unauthenticated POST /enterprise/create-user path.
--
-- This file contains SELECT statements only. It opens a READ ONLY transaction and
-- ends with ROLLBACK, so it cannot modify data even when run with psql.
--
-- Run against production (or a replica) as an authorized operator:
--   (umask 077; psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -f tools/db/audit-legacy-agency-orgs.sql > legacy-agency-audit.txt)
--
-- Or use the JSON evidence runner:
--   DATABASE_URL=... node tools/db/audit-legacy-agency-orgs.mjs \
--     --output ./legacy-agency-audit.json
--
-- Any cleanup (disabling/deleting organizations, revoking sessions, rotating secrets)
-- requires a separately reviewed remediation plan. Do not add writes to this file.

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '120s';
SET LOCAL idle_in_transaction_session_timeout = '300s';

SELECT
  'audit_context' AS report,
  current_database() AS database,
  current_user AS database_user,
  now() AS audited_at,
  current_setting('transaction_read_only') AS transaction_read_only,
  current_setting('server_version') AS server_version;

-- Report 1: every non-deleted lifetime AGENCY subscription. Rows flagged
-- `undefined_provisioning_alias` are the direct artifacts of the legacy endpoint
-- accepting a token that did not carry a real saasName. Rows flagged
-- `legacy_provisioning_fingerprint` are candidates that must be compared with the
-- operator's list of legitimate enterprise provisioning records.
WITH agency_subscriptions AS (
  SELECT
    o.id                        AS organization_id,
    o.name                      AS organization_name,
    o."createdAt"               AS organization_created_at,
    o."isTrailing"              AS organization_is_trailing,
    s.id                        AS subscription_id,
    s.provider                  AS subscription_provider,
    s.period                    AS subscription_period,
    s."totalChannels"           AS subscription_total_channels,
    s."createdAt"               AS subscription_created_at,
    s."deletedAt"               AS subscription_deleted_at
  FROM "Organization" o
  JOIN "Subscription" s ON s."organizationId" = o.id
  WHERE s."subscriptionTier" = 'AGENCY'
    AND s."isLifetime" = TRUE
),
agency_users AS (
  SELECT
    a.organization_id,
    a.subscription_deleted_at,
    u.id                        AS user_id,
    u.email                     AS email,
    u."createdAt"               AS user_created_at,
    u.activated                 AS user_activated,
    uo.disabled                 AS membership_disabled,
    r.key                       AS role_key,
    strpos(split_part(u.email, '@', 1), '+') AS plus_position
  FROM agency_subscriptions a
  LEFT JOIN "UserOrganization" uo ON uo."organizationId" = a.organization_id
  LEFT JOIN "User" u ON u.id = uo."userId"
  LEFT JOIN "AppRole" r ON r.id = uo."roleId"
),
user_rollup AS (
  SELECT
    organization_id,
    count(user_id)::int AS user_count,
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'userId', user_id,
          'email', email,
          'emailLocalPart', split_part(email, '@', 1),
          'emailDomain', split_part(email, '@', 2),
          'userCreatedAt', user_created_at,
          'activated', user_activated,
          'membershipDisabled', membership_disabled,
          'roleKey', role_key
        )
        ORDER BY user_created_at, user_id
      ) FILTER (WHERE user_id IS NOT NULL),
      '[]'::jsonb
    ) AS users,
    COALESCE(bool_or(lower(email) LIKE '%+undefined@%'), FALSE) AS has_undefined_alias,
    COALESCE(bool_or(lower(email) LIKE 'undefined+%@postmill.ai'), FALSE) AS has_undefined_fallback,
    COALESCE(bool_or(plus_position > 0), FALSE) AS has_plus_alias
  FROM agency_users
  GROUP BY organization_id
)
SELECT
  'legacy_lifetime_agency_candidates' AS report,
  a.organization_id,
  a.organization_name,
  a.organization_created_at,
  a.organization_is_trailing,
  a.subscription_id,
  a.subscription_provider,
  a.subscription_period,
  a.subscription_total_channels,
  a.subscription_created_at,
  COALESCE(ur.user_count, 0) AS user_count,
  COALESCE(ur.users, '[]'::jsonb) AS users,
  NULLIF(split_part(a.organization_name, '###', 2), '') AS provisioning_id,
  CASE
    WHEN COALESCE(ur.has_undefined_alias, FALSE)
      OR COALESCE(ur.has_undefined_fallback, FALSE) THEN 'critical'
    WHEN a.organization_name LIKE '%###%'
      OR (a.subscription_total_channels = 1000000 AND a.subscription_period = 'YEARLY') THEN 'high'
    ELSE 'review'
  END AS risk_level,
  ARRAY_REMOVE(ARRAY[
    CASE WHEN a.organization_name LIKE '%###%' THEN 'legacy_provisioning_name_suffix' END,
    CASE WHEN a.subscription_total_channels = 1000000 AND a.subscription_period = 'YEARLY'
         THEN 'legacy_limit_fingerprint' END,
    CASE WHEN a.organization_is_trailing = FALSE THEN 'non_trailing_organization' END,
    CASE WHEN COALESCE(ur.has_undefined_alias, FALSE) OR COALESCE(ur.has_undefined_fallback, FALSE)
         THEN 'undefined_provisioning_alias' END,
    CASE WHEN COALESCE(ur.has_undefined_fallback, FALSE) THEN 'undefined_fallback_email' END,
    CASE WHEN COALESCE(ur.has_plus_alias, FALSE) THEN 'plus_alias_email' END,
    CASE WHEN COALESCE(ur.user_count, 0) = 0 THEN 'no_users' END
  ], NULL) AS risk_flags
FROM agency_subscriptions a
LEFT JOIN user_rollup ur ON ur.organization_id = a.organization_id
WHERE a.subscription_deleted_at IS NULL
ORDER BY risk_level, a.organization_created_at, a.organization_id;

-- Report 2: email alias patterns across non-deleted lifetime AGENCY users. Any
-- `+undefined` pattern is an exploit artifact. Other aliases are listed so the
-- operator can spot unexpected saasName values outside the expected tenant list.
WITH agency_subscriptions AS (
  SELECT
    o.id AS organization_id,
    s."deletedAt" AS subscription_deleted_at
  FROM "Organization" o
  JOIN "Subscription" s ON s."organizationId" = o.id
  WHERE s."subscriptionTier" = 'AGENCY'
    AND s."isLifetime" = TRUE
),
agency_users AS (
  SELECT
    a.organization_id,
    a.subscription_deleted_at,
    u.id AS user_id,
    u.email AS email,
    u."createdAt" AS user_created_at,
    split_part(u.email, '@', 1) AS local_part,
    strpos(split_part(u.email, '@', 1), '+') AS plus_position
  FROM agency_subscriptions a
  JOIN "UserOrganization" uo ON uo."organizationId" = a.organization_id
  JOIN "User" u ON u.id = uo."userId"
  WHERE a.subscription_deleted_at IS NULL
)
SELECT
  'email_pattern_distribution' AS report,
  CASE
    WHEN lower(au.email) LIKE 'undefined+%@postmill.ai' THEN 'undefined+<random>@postmill.ai'
    WHEN au.plus_position > 0
      THEN '+' || lower(substring(au.local_part FROM au.plus_position + 1)) || '@' || lower(split_part(au.email, '@', 2))
    ELSE '(no plus tag)'
  END AS email_pattern,
  lower(split_part(au.email, '@', 2)) AS email_domain,
  count(*)::int AS user_count,
  count(DISTINCT au.organization_id)::int AS organization_count,
  min(au.user_created_at) AS first_user_created_at,
  max(au.user_created_at) AS last_user_created_at,
  bool_or(lower(au.email) LIKE '%+undefined@%' OR lower(au.email) LIKE 'undefined+%@postmill.ai') AS includes_undefined
FROM agency_users au
GROUP BY 2, 3
ORDER BY includes_undefined DESC, user_count DESC, email_pattern;

-- Report 3: soft-deleted lifetime AGENCY subscriptions. These are outside the
-- active entitlement surface but can be evidence of an earlier cleanup; review
-- them for completeness and preserve the rows until remediation is approved.
WITH agency_subscriptions AS (
  SELECT
    o.id                        AS organization_id,
    o.name                      AS organization_name,
    o."createdAt"               AS organization_created_at,
    o."isTrailing"              AS organization_is_trailing,
    s.id                        AS subscription_id,
    s."deletedAt"               AS subscription_deleted_at
  FROM "Organization" o
  JOIN "Subscription" s ON s."organizationId" = o.id
  WHERE s."subscriptionTier" = 'AGENCY'
    AND s."isLifetime" = TRUE
    AND s."deletedAt" IS NOT NULL
),
agency_users AS (
  SELECT
    a.organization_id,
    u.id AS user_id,
    u.email AS email,
    u."createdAt" AS user_created_at,
    strpos(split_part(u.email, '@', 1), '+') AS plus_position
  FROM agency_subscriptions a
  LEFT JOIN "UserOrganization" uo ON uo."organizationId" = a.organization_id
  LEFT JOIN "User" u ON u.id = uo."userId"
),
user_rollup AS (
  SELECT
    organization_id,
    count(user_id)::int AS user_count,
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'userId', user_id,
          'email', email,
          'userCreatedAt', user_created_at
        )
        ORDER BY user_created_at, user_id
      ) FILTER (WHERE user_id IS NOT NULL),
      '[]'::jsonb
    ) AS users,
    COALESCE(bool_or(lower(email) LIKE '%+undefined@%'), FALSE) AS has_undefined_alias,
    COALESCE(bool_or(lower(email) LIKE 'undefined+%@postmill.ai'), FALSE) AS has_undefined_fallback,
    COALESCE(bool_or(plus_position > 0), FALSE) AS has_plus_alias
  FROM agency_users
  GROUP BY organization_id
)
SELECT
  'soft_deleted_lifetime_agency' AS report,
  a.organization_id,
  a.organization_name,
  a.organization_created_at,
  a.organization_is_trailing,
  a.subscription_id,
  a.subscription_deleted_at,
  COALESCE(ur.user_count, 0) AS user_count,
  COALESCE(ur.users, '[]'::jsonb) AS users,
  CASE
    WHEN COALESCE(ur.has_undefined_alias, FALSE)
      OR COALESCE(ur.has_undefined_fallback, FALSE) THEN 'critical'
    WHEN a.organization_name LIKE '%###%' THEN 'high'
    ELSE 'review'
  END AS risk_level,
  ARRAY_REMOVE(ARRAY[
    CASE WHEN a.organization_name LIKE '%###%' THEN 'legacy_provisioning_name_suffix' END,
    CASE WHEN COALESCE(ur.has_undefined_alias, FALSE) OR COALESCE(ur.has_undefined_fallback, FALSE)
         THEN 'undefined_provisioning_alias' END,
    CASE WHEN COALESCE(ur.has_undefined_fallback, FALSE) THEN 'undefined_fallback_email' END,
    CASE WHEN COALESCE(ur.has_plus_alias, FALSE) THEN 'plus_alias_email' END,
    CASE WHEN COALESCE(ur.user_count, 0) = 0 THEN 'no_users' END
  ], NULL) AS risk_flags
FROM agency_subscriptions a
LEFT JOIN user_rollup ur ON ur.organization_id = a.organization_id
ORDER BY risk_level, a.organization_created_at, a.organization_id;

ROLLBACK;
