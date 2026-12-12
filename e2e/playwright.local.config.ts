import base from './playwright.config';
import { defineConfig } from '@playwright/test';

// Local run: point at the host dev servers instead of the remote deployment.
// Set E2E_BASE to target another port (parallel agents, a different local stack).
export default defineConfig({
  ...base,
  use: {
    ...base.use,
    baseURL: process.env.E2E_BASE || 'http://localhost:4200',
  },
});
