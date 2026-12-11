#!/usr/bin/env node
/**
 * One-off operator tool: reconcile Stripe add-on subscriptions orphaned before
 * v1.7.0.
 *
 * v1.7.0 cancels an organization's add-on subscriptions when its base
 * subscription ends. Orgs whose base ended before that change can still have
 * live add-ons that keep billing. This tool lists live Postmill add-on
 * subscriptions (`metadata.service: postmill` with `metadata.addon`) whose
 * customer has no live base subscription.
 *
 * Dry run by default. Pass `--cancel` to cancel the listed subscriptions
 * immediately. Refunds are deliberately out of scope.
 *
 * Usage:
 *   STRIPE_SECRET_KEY=sk_live_... node tools/stripe/reconcile-orphaned-addons.mjs
 *   STRIPE_SECRET_KEY=sk_live_... node tools/stripe/reconcile-orphaned-addons.mjs --cancel
 *
 * Options:
 *   --cancel             Cancel every orphaned add-on (default: dry run)
 *   --customer <cus_id>  Only inspect one Stripe customer
 *   --json               Machine-readable output
 *   --help, -h           Show this help
 *
 * Exit codes: 0 success, 1 cancellation failure, 2 usage/configuration error.
 */

import Stripe from 'stripe';
import {
  isLiveSubscription,
  selectOrphanedAddons,
} from './orphaned-addons.mjs';

// Pinned to the version the app's Stripe adapter uses so both see the same
// subscription shape. See libraries/providers/stripe/src/v1/payments.adapter.ts.
const STRIPE_API_VERSION = '2025-09-30.clover';

function printUsage() {
  console.log(`Reconcile Stripe add-on subscriptions orphaned before v1.7.0.

Lists live Postmill add-on subscriptions (\`metadata.service: postmill\` with
\`metadata.addon\`) whose customer has no live base subscription. Dry run by
default; --cancel cancels them immediately.

Usage:
  STRIPE_SECRET_KEY=sk_live_... node tools/stripe/reconcile-orphaned-addons.mjs [options]

Options:
  --cancel             Cancel every orphaned add-on (default: dry run)
  --customer <cus_id>  Only inspect one Stripe customer
  --json               Machine-readable output
  --help, -h           Show this help

Refunds are not handled here; decide them separately in the Stripe dashboard.`);
}

function parseArgs(argv) {
  const options = { cancel: false, customer: null, json: false, help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--cancel') {
      options.cancel = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--customer') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('--customer requires a Stripe customer id');
      }
      options.customer = value;
      index += 1;
    } else if (arg.startsWith('--customer=')) {
      const value = arg.slice('--customer='.length);
      if (!value) {
        throw new Error('--customer requires a Stripe customer id');
      }
      options.customer = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

/** All live subscriptions, optionally scoped to one customer. */
async function fetchLiveSubscriptions(stripe, customer) {
  const subscriptions = [];
  const list = customer
    ? stripe.subscriptions.list({ customer, status: 'all', limit: 100 })
    : stripe.subscriptions.list({ status: 'all', limit: 100 });

  await list.autoPagingEach((subscription) => {
    if (isLiveSubscription(subscription)) {
      subscriptions.push(subscription);
    }
  });

  return subscriptions;
}

function describeOrphan({ customer, subscription }) {
  return {
    customer,
    subscription: subscription.id,
    addon: subscription.metadata?.addon ?? null,
    status: subscription.status,
    quantity: subscription.items?.data?.[0]?.quantity ?? 1,
    created: subscription.created
      ? new Date(subscription.created * 1000).toISOString()
      : null,
  };
}

function printHuman(report) {
  const rows = report.orphans;
  console.log(
    `Stripe add-on reconciliation (${report.dryRun ? 'DRY RUN' : 'CANCEL'})`,
  );

  if (rows.length === 0) {
    console.log('No orphaned add-on subscriptions found.');
    return;
  }

  const customers = new Set(rows.map((row) => row.customer));
  console.log(
    `Found ${rows.length} orphaned add-on subscription(s) across ${customers.size} customer(s):\n`,
  );
  for (const row of rows) {
    console.log(
      `  customer=${row.customer} subscription=${row.subscription} addon=${row.addon} ` +
        `status=${row.status} quantity=${row.quantity} created=${row.created ?? 'unknown'}`,
    );
  }

  if (report.dryRun) {
    console.log(
      '\nDry run: nothing was cancelled. Re-run with --cancel to cancel these subscriptions immediately.',
    );
    console.log(
      'Refunds are not handled by this tool; decide them separately in the Stripe dashboard.',
    );
    return;
  }

  for (const row of report.canceled) {
    console.log(
      `  cancelled ${row.subscription} (${row.addon}, customer ${row.customer})`,
    );
  }
  for (const row of report.skipped) {
    console.log(
      `  skipped ${row.subscription} (${row.addon}, customer ${row.customer}): ${row.reason}`,
    );
  }
  for (const row of report.failed) {
    console.error(
      `  FAILED ${row.subscription} (${row.addon}, customer ${row.customer}): ${row.error}`,
    );
  }
  console.log(
    `\nCancelled ${report.canceled.length} of ${rows.length}; ` +
      `${report.skipped.length} skipped, ${report.failed.length} failed.`,
  );
}

/**
 * Re-check each customer immediately before cancelling so a base subscription
 * created while the operator reviewed the dry run is never left without its
 * add-ons.
 */
async function cancelOrphans(stripe, orphans) {
  const byCustomer = new Map();
  for (const orphan of orphans) {
    const group = byCustomer.get(orphan.customer) ?? [];
    group.push(orphan);
    byCustomer.set(orphan.customer, group);
  }

  const report = { canceled: [], skipped: [], failed: [] };

  for (const [customer, group] of byCustomer) {
    let live;
    try {
      live = await fetchLiveSubscriptions(stripe, customer);
    } catch (error) {
      const message = error?.message ? String(error.message) : String(error);
      for (const orphan of group) {
        report.failed.push({ ...describeOrphan(orphan), error: message });
      }
      continue;
    }

    const liveIds = new Set(live.map((subscription) => subscription.id));
    const stillOrphaned = new Set(
      selectOrphanedAddons(live)
        .filter((orphan) => orphan.customer === customer)
        .map((orphan) => orphan.subscription.id),
    );

    for (const orphan of group) {
      const row = describeOrphan(orphan);
      if (!liveIds.has(orphan.subscription.id)) {
        report.skipped.push({
          ...row,
          reason: 'subscription is no longer live; not cancelled',
        });
        continue;
      }
      if (!stillOrphaned.has(orphan.subscription.id)) {
        report.skipped.push({
          ...row,
          reason: 'customer has a live base subscription again; not cancelled',
        });
        continue;
      }

      try {
        await stripe.subscriptions.cancel(orphan.subscription.id);
        report.canceled.push(row);
      } catch (error) {
        report.failed.push({
          ...row,
          error: error?.message ? String(error.message) : String(error),
        });
      }
    }
  }

  return report;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`reconcile-orphaned-addons: ${error.message}`);
    printUsage();
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    printUsage();
    return;
  }

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    console.error('reconcile-orphaned-addons: STRIPE_SECRET_KEY is not set.');
    process.exitCode = 2;
    return;
  }

  const stripe = new Stripe(secretKey, {
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: 2,
  });

  const live = await fetchLiveSubscriptions(stripe, options.customer);
  const orphans = selectOrphanedAddons(live);

  if (!options.cancel) {
    const report = {
      dryRun: true,
      orphans: orphans.map(describeOrphan),
      canceled: [],
      skipped: [],
      failed: [],
    };
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printHuman(report);
    }
    return;
  }

  const { canceled, skipped, failed } = await cancelOrphans(stripe, orphans);
  const report = {
    dryRun: false,
    orphans: orphans.map(describeOrphan),
    canceled,
    skipped,
    failed,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHuman(report);
  }

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(
    `reconcile-orphaned-addons: ${error?.message ? String(error.message) : String(error)}`,
  );
  process.exitCode = 1;
});
