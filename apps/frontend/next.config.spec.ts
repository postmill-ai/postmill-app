import { beforeAll, describe, expect, it, vi } from 'vitest';
import { isCsrfOriginAllowed } from 'next/dist/server/app-render/csrf-protection';

describe('next.config allowedDevOrigins', () => {
  let allowedDevOrigins: string[];

  beforeAll(async () => {
    // The config throws for production builds without NEXT_PUBLIC_BACKEND_URL;
    // load it as a dev config so the dev-origin allowlist can be inspected.
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('NEXT_PUBLIC_BACKEND_URL', 'http://127.0.0.1:3000');
    const config = (await import('./next.config')).default;
    vi.unstubAllEnvs();
    allowedDevOrigins = config.allowedDevOrigins ?? [];
  });

  it('allows IPv4 and IPv6 loopback dev origins', () => {
    expect(allowedDevOrigins).toEqual(['127.0.0.1', '[::1]']);
  });

  it('keeps other hosts blocked', () => {
    // Next always trusts localhost and its subdomains before appending the
    // configured allowlist (blockCrossSiteDEV). Mirror that baseline here.
    const devOrigins = [...allowedDevOrigins, 'localhost', '**.localhost'];
    expect(isCsrfOriginAllowed('127.0.0.1', devOrigins)).toBe(true);
    expect(isCsrfOriginAllowed('[::1]', devOrigins)).toBe(true);
    expect(isCsrfOriginAllowed('localhost', devOrigins)).toBe(true);
    expect(isCsrfOriginAllowed('evil.example', devOrigins)).toBe(false);
    expect(isCsrfOriginAllowed('127.0.0.1.evil.example', devOrigins)).toBe(
      false
    );
  });
});
