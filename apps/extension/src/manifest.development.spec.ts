import { afterEach, describe, expect, it, vi } from 'vitest';

describe('development baseManifest', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('keeps the computed backend host alongside the dev manifest hosts', async () => {
    vi.stubEnv('NODE_ENV', 'development');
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
