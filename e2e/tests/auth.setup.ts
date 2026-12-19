import { expect, test as setup } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { isLoopbackBaseURL } from './lib/local-base-url';

const AUTH_DIR = path.join(__dirname, '../.auth');
fs.mkdirSync(AUTH_DIR, { recursive: true });

// The composer channel setup below talks to the real integration endpoints, so only run it
// against the active project's loopback stack. On production the seeded X channel does not exist
// and enabling a channel would mutate real data.

/**
 * Three personas for full-surface coverage. A large fraction of the UI is RBAC/tier gated
 * and *hidden* (not merely disabled), so one login can't reach every button/menu.
 *
 * - admin  — super-admin (bypasses RBAC): sees everything.
 * - member — plain org member (RBAC-gated): exercises hidden/denied paths.
 * - free   — free/billing-disabled surface. NOTE: Stripe is unconfigured locally, so
 *            `billingEnabled` is already false for every persona and the free-tier paywall
 *            can't be exercised without Stripe test keys. Until then `free` uses the
 *            least-privileged viewer cast member; the separate state file keeps the config
 *            stable for when billing is enabled. See dev/UI_UX_AUDIT.md.
 *
 * Creds via env, defaulting to the seed:demo cast (apps/commands seed:demo). Legacy
 * e2e/seed-test-data.js accounts can still be selected with the E2E_* overrides.
 */
const PERSONAS = [
  { name: 'admin', email: process.env.E2E_ADMIN_EMAIL || 'test@test.com', password: process.env.E2E_ADMIN_PASSWORD || 'Test123!' },
  { name: 'member', email: process.env.E2E_MEMBER_EMAIL || 'demo-sam@solstice.demo', password: process.env.E2E_MEMBER_PASSWORD || 'Test123!' },
  { name: 'free', email: process.env.E2E_FREE_EMAIL || 'demo-priya@solstice.demo', password: process.env.E2E_FREE_PASSWORD || 'Test123!' },
];

for (const p of PERSONAS) {
  setup(`authenticate ${p.name}`, async ({ page, baseURL }) => {
    setup.setTimeout(120_000); // cold webpack compile of /auth + post-login /dashboard is slow
    await page.goto('/auth/login');
    await page.waitForLoadState('networkidle');
    await page.getByPlaceholder('Email Address').fill(p.email);
    await page.getByPlaceholder('Password').fill(p.password);
    await page.getByRole('button', { name: /sign in/i }).click();
    // The backend replies with reload:true → the client reloads and redirects off /auth/login.
    // On a cold compile this can take a while; wait generously and don't fail the whole sweep.
    await page.waitForURL((u) => !u.toString().includes('/auth/login'), { timeout: 90_000 });
    await page.waitForLoadState('networkidle').catch(() => {});
    console.log(`[auth:${p.name}] ${p.email} → ${page.url()}`);
    await page.goto('/posts/post');
    await page.waitForLoadState('networkidle').catch(() => {});
    const tour = page.getByTestId('guided-tour-dialog');
    if (await tour.isVisible({ timeout: 15000 }).catch(() => false)) {
      await tour.getByRole('checkbox', { name: "Don't show tours again" }).click();
      await tour.getByRole('button', { name: 'Skip tour' }).click();
      await expect(tour).toHaveCount(0);
    }
    if (p.name === 'admin' && isLoopbackBaseURL(baseURL)) {
      const listed = page.waitForResponse((response) => response.url().includes('/integrations/list'));
      await page.goto('/posts/post');
      const response = await listed;
      const { integrations } = await response.json();
      const channel = integrations.find((integration: any) => integration.identifier === 'x');
      if (!channel) throw new Error('Seeded X channel not found');
      if (channel.disabled) {
        const csrfToken = await page.evaluate(
          () => document.cookie.match(/(?:^|;\s*)csrf_token=([^;]*)/)?.[1] || '',
        );
        const enabled = await page.request.post(new URL('/integrations/enable', response.url()).toString(), {
          data: { id: channel.id },
          headers: { 'x-csrf-token': csrfToken },
        });
        expect(enabled.ok(), 'Seeded X channel should be enabled for composer specs').toBe(true);
      }
    }
    await page.context().storageState({ path: path.join(AUTH_DIR, `${p.name}.json`) });
  });
}
