/**
 * Unit tests for the orphaned add-on selection logic.
 *
 * Run with: node --test tools/stripe/orphaned-addons.test.mjs
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  customerIdOf,
  isAddonSubscription,
  isBaseSubscription,
  isLiveSubscription,
  selectOrphanedAddons,
} from './orphaned-addons.mjs';

function base(overrides = {}) {
  return {
    id: 'sub_base',
    customer: 'cus_1',
    status: 'active',
    metadata: { service: 'postmill', billing: 'PRO' },
    ...overrides,
  };
}

function addon(overrides = {}) {
  return {
    id: 'sub_addon',
    customer: 'cus_1',
    status: 'active',
    metadata: { service: 'postmill', addon: 'storage' },
    ...overrides,
  };
}

const ids = (orphans) => orphans.map((orphan) => orphan.subscription.id);

test('selects a live add-on whose customer has no base subscription', () => {
  const orphans = selectOrphanedAddons([addon()]);

  assert.deepEqual(ids(orphans), ['sub_addon']);
  assert.equal(orphans[0].customer, 'cus_1');
});

test('does not select a live add-on with an active base subscription', () => {
  assert.deepEqual(selectOrphanedAddons([base(), addon()]), []);
});

test('does not select a live add-on with a trialing base subscription', () => {
  assert.deepEqual(
    selectOrphanedAddons([base({ status: 'trialing' }), addon()]),
    [],
  );
});

test('does not select a live add-on while the base is in dunning', () => {
  for (const status of ['past_due', 'unpaid', 'incomplete', 'paused']) {
    assert.deepEqual(
      selectOrphanedAddons([base({ status }), addon()]),
      [],
      `base status ${status} must keep its add-ons`,
    );
  }
});

test('selects an add-on when its base has ended', () => {
  for (const status of ['canceled', 'incomplete_expired']) {
    const orphans = selectOrphanedAddons([base({ status }), addon()]);
    assert.deepEqual(ids(orphans), ['sub_addon'], `base status ${status}`);
  }
});

test('ignores terminal add-on subscriptions', () => {
  assert.deepEqual(selectOrphanedAddons([addon({ status: 'canceled' })]), []);
  assert.deepEqual(
    selectOrphanedAddons([addon({ status: 'incomplete_expired' })]),
    [],
  );
});

test('selects live add-ons in past_due, unpaid and incomplete states', () => {
  for (const status of ['past_due', 'unpaid', 'incomplete', 'paused']) {
    const orphans = selectOrphanedAddons([addon({ status })]);
    assert.deepEqual(ids(orphans), ['sub_addon'], `add-on status ${status}`);
  }
});

test('a base subscription from another app does not mask an orphan', () => {
  const otherApp = base({ metadata: { service: 'other-app' } });
  assert.deepEqual(ids(selectOrphanedAddons([otherApp, addon()])), [
    'sub_addon',
  ]);
});

test('a base without the postmill service tag does not mask an orphan', () => {
  const untagged = base({ metadata: {} });
  assert.deepEqual(ids(selectOrphanedAddons([untagged, addon()])), [
    'sub_addon',
  ]);
});

test('an untagged or other-app add-on is never selected', () => {
  const untagged = addon({ metadata: { addon: 'storage' } });
  const otherApp = addon({
    id: 'sub_other_app',
    metadata: { service: 'other-app', addon: 'seats' },
  });
  assert.deepEqual(selectOrphanedAddons([untagged, otherApp]), []);
});

test('handles expanded customer objects and missing customers', () => {
  assert.equal(
    customerIdOf(addon({ customer: { id: 'cus_expanded' } })),
    'cus_expanded',
  );
  assert.equal(customerIdOf(addon({ customer: null })), null);

  const orphans = selectOrphanedAddons([
    addon({ id: 'sub_a', customer: { id: 'cus_2' } }),
    addon({ id: 'sub_ignored', customer: null }),
  ]);
  assert.deepEqual(ids(orphans), ['sub_a']);
  assert.equal(orphans[0].customer, 'cus_2');
});

test('groups customers independently and returns a stable order', () => {
  const orphans = selectOrphanedAddons([
    addon({ id: 'sub_z', customer: 'cus_2' }),
    addon({
      id: 'sub_b',
      customer: 'cus_1',
      metadata: { service: 'postmill', addon: 'posts' },
    }),
    base({ customer: 'cus_3' }),
    addon({ id: 'sub_a', customer: 'cus_1' }),
  ]);

  assert.deepEqual(
    orphans.map((orphan) => `${orphan.customer}:${orphan.subscription.id}`),
    ['cus_1:sub_a', 'cus_1:sub_b', 'cus_2:sub_z'],
  );
});

test('classifies subscriptions consistently', () => {
  assert.equal(isLiveSubscription(addon({ status: 'active' })), true);
  assert.equal(isLiveSubscription(addon({ status: 'canceled' })), false);
  assert.equal(isAddonSubscription(addon()), true);
  assert.equal(isAddonSubscription(base()), false);
  assert.equal(isBaseSubscription(base()), true);
  assert.equal(isBaseSubscription(addon()), false);
});
