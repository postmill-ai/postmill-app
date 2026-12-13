#!/usr/bin/env node
/**
 * disable-shared-undefined-login-accounts.mjs
 *
 * One-off operator tool for the shared Facebook/LinkedIn "undefined" login
 * identity incident (KAN-1511 / KAN-1608).
 *
 * Older Facebook and LinkedIn auth adapters returned `id: String(undefined)`
 * when the provider rejected the token, so every caller resolved to one shared
 * account (`providerId = 'undefined'`, often e-mail
 * `fb_undefined@facebook.login.postmill.local`). This tool:
 *
 *   1. audits every user that matches the shared-identity predicate and records
 *      its organizations, posts, channels, API keys, sessions and OAuth grants;
 *   2. with --apply, disables those users: unlinks the provider identity
 *      (providerId -> NULL), sets activated = false, disables their org
 *      memberships, and revokes sessions, API keys, OAuth and federation grants;
 *   3. with --apply, disables the FACEBOOK / LINKEDIN AuthProviderConfig rows.
 *
 * Read-only by default. Nothing is written unless --apply --yes is supplied.
 *
 * IMPORTANT — releases without the v2.0.0 identity guard:
 *   Disabling an AuthProviderConfig row (or FACEBOOK_SSO_ENABLED /
 *   LINKEDIN_SSO_ENABLED) does NOT by itself stop POST /auth/register|login
 *   from resolving a provider token: those releases never checked provider
 *   configuration before calling the adapter, and the adapters' getUser()
 *   calls the provider with the supplied token without requiring configured
 *   credentials. The code fix is #1823 (KAN-1332) for v2.0.0.
 *   Until that ships, unlinking providerId on the shared account (step 2) and
 *   keeping DISABLE_REGISTRATION=true are what make the shared identity
 *   unreachable. The tool prints the relevant env-var presence so the operator
 *   can see whether channel credentials are still loaded.
 *
 * Usage:
 *   DATABASE_URL=postgres://... node tools/db/disable-shared-undefined-login-accounts.mjs
 *   DATABASE_URL=postgres://... node tools/db/disable-shared-undefined-login-accounts.mjs \
 *     --apply --yes --evidence ./tmp/shared-identity-remediation.json \
 *     --report ./tmp/shared-identity-remediation.md
 *
 * Options:
 *   --apply                 Perform the remediation (default: read-only audit).
 *   --yes                   Required with --apply; confirms the write.
 *   --database-url <url>    Connection string (default: $DATABASE_URL).
 *   --evidence <path>       Write the JSON evidence file (mode 0600).
 *   --report <path>         Write a Markdown summary suitable for KAN-1511.
 *   --force                 Overwrite an existing evidence/report file.
 *   --allow-super-admin     Allow remediation when a match is a super admin.
 *   --max-matches <n>       Abort --apply if more than n users match (default 25).
 *   --fail-on-match         Exit 3 when the audit finds a usable match.
 *   --help                  Show this help.
 *
 * Exit codes: 0 ok; 1 runtime error; 2 usage error; 3 audit found a usable match.
 *
 * No new dependencies: `pg` is already a dependency of
 * libraries/nestjs-libraries and is hoisted to the workspace root.
 */

import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const FB_SYNTHETIC_EMAIL = 'fb_undefined@facebook.login.postmill.local';
const LI_SYNTHETIC_PREFIX = 'li_undefined@';
const LOGIN_PROVIDERS = ['FACEBOOK', 'LINKEDIN'];
const SHARED_ID_VALUES = ['', 'undefined', 'null'];

/** SQL predicate shared by the audit and the apply lock. */
const MATCH_PREDICATE = `
  (
    btrim(u."providerId") IN ('', 'undefined', 'null')
    OR lower(u.email) = '${FB_SYNTHETIC_EMAIL}'
    OR starts_with(lower(u.email), '${LI_SYNTHETIC_PREFIX}')
  )`;

const USER_SELECT = `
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
  WHERE ${MATCH_PREDICATE}`;

/** True when a provider id is one of the stringified missing identities. */
export function isSharedProviderId(value) {
  return (
    typeof value === 'string' &&
    SHARED_ID_VALUES.includes(value.trim().toLowerCase())
  );
}

/** True when the e-mail is one of the synthetic shared-identity addresses. */
export function isSyntheticSharedEmail(value) {
  if (typeof value !== 'string') return false;
  const email = value.trim().toLowerCase();
  return email === FB_SYNTHETIC_EMAIL || email.startsWith(LI_SYNTHETIC_PREFIX);
}

/**
 * A matched account is still usable when it is activated and still carries a
 * provider id. A NULL providerId cannot be resolved by getUserByProvider(), so
 * it is unlinked even though the row (and its synthetic e-mail) remains for
 * the audit trail.
 */
export function isUsableMatch(user) {
  return Boolean(user.activated) && user.providerId !== null;
}

function envPresence() {
  const names = [
    'DISABLE_REGISTRATION',
    'FACEBOOK_SSO_ENABLED',
    'FACEBOOK_APP_ID',
    'FACEBOOK_APP_SECRET',
    'LINKEDIN_SSO_ENABLED',
    'LINKEDIN_CLIENT_ID',
    'LINKEDIN_CLIENT_SECRET',
  ];
  const out = {};
  for (const name of names) {
    // Never record values: only whether the variable is set and, for the
    // boolean gates, the exact flag value (not a secret).
    const value = process.env[name];
    if (value === undefined) {
      out[name] = null;
    } else if (name.endsWith('_ENABLED') || name === 'DISABLE_REGISTRATION') {
      out[name] = value;
    } else {
      out[name] = '<set>';
    }
  }
  return out;
}

async function selectOrgs(client, userIds) {
  const { rows } = await client.query(
    `
      SELECT
        uo."userId",
        o.id,
        o.name,
        uo.disabled,
        uo."roleId",
        o."createdAt"
      FROM "UserOrganization" uo
      JOIN "Organization" o ON o.id = uo."organizationId"
      WHERE uo."userId" = ANY($1::text[])
      ORDER BY o."createdAt" ASC, o.id ASC
    `,
    [userIds],
  );
  return rows;
}

async function selectPostCounts(client, orgIds) {
  if (orgIds.length === 0) return [];
  const { rows } = await client.query(
    `
      SELECT "organizationId", count(*)::int AS count
      FROM "Post"
      WHERE "organizationId" = ANY($1::text[])
      GROUP BY "organizationId"
    `,
    [orgIds],
  );
  return rows;
}

async function selectRecentPosts(client, orgIds) {
  if (orgIds.length === 0) return [];
  const { rows } = await client.query(
    `
      SELECT *
      FROM (
        SELECT
          "organizationId",
          id,
          state::text AS state,
          "publishDate",
          "createdAt",
          "createdById",
          left(coalesce(content, ''), 160) AS excerpt,
          row_number() OVER (
            PARTITION BY "organizationId" ORDER BY "createdAt" DESC, id ASC
          ) AS rn
        FROM "Post"
        WHERE "organizationId" = ANY($1::text[])
      ) ranked
      WHERE rn <= 20
    `,
    [orgIds],
  );
  return rows;
}

async function selectIntegrations(client, orgIds) {
  if (orgIds.length === 0) return [];
  const { rows } = await client.query(
    `
      SELECT
        "organizationId",
        id,
        name,
        "providerIdentifier",
        type,
        disabled,
        "createdAt",
        "deletedAt"
      FROM "Integration"
      WHERE "organizationId" = ANY($1::text[])
      ORDER BY "createdAt" ASC, id ASC
    `,
    [orgIds],
  );
  return rows;
}

async function selectApiKeys(client, userIds) {
  const { rows } = await client.query(
    `
      SELECT
        id,
        "organizationId",
        "userId",
        name,
        prefix,
        "createdAt",
        "lastUsedAt",
        "expiresAt",
        "revokedAt"
      FROM "ApiKey"
      WHERE "userId" = ANY($1::text[])
      ORDER BY "createdAt" ASC, id ASC
    `,
    [userIds],
  );
  return rows;
}

async function selectSessions(client, userIds) {
  const { rows } = await client.query(
    `
      SELECT
        id,
        "userId",
        "createdAt",
        "lastUsedAt",
        "expiresAt",
        "revokedAt",
        "userAgent",
        ip
      FROM "Session"
      WHERE "userId" = ANY($1::text[])
      ORDER BY "createdAt" ASC, id ASC
    `,
    [userIds],
  );
  return rows;
}

async function selectOauthGrants(client, userIds) {
  const { rows } = await client.query(
    `
      SELECT
        id,
        "userId",
        "organizationId",
        "oauthAppId",
        scope,
        "createdAt",
        "tokenExpiresAt",
        "refreshTokenExpiresAt",
        "revokedAt"
      FROM "OAuthAuthorization"
      WHERE "userId" = ANY($1::text[])
      ORDER BY "createdAt" ASC, id ASC
    `,
    [userIds],
  );
  return rows;
}

async function selectFederationGrants(client, userIds) {
  const { rows } = await client.query(
    `
      SELECT
        id,
        "userId",
        "organizationId",
        "createdAt",
        "tokenExpiresAt",
        "revokedAt"
      FROM "FederationGrant"
      WHERE "userId" = ANY($1::text[])
      ORDER BY "createdAt" ASC, id ASC
    `,
    [userIds],
  );
  return rows;
}

async function selectAuthProviderConfigs(client) {
  const { rows } = await client.query(
    `
      SELECT provider::text AS provider, version, enabled, "displayName"
      FROM "AuthProviderConfig"
      WHERE provider::text = ANY($1::text[])
      ORDER BY provider::text ASC, version ASC
    `,
    [LOGIN_PROVIDERS],
  );
  return rows;
}

/**
 * Read every matching account and its activity. The caller controls the
 * transaction (audit mode wraps it READ ONLY; apply mode already holds a
 * write transaction with the user rows locked).
 */
export async function collectAudit(client, { includeEnv = true } = {}) {
  const { rows: users } = await client.query(
    `${USER_SELECT}
     ORDER BY u."createdAt" ASC, u.id ASC`,
  );

  const userIds = users.map((u) => u.id);
  const orgs = userIds.length > 0 ? await selectOrgs(client, userIds) : [];
  const orgIds = [...new Set(orgs.map((o) => o.id))];

  const postCounts =
    orgIds.length > 0 ? await selectPostCounts(client, orgIds) : [];
  const recentPosts =
    orgIds.length > 0 ? await selectRecentPosts(client, orgIds) : [];
  const integrations =
    orgIds.length > 0 ? await selectIntegrations(client, orgIds) : [];
  const apiKeys =
    userIds.length > 0 ? await selectApiKeys(client, userIds) : [];
  const sessions =
    userIds.length > 0 ? await selectSessions(client, userIds) : [];
  const oauthGrants =
    userIds.length > 0 ? await selectOauthGrants(client, userIds) : [];
  const federationGrants =
    userIds.length > 0 ? await selectFederationGrants(client, userIds) : [];

  const postCountByOrg = new Map(
    postCounts.map((p) => [p.organizationId, p.count]),
  );
  const postsByOrg = new Map();
  for (const post of recentPosts) {
    const list = postsByOrg.get(post.organizationId) ?? [];
    list.push(post);
    postsByOrg.set(post.organizationId, list);
  }
  const integrationsByOrg = new Map();
  for (const integration of integrations) {
    const list = integrationsByOrg.get(integration.organizationId) ?? [];
    list.push(integration);
    integrationsByOrg.set(integration.organizationId, list);
  }
  const orgsByUser = new Map();
  for (const org of orgs) {
    const list = orgsByUser.get(org.userId) ?? [];
    list.push(org);
    orgsByUser.set(org.userId, list);
  }
  const byUser = (rows) => {
    const map = new Map();
    for (const row of rows) {
      const list = map.get(row.userId) ?? [];
      list.push(row);
      map.set(row.userId, list);
    }
    return map;
  };
  const apiKeysByUser = byUser(apiKeys);
  const sessionsByUser = byUser(sessions);
  const oauthByUser = byUser(oauthGrants);
  const federationByUser = byUser(federationGrants);

  const matches = users.map((user) => {
    const userOrgs = orgsByUser.get(user.id) ?? [];
    return {
      user: {
        ...user,
        sharedProviderId: isSharedProviderId(user.providerId),
        syntheticEmail: isSyntheticSharedEmail(user.email),
        usable: isUsableMatch(user),
      },
      organizations: userOrgs.map((org) => ({
        ...org,
        postCount: postCountByOrg.get(org.id) ?? 0,
        recentPosts: postsByOrg.get(org.id) ?? [],
        channels: integrationsByOrg.get(org.id) ?? [],
      })),
      apiKeys: apiKeysByUser.get(user.id) ?? [],
      sessions: sessionsByUser.get(user.id) ?? [],
      oauthGrants: oauthByUser.get(user.id) ?? [],
      federationGrants: federationByUser.get(user.id) ?? [],
    };
  });

  const authProviderConfigs = await selectAuthProviderConfigs(client);
  const enabledLoginConfigs = authProviderConfigs.filter((c) => c.enabled);

  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    predicate: {
      providerIdIn: SHARED_ID_VALUES.map((v) => (v === '' ? '<empty>' : v)),
      syntheticEmails: [FB_SYNTHETIC_EMAIL, `${LI_SYNTHETIC_PREFIX}…`],
    },
    matches,
    summary: {
      matchedUsers: matches.length,
      usableUsers: matches.filter((m) => m.user.usable).length,
      organizations: orgIds.length,
      posts: postCounts.reduce((sum, p) => sum + p.count, 0),
      channels: integrations.length,
      apiKeys: apiKeys.length,
      activeApiKeys: apiKeys.filter((k) => k.revokedAt === null).length,
      sessions: sessions.length,
      activeSessions: sessions.filter((s) => s.revokedAt === null).length,
      oauthGrants: oauthGrants.length,
      activeOauthGrants: oauthGrants.filter((g) => g.revokedAt === null).length,
      federationGrants: federationGrants.length,
      activeFederationGrants: federationGrants.filter(
        (g) => g.revokedAt === null,
      ).length,
      authProviderConfigs,
      enabledLoginConfigs: enabledLoginConfigs.map(
        (c) => `${c.provider}/${c.version}`,
      ),
    },
    env: includeEnv ? envPresence() : undefined,
  };
}

function wrapInReadOnlyTransaction(client, fn, { timeoutMs = 30_000 } = {}) {
  return (async () => {
    await client.query('BEGIN');
    try {
      await client.query('SET TRANSACTION READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${Number(timeoutMs)}`);
      await client.query(
        `SET LOCAL idle_in_transaction_session_timeout = ${Number(timeoutMs)}`,
      );
      const result = await fn();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  })();
}

/** Read-only audit entry point. */
export async function runAudit(client, options = {}) {
  return wrapInReadOnlyTransaction(
    client,
    async () => {
      const report = await collectAudit(client, {
        includeEnv: options.includeEnv !== false,
      });
      return { ...report, mode: 'audit' };
    },
    options,
  );
}

function assertWritableTarget(report, options) {
  const superAdmins = report.matches.filter((m) => m.user.isSuperAdmin);
  if (superAdmins.length > 0 && !options.allowSuperAdmin) {
    throw new Error(
      `refusing --apply: ${superAdmins.length} matching account(s) are super admins ` +
        `(${superAdmins.map((m) => m.user.id).join(', ')}); re-run with --allow-super-admin only after review`,
    );
  }

  const maxMatches = options.maxMatches ?? 25;
  if (report.matches.length > maxMatches) {
    throw new Error(
      `refusing --apply: ${report.matches.length} users match, above the safety cap of ${maxMatches}; ` +
        'review the audit and raise --max-matches deliberately',
    );
  }
}

/**
 * Apply the remediation in one transaction. The matching user rows are locked
 * before any write, so a concurrent login cannot slip in between the audit and
 * the update. The transaction verifies its own result before COMMIT.
 */
export async function runApply(client, options = {}) {
  if (!options.yes) {
    throw new Error('--apply requires --yes');
  }

  return (async () => {
    await client.query('BEGIN');
    try {
      const timeoutMs = Number(options.timeoutMs ?? 30_000);
      await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
      await client.query(
        `SET LOCAL idle_in_transaction_session_timeout = ${timeoutMs}`,
      );

      // Lock every match before the snapshot, then re-read inside the lock.
      const { rows: locked } = await client.query(
        `${USER_SELECT}
         ORDER BY u.id ASC
         FOR UPDATE`,
      );
      const report = await collectAudit(client, {
        includeEnv: options.includeEnv !== false,
      });
      assertWritableTarget(report, options);

      const userIds = locked.map((u) => u.id);

      // Unlink the provider identity first: this is what removes the shared
      // getUserByProvider('undefined') hit. We deliberately keep the row (and
      // its synthetic e-mail) as evidence rather than deleting the account.
      const users = await client.query(
        `
          UPDATE "User"
          SET "providerId" = NULL,
              activated = false,
              "updatedAt" = now()
          WHERE id = ANY($1::text[])
            AND ("providerId" IS NOT NULL OR activated = true)
        `,
        [userIds],
      );

      const memberships = await client.query(
        `
          UPDATE "UserOrganization"
          SET disabled = true, "updatedAt" = now()
          WHERE "userId" = ANY($1::text[]) AND disabled = false
        `,
        [userIds],
      );

      const sessions = await client.query(
        `
          UPDATE "Session"
          SET "revokedAt" = now()
          WHERE "userId" = ANY($1::text[]) AND "revokedAt" IS NULL
        `,
        [userIds],
      );

      const apiKeys = await client.query(
        `
          UPDATE "ApiKey"
          SET "revokedAt" = now(), "updatedAt" = now()
          WHERE "userId" = ANY($1::text[]) AND "revokedAt" IS NULL
        `,
        [userIds],
      );

      const oauthGrants = await client.query(
        `
          UPDATE "OAuthAuthorization"
          SET "revokedAt" = now(), "updatedAt" = now()
          WHERE "userId" = ANY($1::text[]) AND "revokedAt" IS NULL
        `,
        [userIds],
      );

      const federationGrants = await client.query(
        `
          UPDATE "FederationGrant"
          SET "revokedAt" = now(), "updatedAt" = now()
          WHERE "userId" = ANY($1::text[]) AND "revokedAt" IS NULL
        `,
        [userIds],
      );

      const pushTokens = await client.query(
        `
          UPDATE "PushToken"
          SET active = false
          WHERE "userId" = ANY($1::text[]) AND active = true
        `,
        [userIds],
      );

      // Best-effort login-provider config disable. This removes the provider
      // from GET /auth/providers, but see the header note: on <= v1.6.0 it does
      // not stop the direct register/login path. The account unlink above is
      // the load-bearing mitigation until #1823 ships.
      const authProviderConfigs = await client.query(
        `
          UPDATE "AuthProviderConfig"
          SET enabled = false, "updatedAt" = now()
          WHERE provider::text = ANY($1::text[]) AND enabled = true
        `,
        [LOGIN_PROVIDERS],
      );

      // Verify inside the transaction: no matched account is usable any more
      // and no FACEBOOK/LINKEDIN login config remains enabled.
      const after = await collectAudit(client, {
        includeEnv: options.includeEnv !== false,
      });
      const stillUsable = after.matches.filter((m) => m.user.usable);
      if (stillUsable.length > 0) {
        throw new Error(
          `verification failed: ${stillUsable.length} account(s) remain usable ` +
            `(${stillUsable.map((m) => m.user.id).join(', ')})`,
        );
      }
      if (after.summary.enabledLoginConfigs.length > 0) {
        throw new Error(
          `verification failed: enabled login config(s) remain: ` +
            after.summary.enabledLoginConfigs.join(', '),
        );
      }

      await client.query('COMMIT');

      return {
        mode: 'apply',
        before: report,
        changes: {
          usersUnlinkedAndDeactivated: users.rowCount ?? 0,
          membershipsDisabled: memberships.rowCount ?? 0,
          sessionsRevoked: sessions.rowCount ?? 0,
          apiKeysRevoked: apiKeys.rowCount ?? 0,
          oauthGrantsRevoked: oauthGrants.rowCount ?? 0,
          federationGrantsRevoked: federationGrants.rowCount ?? 0,
          pushTokensDeactivated: pushTokens.rowCount ?? 0,
          loginConfigsDisabled: authProviderConfigs.rowCount ?? 0,
        },
        verified: {
          usableUsers: stillUsable.length,
          enabledLoginConfigs: after.summary.enabledLoginConfigs,
        },
        after,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  })();
}

function formatDate(value) {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function code(value) {
  return value === null || value === undefined ? '—' : `\`${String(value)}\``;
}

/** Render the audit/apply result as a Markdown report for KAN-1511. */
export function renderMarkdown(result) {
  // For an apply run the useful narrative is what was found *before* the
  // remediation; the verification line below uses the post-apply snapshot.
  const report = result.before ?? result;
  const lines = [];
  lines.push('# Shared “undefined” provider identity — production audit');
  lines.push('');
  lines.push(`Generated: ${formatDate(report.generatedAt)}`);
  lines.push(`Mode: ${result.mode}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Matched users: **${report.summary.matchedUsers}**`);
  lines.push(
    `- Still usable before remediation: **${report.summary.usableUsers}**`,
  );
  lines.push(`- Organizations: ${report.summary.organizations}`);
  lines.push(`- Posts: ${report.summary.posts}`);
  lines.push(`- Channels: ${report.summary.channels}`);
  lines.push(
    `- API keys: ${report.summary.apiKeys} (${report.summary.activeApiKeys} active)`,
  );
  lines.push(
    `- Sessions: ${report.summary.sessions} (${report.summary.activeSessions} active)`,
  );
  lines.push(
    `- OAuth grants: ${report.summary.oauthGrants} (${report.summary.activeOauthGrants} active)`,
  );
  lines.push(
    `- Federation grants: ${report.summary.federationGrants} (${report.summary.activeFederationGrants} active)`,
  );
  lines.push(
    `- Enabled FACEBOOK/LINKEDIN login configs: ${
      report.summary.enabledLoginConfigs.length > 0
        ? report.summary.enabledLoginConfigs.map(code).join(', ')
        : 'none'
    }`,
  );
  if (report.env) {
    lines.push('');
    lines.push('### Environment gates observed by this process');
    lines.push('');
    lines.push('| Variable | Value |');
    lines.push('| --- | --- |');
    for (const [name, value] of Object.entries(report.env)) {
      lines.push(`| ${name} | ${value === null ? 'unset' : code(value)} |`);
    }
    lines.push('');
    lines.push(
      'Only presence is recorded for credential variables; values are never written.',
    );
    lines.push('');
    lines.push(
      'On those releases, these gates do **not** block the direct provider-token register/login path. ' +
        'The provider-identity unlink is what makes the shared account unreachable until #1823 ships.',
    );
  }

  if (result.mode === 'apply' && result.changes) {
    lines.push('');
    lines.push('## Remediation applied');
    lines.push('');
    lines.push('| Action | Rows |');
    lines.push('| --- | --- |');
    for (const [name, count] of Object.entries(result.changes)) {
      lines.push(`| ${name} | ${count} |`);
    }
    lines.push('');
    lines.push(
      `Verification: ${result.verified.usableUsers} usable matched account(s) remain; ` +
        `enabled login configs: ${
          result.verified.enabledLoginConfigs.length > 0
            ? result.verified.enabledLoginConfigs.map(code).join(', ')
            : 'none'
        }.`,
    );
  }

  if (report.matches.length === 0) {
    lines.push('');
    lines.push('## Matches');
    lines.push('');
    lines.push('No user matched the shared-identity predicate.');
    return lines.join('\n') + '\n';
  }

  lines.push('');
  lines.push('## Matches');
  for (const match of report.matches) {
    const user = match.user;
    lines.push('');
    lines.push(`### ${user.email} — ${user.providerName}`);
    lines.push('');
    lines.push(`- User id: ${code(user.id)}`);
    lines.push(`- Provider id: ${code(user.providerId)}`);
    lines.push(`- Shared id: ${user.sharedProviderId ? 'yes' : 'no'}`);
    lines.push(`- Synthetic e-mail: ${user.syntheticEmail ? 'yes' : 'no'}`);
    lines.push(`- Activated: ${user.activated ? 'yes' : 'no'}`);
    lines.push(`- Super admin: ${user.isSuperAdmin ? 'yes' : 'no'}`);
    lines.push(
      `- Still usable before remediation: ${user.usable ? 'yes' : 'no'}`,
    );
    lines.push(`- Created: ${formatDate(user.createdAt)}`);
    lines.push(
      `- API keys: ${match.apiKeys.length} (${match.apiKeys.filter((k) => k.revokedAt === null).length} active)`,
    );
    lines.push(
      `- Sessions: ${match.sessions.length} (${match.sessions.filter((s) => s.revokedAt === null).length} active)`,
    );
    lines.push(
      `- OAuth grants: ${match.oauthGrants.length} (${match.oauthGrants.filter((g) => g.revokedAt === null).length} active)`,
    );
    lines.push(
      `- Federation grants: ${match.federationGrants.length} (${match.federationGrants.filter((g) => g.revokedAt === null).length} active)`,
    );

    if (match.organizations.length === 0) {
      lines.push('- Organizations: none');
    } else {
      lines.push('- Organizations:');
      for (const org of match.organizations) {
        lines.push(
          `  - ${org.name} (\`${org.id}\`) — ${org.postCount} post(s), ${org.channels.length} channel(s)` +
            `${org.disabled ? ', membership disabled' : ''}`,
        );
        for (const channel of org.channels) {
          lines.push(
            `    - channel ${channel.name} (${channel.providerIdentifier}) ` +
              `created ${formatDate(channel.createdAt)}` +
              `${channel.disabled ? ' [disabled]' : ''}`,
          );
        }
        for (const post of org.recentPosts) {
          lines.push(
            `    - post \`${post.id}\` ${post.state} ${formatDate(post.createdAt)}: ${post.excerpt || '(no content)'}`,
          );
        }
        if (org.postCount > org.recentPosts.length) {
          lines.push(
            `    - … ${org.postCount - org.recentPosts.length} older post(s) not listed (evidence JSON keeps the same cap)`,
          );
        }
      }
    }

    for (const key of match.apiKeys) {
      lines.push(
        `- API key ${key.name} \`${key.prefix}…\` created ${formatDate(key.createdAt)}, ` +
          `last used ${formatDate(key.lastUsedAt)}, ${key.revokedAt ? 'revoked' : 'ACTIVE'}`,
      );
    }
    for (const session of match.sessions) {
      lines.push(
        `- Session \`${session.id}\` created ${formatDate(session.createdAt)}, ` +
          `last used ${formatDate(session.lastUsedAt)}, ${session.revokedAt ? 'revoked' : 'ACTIVE'}`,
      );
    }
  }

  lines.push('');
  lines.push(
    'Evidence contains user agents and IP addresses; treat it as sensitive.',
  );
  return lines.join('\n') + '\n';
}

export function parseArgs(argv) {
  const options = {
    apply: false,
    yes: false,
    help: false,
    force: false,
    allowSuperAdmin: false,
    failOnMatch: false,
    maxMatches: 25,
    databaseUrl: process.env.DATABASE_URL,
    evidencePath: undefined,
    reportPath: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      return value;
    };
    switch (arg) {
      case '--apply':
        options.apply = true;
        break;
      case '--yes':
        options.yes = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--force':
        options.force = true;
        break;
      case '--allow-super-admin':
        options.allowSuperAdmin = true;
        break;
      case '--fail-on-match':
        options.failOnMatch = true;
        break;
      case '--max-matches':
        options.maxMatches = Number(next());
        if (!Number.isInteger(options.maxMatches) || options.maxMatches < 0) {
          throw new Error('--max-matches must be a non-negative integer');
        }
        break;
      case '--database-url':
        options.databaseUrl = next();
        break;
      case '--evidence':
        options.evidencePath = next();
        break;
      case '--report':
        options.reportPath = next();
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (options.apply && !options.yes) {
    throw new Error('--apply requires --yes');
  }
  return options;
}

/**
 * Validate one output target without touching the database. Throw a usage error
 * when the target already exists without --force, or when its parent directory
 * cannot be written. main() runs this before it connects, so an unusable target
 * never leaves a committed remediation without its evidence record.
 */
function preflightOutputPath(path, label, { force = false } = {}) {
  const target = resolve(path);
  if (existsSync(target) && !force) {
    throw new Error(
      `refusing to overwrite ${target}; pass --force to replace the ${label} file`,
    );
  }

  const parent = dirname(target);
  let parentStat;
  try {
    parentStat = statSync(parent);
  } catch {
    throw new Error(
      `cannot write ${label} ${target}: parent directory ${parent} does not exist`,
    );
  }
  if (!parentStat.isDirectory()) {
    throw new Error(
      `cannot write ${label} ${target}: parent path ${parent} is not a directory`,
    );
  }
  try {
    accessSync(parent, constants.W_OK);
  } catch {
    throw new Error(
      `cannot write ${label} ${target}: parent directory ${parent} is not writable`,
    );
  }

  if (existsSync(target)) {
    try {
      accessSync(target, constants.W_OK);
    } catch {
      throw new Error(
        `cannot write ${label} ${target}: ${label} file is not writable`,
      );
    }
  }
}

export function preflightOutputPaths(options = {}) {
  if (options.evidencePath) {
    preflightOutputPath(options.evidencePath, 'evidence', {
      force: options.force,
    });
  }
  if (options.reportPath) {
    preflightOutputPath(options.reportPath, 'report', { force: options.force });
  }
}

function writeEvidence(path, contents, { force = false, label } = {}) {
  preflightOutputPath(path, label, { force });
  const target = resolve(path);
  writeFileSync(target, contents, { encoding: 'utf8', mode: 0o600 });
  chmodSync(target, 0o600);
  return target;
}

function printSummary(result) {
  const report = result.after ?? result;
  console.log(
    `shared-undefined audit: ${report.summary.matchedUsers} matched, ` +
      `${report.summary.usableUsers} usable, ` +
      `${report.summary.organizations} org(s), ${report.summary.posts} post(s), ` +
      `${report.summary.channels} channel(s), ` +
      `${report.summary.apiKeys} API key(s), ${report.summary.sessions} session(s)`,
  );
  if (report.summary.enabledLoginConfigs.length > 0) {
    console.log(
      `enabled FACEBOOK/LINKEDIN login config(s): ${report.summary.enabledLoginConfigs.join(', ')}`,
    );
  }
  if (result.mode === 'apply') {
    console.log(`applied: ${JSON.stringify(result.changes)}`);
    console.log(
      `verified: ${result.verified.usableUsers} usable account(s), ` +
        `${result.verified.enabledLoginConfigs.length} enabled login config(s)`,
    );
  }
  if (report.matches.length > 0) {
    for (const match of report.matches) {
      console.log(
        `  - ${match.user.email} (${match.user.providerName}) providerId=${JSON.stringify(
          match.user.providerId,
        )} activated=${match.user.activated} usable=${match.user.usable}`,
      );
    }
  }
}

function usage() {
  console.log(`Usage: DATABASE_URL=postgres://... node tools/db/disable-shared-undefined-login-accounts.mjs [options]

Read-only by default. Requires --apply --yes to write.

Options:
  --apply                 Perform the remediation.
  --yes                   Confirm the write (required with --apply).
  --database-url <url>    Connection string (default: $DATABASE_URL).
  --evidence <path>       Write JSON evidence (mode 0600).
  --report <path>         Write the Markdown summary.
  --force                 Overwrite an existing evidence/report file.
  --allow-super-admin     Allow remediation of a matching super admin.
  --max-matches <n>       Safety cap for --apply (default 25).
  --fail-on-match         Exit 3 when the audit finds a usable match.
  --help                  Show this help.`);
}

function closeQuietly(client) {
  return client.end().catch(() => {});
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`error: ${error.message}`);
    usage();
    return 2;
  }

  if (options.help) {
    usage();
    return 0;
  }

  // Validate output targets before connecting (and before any BEGIN): an
  // existing file without --force, or an unwritable parent, is a usage error,
  // so the operator never commits a remediation and then loses its evidence.
  try {
    preflightOutputPaths(options);
  } catch (error) {
    console.error(`error: ${error.message}`);
    return 2;
  }

  if (!options.databaseUrl) {
    console.error('error: DATABASE_URL is not set (or pass --database-url)');
    return 2;
  }

  const client = new pg.Client({ connectionString: options.databaseUrl });
  try {
    await client.connect();
    const result = options.apply
      ? await runApply(client, options)
      : await runAudit(client, options);

    printSummary(result);

    if (options.evidencePath) {
      const path = writeEvidence(
        options.evidencePath,
        JSON.stringify(result, null, 2) + '\n',
        { force: options.force, label: 'evidence' },
      );
      console.log(`evidence: ${path}`);
    }
    if (options.reportPath) {
      const path = writeEvidence(options.reportPath, renderMarkdown(result), {
        force: options.force,
        label: 'report',
      });
      console.log(`report: ${path}`);
    }

    const report = result.after ?? result;
    if (
      options.failOnMatch &&
      result.mode === 'audit' &&
      report.matches.some((m) => m.user.usable)
    ) {
      return 3;
    }
    return 0;
  } catch (error) {
    console.error(`error: ${error.message}`);
    return 1;
  } finally {
    await closeQuietly(client);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().then((code) => {
    process.exitCode = code;
  });
}
