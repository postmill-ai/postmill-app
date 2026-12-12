import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';

import { AuthRefreshMiddleware, isSameSiteBrowserRequest } from './auth-refresh.middleware';

type MockResponse = Response & {
  status: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
};

const ORIGINAL_ENV = { ...process.env };

function mockRes() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as MockResponse;
}

function mockReq(overrides: Record<string, unknown> = {}) {
  return {
    method: 'POST',
    cookies: {},
    headers: {},
    body: {},
    ...overrides,
  } as unknown as Request;
}

describe('AuthRefreshMiddleware', () => {
  let middleware: AuthRefreshMiddleware;
  let next: NextFunction;

  beforeEach(() => {
    middleware = new AuthRefreshMiddleware();
    next = vi.fn();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('passes body-token (non-cookie) refreshes without browser origin headers', () => {
    const req = mockReq({
      cookies: { refresh_token: 'cookie-token' },
      body: { refreshToken: 'body-token' },
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    });
    const res = mockRes();

    middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('passes a cookie-only refresh carrying a matching CSRF token', () => {
    const req = mockReq({
      cookies: { refresh_token: 'cookie-token', csrf_token: 'csrf-a' },
      headers: { 'x-csrf-token': 'csrf-a', origin: 'https://evil.example' },
    });
    const res = mockRes();

    middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('passes a cookie-only refresh from the configured frontend origin', () => {
    process.env.FRONTEND_URL = 'https://app.postmill.ai';
    const req = mockReq({
      cookies: { refresh_token: 'cookie-token' },
      headers: { origin: 'https://app.postmill.ai' },
    });
    const res = mockRes();

    middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('passes a cookie-only refresh from the configured MAIN_URL origin', () => {
    process.env.FRONTEND_URL = 'https://app.postmill.ai';
    process.env.MAIN_URL = 'https://postmill.ai';
    const req = mockReq({
      cookies: { refresh_token: 'cookie-token' },
      headers: { origin: 'https://postmill.ai' },
    });
    const res = mockRes();

    middleware.use(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each(['same-origin', 'same-site', 'none'])(
    'passes a cookie-only refresh when Sec-Fetch-Site is %s',
    (fetchSite) => {
      const req = mockReq({
        cookies: { refresh_token: 'cookie-token' },
        headers: { 'sec-fetch-site': fetchSite },
      });
      const res = mockRes();

      middleware.use(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    }
  );

  it('refuses a cookie-only cross-site refresh without a CSRF token', () => {
    const req = mockReq({
      cookies: { refresh_token: 'cookie-token' },
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    });
    const res = mockRes();

    middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: 'Cross-site refresh request refused' });
    expect(next).not.toHaveBeenCalled();
  });

  it('refuses a cookie-only refresh with no origin or Fetch Metadata (default deny)', () => {
    const req = mockReq({ cookies: { refresh_token: 'cookie-token' } });
    const res = mockRes();

    middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('refuses a cookie-only refresh from a null or malformed Origin', () => {
    for (const origin of ['null', 'not a url']) {
      const req = mockReq({
        cookies: { refresh_token: 'cookie-token' },
        headers: { origin },
      });
      const res = mockRes();

      middleware.use(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it('refuses a mismatched CSRF token on a cross-site request', () => {
    const req = mockReq({
      cookies: { refresh_token: 'cookie-token', csrf_token: 'csrf-a' },
      headers: {
        'x-csrf-token': 'csrf-b',
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    const res = mockRes();

    middleware.use(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('isSameSiteBrowserRequest', () => {
  it('does not let Fetch Metadata override an untrusted Origin', () => {
    process.env.FRONTEND_URL = 'https://app.postmill.ai';
    const req = mockReq({
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'same-site' },
    });

    expect(isSameSiteBrowserRequest(req)).toBe(false);
  });
});

describe('ApiModule refresh CSRF wiring', () => {
  it('applies AuthRefreshMiddleware to POST /auth/refresh', () => {
    const source = readFileSync(path.join(__dirname, '..', '..', 'api', 'api.module.ts'), 'utf8');

    expect(source).toMatch(
      /consumer\s*\.apply\(AuthRefreshMiddleware\)\s*\.forRoutes\(\{\s*path:\s*'\/auth\/refresh',\s*method:\s*RequestMethod\.POST,?\s*\}\)/
    );
    expect(source).toContain(
      "import { AuthRefreshMiddleware } from '@postmill-ai/backend/services/auth/auth-refresh.middleware';"
    );
  });
});
