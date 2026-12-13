#!/usr/bin/env node
/**
 * Tests for the shared "undefined" login-identity operator tool.
 *
 * Unit tests always run. The integration suite runs only when
 * TEST_DATABASE_URL points at a disposable Postgres database; it creates a
 * throwaway schema, seeds the minimum tables the tool reads/writes, and drops
 * the schema at the end. It never uses DATABASE_URL, so a production shell
 * cannot accidentally run it.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import {
  isSharedProviderId,
  isSyntheticSharedEmail,
  isUsableMatch,
  main,
  parseArgs,
  preflightOutputPaths,
  renderMarkdown,
  runApply,
  runAudit,
} from './disable-shared-undefined-login-accounts.mjs';

test('isSharedProviderId recognises the stringified missing identities', () => {
  for (const value of ['', 'undefined', ' null ', 'UNDEFINED']) {
    assert.equal(isSharedProviderId(value), true, value);
  }
  for (const value of [null, undefined, 'undefined-ish', 'abc', 0]) {
    assert.equal(isSharedProviderId(value), false, String(value));
  }
});

test('isSyntheticSharedEmail recognises the FB/LI synthetic addresses', () => {
  assert.equal(
    isSyntheticSharedEmail('fb_undefined@facebook.login.postmill.local'),
    true,
  );
  assert.equal(
    isSyntheticSharedEmail('FB_UNDEFINED@FACEBOOK.LOGIN.POSTMILL.LOCAL'),
    true,
  );
  assert.equal(isSyntheticSharedEmail('li_undefined@example.com'), true);
  assert.equal(isSyntheticSharedEmail('person@example.com'), false);
  assert.equal(isSyntheticSharedEmail(null), false);
});

test('isUsableMatch requires an activated account with a provider id', () => {
  assert.equal(
    isUsableMatch({ activated: true, providerId: 'undefined' }),
    true,
  );
  assert.equal(isUsableMatch({ activated: true, providerId: null }), false);
  assert.equal(
    isUsableMatch({ activated: false, providerId: 'undefined' }),
    false,
  );
});

test('parseArgs defaults to a read-only audit', () => {
  const options = parseArgs([]);
  assert.equal(options.apply, false);
  assert.equal(options.yes, false);
  assert.equal(options.maxMatches, 25);
  assert.equal(options.allowSuperAdmin, false);
});

test('parseArgs refuses --apply without --yes', () => {
  assert.throws(() => parseArgs(['--apply']), /--apply requires --yes/);
});

test('parseArgs refuses unknown arguments and bad caps', () => {
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.throws(
    () => parseArgs(['--max-matches', '-1']),
    /non-negative integer/,
  );
  assert.throws(
    () => parseArgs(['--max-matches', 'abc']),
    /non-negative integer/,
  );
});

test('documented remediation outputs do not collide with the audit files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kan1608-outputs-'));
  const auditEvidence = join(dir, 'shared-identity-audit.json');
  const auditReport = join(dir, 'shared-identity-audit.md');
  writeFileSync(auditEvidence, 'audit evidence');
  writeFileSync(auditReport, 'audit report');

  try {
    // The documented audit step already wrote these files, so reusing the same
    // names without --force is a usage error detected before connecting.
    assert.throws(
      () =>
        preflightOutputPaths({
          evidencePath: auditEvidence,
          reportPath: auditReport,
        }),
      /refusing to overwrite/,
    );

    // The documented remediation step uses fresh names, so it passes preflight
    // immediately after the audit without needing --force.
    assert.doesNotThrow(() =>
      preflightOutputPaths({
        evidencePath: join(dir, 'shared-identity-remediation.json'),
        reportPath: join(dir, 'shared-identity-remediation.md'),
      }),
    );

    // --force remains the explicit override for reusing existing paths.
    assert.doesNotThrow(() =>
      preflightOutputPaths({
        evidencePath: auditEvidence,
        reportPath: auditReport,
        force: true,
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderMarkdown reports an empty audit clearly', () => {
  const markdown = renderMarkdown({
    mode: 'audit',
    generatedAt: '2026-12-12T00:00:00.000Z',
    readOnly: true,
    matches: [],
    summary: {
      matchedUsers: 0,
      usableUsers: 0,
      organizations: 0,
      posts: 0,
      channels: 0,
      apiKeys: 0,
      activeApiKeys: 0,
      sessions: 0,
      activeSessions: 0,
      oauthGrants: 0,
      activeOauthGrants: 0,
      federationGrants: 0,
      activeFederationGrants: 0,
      authProviderConfigs: [],
      enabledLoginConfigs: [],
    },
    env: undefined,
  });
  assert.match(markdown, /Matched users: \*\*0\*\*/);
  assert.match(markdown, /No user matched/);
});

// Minimum schema the operator tool reads/writes. Each integration test creates
// its own throwaway schema so cases cannot leak state into each other.
const SCHEMA_DDL = `
      CREATE TABLE "Organization" (
        id text PRIMARY KEY,
        name text NOT NULL,
        "createdAt" timestamp(3) NOT NULL DEFAULT now()
      );
      CREATE TABLE "User" (
        id text PRIMARY KEY,
        email text NOT NULL,
        "providerName" text NOT NULL,
        "providerId" text,
        activated boolean NOT NULL DEFAULT true,
        "isSuperAdmin" boolean NOT NULL DEFAULT false,
        "createdAt" timestamp(3) NOT NULL DEFAULT now(),
        "updatedAt" timestamp(3) NOT NULL DEFAULT now()
      );
      CREATE TABLE "UserOrganization" (
        id text PRIMARY KEY,
        "userId" text NOT NULL,
        "organizationId" text NOT NULL,
        disabled boolean NOT NULL DEFAULT false,
        "roleId" text,
        "createdAt" timestamp(3) NOT NULL DEFAULT now(),
        "updatedAt" timestamp(3) NOT NULL DEFAULT now()
      );
      CREATE TABLE "Integration" (
        id text PRIMARY KEY,
        "organizationId" text NOT NULL,
        name text NOT NULL,
        "providerIdentifier" text NOT NULL,
        type text NOT NULL,
        disabled boolean NOT NULL DEFAULT false,
        "createdAt" timestamp(3) NOT NULL DEFAULT now(),
        "deletedAt" timestamp(3)
      );
      CREATE TABLE "Post" (
        id text PRIMARY KEY,
        "organizationId" text NOT NULL,
        state text NOT NULL,
        "publishDate" timestamp(3) NOT NULL,
        "createdAt" timestamp(3) NOT NULL DEFAULT now(),
        "createdById" text,
        content text
      );
      CREATE TABLE "ApiKey" (
        id text PRIMARY KEY,
        "organizationId" text NOT NULL,
        "userId" text NOT NULL,
        name text NOT NULL,
        prefix text NOT NULL,
        "createdAt" timestamp(3) NOT NULL DEFAULT now(),
        "lastUsedAt" timestamp(3),
        "expiresAt" timestamp(3),
        "revokedAt" timestamp(3),
        "updatedAt" timestamp(3) NOT NULL DEFAULT now()
      );
      CREATE TABLE "Session" (
        id text PRIMARY KEY,
        "userId" text NOT NULL,
        "createdAt" timestamp(3) NOT NULL DEFAULT now(),
        "lastUsedAt" timestamp(3) NOT NULL DEFAULT now(),
        "expiresAt" timestamp(3) NOT NULL,
        "revokedAt" timestamp(3),
        "userAgent" text,
        ip text
      );
      CREATE TABLE "OAuthAuthorization" (
        id text PRIMARY KEY,
        "userId" text NOT NULL,
        "organizationId" text NOT NULL,
        "oauthAppId" text NOT NULL,
        scope text,
        "createdAt" timestamp(3) NOT NULL DEFAULT now(),
        "tokenExpiresAt" timestamp(3),
        "refreshTokenExpiresAt" timestamp(3),
        "revokedAt" timestamp(3),
        "updatedAt" timestamp(3) NOT NULL DEFAULT now()
      );
      CREATE TABLE "FederationGrant" (
        id text PRIMARY KEY,
        "userId" text NOT NULL,
        "organizationId" text NOT NULL,
        "createdAt" timestamp(3) NOT NULL DEFAULT now(),
        "tokenExpiresAt" timestamp(3),
        "revokedAt" timestamp(3),
        "updatedAt" timestamp(3) NOT NULL DEFAULT now()
      );
      CREATE TABLE "PushToken" (
        id text PRIMARY KEY,
        "userId" text NOT NULL,
        active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE "AuthProviderConfig" (
        id text PRIMARY KEY,
        provider text NOT NULL,
        version text NOT NULL DEFAULT 'v1',
        enabled boolean NOT NULL DEFAULT false,
        "displayName" text,
        "updatedAt" timestamp(3) NOT NULL DEFAULT now()
      );
    `;

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

test('audit and apply against a throwaway schema', async (t) => {
  if (!TEST_DATABASE_URL) {
    t.skip('set TEST_DATABASE_URL to run the database integration test');
    return;
  }

  const schema = `kan1608_test_${process.pid}_${Date.now().toString(36)}`;
  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();

  const q = (text, params) => client.query(text, params);

  try {
    await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await q(`CREATE SCHEMA "${schema}"`);
    await q(`SET search_path TO "${schema}"`);

    await q(SCHEMA_DDL);

    // user-shared: the reported case (providerId 'undefined' + FB synthetic mail)
    // user-li-email: matched only by the LinkedIn synthetic e-mail
    // user-string-null: providerId 'null'
    // user-local: untouched control (NULL providerId, normal e-mail)
    // user-admin: a matching super admin, used for the guard test
    await q(`
      INSERT INTO "User" (id, email, "providerName", "providerId", activated, "isSuperAdmin", "createdAt") VALUES
        ('user-shared', 'fb_undefined@facebook.login.postmill.local', 'FACEBOOK', 'undefined', true, false, '2026-01-01T00:00:00Z'),
        ('user-li-email', 'li_undefined@example.com', 'LINKEDIN', 'real-li-sub', true, false, '2026-01-02T00:00:00Z'),
        ('user-string-null', 'person-null@example.com', 'FACEBOOK', 'null', true, false, '2026-01-03T00:00:00Z'),
        ('user-local', 'local@example.com', 'LOCAL', NULL, true, false, '2026-01-04T00:00:00Z'),
        ('user-admin', 'fb_undefined@facebook.login.postmill.local', 'FACEBOOK', 'undefined', true, true, '2026-01-05T00:00:00Z');
      INSERT INTO "Organization" (id, name, "createdAt") VALUES
        ('org-1', 'Shared org', '2026-01-01T00:00:00Z'),
        ('org-local', 'Local org', '2026-01-04T00:00:00Z');
      INSERT INTO "UserOrganization" (id, "userId", "organizationId", disabled) VALUES
        ('uo-1', 'user-shared', 'org-1', false),
        ('uo-2', 'user-li-email', 'org-1', false),
        ('uo-local', 'user-local', 'org-local', false),
        ('uo-admin', 'user-admin', 'org-1', false);
      INSERT INTO "Integration" (id, "organizationId", name, "providerIdentifier", type) VALUES
        ('chan-1', 'org-1', 'Shared page', 'facebook', 'social'),
        ('chan-local', 'org-local', 'Local page', 'facebook', 'social');
      INSERT INTO "Post" (id, "organizationId", state, "publishDate", "createdById", content) VALUES
        ('post-1', 'org-1', 'QUEUE', '2026-01-10T00:00:00Z', 'user-shared', 'hello from the shared account'),
        ('post-local', 'org-local', 'QUEUE', '2026-01-10T00:00:00Z', 'user-local', 'local');
      INSERT INTO "ApiKey" (id, "organizationId", "userId", name, prefix) VALUES
        ('key-1', 'org-1', 'user-shared', 'shared key', 'pm_live_abc'),
        ('key-local', 'org-local', 'user-local', 'local key', 'pm_live_def');
      INSERT INTO "Session" (id, "userId", "expiresAt", "userAgent", ip) VALUES
        ('session-1', 'user-shared', '2026-12-31T00:00:00Z', 'test-agent/1.0', '203.0.113.10'),
        ('session-local', 'user-local', '2026-12-31T00:00:00Z', 'test-agent/1.0', '203.0.113.11');
      INSERT INTO "OAuthAuthorization" (id, "userId", "organizationId", "oauthAppId") VALUES
        ('oauth-1', 'user-shared', 'org-1', 'app-1'),
        ('oauth-local', 'user-local', 'org-local', 'app-1');
      INSERT INTO "FederationGrant" (id, "userId", "organizationId") VALUES
        ('fed-1', 'user-shared', 'org-1'),
        ('fed-local', 'user-local', 'org-local');
      INSERT INTO "PushToken" (id, "userId", active) VALUES
        ('push-1', 'user-shared', true),
        ('push-local', 'user-local', true);
      INSERT INTO "AuthProviderConfig" (id, provider, version, enabled, "displayName") VALUES
        ('apc-fb', 'FACEBOOK', 'v1', true, 'Facebook'),
        ('apc-li', 'LINKEDIN', 'v1', true, 'LinkedIn'),
        ('apc-google', 'GOOGLE', 'v1', true, 'Google');
    `);

    // The super-admin guard needs its own audit/apply pairing; temporarily
    // demote the admin for the main path so the normal case is exercised.
    await q(`UPDATE "User" SET "isSuperAdmin" = false WHERE id = 'user-admin'`);

    const audit = await runAudit(client, { includeEnv: false });
    assert.equal(audit.mode, 'audit');
    assert.equal(audit.summary.matchedUsers, 4); // shared, li-email, string-null, admin
    assert.equal(audit.summary.usableUsers, 4);
    assert.equal(audit.summary.organizations, 1);
    assert.equal(audit.summary.posts, 1);
    assert.equal(audit.summary.channels, 1);
    assert.equal(audit.summary.apiKeys, 1);
    assert.equal(audit.summary.activeApiKeys, 1);
    assert.equal(audit.summary.activeSessions, 1);
    assert.equal(audit.summary.activeOauthGrants, 1);
    assert.equal(audit.summary.activeFederationGrants, 1);
    assert.deepEqual(audit.summary.enabledLoginConfigs.sort(), [
      'FACEBOOK/v1',
      'LINKEDIN/v1',
    ]);

    const shared = audit.matches.find((m) => m.user.id === 'user-shared');
    assert.equal(shared.user.sharedProviderId, true);
    assert.equal(shared.user.syntheticEmail, true);
    assert.equal(shared.organizations[0].id, 'org-1');
    assert.equal(shared.organizations[0].channels[0].id, 'chan-1');
    assert.equal(shared.apiKeys[0].id, 'key-1');
    assert.equal(shared.sessions[0].id, 'session-1');
    assert.equal(shared.oauthGrants[0].id, 'oauth-1');
    assert.equal(shared.federationGrants[0].id, 'fed-1');

    const li = audit.matches.find((m) => m.user.id === 'user-li-email');
    assert.equal(li.user.sharedProviderId, false);
    assert.equal(li.user.syntheticEmail, true);

    const local = audit.matches.find((m) => m.user.id === 'user-local');
    assert.equal(
      local,
      undefined,
      'the NULL-providerId control must not match',
    );

    const applied = await runApply(client, { yes: true, includeEnv: false });
    assert.equal(applied.mode, 'apply');
    assert.equal(applied.changes.usersUnlinkedAndDeactivated, 4);
    assert.equal(applied.changes.membershipsDisabled, 3);
    assert.equal(applied.changes.sessionsRevoked, 1);
    assert.equal(applied.changes.apiKeysRevoked, 1);
    assert.equal(applied.changes.oauthGrantsRevoked, 1);
    assert.equal(applied.changes.federationGrantsRevoked, 1);
    assert.equal(applied.changes.pushTokensDeactivated, 1);
    assert.equal(applied.changes.loginConfigsDisabled, 2);
    assert.equal(applied.verified.usableUsers, 0);
    assert.deepEqual(applied.verified.enabledLoginConfigs, []);

    const rows = await q(`
      SELECT id, "providerId", activated FROM "User" ORDER BY id
    `);
    const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r]));
    assert.equal(byId['user-shared'].providerId, null);
    assert.equal(byId['user-shared'].activated, false);
    assert.equal(byId['user-admin'].providerId, null);
    assert.equal(byId['user-local'].providerId, null);
    assert.equal(
      byId['user-local'].activated,
      true,
      'control user stays active',
    );

    const keys = await q(`SELECT id, "revokedAt" FROM "ApiKey" ORDER BY id`);
    assert.notEqual(keys.rows.find((r) => r.id === 'key-1').revokedAt, null);
    assert.equal(keys.rows.find((r) => r.id === 'key-local').revokedAt, null);

    const configs = await q(`
      SELECT provider, enabled FROM "AuthProviderConfig" ORDER BY provider
    `);
    assert.equal(
      configs.rows.find((r) => r.provider === 'FACEBOOK').enabled,
      false,
    );
    assert.equal(
      configs.rows.find((r) => r.provider === 'LINKEDIN').enabled,
      false,
    );
    assert.equal(
      configs.rows.find((r) => r.provider === 'GOOGLE').enabled,
      true,
    );

    // Idempotent: a second apply changes nothing.
    const again = await runApply(client, { yes: true, includeEnv: false });
    assert.equal(again.changes.usersUnlinkedAndDeactivated, 0);
    assert.equal(again.changes.sessionsRevoked, 0);
    assert.equal(again.changes.apiKeysRevoked, 0);
    assert.equal(again.changes.loginConfigsDisabled, 0);

    // Super-admin guard: reactivate a matching super admin and refuse it.
    await q(`
      UPDATE "User"
      SET "providerId" = 'undefined', activated = true, "isSuperAdmin" = true
      WHERE id = 'user-admin'
    `);
    await assert.rejects(
      runApply(client, { yes: true, includeEnv: false }),
      /super admins/,
    );

    // The guard rolls back: the admin is still usable after the refusal.
    const afterRefusal = await runAudit(client, { includeEnv: false });
    const admin = afterRefusal.matches.find((m) => m.user.id === 'user-admin');
    assert.equal(admin.user.usable, true);

    // Now allow it explicitly and verify the cap guard on a clean state.
    await q(`UPDATE "User" SET "isSuperAdmin" = false WHERE id = 'user-admin'`);
    await q(
      `UPDATE "User" SET "providerId" = 'undefined', activated = true WHERE id = 'user-admin'`,
    );
    await assert.rejects(
      runApply(client, { yes: true, maxMatches: 1, includeEnv: false }),
      /safety cap/,
    );

    await runApply(client, { yes: true, includeEnv: false });

    const markdown = renderMarkdown(applied);
    assert.match(markdown, /Remediation applied/);
    assert.match(markdown, /fb_undefined@facebook\.login\.postmill\.local/);
    assert.match(markdown, /Still usable before remediation: yes/);
  } finally {
    await client
      .query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      .catch(() => {});
    await client.end();
  }
});

test('apply disables FACEBOOK/LINKEDIN login configs when no user matches', async (t) => {
  if (!TEST_DATABASE_URL) {
    t.skip('set TEST_DATABASE_URL to run the database integration test');
    return;
  }

  const schema = `kan1608_zero_${process.pid}_${Date.now().toString(36)}`;
  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();

  const q = (text, params) => client.query(text, params);

  try {
    await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await q(`CREATE SCHEMA "${schema}"`);
    await q(`SET search_path TO "${schema}"`);
    await q(SCHEMA_DDL);
    await q(`INSERT INTO "AuthProviderConfig" (id, provider, version, enabled, "displayName") VALUES
      ('apc-fb', 'FACEBOOK', 'v1', true, 'Facebook'),
      ('apc-li', 'LINKEDIN', 'v1', true, 'LinkedIn'),
      ('apc-google', 'GOOGLE', 'v1', true, 'Google')`);

    const applied = await runApply(client, { yes: true, includeEnv: false });
    assert.equal(applied.before.matches.length, 0);
    assert.equal(applied.changes.usersUnlinkedAndDeactivated, 0);
    assert.equal(applied.changes.loginConfigsDisabled, 2);
    assert.equal(applied.verified.usableUsers, 0);
    assert.deepEqual(applied.verified.enabledLoginConfigs, []);

    const configs = await q(`
      SELECT provider, enabled FROM "AuthProviderConfig" ORDER BY provider
    `);
    assert.equal(
      configs.rows.find((r) => r.provider === 'FACEBOOK').enabled,
      false,
    );
    assert.equal(
      configs.rows.find((r) => r.provider === 'LINKEDIN').enabled,
      false,
    );
    assert.equal(
      configs.rows.find((r) => r.provider === 'GOOGLE').enabled,
      true,
    );
  } finally {
    await client
      .query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      .catch(() => {});
    await client.end();
  }
});

test('main refuses an existing output target before opening a transaction', async (t) => {
  if (!TEST_DATABASE_URL) {
    t.skip('set TEST_DATABASE_URL to run the database integration test');
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'kan1608-preflight-'));
  const evidence = join(dir, 'evidence.json');
  const report = join(dir, 'report.md');
  writeFileSync(evidence, 'existing evidence');
  writeFileSync(report, 'existing report');

  const originalQuery = pg.Client.prototype.query;
  let began = false;
  pg.Client.prototype.query = function query(text, ...args) {
    if (String(text).trim().toUpperCase() === 'BEGIN') began = true;
    return originalQuery.call(this, text, ...args);
  };

  try {
    assert.equal(
      await main([
        '--apply',
        '--yes',
        '--database-url',
        TEST_DATABASE_URL,
        '--evidence',
        evidence,
      ]),
      2,
    );
    assert.equal(began, false, 'existing evidence must not reach BEGIN');
    assert.equal(
      await main([
        '--apply',
        '--yes',
        '--database-url',
        TEST_DATABASE_URL,
        '--report',
        report,
      ]),
      2,
    );
    assert.equal(began, false, 'existing report must not reach BEGIN');
  } finally {
    pg.Client.prototype.query = originalQuery;
    rmSync(dir, { recursive: true, force: true });
  }
});
