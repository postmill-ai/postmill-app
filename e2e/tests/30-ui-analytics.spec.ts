import { test } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Comprehensive analytics page testing:
 * - Page loads and renders
 * - All tabs work (Overview, Channels, Posts, Insights, Links, Watchlist, Usage)
 * - The Filters drawer range control works (Day/Week/Month)
 * - Charts/data render or show errors
 * - API calls are made with correct params
 *
 * UI facts (release/v1.7.0): tabs are role="tab" buttons rendered by OverflowTabs;
 * the range control lives in the Filters drawer (KAN-103 reworked the bar); the
 * client calls the backend origin directly, so analytics responses are
 * /public/v1/analytics/* without an /api prefix.
 */
test('analytics page full coverage', async ({ page }) => {
  const findings: any = {
    pageLoad: {},
    tabs: {},
    dateRange: {},
    apiCalls: [],
    consoleErrors: [],
    charts: {},
  };

  const apiErrors: string[] = [];
  const analyticsPath = (url: string) => {
    try {
      const u = new URL(url);
      return u.pathname.startsWith('/public/v1/analytics/') ||
        u.pathname.startsWith('/analytics/')
        ? u
        : null;
    } catch {
      return null;
    }
  };
  page.on('response', (r) => {
    const u = analyticsPath(r.url());
    if (!u) return;
    const endpoint = u.pathname.replace(/^.*\/analytics\//, '');
    findings.apiCalls.push({
      endpoint,
      status: r.status(),
      method: r.request().method(),
      query: u.search.slice(1, 200),
    });
    if (r.status() >= 400) {
      apiErrors.push(`${r.status()} ${endpoint}`);
    }
  });

  page.on('console', (m) => {
    if (m.type() === 'error') {
      findings.consoleErrors.push(m.text().slice(0, 150));
    }
  });

  // 1. Load the unified analytics page at /analytics
  let navStatus = 0;
  try {
    const r = await page.goto('/analytics', { timeout: 25000 });
    navStatus = r?.status() ?? 0;
    findings.pageLoad.status = navStatus;
    findings.pageLoad.url = page.url();

    await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await page.waitForTimeout(2000);

    const pageText = await page.locator('main, body').first().innerText();
    findings.pageLoad.hasContent = pageText.length > 100;
    findings.pageLoad.textLen = pageText.length;

    // Check if redirected to auth
    findings.pageLoad.redirectedToAuth = /\/auth\//.test(page.url());

    await page.screenshot({ path: 'ui-analytics-load.png' });
  } catch (e: any) {
    findings.pageLoad.error = e.message.slice(0, 100);
  }

  if (findings.pageLoad.redirectedToAuth || navStatus >= 400) {
    fs.writeFileSync(
      path.join(__dirname, '../results-analytics.json'),
      JSON.stringify(findings, null, 2)
    );
    console.log('Analytics page NOT accessible (auth or error):', findings.pageLoad);
    return;
  }

  // 2. Test each tab. Labels from analytics.dashboard.tsx tabLabels + OverflowTabs.
  const tabs = ['Overview', 'Channels', 'Posts', 'Insights', 'Links', 'Watchlist', 'Usage'];
  for (const tabName of tabs) {
    findings.tabs[tabName] = {
      clicked: false,
      visible: false,
      chartCount: 0,
      apiErrors: [],
      error: null,
    };

    try {
      const tabBtn = page.getByRole('tab', { name: tabName, exact: true }).first();
      if (await tabBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
        findings.tabs[tabName].visible = true;
        await tabBtn.click();
        findings.tabs[tabName].clicked = true;
        await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
        await page.waitForTimeout(1500);

        // Look for chart containers, divs with data-viz class, canvas/svg elements
        const chartCount = await page.locator(
          '[class*="chart"], [class*="graph"], canvas, svg:not([role="img"])'
        ).count();
        findings.tabs[tabName].chartCount = chartCount;

        // Take screenshot
        await page.screenshot({ path: `ui-analytics-tab-${tabName.toLowerCase().replace(/ /g, '-')}.png` });
      }
    } catch (e: any) {
      findings.tabs[tabName].error = e.message.slice(0, 100);
    }

    // Collect any 400+ API errors from this tab
    findings.tabs[tabName].apiErrors = apiErrors.filter((e) => !findings.tabs[tabName].apiErrors.includes(e));
  }

  // 3. Exercise the range control in the Filters drawer (Day/Week/Month).
  try {
    const filterBtn = page.getByRole('button', { name: /^filter/i }).first();
    findings.dateRange.filterButton = await filterBtn.isVisible({ timeout: 3000 }).catch(() => false);
    if (findings.dateRange.filterButton) {
      await filterBtn.click();
      await page.waitForTimeout(500);
      findings.dateRange.windowsFound = await page
        .getByRole('button', { name: /^(day|week|month)$/i })
        .count();

      const week = page.getByRole('button', { name: /^week$/i }).first();
      if (await week.isVisible({ timeout: 2000 }).catch(() => false)) {
        await week.click();
        findings.dateRange.interacted = true;
        await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
        await page.waitForTimeout(1200);
      }

      const done = page.getByRole('button', { name: /^done$/i }).first();
      if (await done.isVisible({ timeout: 2000 }).catch(() => false)) {
        await done.click();
      }
    }
  } catch (e: any) {
    findings.dateRange.error = e.message.slice(0, 100);
  }

  // 4. Final screenshot and summary
  await page.screenshot({ path: 'ui-analytics-final.png' });

  const apiErrorCount = apiErrors.length;
  findings.summary = {
    pageLoaded: findings.pageLoad.status === 200,
    hasContent: findings.pageLoad.hasContent,
    allTabsAccessible: tabs.every((t) => findings.tabs[t].visible),
    someChartsRendered: Object.values(findings.tabs).some((t: any) => t.chartCount > 0),
    apiCallCount: findings.apiCalls.length,
    apiErrorsFound: apiErrorCount > 0,
    consoleErrorsFound: findings.consoleErrors.length > 0,
  };

  fs.writeFileSync(
    path.join(__dirname, '../results-analytics.json'),
    JSON.stringify(findings, null, 2)
  );

  console.log('\n===== ANALYTICS PAGE TEST =====');
  console.log(`Page load: HTTP ${findings.pageLoad.status} | ${findings.pageLoad.hasContent ? '✓ content' : '✗ no content'}`);
  console.log(`Tabs accessible: ${tabs.map((t) => (findings.tabs[t].visible ? '✓' : '✗') + ' ' + t).join(' | ')}`);
  console.log(
    `Charts rendered: ${tabs.map((t) => `${findings.tabs[t].chartCount}x ${t}`).join(' | ')}`
  );
  console.log(`API calls: ${findings.apiCalls.length} | errors: ${apiErrorCount > 0 ? apiErrors.join(', ') : 'none'}`);
  console.log(`Console errors: ${findings.consoleErrors.length}`);
});
