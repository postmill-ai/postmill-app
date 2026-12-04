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
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function installMocks(page: Page) {
  const state = { submission: null as any };
  await page.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const pathname = url.pathname.startsWith('/api/') ? url.pathname.slice(4) : url.pathname;
    if (url.hostname.endsWith('.ingest.us.sentry.io')) return json(route, {});
    if (url.hostname === 'www.gravatar.com') return route.fulfill({ status: 204 });
    if (method === 'GET' && pathname === '/user/self') return json(route, { id: 'e2e-user', email: 'qa@example.test', orgId: 'e2e-org', role: 'owner', isSuperAdmin: true, activated: true, setupCompleted: true, profile: {} });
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
    if (method === 'GET' && pathname === `/template-store/designs/${DESIGN_ID}/latest`) return route.fulfill({ status: 200, body: '' });
    if (method === 'POST' && pathname === '/template-store/submissions/image') {
      state.submission = request.postDataJSON();
      return json(route, { id: 'submission-1', status: 'queued', name: state.submission.name, storeOrigin: 'https://templates.postmill.ai', renders: [] });
    }
    if (method === 'GET' && pathname === '/template-store/submissions/submission-1') return json(route, { id: 'submission-1', status: 'pending_review', name: state.submission?.name, storeOrigin: 'https://templates.postmill.ai', storeTemplateId: 'store-template-1', renders: [] });
    if (url.origin === 'https://api.postmill.ai' || url.pathname.startsWith('/api/')) {
      return method === 'GET' ? json(route, {}) : json(route, { message: 'Unexpected API mutation blocked' }, 503);
    }
    if (url.origin !== APP_ORIGIN) return route.abort('blockedbyclient');
    return route.continue();
  });
  return state;
}

test('production Designer sells a design through the complete intake and reaches pending review', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium-production', 'Runs only in the production-build CI project');
  const state = await installMocks(page);
  await page.context().addCookies([
    { name: 'auth', value: 'e2e-local-session', url: APP_ORIGIN },
    { name: 'mode', value: process.env.SELL_DESIGN_MODE || 'dark', url: APP_ORIGIN },
  ]);
  await page.goto(`/media/designer?designId=${DESIGN_ID}`);
  await expect(page.getByRole('textbox', { name: 'Design name' })).toHaveValue('Summer Sale');
  await expect(page.locator('.konva-stage').first()).toBeVisible();

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByRole('menuitem').last()).toHaveText('Sell Design');
  await capture(page, '01-export-menu');
  await page.getByRole('menuitem', { name: 'Sell Design' }).click();
  await expect(page.getByRole('heading', { name: 'Tell shoppers what this design is for' })).toBeVisible();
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
  await page.getByRole('button', { name: /I have read and accept/ }).click();
  await page.getByRole('button', { name: 'Submit for review' }).click();

  await expect(page.getByRole('heading', { name: 'Your design is pending review' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'View selling dashboard' })).toHaveAttribute('href', 'https://templates.postmill.ai/selling');
  await capture(page, '06-pending-review');
  expect(state.submission).toMatchObject({
    designId: DESIGN_ID, name: 'Summer Sale', categories: ['coffee'], sellerAgreementVersion: 'a1',
    offers: [{ licenseType: 'non_exclusive', priceCents: 1200 }],
  });
});
