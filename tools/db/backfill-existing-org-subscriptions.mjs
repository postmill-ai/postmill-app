#!/usr/bin/env node
/**
 * KAN-2707 / KAN-2798: one-time operator backfill that grants a manual plan to
 * existing organizations that predate billing enablement, have never touched
 * billing (`paymentId` is null), and have no Subscription row.
 *
 * Why: before v2.0.0 billing was never switched on in production, so every
 * existing organization has no Subscription row. Once a payment-provider key
 * turns billing on, those organizations fall back to STARTER (3 channels, no
 * API access, 1 seat), scheduled posts fail with "This workspace has no active
 * plan", and public API credentials return 401. Run this tool with the plan
 * Rick decides on BEFORE setting the payment-provider keys (KAN-2334).
 *
 * The `--created-before` cutoff is required. Organizations created on or after
 * it, and organizations that already have a `paymentId` (a cancelled customer,
 * an open checkout, or any prior billing identity), are skipped and listed in
 * the report rather than granted a free plan or rebound to `manual:<orgId>`.
 * The grant mirrors `SubscriptionService.addSubscription` (provider `manual`,
 * org payment ref `manual:<orgId>`, MONTHLY period, the tier's channel cap)
 * and only inserts where no Subscription row exists, so it never overwrites a
 * paid, lifetime or soft-deleted row. A concurrent insert loses with P2002 and
 * is reported as skipped; a billing identity (`paymentId`) bound after the
 * selection snapshot fails the conditional organization update, rolls back the
 * subscription insert, and is reported as skipped too.
 *
 * Re-runs: run this tool exactly once with a cutoff before billing is enabled.
 * With the same cutoff, a second run skips already-granted organizations (they
 * now have a Subscription row) and changes nothing; it is NOT a safe way to
 * grant plans after billing is on. Organizations with billing history or
 * created after the cutoff are always skipped, and the dry run lists
 * organizations whose enabled channels or members exceed the granted tier
 * (their first billing event will prune them).
 *
 * Usage:
 *   DATABASE_URL=postgresql://... node tools/db/backfill-existing-org-subscriptions.mjs --tier PRO --created-before 2026-12-19T00:00:00Z
 *   DATABASE_URL=postgresql://... node tools/db/backfill-existing-org-subscriptions.mjs --tier PRO --created-before 2026-12-19T00:00:00Z --apply
 *
 * Options:
 *   --tier <tier>          Plan to grant: STARTER, PRO, TEAM or AGENCY (required)
 *   --created-before <iso> Skip organizations created at or after this ISO-8601 date/time (required)
 *   --apply                Write the grants (default: dry run)
 *   --dry-run              Explicitly select dry-run mode (default)
 *   --database-url <url>   Override DATABASE_URL
 *   --json                 Machine-readable output
 *   --help, -h             Show this help
 *
 * Exit codes: 0 success, 1 one or more grants failed, 2 usage/configuration error.
 */

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MANUAL_PROVIDER = 'manual';
export const DEFAULT_PERIOD = 'MONTHLY';

/**
 * Tier channel caps, kept in lockstep with `pricing.ts` by the unit test
 * (tools/db/backfill-existing-org-subscriptions.test.mjs).
 */
export const TIER_CHANNELS = Object.freeze({
  STARTER: 3,
  PRO: 10,
  TEAM: 30,
  AGENCY: 100,
});

/**
 * Tier team-member caps, kept in lockstep with `pricing.ts` by the unit test
 * (tools/db/backfill-existing-org-subscriptions.test.mjs).
 */
export const TIER_MEMBERS = Object.freeze({
  STARTER: 1,
  PRO: 3,
  TEAM: 10,
  AGENCY: 25,
});

export function normalizeTier(value) {
  const tier = String(value ?? '').trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(TIER_CHANNELS, tier)) {
    throw new Error(
      `Unknown tier "${value}". Expected STARTER, PRO, TEAM or AGENCY.`
    );
  }
  return tier;
}

/** Build the exact rows a manual plan grant writes for one organization. */
export function buildManualGrant(
  orgId,
  tier,
  {
    id = randomUUID(),
    identifier = randomUUID().replace(/-/g, '').slice(0, 12),
  } = {}
) {
  const normalized = normalizeTier(tier);
  return {
    subscription: {
      id,
      organizationId: orgId,
      subscriptionTier: normalized,
      identifier,
      period: DEFAULT_PERIOD,
      totalChannels: TIER_CHANNELS[normalized],
      isLifetime: false,
      provider: MANUAL_PROVIDER,
      cancelAt: null,
      deletedAt: null,
      gracePeriodEnd: null,
      pendingTier: null,
      pendingPeriod: null,
      pendingApprovalTier: null,
      pendingApprovalPeriod: null,
    },
    organization: {
      paymentId: `manual:${orgId}`,
      paymentProvider: MANUAL_PROVIDER,
      isTrailing: false,
      allowTrial: false,
    },
  };
}

function isUniqueViolation(error) {
  return error?.code === 'P2002';
}

const PAYMENT_IDENTITY_CHANGED_CODE = 'PAYMENT_IDENTITY_CHANGED';

class PaymentIdentityChangedError extends Error {
  constructor() {
    super('organization payment identity changed after selection');
    this.name = 'PaymentIdentityChangedError';
    this.code = PAYMENT_IDENTITY_CHANGED_CODE;
  }
}

function isPaymentIdentityChanged(error) {
  return (
    error instanceof PaymentIdentityChangedError ||
    error?.code === PAYMENT_IDENTITY_CHANGED_CODE
  );
}

function normalizeCreatedBefore(value) {
  if (!value) {
    throw new Error(
      'createdBefore is required (pass --created-before <ISO-8601 date/time>)'
    );
  }
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error('--created-before must be a valid ISO-8601 date/time');
  }
  return date;
}

function toIsoString(value) {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }
  return null;
}

function skippedOrganization(org, cutoff) {
  const hasPaymentId = org.paymentId !== null && org.paymentId !== undefined;
  const createdIso = toIsoString(org.createdAt);
  const createdOnOrAfterCutoff =
    createdIso !== null && new Date(createdIso).getTime() >= cutoff.getTime();
  const reasons = [];
  if (hasPaymentId) {
    reasons.push('has a paymentId');
  }
  if (createdOnOrAfterCutoff) {
    reasons.push('created on or after cutoff');
  }
  return {
    id: org.id,
    name: org.name ?? null,
    reason: reasons.length
      ? reasons.join(' and ')
      : 'does not match the backfill criteria',
    paymentId: org.paymentId ?? null,
    createdAt: createdIso,
  };
}

/**
 * List organizations that would lose channels/members on the first billing
 * event after receiving `tier`. Mirrors the counts `_pruneToPlanLimits` uses:
 * enabled (not disabled, not soft-deleted) integrations and enabled memberships.
 */
async function findOverLimitOrganizations({ prisma, organizations, tier }) {
  if (organizations.length === 0) {
    return [];
  }
  const ids = organizations.map((org) => org.id);
  const [integrations, memberships] = await Promise.all([
    prisma.integration.findMany({
      where: {
        organizationId: { in: ids },
        disabled: false,
        deletedAt: null,
      },
      select: { organizationId: true },
    }),
    prisma.userOrganization.findMany({
      where: {
        organizationId: { in: ids },
        disabled: false,
      },
      select: { organizationId: true },
    }),
  ]);

  const channelCounts = new Map();
  for (const integration of integrations) {
    channelCounts.set(
      integration.organizationId,
      (channelCounts.get(integration.organizationId) ?? 0) + 1
    );
  }
  const memberCounts = new Map();
  for (const membership of memberships) {
    memberCounts.set(
      membership.organizationId,
      (memberCounts.get(membership.organizationId) ?? 0) + 1
    );
  }

  const channelLimit = TIER_CHANNELS[tier];
  const memberLimit = TIER_MEMBERS[tier];
  const overLimit = [];
  for (const org of organizations) {
    const enabledChannels = channelCounts.get(org.id) ?? 0;
    const enabledMembers = memberCounts.get(org.id) ?? 0;
    if (enabledChannels > channelLimit || enabledMembers > memberLimit) {
      overLimit.push({
        id: org.id,
        name: org.name ?? null,
        enabledChannels,
        enabledMembers,
        channelLimit,
        memberLimit,
      });
    }
  }
  return overLimit;
}

/**
 * Grant `tier` to every organization created before `createdBefore` that has
 * never touched billing (`paymentId` null) and has no Subscription row.
 *
 * `prisma` is the generated PrismaClient (or a fake with the same surface in
 * tests). Returns a deterministic report; never writes when `apply` is false.
 */
export async function runBackfill({
  prisma,
  tier,
  createdBefore,
  apply = false,
}) {
  const normalized = normalizeTier(tier);
  const cutoff = normalizeCreatedBefore(createdBefore);
  const organizations = await prisma.organization.findMany({
    where: {
      subscription: { is: null },
      paymentId: null,
      createdAt: { lt: cutoff },
    },
    select: { id: true, name: true },
    orderBy: { createdAt: 'asc' },
  });
  const skippedOrganizations = await prisma.organization.findMany({
    where: {
      subscription: { is: null },
      OR: [
        { paymentId: { not: null } },
        { createdAt: { gte: cutoff } },
      ],
    },
    select: { id: true, name: true, paymentId: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });

  const report = {
    dryRun: !apply,
    tier: normalized,
    totalChannels: TIER_CHANNELS[normalized],
    totalTeamMembers: TIER_MEMBERS[normalized],
    createdBefore: cutoff.toISOString(),
    planned: organizations.length,
    organizations: organizations.map((org) => ({
      id: org.id,
      name: org.name ?? null,
    })),
    skipped: skippedOrganizations.map((org) => skippedOrganization(org, cutoff)),
    granted: [],
    failed: [],
    overLimit: [],
  };

  if (!apply) {
    report.overLimit = await findOverLimitOrganizations({
      prisma,
      organizations,
      tier: normalized,
    });
    return report;
  }

  for (const org of organizations) {
    const grant = buildManualGrant(org.id, normalized);
    try {
      await prisma.$transaction(async (tx) => {
        await tx.subscription.create({ data: grant.subscription });
        // Re-check the billing identity atomically: a checkout or payment
        // provider binding may have set paymentId after the selection snapshot.
        const { count } = await tx.organization.updateMany({
          where: { id: org.id, paymentId: null },
          data: grant.organization,
        });
        if (count !== 1) {
          throw new PaymentIdentityChangedError();
        }
      });
      report.granted.push(org.id);
    } catch (error) {
      if (isUniqueViolation(error)) {
        // A subscription row appeared after the snapshot (another run or a
        // checkout). The transaction rolled back; never overwrite it.
        report.skipped.push({
          id: org.id,
          name: org.name ?? null,
          reason: 'subscription already exists',
        });
        continue;
      }
      if (isPaymentIdentityChanged(error)) {
        // A payment identity was bound after the snapshot. The transaction
        // rolled back the subscription insert and kept the vendor binding.
        report.skipped.push({
          id: org.id,
          name: org.name ?? null,
          reason: 'paymentId changed after selection',
        });
        continue;
      }
      report.failed.push({
        id: org.id,
        error: error?.message ? String(error.message) : String(error),
      });
    }
  }

  return report;
}

export function parseArgs(argv, env = process.env) {
  const options = {
    tier: null,
    createdBefore: null,
    apply: false,
    databaseUrl: env.DATABASE_URL ?? null,
    json: false,
    help: false,
  };
  let sawApply = false;
  let sawDryRun = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--apply') {
      sawApply = true;
      options.apply = true;
    } else if (arg === '--dry-run') {
      sawDryRun = true;
      options.apply = false;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--tier') {
      const value = argv[++index];
      if (!value) {
        throw new Error('--tier requires a value');
      }
      options.tier = value;
    } else if (arg.startsWith('--tier=')) {
      const value = arg.slice('--tier='.length);
      if (!value) {
        throw new Error('--tier requires a value');
      }
      options.tier = value;
    } else if (arg === '--created-before') {
      const value = argv[++index];
      if (!value) {
        throw new Error('--created-before requires a value');
      }
      options.createdBefore = normalizeCreatedBefore(value);
    } else if (arg.startsWith('--created-before=')) {
      const value = arg.slice('--created-before='.length);
      if (!value) {
        throw new Error('--created-before requires a value');
      }
      options.createdBefore = normalizeCreatedBefore(value);
    } else if (arg === '--database-url') {
      const value = argv[++index];
      if (!value) {
        throw new Error('--database-url requires a value');
      }
      options.databaseUrl = value;
    } else if (arg.startsWith('--database-url=')) {
      const value = arg.slice('--database-url='.length);
      if (!value) {
        throw new Error('--database-url requires a value');
      }
      options.databaseUrl = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (sawApply && sawDryRun) {
    throw new Error('--apply and --dry-run cannot be combined');
  }
  if (!options.help) {
    if (!options.tier) {
      throw new Error(
        '--tier is required (STARTER, PRO, TEAM or AGENCY). Rick decides the plan for existing organizations before billing is enabled.'
      );
    }
    options.tier = normalizeTier(options.tier);
    if (!options.createdBefore) {
      throw new Error(
        '--created-before is required (ISO-8601 date/time). Choose a cutoff at or before billing was enabled so organizations created after it are skipped.'
      );
    }
  }

  return options;
}

function printUsage() {
  console.log(`Grant a manual plan to existing organizations that never touched billing.

Usage:
  DATABASE_URL=postgresql://... node tools/db/backfill-existing-org-subscriptions.mjs --tier <tier> --created-before <iso> [options]

Options:
  --tier <tier>          Plan to grant: STARTER, PRO, TEAM or AGENCY (required)
  --created-before <iso> Skip organizations created at or after this ISO-8601 date/time (required)
  --apply                Write the grants (default: dry run)
  --dry-run              Explicitly select dry-run mode (default)
  --database-url <url>   Override DATABASE_URL
  --json                 Machine-readable output
  --help, -h             Show this help

Run the dry run, confirm the planned count with KAN-2334, then pass --apply
BEFORE setting the Stripe/payment-provider keys that enable billing. Run this
tool once with a cutoff at or before billing enablement: organizations with a
paymentId (prior billing, cancelled, or open checkout) and organizations
created at or after the cutoff are skipped and listed. Re-running with the same
cutoff skips already-granted organizations, but do not re-run it after billing
is on. The dry run also lists organizations whose enabled channels or members
exceed the granted tier (their first billing event will prune them).`);
}

function printReport(report) {
  console.log(
    `Existing-organization billing backfill (${report.dryRun ? 'DRY RUN' : 'APPLY'})`
  );
  console.log(
    `Tier: ${report.tier} (manual, ${DEFAULT_PERIOD}, ${report.totalChannels} channels, ${report.totalTeamMembers} team members)`
  );
  console.log(`Created before cutoff: ${report.createdBefore}`);
  console.log(
    `Organizations eligible for the backfill: ${report.planned}`
  );

  if (report.planned === 0) {
    console.log('Nothing to grant.');
  } else {
    for (const org of report.organizations) {
      console.log(`  ${org.id}${org.name ? ` (${org.name})` : ''}`);
    }
  }

  if (report.skipped.length > 0) {
    console.log(`\nSkipped organizations: ${report.skipped.length}`);
    for (const row of report.skipped) {
      console.log(
        `  skipped ${row.id}${row.name ? ` (${row.name})` : ''}: ${row.reason}`
      );
    }
  }

  if (report.dryRun) {
    if (report.overLimit.length > 0) {
      console.log(
        `\nOrganizations over the granted ${report.tier} limits (first billing event will prune): ${report.overLimit.length}`
      );
      for (const row of report.overLimit) {
        console.log(
          `  over-limit ${row.id}${row.name ? ` (${row.name})` : ''}: ${row.enabledChannels} enabled channels (limit ${row.channelLimit}), ${row.enabledMembers} enabled members (limit ${row.memberLimit})`
        );
      }
    } else {
      console.log(
        '\nNo organizations exceed the granted tier channel or team-member limits.'
      );
    }
    console.log(
      '\nDry run: nothing was written. Re-run with --apply to grant this plan to these organizations.'
    );
    return;
  }

  for (const id of report.granted) {
    console.log(`  granted ${id}`);
  }
  for (const row of report.failed) {
    console.error(`  FAILED ${row.id}: ${row.error}`);
  }
  console.log(
    `\nGranted ${report.granted.length} of ${report.planned}; ${report.skipped.length} skipped, ${report.failed.length} failed.`
  );
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`backfill-existing-org-subscriptions: ${error.message}`);
    printUsage();
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    printUsage();
    return;
  }

  if (!options.databaseUrl) {
    console.error(
      'backfill-existing-org-subscriptions: DATABASE_URL or --database-url is required.'
    );
    process.exitCode = 2;
    return;
  }

  const { PrismaClient } = await import('@prisma/client');
  process.env.DATABASE_URL = options.databaseUrl;
  const prisma = new PrismaClient();

  try {
    const report = await runBackfill({
      prisma,
      tier: options.tier,
      createdBefore: options.createdBefore,
      apply: options.apply,
    });
    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      printReport(report);
    }
    if (report.failed.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

const invokedDirectly =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`backfill-existing-org-subscriptions: ${error.message}`);
    process.exitCode = 1;
  });
}
