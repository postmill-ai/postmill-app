/**
 * Unit tests for the KAN-2707 existing-organization billing backfill tool.
 *
 * Run with:
 *   node --test tools/db/backfill-existing-org-subscriptions.test.mjs
 *
 * The tests use an in-memory Prisma fake, so they need no database.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildManualGrant,
  normalizeTier,
  parseArgs,
  runBackfill,
  TIER_CHANNELS,
} from './backfill-existing-org-subscriptions.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(here));

function uniqueViolation() {
  const error = new Error('Unique constraint failed');
  error.code = 'P2002';
  return error;
}

function makePrismaFake({
  organizations = [],
  subscriptions = new Map(),
  createError = null,
  onCreate = null,
} = {}) {
  const writes = [];
  const orgUpdates = [];
  const store = new Map(organizations.map((org) => [org.id, { ...org }]));
  const subs = new Map(subscriptions);

  const prisma = {
    __writes: writes,
    __orgUpdates: orgUpdates,
    __subscriptions: subs,
    organization: {
      async findMany(args) {
        assert.deepEqual(args.where, { subscription: { is: null } });
        return [...store.values()]
          .filter((org) => !subs.has(org.id))
          .map((org) => ({ id: org.id, name: org.name }));
      },
      async update(args) {
        orgUpdates.push(args);
        const current = store.get(args.where.id);
        if (!current) {
          throw new Error(`Organization ${args.where.id} not found`);
        }
        store.set(args.where.id, { ...current, ...args.data });
        return store.get(args.where.id);
      },
    },
    subscription: {
      async create(args) {
        if (onCreate) {
          await onCreate(args);
        }
        if (createError && createError(args)) {
          throw createError(args);
        }
        if (subs.has(args.data.organizationId)) {
          throw uniqueViolation();
        }
        writes.push(['subscription.create', args.data]);
        subs.set(args.data.organizationId, { ...args.data });
        return { ...args.data };
      },
    },
    async $transaction(fn) {
      const pendingWrites = [];
      const pendingOrgUpdates = [];
      const tx = {
        subscription: {
          async create(args) {
            if (onCreate) {
              await onCreate(args);
            }
            if (createError && createError(args)) {
              throw createError(args);
            }
            if (subs.has(args.data.organizationId)) {
              throw uniqueViolation();
            }
            pendingWrites.push(args.data);
            return { ...args.data };
          },
        },
        organization: {
          async update(args) {
            pendingOrgUpdates.push(args);
            return args.data;
          },
        },
      };
      try {
        const result = await fn(tx);
        for (const data of pendingWrites) {
          subs.set(data.organizationId, { ...data });
          writes.push(['subscription.create', data]);
        }
        for (const args of pendingOrgUpdates) {
          orgUpdates.push(args);
          const current = store.get(args.where.id);
          if (current) {
            store.set(args.where.id, { ...current, ...args.data });
          }
        }
        return result;
      } catch (error) {
        // A failed transaction rolls back every pending write.
        throw error;
      }
    },
  };

  return { prisma, store, subs, writes, orgUpdates };
}

test('TIER_CHANNELS stays in lockstep with pricing.ts', () => {
  const pricing = readFileSync(
    join(
      repoRoot,
      'libraries/nestjs-libraries/src/database/prisma/subscriptions/pricing.ts'
    ),
    'utf8'
  );
  for (const [tier, channels] of Object.entries(TIER_CHANNELS)) {
    const match = pricing.match(
      new RegExp(`${tier}:\\s*\\{[\\s\\S]*?channel:\\s*(\\d+)`)
    );
    assert.ok(match, `pricing.ts must define ${tier}`);
    assert.equal(
      Number(match[1]),
      channels,
      `${tier} channel cap must match pricing.ts`
    );
  }
});

test('parseArgs requires an explicit tier and defaults to dry run', () => {
  const options = parseArgs(['--tier', 'pro'], {});
  assert.equal(options.tier, 'PRO');
  assert.equal(options.apply, false);
  assert.equal(options.json, false);

  assert.throws(() => parseArgs([], {}), /--tier is required/);
  assert.throws(() => parseArgs(['--tier', 'enterprise'], {}), /Unknown tier/);
  assert.throws(() => parseArgs(['--apply'], {}), /--tier is required/);
  assert.throws(() => parseArgs(['--nope'], {}), /Unknown argument/);
  assert.throws(
    () => parseArgs(['--tier', 'PRO', '--apply', '--dry-run'], {}),
    /cannot be combined/
  );
  assert.equal(
    parseArgs(['--tier=TEAM', '--apply', '--json', '--database-url=x'], {})
      .apply,
    true
  );
  assert.equal(parseArgs(['--help'], {}).help, true);
});

test('normalizeTier accepts only the four paid tiers', () => {
  for (const tier of ['STARTER', 'PRO', 'TEAM', 'AGENCY']) {
    assert.equal(normalizeTier(tier.toLowerCase()), tier);
  }
  assert.throws(() => normalizeTier(''), /Unknown tier/);
  assert.throws(() => normalizeTier('ENTERPRISE'), /Unknown tier/);
});

test('buildManualGrant mirrors addSubscription manual grants', () => {
  const grant = buildManualGrant('org-1', 'TEAM', {
    id: 'sub-1',
    identifier: 'ident-1',
  });
  assert.deepEqual(grant.subscription, {
    id: 'sub-1',
    organizationId: 'org-1',
    subscriptionTier: 'TEAM',
    identifier: 'ident-1',
    period: 'MONTHLY',
    totalChannels: 30,
    isLifetime: false,
    provider: 'manual',
    cancelAt: null,
    deletedAt: null,
    gracePeriodEnd: null,
    pendingTier: null,
    pendingPeriod: null,
    pendingApprovalTier: null,
    pendingApprovalPeriod: null,
  });
  assert.deepEqual(grant.organization, {
    paymentId: 'manual:org-1',
    paymentProvider: 'manual',
    isTrailing: false,
    allowTrial: false,
  });
});

test('dry run lists missing organizations and writes nothing', async () => {
  const { prisma, writes, orgUpdates, subs } = makePrismaFake({
    organizations: [
      { id: 'org-a', name: 'Alpha' },
      { id: 'org-b', name: 'Beta' },
    ],
    subscriptions: new Map([['org-existing', { organizationId: 'org-existing' }]]),
  });

  const report = await runBackfill({ prisma, tier: 'PRO', apply: false });

  assert.equal(report.dryRun, true);
  assert.equal(report.tier, 'PRO');
  assert.equal(report.totalChannels, 10);
  assert.equal(report.planned, 2);
  assert.deepEqual(
    report.organizations.map((org) => org.id),
    ['org-a', 'org-b']
  );
  assert.deepEqual(report.granted, []);
  assert.equal(writes.length, 0);
  assert.equal(orgUpdates.length, 0);
  assert.equal(subs.size, 1);
});

test('apply grants only organizations without a Subscription row, idempotently', async () => {
  const existingSub = {
    organizationId: 'org-paid',
    subscriptionTier: 'PRO',
    provider: 'stripe',
  };
  const { prisma, writes, orgUpdates, subs, store } = makePrismaFake({
    organizations: [
      { id: 'org-a', name: 'Alpha' },
      { id: 'org-b', name: 'Beta' },
      { id: 'org-paid', name: 'Paid' },
    ],
    subscriptions: new Map([['org-paid', existingSub]]),
  });

  const first = await runBackfill({ prisma, tier: 'AGENCY', apply: true });
  assert.equal(first.dryRun, false);
  assert.equal(first.planned, 2);
  assert.deepEqual(first.granted, ['org-a', 'org-b']);
  assert.deepEqual(first.skipped, []);
  assert.deepEqual(first.failed, []);

  assert.equal(subs.size, 3);
  assert.deepEqual(subs.get('org-paid'), existingSub);
  for (const id of ['org-a', 'org-b']) {
    const sub = subs.get(id);
    assert.equal(sub.subscriptionTier, 'AGENCY');
    assert.equal(sub.provider, 'manual');
    assert.equal(sub.period, 'MONTHLY');
    assert.equal(sub.totalChannels, 100);
    assert.equal(sub.isLifetime, false);
    assert.equal(sub.deletedAt, null);
    assert.equal(store.get(id).paymentId, `manual:${id}`);
    assert.equal(store.get(id).paymentProvider, 'manual');
    assert.equal(store.get(id).isTrailing, false);
    assert.equal(store.get(id).allowTrial, false);
  }
  assert.equal(writes.length, 2);
  assert.equal(orgUpdates.length, 2);

  const second = await runBackfill({ prisma, tier: 'AGENCY', apply: true });
  assert.equal(second.planned, 0);
  assert.deepEqual(second.granted, []);
  assert.equal(writes.length, 2, 'second run must not write anything');
  assert.equal(orgUpdates.length, 2);
});

test('a concurrent subscription created after the snapshot is skipped without overwriting', async () => {
  const existing = {
    organizationId: 'org-race',
    subscriptionTier: 'PRO',
    provider: 'stripe',
  };
  const { prisma, subs, orgUpdates } = makePrismaFake({
    organizations: [{ id: 'org-race', name: 'Race' }],
    onCreate: async (args) => {
      subs.set(args.data.organizationId, existing);
    },
  });

  const report = await runBackfill({ prisma, tier: 'STARTER', apply: true });

  assert.equal(report.planned, 1);
  assert.deepEqual(report.granted, []);
  assert.deepEqual(report.skipped, [
    { id: 'org-race', reason: 'subscription already exists' },
  ]);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(subs.get('org-race'), existing);
  assert.equal(orgUpdates.length, 0, 'a skipped org must not be rebound to manual');
});

test('apply continues after a failure and reports the failed organization', async () => {
  const { prisma, subs } = makePrismaFake({
    organizations: [
      { id: 'org-fail', name: 'Fail' },
      { id: 'org-ok', name: 'Ok' },
    ],
    createError: (args) =>
      args.data.organizationId === 'org-fail'
        ? new Error('database unavailable')
        : null,
  });

  const report = await runBackfill({ prisma, tier: 'PRO', apply: true });

  assert.deepEqual(report.granted, ['org-ok']);
  assert.equal(report.skipped.length, 0);
  assert.equal(report.failed.length, 1);
  assert.equal(report.failed[0].id, 'org-fail');
  assert.match(report.failed[0].error, /database unavailable/);
  assert.equal(subs.has('org-ok'), true);
  assert.equal(subs.has('org-fail'), false);
});

test('the CLI prints usage without a database for --help', () => {
  const run = spawnSync(
    process.execPath,
    [join(here, 'backfill-existing-org-subscriptions.mjs'), '--help'],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, DATABASE_URL: '' } }
  );
  assert.equal(run.status, 0);
  assert.match(run.stdout, /--tier <tier>/);
  assert.match(run.stdout, /dry run/i);
});

test('the CLI rejects a missing tier before connecting to a database', () => {
  const run = spawnSync(
    process.execPath,
    [join(here, 'backfill-existing-org-subscriptions.mjs'), '--apply'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: 'postgresql://unused' },
    }
  );
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--tier is required/);
});
