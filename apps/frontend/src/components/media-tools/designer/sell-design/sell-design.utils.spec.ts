import { describe, expect, it } from 'vitest';
import { categoryBreadcrumbs, sellerNetCents, sellPreflightIssue, toggleCategory, validateOfferDrafts, type SellDesignPreflight, type StoreTerms } from './sell-design.utils';

const categories = [
  { slug: 'industries', name: 'Industries', parent: null, depth: 0 },
  { slug: 'food', name: 'Food & Beverage', parent: 'industries', depth: 1 },
  { slug: 'coffee-shops', name: 'Coffee Shops', parent: 'food', depth: 2 },
  { slug: 'holidays', name: 'Holidays', parent: null, depth: 0 },
  { slug: 'specialty-events-weddings', name: 'Weddings', parent: 'holidays', depth: 1 },
];
const terms: StoreTerms = {
  sellerAgreement: { version: 'a1', title: 'Agreement', url: '/legal/seller-agreement' },
  license: { version: 'l1', title: 'Licence', types: [
    { type: 'non_exclusive', copies: 'unlimited', editionLimit: null, conflictsWith: ['limited_run'], mustCostMoreThanOthers: false, text: 'standard' },
    { type: 'limited_run', copies: 'limited', editionLimit: { min: 2, max: 100000 }, conflictsWith: ['non_exclusive'], mustCostMoreThanOthers: false, text: 'limited' },
    { type: 'exclusive', copies: 'one', editionLimit: null, conflictsWith: [], mustCostMoreThanOthers: true, text: 'exclusive' },
  ] },
  offers: { min: 1, max: 3 }, currency: 'usd',
  price: { freeAllowed: true, minPaidCents: 100, maxCents: 2147483647 },
  commissionBps: 2000, limits: { tags: { perTemplate: 15, maxLength: 32 } },
};
const drafts = (selected: Record<string, { price: string; editionLimit?: string }>) =>
  Object.fromEntries(['non_exclusive', 'limited_run', 'exclusive'].map((type) => [type, {
    selected: !!selected[type], price: selected[type]?.price || '', editionLimit: selected[type]?.editionLimit || '2',
  }]));

describe('sell design taxonomy', () => {
  it('uses full breadcrumbs to distinguish duplicate display names', () => {
    const { breadcrumb } = categoryBreadcrumbs(categories);
    expect(breadcrumb('coffee-shops')).toBe('Industries › Food & Beverage › Coffee Shops');
    expect(breadcrumb('specialty-events-weddings')).toBe('Holidays › Weddings');
  });

  it('replaces redundant ancestors and enforces the cap independently per tree', () => {
    expect(toggleCategory(['food'], 'coffee-shops', categories, 5)).toEqual(['coffee-shops']);
    const full = ['food', 'specialty-events-weddings'];
    expect(toggleCategory(full, 'coffee-shops', categories, 1)).toEqual(['specialty-events-weddings', 'coffee-shops']);
    expect(toggleCategory(['coffee-shops'], 'food', categories, 1)).toEqual(['food']);
  });
});

describe('sell design offers', () => {
  it.each([
    { non_exclusive: { price: '12' } },
    { limited_run: { price: '25', editionLimit: '10' } },
    { exclusive: { price: '500' } },
    { non_exclusive: { price: '12' }, exclusive: { price: '500' } },
    { limited_run: { price: '0', editionLimit: '5' }, exclusive: { price: '500' } },
  ])('accepts a valid offer combination %#', (selected) => {
    expect(Array.isArray(validateOfferDrafts(drafts(selected), terms))).toBe(true);
  });

  it('rejects open-license conflicts, low paid prices, bad editions and cheap buyouts', () => {
    expect(validateOfferDrafts(drafts({ non_exclusive: { price: '12' }, limited_run: { price: '20' } }), terms)).toBe('offer_conflict');
    expect(validateOfferDrafts(drafts({ non_exclusive: { price: '0.50' } }), terms)).toBe('price_floor');
    expect(validateOfferDrafts(drafts({ limited_run: { price: '20', editionLimit: '1' } }), terms)).toBe('edition_invalid');
    expect(validateOfferDrafts(drafts({ non_exclusive: { price: '100' }, exclusive: { price: '100' } }), terms)).toBe('buyout_price');
  });

  it('calculates seller earnings in integer cents', () => {
    expect(sellerNetCents(1200, 2000)).toBe(960);
    expect(sellerNetCents(0, 2000)).toBe(0);
  });
});

describe('sell design preflight', () => {
  const ready: SellDesignPreflight = {
    jobReady: true,
    docVersion: 17,
    mode: 'video',
    outputs: [{ id: 'output-1', width: 1080, height: 1920, pageCount: 1 }],
    rights: { stock: false, customFonts: false, fontFamilies: [], externalHosts: [] },
    missingAssets: [],
    videoExports: { required: 1, available: null },
  };

  it('allows an unknown allowance but rejects a known shortfall', () => {
    expect(sellPreflightIssue(ready)).toBeNull();
    expect(sellPreflightIssue({ ...ready, videoExports: { required: 1, available: 1 } })).toBeNull();
    expect(sellPreflightIssue({ ...ready, videoExports: { required: 2, available: 1 } })).toBe('video_allowance');
  });

  it('rejects unfinished jobs and missing assets in every mode', () => {
    expect(sellPreflightIssue({ ...ready, jobReady: false })).toBe('job_not_ready');
    expect(sellPreflightIssue({ ...ready, missingAssets: ['hero.png'] })).toBe('missing_assets');
    expect(sellPreflightIssue({ ...ready, mode: 'image', videoExports: { required: 1, available: 0 } })).toBeNull();
  });
});
