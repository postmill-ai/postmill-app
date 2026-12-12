import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { githubAuthModule } from './auth.adapter';

const ORIGINAL_ENV = { ...process.env };

function makeCtx(extras: any = {}) {
  return {
    credentials: {},
    encryption: {
      encrypt: async (v: string) => `enc:${v}`,
      decrypt: async (v: string) => v.replace(/^enc:/, ''),
    },
    fetch: vi.fn(),
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    telemetry: { recordCall: vi.fn() },
    extras,
  } as any;
}

beforeEach(() => {
  process.env.FRONTEND_URL = 'https://app.example.com';
  process.env.GITHUB_CLIENT_ID = 'github-id';
  process.env.GITHUB_CLIENT_SECRET = 'github-secret';
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('githubAuthModule callback provider tag', () => {
  it('tags the authorize state with GITHUB so the shared /settings callback can route it', async () => {
    const link = await githubAuthModule.create(makeCtx()).generateLink();
    const url = new URL(link);

    expect(url.origin + url.pathname).toBe(
      'https://github.com/login/oauth/authorize'
    );
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://app.example.com/settings'
    );
    expect(url.searchParams.get('state')).toMatch(
      /^postmill:github:[A-Za-z0-9_-]+$/
    );
  });

  it('rejects a code whose state was tagged for generic OIDC', async () => {
    const ctx = makeCtx();
    const capability = githubAuthModule.create(ctx);

    await expect(
      capability.getToken('code', undefined, 'postmill:generic:nonce')
    ).rejects.toThrow('belongs to another provider');
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it('accepts an untagged state from a link minted before the tag existed', async () => {
    const ctx = makeCtx();
    ctx.fetch.mockResolvedValue({
      json: async () => ({ access_token: 'github-token' }),
    });
    const capability = githubAuthModule.create(ctx);

    await expect(capability.getToken('code')).resolves.toBe('github-token');
  });
});
