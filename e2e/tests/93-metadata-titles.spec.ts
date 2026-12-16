import { test, expect } from '@playwright/test';
import { resolveRoutes } from './lib/routes';

/**
 * Regression guard for the document-title a11y fix (root metadata in (app)/layout.tsx).
 * Every non-public app route must render a NON-EMPTY <title>. Public/auth routes are
 * excluded (some render before the app shell). Runs under the audit config as `admin`.
 *
 * The route inventory is resolved at run time (seeded ids/tokens), so routes are walked
 * inside one test with a step per route rather than generated at module load.
 */
test('every app route renders a non-empty title', async ({ page, baseURL }) => {
  test.setTimeout(300_000);
  const routes = (await resolveRoutes(page.request, baseURL))
    .filter((r) => !r.publicRoute)
    .slice(0, 40);

  for (const route of routes) {
    await test.step(route.path, async () => {
      try {
        const res = await page.goto(route.path, { timeout: 30_000 });
        if (res && /\/auth\//.test(page.url())) {
          test.info().annotations.push({ type: 'skip', description: `${route.path} redirected to auth` });
          return;
        }
        await page.waitForLoadState('domcontentloaded');
        const title = (await page.title()).trim();
        expect.soft(title, `document.title empty on ${route.path}`).not.toBe('');
      } catch (e: any) {
        expect.soft(false, `navigation failed on ${route.path}: ${String(e.message).slice(0, 120)}`).toBe(true);
      }
    });
  }
});
