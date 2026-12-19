#!/usr/bin/env node
/**
 * KAN-2707: one-time operator backfill that grants a manual plan to every
 * existing organization that has no Subscription row.
 *
 * Why: before v2.0.0 billing was never switched on in production, so every
 * existing organization has no Subscription row. Once a payment-provider key
 * turns billing on, those organizations fall back to STARTER (3 channels, no
 * API access, 1 seat), scheduled posts fail with "This workspace has no active
 * plan", and public API credentials return 401. Run this tool with the plan
 * Rick decides on BEFORE setting the payment-provider keys (KAN-2334).
 *
 * Dry run by default. Pass `--apply` to grant the plan. The grant mirrors
 * `SubscriptionService.addSubscription` (provider `manual`, org payment ref
 * `manual:<orgId>`, MONTHLY period, the tier's channel cap) but only inserts
 * where no Subscription row exists, so it is idempotent and never overwrites a
 * paid, lifetime or soft-deleted row. A concurrent insert loses with P2002 and
 * is reported as skipped.
 *
 * Usage:
 *   DATABASE_URL=postgresql://... node tools/db/backfill-existing-org-subscriptions.mjs --tier PRO
 *   DATABASE_URL=postgresql://... node tools/db/backfill-existing-org-subscriptions.mjs --tier PRO --apply
 *
 * Options:
 *   --tier <tier>          Plan to grant: STARTER, PRO, TEAM or AGENCY (required)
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

/**
 * Grant `tier` to every organization with no Subscription row.
 *
 * `prisma` is the generated PrismaClient (or a fake with the same surface in
 * tests). Returns a deterministic report; never writes when `apply` is false.
 */
export async function runBackfill({ prisma, tier, apply = false }) {
  const normalized = normalizeTier(tier);
  const organizations = await prisma.organization.findMany({
    where: { subscription: { is: null } },
    select: { id: true, name: true },
    orderBy: { createdAt: 'asc' },
  });

  const report = {
    dryRun: !apply,
    tier: normalized,
    totalChannels: TIER_CHANNELS[normalized],
    planned: organizations.length,
    organizations: organizations.map((org) => ({
      id: org.id,
      name: org.name ?? null,
    })),
    granted: [],
    skipped: [],
    failed: [],
  };

  if (!apply) {
    return report;
  }

  for (const org of organizations) {
    const grant = buildManualGrant(org.id, normalized);
    try {
      await prisma.$transaction(async (tx) => {
        await tx.subscription.create({ data: grant.subscription });
        await tx.organization.update({
          where: { id: org.id },
          data: grant.organization,
        });
      });
      report.granted.push(org.id);
    } catch (error) {
      if (isUniqueViolation(error)) {
        // A subscription row appeared after the snapshot (another run or a
        // checkout). The transaction rolled back; never overwrite it.
        report.skipped.push({
          id: org.id,
          reason: 'subscription already exists',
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
  }

  return options;
}

function printUsage() {
  console.log(`Grant a manual plan to every organization without a Subscription row.

Usage:
  DATABASE_URL=postgresql://... node tools/db/backfill-existing-org-subscriptions.mjs --tier <tier> [options]

Options:
  --tier <tier>          Plan to grant: STARTER, PRO, TEAM or AGENCY (required)
  --apply                Write the grants (default: dry run)
  --dry-run              Explicitly select dry-run mode (default)
  --database-url <url>   Override DATABASE_URL
  --json                 Machine-readable output
  --help, -h             Show this help

Run the dry run, confirm the count with KAN-2334, then pass --apply BEFORE
setting the Stripe/payment-provider keys that enable billing. Re-running is a
no-op for already-granted organizations.`);
}

function printReport(report) {
  console.log(
    `Existing-organization billing backfill (${report.dryRun ? 'DRY RUN' : 'APPLY'})`
  );
  console.log(
    `Tier: ${report.tier} (manual, ${DEFAULT_PERIOD}, ${report.totalChannels} channels)`
  );
  console.log(
    `Organizations without a Subscription row: ${report.planned}`
  );

  if (report.planned === 0) {
    console.log('Nothing to grant.');
    return;
  }

  for (const org of report.organizations) {
    console.log(`  ${org.id}${org.name ? ` (${org.name})` : ''}`);
  }

  if (report.dryRun) {
    console.log(
      '\nDry run: nothing was written. Re-run with --apply to grant this plan to these organizations.'
    );
    return;
  }

  for (const id of report.granted) {
    console.log(`  granted ${id}`);
  }
  for (const row of report.skipped) {
    console.log(`  skipped ${row.id}: ${row.reason}`);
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
