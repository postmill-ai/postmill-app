import { defineConfig, devices } from '@playwright/test';

const baseURL = process.env.E2E_BASE || 'http://localhost:4201';
const hostname = new URL(baseURL).hostname;
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) {
  throw new Error('Post-detail mocked E2E requires a loopback E2E_BASE');
}

export default defineConfig({
  testDir: './tests',
  testMatch: '**/36-ui-post-detail.spec.ts',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL,
    ignoreHTTPSErrors: true,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : undefined,
  },
  projects: [
    {
      name: 'mocked-post-detail',
      use: {
        ...devices['Desktop Chrome'],
        storageState: {
          cookies: [
            {
              name: 'auth',
              value: 'mocked-post-detail-e2e',
              domain: hostname,
              path: '/',
              expires: -1,
              httpOnly: true,
              secure: false,
              sameSite: 'Lax',
            },
          ],
          origins: [],
        },
      },
    },
  ],
});
