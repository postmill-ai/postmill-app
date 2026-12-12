import { describe, it, expect, vi, beforeEach } from 'vitest';
import { githubAuthModule } from './auth.adapter';

function mockResponse(body: any) {
  return { json: async () => body } as any;
}

function makeCtx(fetchMock: any) {
  return {
    credentials: {},
    encryption: {
      encrypt: async (v: string) => `enc:${v}`,
      decrypt: async (v: string) => v.replace(/^enc:/, ''),
    },
    fetch: fetchMock,
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    telemetry: { recordCall: vi.fn() },
    extras: {},
  } as any;
}

function fetchFor(emails: unknown[]) {
  return vi.fn(async (url: string) => {
    if (url === 'https://api.github.com/user/emails') {
      return mockResponse(emails);
    }
    return mockResponse({
      id: 123,
      login: 'ann',
      name: 'Ann Example',
      avatar_url: 'https://pic.example.com/ann.jpg',
    });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('githubAuthModule getUser', () => {
  it('chooses a verified primary address over an unverified emails[0]', async () => {
    const ctx = makeCtx(
      fetchFor([
        { email: 'unverified@example.com', primary: false, verified: false },
        { email: 'ann@example.com', primary: true, verified: true },
      ])
    );

    const user = await githubAuthModule.create(ctx).getUser('gh-token');

    expect(user).toEqual({
      email: 'ann@example.com',
      emailVerified: true,
      id: '123',
      picture: 'https://pic.example.com/ann.jpg',
      name: 'Ann Example',
    });
  });

  it('reports an unverified address as not verified when no entry is verified', async () => {
    const ctx = makeCtx(
      fetchFor([
        { email: 'unverified@example.com', primary: false, verified: false },
        { email: 'primary@example.com', primary: true, verified: false },
      ])
    );

    const user = await githubAuthModule.create(ctx).getUser('gh-token');

    expect(user.email).toBe('primary@example.com');
    expect(user.emailVerified).toBe(false);
  });
});
