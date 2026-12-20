/**
 * Unit tests for the KAN-2707 / KAN-2798 existing-organization billing
 * backfill tool.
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
  TIER_MEMBERS,
} from './backfill-existing-org-subscriptions.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(here));
const EARLY = '2026-01-01T00:00:00.000Z';
const CUTOFF = '2026-12-01T00:00:00.000Z';

function uniqueViolation() {
  const error = new Error('Unique constraint failed');
  error.code = 'P2002';
  return error;
}

function makePrismaFake({
  organizations = [],
  subscriptions = new Map(),
  integrations = [],
  memberships = [],
  createError = null,
  onCreate = null,
} = {}) {
  const writes = [];
  const orgUpdates = [];
  const store = new Map(
    organizations.map((org) => [
      org.id,
      {
        paymentId: null,
        paymentProvider: null,
        createdAt: EARLY,
        ...org,
      },
    ])
  );
  const subs = new Map(subscriptions);

  const matchesOrganization = (org, where) => {
    if (!where) {
      return true;
    }
    if (where.id !== undefined && org.id !== where.id) {
      return false;
    }
    if (where.subscription?.is === null && subs.has(org.id)) {
      return false;
    }
    if (Object.prototype.hasOwnProperty.call(where, 'paymentId')) {
      const condition = where.paymentId;
      if (condition === null) {
        if (org.paymentId !== null && org.paymentId !== undefined) {
          return false;
        }
      } else if (condition && typeof condition === 'object' && 'not' in condition) {
        if (condition.not === null && (org.paymentId === null || org.paymentId === undefined)) {
          return false;
        }
      }
    }
    if (where.createdAt) {
      const createdAt = new Date(org.createdAt).getTime();
      if (
        where.createdAt.lt !== undefined &&
        !(createdAt < new Date(where.createdAt.lt).getTime())
      ) {
        return false;
      }
      if (
        where.createdAt.gte !== undefined &&
        !(createdAt >= new Date(where.createdAt.gte).getTime())
      ) {
        return false;
      }
    }
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((clause) => matchesOrganization(org, clause))) {
        return false;
      }
    }
    return true;
  };

  const prisma = {
    __writes: writes,
    __orgUpdates: orgUpdates,
    __subscriptions: subs,
    organization: {
      async findMany(args) {
        return [...store.values()]
          .filter((org) => matchesOrganization(org, args?.where))
          .map((org) => ({
            id: org.id,
            name: org.name,
            paymentId: org.paymentId ?? null,
            createdAt: org.createdAt,
          }));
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
      async updateMany(args) {
        const matched = [...store.values()].filter((org) =>
          matchesOrganization(org, args.where)
        );
        if (matched.length === 0) {
          return { count: 0 };
        }
        orgUpdates.push(args);
        for (const org of matched) {
          store.set(org.id, { ...org, ...args.data });
        }
        return { count: matched.length };
      },
    },
    integration: {
      async findMany(args) {
        const ids = args?.where?.organizationId?.in;
        return integrations
          .filter((row) => {
            if (ids && !ids.includes(row.organizationId)) {
              return false;
            }
            if (args?.where?.disabled === false && row.disabled !== false) {
              return false;
            }
            if (args?.where?.deletedAt === null && (row.deletedAt ?? null) !== null) {
              return false;
            }
            return true;
          })
          .map((row) => ({ organizationId: row.organizationId }));
      },
    },
    userOrganization: {
      async findMany(args) {
        const ids = args?.where?.organizationId?.in;
        return memberships
          .filter((row) => {
            if (ids && !ids.includes(row.organizationId)) {
              return false;
            }
            if (args?.where?.disabled === false && row.disabled !== false) {
              return false;
            }
            return true;
          })
          .map((row) => ({ organizationId: row.organizationId }));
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
          async updateMany(args) {
            const matched = [...store.values()].filter((org) =>
              matchesOrganization(org, args.where)
            );
            if (matched.length === 0) {
              return { count: 0 };
            }
            pendingOrgUpdates.push(args);
            return { count: matched.length };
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
          const ids =
            args.where?.id !== undefined
              ? [args.where.id]
              : [...store.values()]
                  .filter((org) => matchesOrganization(org, args.where))
                  .map((org) => org.id);
          for (const id of ids) {
            const current = store.get(id);
            if (current) {
              store.set(id, { ...current, ...args.data });
            }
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

test('TIER_CHANNELS and TIER_MEMBERS stay in lockstep with pricing.ts', () => {
  const pricing = readFileSync(
    join(
      repoRoot,
      'libraries/nestjs-libraries/src/database/prisma/subscriptions/pricing.ts'
    ),
    'utf8'
  );
  for (const [tier, channels] of Object.entries(TIER_CHANNELS)) {
    const section = pricing.match(new RegExp(`${tier}:\\s*\\{([\\s\\S]*?)\\n  \\}`));
    assert.ok(section, `pricing.ts must define ${tier}`);
    const channelMatch = section[1].match(/channel:\s*(\d+)/);
    assert.ok(channelMatch, `pricing.ts must define channel for ${tier}`);
    assert.equal(
      Number(channelMatch[1]),
      channels,
      `${tier} channel cap must match pricing.ts`
    );
    const membersMatch = section[1].match(/team_members:\s*(\d+)/);
    assert.ok(membersMatch, `pricing.ts must define team_members for ${tier}`);
    assert.equal(
      Number(membersMatch[1]),
      TIER_MEMBERS[tier],
      `${tier} team-member cap must match pricing.ts`
    );
  }
});

test('parseArgs requires an explicit tier and created-before cutoff and defaults to dry run', () => {
  const options = parseArgs(
    ['--tier', 'pro', '--created-before', CUTOFF],
    {}
  );
  assert.equal(options.tier, 'PRO');
  assert.equal(options.apply, false);
  assert.equal(options.json, false);
  assert.ok(options.createdBefore instanceof Date);
  assert.equal(options.createdBefore.toISOString(), CUTOFF);

  assert.throws(() => parseArgs([], {}), /--tier is required/);
  assert.throws(() => parseArgs(['--tier', 'enterprise'], {}), /Unknown tier/);
  assert.throws(() => parseArgs(['--apply'], {}), /--tier is required/);
  assert.throws(
    () => parseArgs(['--tier', 'PRO'], {}),
    /--created-before is required/
  );
  assert.throws(
    () => parseArgs(['--tier', 'PRO', '--created-before'], {}),
    /--created-before requires a value/
  );
  assert.throws(
    () => parseArgs(['--tier', 'PRO', '--created-before', 'not-a-date'], {}),
    /valid ISO-8601/
  );
  assert.throws(() => parseArgs(['--nope'], {}), /Unknown argument/);
  assert.throws(
    () =>
      parseArgs(
        ['--tier', 'PRO', '--created-before', CUTOFF, '--apply', '--dry-run'],
        {}
      ),
    /cannot be combined/
  );
  const parsed = parseArgs(
    [
      '--tier=TEAM',
      `--created-before=${CUTOFF}`,
      '--apply',
      '--json',
      '--database-url=x',
    ],
    {}
  );
  assert.equal(parsed.apply, true);
  assert.equal(parsed.createdBefore.toISOString(), CUTOFF);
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

test('runBackfill requires createdBefore', async () => {
  const { prisma } = makePrismaFake();
  await assert.rejects(
    () => runBackfill({ prisma, tier: 'PRO' }),
    /createdBefore is required/
  );
  await assert.rejects(
    () => runBackfill({ prisma, tier: 'PRO', createdBefore: 'nope' }),
    /valid ISO-8601/
  );
});

test('dry run lists missing organizations and writes nothing', async () => {
  const { prisma, writes, orgUpdates, subs } = makePrismaFake({
    organizations: [
      { id: 'org-a', name: 'Alpha' },
      { id: 'org-b', name: 'Beta' },
    ],
    subscriptions: new Map([['org-existing', { organizationId: 'org-existing' }]]),
  });

  const report = await runBackfill({
    prisma,
    tier: 'PRO',
    createdBefore: CUTOFF,
    apply: false,
  });

  assert.equal(report.dryRun, true);
  assert.equal(report.tier, 'PRO');
  assert.equal(report.totalChannels, 10);
  assert.equal(report.totalTeamMembers, 3);
  assert.equal(report.createdBefore, CUTOFF);
  assert.equal(report.planned, 2);
  assert.deepEqual(
    report.organizations.map((org) => org.id),
    ['org-a', 'org-b']
  );
  assert.deepEqual(report.granted, []);
  assert.deepEqual(report.skipped, []);
  assert.deepEqual(report.overLimit, []);
  assert.equal(writes.length, 0);
  assert.equal(orgUpdates.length, 0);
  assert.equal(subs.size, 1);
});

test('organizations with a paymentId or created on/after the cutoff are skipped and reported', async () => {
  const { prisma, writes, orgUpdates, subs, store } = makePrismaFake({
    organizations: [
      {
        id: 'org-ok',
        name: 'Eligible',
        paymentId: null,
        createdAt: '2026-11-01T00:00:00.000Z',
      },
      {
        id: 'org-cancelled',
        name: 'Cancelled customer',
        paymentId: 'cus_cancelled',
        paymentProvider: 'stripe',
        createdAt: '2026-11-02T00:00:00.000Z',
      },
      {
        id: 'org-checkout',
        name: 'Open checkout',
        paymentId: 'cus_open',
        paymentProvider: 'stripe',
        createdAt: '2026-11-03T00:00:00.000Z',
      },
      {
        id: 'org-new',
        name: 'Created at cutoff',
        paymentId: null,
        createdAt: CUTOFF,
      },
      {
        id: 'org-later',
        name: 'Created after cutoff',
        paymentId: null,
        createdAt: '2026-12-02T00:00:00.000Z',
      },
      {
        id: 'org-both',
        name: 'Both reasons',
        paymentId: 'cus_both',
        paymentProvider: 'stripe',
        createdAt: '2026-12-03T00:00:00.000Z',
      },
      {
        id: 'org-sub',
        name: 'Already subscribed',
        paymentId: 'cus_sub',
        paymentProvider: 'stripe',
        createdAt: '2026-10-01T00:00:00.000Z',
      },
    ],
    subscriptions: new Map([['org-sub', { organizationId: 'org-sub' }]]),
  });

  const dryRun = await runBackfill({
    prisma,
    tier: 'PRO',
    createdBefore: CUTOFF,
    apply: false,
  });
  assert.equal(dryRun.planned, 1);
  assert.deepEqual(
    dryRun.organizations.map((org) => org.id),
    ['org-ok']
  );
  assert.deepEqual(
    dryRun.skipped.map((row) => row.id),
    ['org-cancelled', 'org-checkout', 'org-new', 'org-later', 'org-both']
  );
  const skippedById = new Map(dryRun.skipped.map((row) => [row.id, row]));
  assert.equal(skippedById.get('org-cancelled').reason, 'has a paymentId');
  assert.equal(skippedById.get('org-cancelled').paymentId, 'cus_cancelled');
  assert.equal(
    skippedById.get('org-cancelled').createdAt,
    '2026-11-02T00:00:00.000Z'
  );
  assert.equal(
    skippedById.get('org-checkout').reason,
    'has a paymentId'
  );
  assert.equal(
    skippedById.get('org-new').reason,
    'created on or after cutoff'
  );
  assert.equal(
    skippedById.get('org-later').reason,
    'created on or after cutoff'
  );
  assert.equal(
    skippedById.get('org-both').reason,
    'has a paymentId and created on or after cutoff'
  );
  assert.equal(writes.length, 0);
  assert.equal(orgUpdates.length, 0);

  const applied = await runBackfill({
    prisma,
    tier: 'PRO',
    createdBefore: CUTOFF,
    apply: true,
  });
  assert.deepEqual(applied.granted, ['org-ok']);
  assert.deepEqual(
    applied.skipped.map((row) => row.id),
    ['org-cancelled', 'org-checkout', 'org-new', 'org-later', 'org-both']
  );
  assert.equal(applied.failed.length, 0);
  assert.equal(subs.has('org-cancelled'), false);
  assert.equal(subs.has('org-checkout'), false);
  assert.equal(subs.has('org-new'), false);
  assert.equal(subs.has('org-later'), false);
  assert.equal(subs.has('org-both'), false);
  assert.equal(subs.has('org-ok'), true);
  assert.equal(store.get('org-cancelled').paymentId, 'cus_cancelled');
  assert.equal(store.get('org-checkout').paymentId, 'cus_open');
  assert.equal(store.get('org-both').paymentId, 'cus_both');
  assert.equal(store.get('org-new').paymentId, null);
  assert.equal(store.get('org-later').paymentId, null);
  assert.equal(store.get('org-ok').paymentId, 'manual:org-ok');
  assert.equal(orgUpdates.length, 1);
  assert.equal(orgUpdates[0].where.id, 'org-ok');
});

test('apply grants only eligible organizations, idempotently', async () => {
  const existingSub = {
    organizationId: 'org-paid',
    subscriptionTier: 'PRO',
    provider: 'stripe',
  };
  const { prisma, writes, orgUpdates, subs, store } = makePrismaFake({
    organizations: [
      { id: 'org-a', name: 'Alpha' },
      { id: 'org-b', name: 'Beta' },
      { id: 'org-paid', name: 'Paid', paymentId: 'cus_paid' },
    ],
    subscriptions: new Map([['org-paid', existingSub]]),
  });

  const first = await runBackfill({
    prisma,
    tier: 'AGENCY',
    createdBefore: CUTOFF,
    apply: true,
  });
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

  const beforeSecond = JSON.stringify([...subs.entries()]);
  const beforeStore = JSON.stringify([...store.entries()]);
  const second = await runBackfill({
    prisma,
    tier: 'AGENCY',
    createdBefore: CUTOFF,
    apply: true,
  });
  assert.equal(second.planned, 0);
  assert.deepEqual(second.granted, []);
  assert.deepEqual(second.skipped, []);
  assert.deepEqual(second.failed, []);
  assert.equal(writes.length, 2, 'second run must not write anything');
  assert.equal(orgUpdates.length, 2, 'second run must not update any org');
  assert.equal(JSON.stringify([...subs.entries()]), beforeSecond);
  assert.equal(JSON.stringify([...store.entries()]), beforeStore);
});

test('dry run lists organizations whose enabled channels or members exceed the granted tier', async () => {
  const integrations = [];
  for (let index = 0; index < 11; index += 1) {
    integrations.push({
      organizationId: 'org-channels',
      disabled: false,
      deletedAt: null,
    });
  }
  integrations.push(
    { organizationId: 'org-channels', disabled: true, deletedAt: null },
    { organizationId: 'org-channels', disabled: false, deletedAt: new Date() }
  );
  for (let index = 0; index < 10; index += 1) {
    integrations.push({
      organizationId: 'org-within',
      disabled: false,
      deletedAt: null,
    });
  }
  integrations.push(
    { organizationId: 'org-within', disabled: true, deletedAt: null },
    { organizationId: 'org-within', disabled: false, deletedAt: new Date() }
  );
  integrations.push({
    organizationId: 'org-members',
    disabled: false,
    deletedAt: null,
  });
  for (let index = 0; index < 50; index += 1) {
    integrations.push({
      organizationId: 'org-paid',
      disabled: false,
      deletedAt: null,
    });
  }

  const memberships = [
    { organizationId: 'org-channels', disabled: false },
    { organizationId: 'org-members', disabled: false },
    { organizationId: 'org-members', disabled: false },
    { organizationId: 'org-members', disabled: false },
    { organizationId: 'org-members', disabled: false },
    { organizationId: 'org-members', disabled: true },
    { organizationId: 'org-within', disabled: false },
    { organizationId: 'org-within', disabled: false },
    { organizationId: 'org-within', disabled: false },
    { organizationId: 'org-within', disabled: true },
    { organizationId: 'org-paid', disabled: false },
  ];

  const { prisma } = makePrismaFake({
    organizations: [
      { id: 'org-channels', name: 'Too many channels' },
      { id: 'org-members', name: 'Too many members' },
      { id: 'org-within', name: 'Within limits' },
      { id: 'org-paid', name: 'Skipped paid', paymentId: 'cus_paid' },
    ],
    integrations,
    memberships,
  });

  const report = await runBackfill({
    prisma,
    tier: 'PRO',
    createdBefore: CUTOFF,
    apply: false,
  });

  assert.equal(report.planned, 3);
  assert.deepEqual(
    report.overLimit.map((row) => row.id),
    ['org-channels', 'org-members']
  );
  const byId = new Map(report.overLimit.map((row) => [row.id, row]));
  assert.deepEqual(byId.get('org-channels'), {
    id: 'org-channels',
    name: 'Too many channels',
    enabledChannels: 11,
    enabledMembers: 1,
    channelLimit: 10,
    memberLimit: 3,
  });
  assert.deepEqual(byId.get('org-members'), {
    id: 'org-members',
    name: 'Too many members',
    enabledChannels: 1,
    enabledMembers: 4,
    channelLimit: 10,
    memberLimit: 3,
  });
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

  const report = await runBackfill({
    prisma,
    tier: 'STARTER',
    createdBefore: CUTOFF,
    apply: true,
  });

  assert.equal(report.planned, 1);
  assert.deepEqual(report.granted, []);
  assert.deepEqual(report.skipped, [
    {
      id: 'org-race',
      name: 'Race',
      reason: 'subscription already exists',
    },
  ]);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(subs.get('org-race'), existing);
  assert.equal(orgUpdates.length, 0, 'a skipped org must not be rebound to manual');
});

test('a paymentId bound after the selection snapshot is skipped and the grant is rolled back', async () => {
  let fake;
  fake = makePrismaFake({
    organizations: [{ id: 'org-race', name: 'Race' }],
    onCreate: async () => {
      // Simulate a checkout binding the vendor customer after the selection
      // snapshot and before this organization's transaction writes.
      const current = fake.store.get('org-race');
      fake.store.set('org-race', {
        ...current,
        paymentId: 'cus_open',
        paymentProvider: 'stripe',
      });
    },
  });

  const report = await runBackfill({
    prisma: fake.prisma,
    tier: 'PRO',
    createdBefore: CUTOFF,
    apply: true,
  });

  assert.equal(report.planned, 1);
  assert.deepEqual(report.granted, []);
  assert.deepEqual(report.skipped, [
    {
      id: 'org-race',
      name: 'Race',
      reason: 'paymentId changed after selection',
    },
  ]);
  assert.deepEqual(report.failed, []);
  assert.equal(fake.subs.has('org-race'), false, 'subscription must roll back');
  assert.equal(fake.writes.length, 0, 'no subscription may be committed');
  assert.equal(fake.orgUpdates.length, 0, 'no org binding may be written');
  assert.equal(fake.store.get('org-race').paymentId, 'cus_open');
  assert.equal(fake.store.get('org-race').paymentProvider, 'stripe');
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

  const report = await runBackfill({
    prisma,
    tier: 'PRO',
    createdBefore: CUTOFF,
    apply: true,
  });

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
  assert.match(run.stdout, /--created-before <iso>/);
  assert.match(run.stdout, /dry run/i);
});

test('the CLI rejects a missing tier or cutoff before connecting to a database', () => {
  const missingTier = spawnSync(
    process.execPath,
    [join(here, 'backfill-existing-org-subscriptions.mjs'), '--apply'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: 'postgresql://unused' },
    }
  );
  assert.equal(missingTier.status, 2);
  assert.match(missingTier.stderr, /--tier is required/);

  const missingCutoff = spawnSync(
    process.execPath,
    [
      join(here, 'backfill-existing-org-subscriptions.mjs'),
      '--tier',
      'PRO',
      '--apply',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: 'postgresql://unused' },
    }
  );
  assert.equal(missingCutoff.status, 2);
  assert.match(missingCutoff.stderr, /--created-before is required/);
});
