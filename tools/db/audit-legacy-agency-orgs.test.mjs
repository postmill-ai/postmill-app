/**
 * Tests for the KAN-807 read-only legacy AGENCY audit tooling.
 *
 * Run the pure tests:
 *   node --test tools/db/audit-legacy-agency-orgs.test.mjs
 *
 * Run the integration test against a migrated database (the test inserts and then
 * removes its own fixture rows; the audit itself remains read-only):
 *   AUDIT_TEST_DATABASE_URL=postgresql://.../postmill-db-local \
 *     node --test tools/db/audit-legacy-agency-orgs.test.mjs
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import {
  buildEvidence,
  runAudit,
  summarizeReports,
  validateReadOnlySql,
} from './audit-legacy-agency-orgs.mjs';

const readOnlySql = 'BEGIN TRANSACTION READ ONLY;\nSELECT 1;\nROLLBACK;\n';

test('validateReadOnlySql accepts the audit transaction shape', () => {
  assert.doesNotThrow(() => validateReadOnlySql(readOnlySql));
});

test('validateReadOnlySql rejects SQL without a read-only transaction', () => {
  assert.throws(
    () => validateReadOnlySql('BEGIN;\nSELECT 1;\nROLLBACK;'),
    /READ ONLY/,
  );
});

test('validateReadOnlySql rejects SQL that does not roll back', () => {
  assert.throws(
    () => validateReadOnlySql('BEGIN TRANSACTION READ ONLY;\nSELECT 1;'),
    /ROLLBACK/,
  );
});

test('buildEvidence refuses results from a writable transaction', () => {
  const results = [
    {
      fields: [{ name: 'report' }],
      rows: [
        {
          report: 'audit_context',
          database: 'postmill',
          database_user: 'auditor',
          audited_at: '2026-01-01T00:00:00.000Z',
          transaction_read_only: 'off',
          server_version: '17',
        },
      ],
    },
  ];

  assert.throws(() => buildEvidence(results), /transaction_read_only/);
});

test('buildEvidence summarizes candidate and alias reports', () => {
  const results = [
    {
      fields: [{ name: 'report' }],
      rows: [
        {
          report: 'audit_context',
          database: 'postmill',
          database_user: 'auditor',
          audited_at: '2026-01-01T00:00:00.000Z',
          transaction_read_only: 'on',
          server_version: '17',
        },
      ],
    },
    {
      fields: [{ name: 'report' }],
      rows: [
        {
          report: 'legacy_lifetime_agency_candidates',
          organization_id: 'org-1',
          risk_level: 'critical',
          user_count: 1,
          risk_flags: ['undefined_provisioning_alias', 'plus_alias_email'],
        },
        {
          report: 'legacy_lifetime_agency_candidates',
          organization_id: 'org-2',
          risk_level: 'review',
          user_count: 2,
          risk_flags: [],
        },
      ],
    },
    {
      fields: [{ name: 'report' }],
      rows: [
        {
          report: 'email_pattern_distribution',
          email_pattern: '+undefined@example.com',
          includes_undefined: true,
          user_count: 1,
        },
        {
          report: 'email_pattern_distribution',
          email_pattern: '+acme@example.com',
          includes_undefined: false,
          user_count: 2,
        },
      ],
    },
    {
      fields: [{ name: 'report' }],
      rows: [
        {
          report: 'soft_deleted_lifetime_agency',
          organization_id: 'org-3',
          risk_level: 'critical',
        },
      ],
    },
  ];

  const evidence = buildEvidence(results);
  assert.equal(evidence.readOnly, true);
  assert.equal(evidence.transactionReadOnly, 'on');
  assert.deepEqual(evidence.summary, {
    candidateOrganizations: 2,
    candidateUsers: 3,
    byRiskLevel: { critical: 1, review: 1 },
    byRiskFlag: { undefined_provisioning_alias: 1, plus_alias_email: 1 },
    emailPatterns: 2,
    undefinedEmailPatterns: 1,
    softDeletedOrganizations: 1,
  });
});

test('summarizeReports tolerates empty reports', () => {
  assert.deepEqual(
    summarizeReports({ candidates: [], emailPatterns: [], softDeleted: [] }),
    {
      candidateOrganizations: 0,
      candidateUsers: 0,
      byRiskLevel: {},
      byRiskFlag: {},
      emailPatterns: 0,
      undefinedEmailPatterns: 0,
      softDeletedOrganizations: 0,
    },
  );
});

const integrationDbUrl = process.env.AUDIT_TEST_DATABASE_URL;

test(
  'audit query classifies legacy provisioning fixtures without writing',
  { skip: !integrationDbUrl && 'AUDIT_TEST_DATABASE_URL is not set' },
  async () => {
    const prefix = `kan807-${randomUUID()}-`;
    const client = new pg.Client({ connectionString: integrationDbUrl });
    await client.connect();

    const ids = {
      criticalPlusOrg: `${prefix}critical-plus-org`,
      criticalFallbackOrg: `${prefix}critical-fallback-org`,
      legitOrg: `${prefix}legit-org`,
      trialOrg: `${prefix}trial-org`,
      orphanOrg: `${prefix}orphan-org`,
      deletedOrg: `${prefix}deleted-org`,
      nonLifetimeOrg: `${prefix}non-lifetime-org`,
      proLifetimeOrg: `${prefix}pro-lifetime-org`,
      multiUserOrg: `${prefix}multi-user-org`,
    };

    const insertOrg = async (id, name, isTrailing = false) => {
      await client.query(
        `INSERT INTO "Organization" ("id", "name", "createdAt", "updatedAt", "isTrailing")
         VALUES ($1, $2, now(), now(), $3)`,
        [id, name, isTrailing],
      );
    };
    const insertSubscription = async (
      id,
      organizationId,
      tier,
      isLifetime,
      deletedAt = null,
      period = 'YEARLY',
      totalChannels = 1000000,
    ) => {
      await client.query(
        `INSERT INTO "Subscription"
           ("id", "organizationId", "subscriptionTier", "period", "totalChannels",
            "isLifetime", "provider", "createdAt", "updatedAt", "deletedAt")
         VALUES ($1, $2, $3::"SubscriptionTier", $4, $5, $6, 'manual', now(), now(), $7)`,
        [
          id,
          organizationId,
          tier,
          period,
          totalChannels,
          isLifetime,
          deletedAt,
        ],
      );
    };
    const insertUser = async (id, email) => {
      await client.query(
        `INSERT INTO "User"
           ("id", "email", "providerName", "password", "activated", "createdAt", "updatedAt")
         VALUES ($1, $2, 'LOCAL', 'fixture', true, now(), now())`,
        [id, email],
      );
    };
    const insertMembership = async (id, userId, organizationId) => {
      await client.query(
        `INSERT INTO "UserOrganization"
           ("id", "userId", "organizationId", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, now(), now())`,
        [id, userId, organizationId],
      );
    };

    const insertedOrgIds = Object.values(ids);

    try {
      // Critical: +undefined tag from the legacy endpoint.
      await insertOrg(ids.criticalPlusOrg, 'Attacker###external-1');
      await insertSubscription(
        `${prefix}sub-1`,
        ids.criticalPlusOrg,
        'AGENCY',
        true,
      );
      await insertUser(`${prefix}user-1`, 'victim+undefined@example.com');
      await insertMembership(
        `${prefix}uo-1`,
        `${prefix}user-1`,
        ids.criticalPlusOrg,
      );

      // Critical: fallback address when the legacy caller supplied no email.
      await insertOrg(ids.criticalFallbackOrg, 'Fallback###external-2');
      await insertSubscription(
        `${prefix}sub-2`,
        ids.criticalFallbackOrg,
        'AGENCY',
        true,
      );
      await insertUser(`${prefix}user-2`, 'undefined+abc123@postmill.ai');
      await insertMembership(
        `${prefix}uo-2`,
        `${prefix}user-2`,
        ids.criticalFallbackOrg,
      );

      // High: provisioning fingerprint with a plausible saasName.
      await insertOrg(ids.legitOrg, 'Acme###customer-42');
      await insertSubscription(`${prefix}sub-3`, ids.legitOrg, 'AGENCY', true);
      await insertUser(`${prefix}user-3`, 'owner+acme@example.com');
      await insertMembership(`${prefix}uo-3`, `${prefix}user-3`, ids.legitOrg);

      // Review: no provisioning fingerprint.
      await insertOrg(ids.trialOrg, 'Trial Organization', true);
      await insertSubscription(
        `${prefix}sub-4`,
        ids.trialOrg,
        'AGENCY',
        true,
        null,
        'MONTHLY',
        10,
      );
      await insertUser(`${prefix}user-4`, 'trial@example.com');
      await insertMembership(`${prefix}uo-4`, `${prefix}user-4`, ids.trialOrg);

      // High with no users: still a lifetime AGENCY candidate.
      await insertOrg(ids.orphanOrg, 'Orphan###external-3');
      await insertSubscription(`${prefix}sub-5`, ids.orphanOrg, 'AGENCY', true);

      // Soft-deleted: reported separately, not in active candidates.
      await insertOrg(ids.deletedOrg, 'Gone###external-4');
      await insertSubscription(
        `${prefix}sub-6`,
        ids.deletedOrg,
        'AGENCY',
        true,
        new Date(),
      );
      await insertUser(`${prefix}user-6`, 'gone+undefined@example.com');
      await insertMembership(
        `${prefix}uo-6`,
        `${prefix}user-6`,
        ids.deletedOrg,
      );

      // Excluded: AGENCY without lifetime, and lifetime PRO.
      await insertOrg(ids.nonLifetimeOrg, 'Non Lifetime###x');
      await insertSubscription(
        `${prefix}sub-7`,
        ids.nonLifetimeOrg,
        'AGENCY',
        false,
      );
      await insertUser(`${prefix}user-7`, 'x+undefined@example.com');
      await insertMembership(
        `${prefix}uo-7`,
        `${prefix}user-7`,
        ids.nonLifetimeOrg,
      );

      await insertOrg(ids.proLifetimeOrg, 'Pro Lifetime###x');
      await insertSubscription(
        `${prefix}sub-8`,
        ids.proLifetimeOrg,
        'PRO',
        true,
      );
      await insertUser(`${prefix}user-8`, 'pro+undefined@example.com');
      await insertMembership(
        `${prefix}uo-8`,
        `${prefix}user-8`,
        ids.proLifetimeOrg,
      );

      // Multiple users: one alias and one plain address.
      await insertOrg(ids.multiUserOrg, 'Multi###external-5');
      await insertSubscription(
        `${prefix}sub-9`,
        ids.multiUserOrg,
        'AGENCY',
        true,
      );
      await insertUser(`${prefix}user-9a`, 'first+multi@example.com');
      await insertUser(`${prefix}user-9b`, 'second@example.com');
      await insertMembership(
        `${prefix}uo-9a`,
        `${prefix}user-9a`,
        ids.multiUserOrg,
      );
      await insertMembership(
        `${prefix}uo-9b`,
        `${prefix}user-9b`,
        ids.multiUserOrg,
      );

      const countRows = async () => {
        const result = await client.query(
          `SELECT
             (SELECT count(*) FROM "Organization" WHERE "id" LIKE $1) AS organizations,
             (SELECT count(*) FROM "Subscription" WHERE "id" LIKE $1) AS subscriptions,
             (SELECT count(*) FROM "User" WHERE "id" LIKE $1) AS users,
             (SELECT count(*) FROM "UserOrganization" WHERE "id" LIKE $1) AS memberships`,
          [`${prefix}%`],
        );
        return result.rows[0];
      };
      const before = await countRows();

      const evidence = await runAudit({ databaseUrl: integrationDbUrl });
      const candidates = evidence.reports.candidates.filter((row) =>
        insertedOrgIds.includes(row.organization_id),
      );
      const deleted = evidence.reports.softDeleted.filter((row) =>
        insertedOrgIds.includes(row.organization_id),
      );
      const patterns = evidence.reports.emailPatterns.filter(
        (row) =>
          row.email_pattern.includes('example.com') ||
          row.email_pattern.includes('postmill.ai'),
      );

      // Active lifetime AGENCY fixtures: critical x2, high x2, review x1,
      // multi-user high x1. Soft-deleted, non-lifetime and lifetime PRO are excluded.
      assert.equal(candidates.length, 6);
      assert.equal(deleted.length, 1);

      const byOrg = Object.fromEntries(
        candidates.map((row) => [row.organization_id, row]),
      );
      assert.equal(byOrg[ids.criticalPlusOrg].risk_level, 'critical');
      assert.equal(byOrg[ids.criticalPlusOrg].provisioning_id, 'external-1');
      assert.ok(
        byOrg[ids.criticalPlusOrg].risk_flags.includes(
          'undefined_provisioning_alias',
        ),
      );
      assert.equal(byOrg[ids.criticalFallbackOrg].risk_level, 'critical');
      assert.ok(
        byOrg[ids.criticalFallbackOrg].risk_flags.includes(
          'undefined_fallback_email',
        ),
      );
      assert.equal(byOrg[ids.legitOrg].risk_level, 'high');
      assert.equal(byOrg[ids.trialOrg].risk_level, 'review');
      assert.equal(byOrg[ids.orphanOrg].user_count, 0);
      assert.ok(byOrg[ids.orphanOrg].risk_flags.includes('no_users'));
      assert.equal(byOrg[ids.multiUserOrg].user_count, 2);
      assert.ok(
        byOrg[ids.multiUserOrg].risk_flags.includes('plus_alias_email'),
      );
      assert.equal(deleted[0].organization_id, ids.deletedOrg);
      assert.equal(deleted[0].risk_level, 'critical');
      assert.ok(
        patterns.some(
          (row) =>
            row.email_pattern === '+undefined@example.com' &&
            row.includes_undefined === true,
        ),
      );
      assert.ok(
        patterns.some(
          (row) =>
            row.email_pattern === 'undefined+<random>@postmill.ai' &&
            row.includes_undefined === true,
        ),
      );

      // The audit transaction must not change any fixture row.
      assert.deepEqual(await countRows(), before);
    } finally {
      await client.query(`DELETE FROM "UserOrganization" WHERE "id" LIKE $1`, [
        `${prefix}%`,
      ]);
      await client.query(`DELETE FROM "User" WHERE "id" LIKE $1`, [
        `${prefix}%`,
      ]);
      await client.query(`DELETE FROM "Subscription" WHERE "id" LIKE $1`, [
        `${prefix}%`,
      ]);
      await client.query(`DELETE FROM "Organization" WHERE "id" LIKE $1`, [
        `${prefix}%`,
      ]);
      await client.end();
    }
  },
);
