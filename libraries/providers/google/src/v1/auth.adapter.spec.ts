import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { userinfoGet } = vi.hoisted(() => ({ userinfoGet: vi.fn() }));

vi.mock('googleapis', () => {
  class OAuth2 {
    setCredentials() {}
  }
  return {
    google: {
      auth: { OAuth2 },
      oauth2: vi.fn(() => ({ userinfo: { get: userinfoGet } })),
    },
  };
});

import { googleAuthModule } from './auth.adapter';

const ORIGINAL_ENV = { ...process.env };

function makeCtx() {
  return {
    credentials: {},
    encryption: {
      encrypt: async (v: string) => `enc:${v}`,
      decrypt: async (v: string) => v.replace(/^enc:/, ''),
    },
    fetch: vi.fn(),
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    telemetry: { recordCall: vi.fn() },
    extras: {},
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.FRONTEND_URL = 'https://app.example.com';
  process.env.YOUTUBE_CLIENT_ID = 'google-client-id';
  process.env.YOUTUBE_CLIENT_SECRET = 'google-client-secret';
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('googleAuthModule getUser', () => {
  it.each([true, false])(
    'maps verified_email=%s from the userinfo response',
    async (verified) => {
      userinfoGet.mockResolvedValue({
        data: {
          id: 'google-1',
          email: 'ann@example.com',
          verified_email: verified,
          picture: 'https://pic.example.com/ann.jpg',
          name: 'Ann Example',
        },
      });

      const user = await googleAuthModule
        .create(makeCtx())
        .getUser('google-token');

      expect(user).toEqual({
        id: 'google-1',
        email: 'ann@example.com',
        emailVerified: verified,
        picture: 'https://pic.example.com/ann.jpg',
        name: 'Ann Example',
      });
    }
  );
});
