import { afterEach, describe, expect, it, vi } from 'vitest';

describe('production baseManifest', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('grants only the backend and provider hosts, not the frontend', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('FRONTEND_URL', 'https://app.postmill.ai');
    vi.stubEnv('NEXT_PUBLIC_BACKEND_URL', 'https://api.postmill.ai');

    const { baseManifest } = await import('../vite.config.base');

    expect(
      (baseManifest as { host_permissions?: string[] }).host_permissions
    ).toEqual([
      'https://api.postmill.ai/*',
      '*://*.skool.com/*',
    ]);
  });
});
