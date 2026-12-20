import { test, expect, type Page, type Route } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const capture = async (page: Page, name: string) => {
  const directory = process.env.SELL_DESIGN_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true, animations: 'disabled' });
};

const DESIGN_ID = 'designer-sell-design-e2e';
const APP_ORIGIN = process.env.SELL_DESIGN_APP_ORIGIN || 'http://127.0.0.1:4200';
const doc = {
  version: 13,
  mode: 'image',
  outputs: [{
    id: 'output-instagram', formatId: 'ig-post', name: 'Instagram', width: 400, height: 400,
    background: '#ffffff',
    children: [{ id: 'text-1', type: 'text', text: 'Summer Sale', x: 40, y: 40, width: 300, height: 100, rotation: 0, opacity: 1, locked: false, hidden: false, fontFamily: 'Arial', fontSize: 32, fill: '#111111' }],
  }],
};
const preflight = {
  jobReady: true,
  docVersion: 13,
  mode: 'image',
  outputs: [{ id: 'output-instagram', formatId: 'ig-post', name: 'Instagram', width: 400, height: 400, pageCount: 1 }],
  rights: { stock: false, customFonts: false, fontFamilies: [], externalHosts: [] },
  missingAssets: [],
  videoExports: { required: 0, available: null },
};
const makeSubmission = (status: string, name = 'Summer Sale') => ({
  id: 'submission-1', status, name, storeOrigin: 'https://templates.postmill.ai',
  ...(status === 'pending_review' ? { storeTemplateId: 'store-template-1' } : {}), renders: [],
});
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function installMocks(page: Page, options: {
  latest?: ReturnType<typeof makeSubmission> | null;
  followLatest?: boolean;
  beforeSubmitResponse?: () => Promise<void>;
} = {}) {
  const state = {
    submission: null as any,
    submissions: [] as any[],
    latest: options.latest === undefined ? null : options.latest,
    submissionReads: 0,
    preflightReads: 0,
  };
  await page.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const pathname = url.pathname.startsWith('/api/') ? url.pathname.slice(4) : url.pathname;
    if (url.hostname.endsWith('.ingest.us.sentry.io')) return json(route, {});
    if (url.hostname === 'www.gravatar.com') return route.fulfill({ status: 204 });
    if (method === 'GET' && pathname === '/user/self') return json(route, { id: 'e2e-user', email: 'qa@example.test', orgId: 'e2e-org', role: 'owner', tier: 'TEAM', isSuperAdmin: true, activated: true, setupCompleted: true, profile: {} });
    if (method === 'GET' && pathname === '/settings/roles/me') return json(route, { role: 'owner', permissions: [], isSuperAdmin: true });
    if (method === 'GET' && pathname === '/user/organizations') return json(route, [{ id: 'e2e-org', name: 'E2E Org', users: [{ disabled: false }] }]);
    if (method === 'GET' && ['/announcements', '/notifications', '/integrations/list', '/brands', '/media/fonts', '/files/folders'].includes(pathname)) return json(route, []);
    if (method === 'GET' && ['/settings/media/config', '/settings/ai/config', '/settings/storage', '/files/limits'].includes(pathname)) return json(route, {});
    if (method === 'GET' && pathname === '/media/tools/status') return json(route, { operations: {}, tools: {} });
    if (method === 'GET' && pathname === `/media/designs/${DESIGN_ID}`) return json(route, { id: DESIGN_ID, name: 'Summer Sale', doc });
    if (method === 'GET' && pathname === `/media/designs/${DESIGN_ID}/versions`) return json(route, []);
    if (method === 'POST' && pathname === '/user/preferred-language') return json(route, { success: true });
    if (method === 'GET' && pathname === '/template-store/status') return json(route, {
      storeOrigin: 'https://templates.postmill.ai', organization: { id: 'e2e-org', name: 'E2E Org' },
      configuration: { trustedRedirect: true, expectedStoreCallback: 'https://templates.postmill.ai/auth/callback/postmill', installDiscoveryUrl: 'https://app.example.com/.well-known/postmill-identity', reachabilityRequired: false },
      pairing: { accountId: 'store-org', accountName: 'E2E Store', scopes: ['profile:read', 'templates:publish'], needsRepair: false, connectedAt: '2026-01-01' },
    });
    if (method === 'GET' && pathname === '/template-store/options') return json(route, {
      terms: {
        sellerAgreement: { version: 'a1', title: 'Seller Agreement', url: '/legal/seller-agreement' },
        license: { version: 'l1', title: 'Template Licence', types: [
          { type: 'non_exclusive', copies: 'unlimited', editionLimit: null, conflictsWith: ['limited_run'], mustCostMoreThanOthers: false, text: 'Standard licence text' },
          { type: 'limited_run', copies: 'limited', editionLimit: { min: 2, max: 100000 }, conflictsWith: ['non_exclusive'], mustCostMoreThanOthers: false, text: 'Limited licence text' },
          { type: 'exclusive', copies: 'one', editionLimit: null, conflictsWith: [], mustCostMoreThanOthers: true, text: 'Exclusive licence text' },
        ] },
        offers: { min: 1, max: 3 }, currency: 'usd', price: { freeAllowed: true, minPaidCents: 100, maxCents: 2147483647 }, commissionBps: 2000,
        limits: { tags: { perTemplate: 15, maxLength: 32 } },
      },
      categories: { categories: [{ slug: 'industries', name: 'Industries', parent: null, depth: 0 }, { slug: 'coffee', name: 'Coffee Shops', parent: 'industries', depth: 1 }], limits: { perTree: 5 } },
    });
    if (method === 'GET' && pathname === `/template-store/designs/${DESIGN_ID}/preflight`) {
      state.preflightReads += 1;
      return json(route, preflight);
    }
    if (method === 'GET' && pathname === `/template-store/designs/${DESIGN_ID}/latest`) {
      return state.latest ? json(route, state.latest) : route.fulfill({ status: 200, body: '' });
    }
    if (method === 'POST' && pathname === '/template-store/submissions/image') {
      state.submission = request.postDataJSON();
      state.submissions.push(state.submission);
      await options.beforeSubmitResponse?.();
      state.latest = { ...makeSubmission('queued'), name: state.submission.name };
      return json(route, state.latest);
    }
    if (method === 'GET' && pathname === '/template-store/submissions/submission-1') {
      state.submissionReads += 1;
      const status = options.followLatest && state.latest ? state.latest.status : 'pending_review';
      state.latest = { ...makeSubmission(status), name: state.submission?.name || state.latest?.name || 'Summer Sale' };
      return json(route, state.latest);
    }
    if (url.origin === 'https://api.postmill.ai' || url.pathname.startsWith('/api/')) {
      return method === 'GET' ? json(route, {}) : json(route, { message: 'Unexpected API mutation blocked' }, 503);
    }
    if (url.origin !== APP_ORIGIN) return route.abort('blockedbyclient');
    return route.continue();
  });
  return state;
}

async function openDesigner(page: Page) {
  await page.context().addCookies([
    { name: 'auth', value: 'e2e-local-session', url: APP_ORIGIN },
    { name: 'mode', value: process.env.SELL_DESIGN_MODE || 'dark', url: APP_ORIGIN },
  ]);
  await page.goto(`/media/designer?designId=${DESIGN_ID}`);
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Summer Sale');
  await expect(page.locator('.konva-stage').first()).toBeVisible();
}

async function openSellDesign(page: Page) {
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sell Design' }).click();
}

async function acceptAgreement(page: Page) {
  await page.getByText(/I have read and accept the Seller Agreement/).locator('xpath=preceding-sibling::div[1]').click();
}

async function completeIntake(page: Page) {
  await expect(page.getByRole('heading', { name: 'Tell shoppers what this design is for' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Industries › Coffee Shops' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByPlaceholder('0.00').fill('12.00');
  await page.getByRole('button', { name: 'Continue' }).click();
  await acceptAgreement(page);
}

test('production Designer sells a design through the complete intake and reaches pending review', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium-production', 'Runs only in the production-build CI project');
  const state = await installMocks(page);
  await openDesigner(page);

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByRole('menuitem').last()).toHaveText('Sell Design');
  await capture(page, '01-export-menu');
  await page.getByRole('menuitem', { name: 'Sell Design' }).click();
  await expect(page.getByRole('heading', { name: 'Tell shoppers what this design is for' })).toBeVisible();
  expect(state.preflightReads).toBeGreaterThan(0);
  await capture(page, '02-details');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Industries › Coffee Shops' }).click();
  await capture(page, '03-categories');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByPlaceholder('0.00').fill('12.00');
  await capture(page, '04-pricing');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Standard licence $12.00')).toBeVisible();
  await capture(page, '05-review');
  await acceptAgreement(page);
  await page.getByRole('button', { name: 'Submit for review' }).click();

  await expect(page.getByRole('heading', { name: 'Your design is pending review' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'View selling dashboard' })).toHaveAttribute('href', 'https://templates.postmill.ai/selling');
  await capture(page, '06-pending-review');
  expect(state.submission).toMatchObject({
    designId: DESIGN_ID, name: 'Summer Sale', categories: ['coffee'], sellerAgreementVersion: 'a1',
    offers: [{ licenseType: 'non_exclusive', priceCents: 1200 }],
  });
});

test('production Designer prevents double-submit while the first request is pending', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium-production', 'Runs only in the production-build CI project');
  const state = await installMocks(page, {
    beforeSubmitResponse: () => new Promise((resolve) => setTimeout(resolve, 1000)),
  });
  await openDesigner(page);
  await openSellDesign(page);
  await completeIntake(page);

  const submit = page.getByRole('button', { name: 'Submit for review' });
  await submit.dblclick();
  await expect(submit).toBeDisabled();
  await expect.poll(() => state.submissions.length).toBe(1);
  await expect(page.getByRole('heading', { name: 'Your design is pending review' })).toBeVisible();
  expect(state.submissions).toHaveLength(1);
});

test('production Designer resumes the latest pending submission after close and reopen', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium-production', 'Runs only in the production-build CI project');
  const state = await installMocks(page, { latest: makeSubmission('queued'), followLatest: true });
  await openDesigner(page);
  await openSellDesign(page);
  await expect(page.getByRole('heading', { name: 'Preparing your design for review' })).toBeVisible();
  await expect.poll(() => state.submissionReads).toBeGreaterThan(0);

  await page.getByRole('button', { name: 'Close and continue in background' }).click();
  state.latest = makeSubmission('pending_review');
  await openSellDesign(page);
  await expect(page.getByRole('heading', { name: 'Your design is pending review' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'View selling dashboard' })).toHaveAttribute('href', 'https://templates.postmill.ai/selling');
  expect(state.submissions).toHaveLength(0);

  const reads = state.submissionReads;
  await page.waitForTimeout(2200);
  expect(state.submissionReads).toBe(reads);
});

test('production Designer shows an unknown latest status without polling forever', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium-production', 'Runs only in the production-build CI project');
  const state = await installMocks(page, { latest: makeSubmission('archived') });
  await openDesigner(page);
  await openSellDesign(page);

  await expect(page.getByRole('heading', { name: 'This listing has a new store status' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'View selling dashboard' })).toHaveAttribute('href', 'https://templates.postmill.ai/selling');
  await page.waitForTimeout(2200);
  expect(state.submissionReads).toBe(0);
  expect(state.submissions).toHaveLength(0);
});

test('production Designer allows a new submission after cancellation without polling the old intent', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium-production', 'Runs only in the production-build CI project');
  const state = await installMocks(page, { latest: makeSubmission('cancelled') });
  await openDesigner(page);
  await openSellDesign(page);

  const restart = page.getByRole('button', { name: 'Start a new submission' });
  await expect(restart).toBeVisible();
  await page.waitForTimeout(2200);
  expect(state.submissionReads).toBe(0);
  await restart.click();
  await expect(page.getByRole('heading', { name: 'Tell shoppers what this design is for' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Listing name' })).toHaveValue('Summer Sale');
  expect(state.submissions).toHaveLength(0);
});
