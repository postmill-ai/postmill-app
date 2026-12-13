import { test, expect } from '@playwright/test';

/**
 * Regression guard for the setup route gating:
 * - the audit seed marks the admin organization setup-complete, and a completed organization must
 *   never see the one-time wizard again (KAN-187) — a direct visit redirects to /dashboard;
 * - a member (or any non-owner/admin) can't complete the required LLM step, so they must never be
 *   trapped on /setup either. The SetupWizard redirects non-admins to /dashboard; the layout gate
 *   doesn't force them there.
 *
 * Owner/admin access to an *incomplete* organization's wizard is covered by the SetupWizard unit
 * spec (setup-wizard.spec.tsx), which drives both completion states without a DB seed.
 *
 * Persona-aware (runs under the audit config's admin/member/free projects).
 */
test('setup route is gated to owners/admins and completed organizations are redirected', async ({
  page,
}) => {
  const persona = test.info().project.name;
  await page.goto('/setup');
  // Give the client-side completion/permission-gated redirect time to resolve.
  await page.waitForTimeout(4000);
  const path = new URL(page.url()).pathname;

  if (persona === 'admin') {
    // The seeded admin org is setup-complete → the wizard must not reopen.
    expect(path, 'a completed organization should be redirected off /setup').toBe('/dashboard');
  } else {
    // member / free (non-admin) → redirected off the un-completable wizard.
    expect(path, `${persona} should be redirected off /setup`).not.toBe('/setup');
  }
});
