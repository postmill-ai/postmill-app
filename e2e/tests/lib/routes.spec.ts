import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { resolveBackendOrigin, resolveFixtures, resolveRoutes } from './routes';

type MockReply = { status?: number; body?: unknown; invalidJson?: boolean } | Error;

function mockRequest(replies: Record<string, MockReply>) {
  const urls: string[] = [];
  const request = {
    get: async (url: string) => {
      urls.push(url);
      const parsed = new URL(url);
      const reply = replies[`${parsed.pathname}${parsed.search}`] || new Error('connection refused');
      if (reply instanceof Error) throw reply;
      const status = reply.status || 200;
      return {
        status: () => status,
        ok: () => status >= 200 && status < 300,
        json: async () => {
          if (reply.invalidJson) throw new Error('invalid JSON');
          return reply.body;
        },
      };
    },
  } as unknown as APIRequestContext;
  return { request, urls };
}

const successReplies = {
  '/user/self': { body: { id: 'user-1' } },
  '/campaigns?limit=50': { body: [{ id: 'campaign-1', archived: false }] },
  '/brands': { body: [{ id: 'brand-1', isDefault: true }] },
  '/campaigns/campaign-1/dashboard': {
    body: { campaign: { shareEnabled: true, shareToken: 'share-token' } },
  },
};

test('selects production, local, and explicitly configured backend origins', () => {
  expect(resolveBackendOrigin('https://app.postmill.ai')).toBe('https://api.postmill.ai');
  expect(resolveBackendOrigin('http://localhost:4200')).toBe('http://localhost:3000');
  expect(resolveBackendOrigin('https://app.postmill.ai', 'https://qa-api.example/')).toBe('https://qa-api.example');
});

test('discovers every tokenized route from the production API', async () => {
  const { request, urls } = mockRequest(successReplies);
  const routes = await resolveRoutes(request, 'https://app.postmill.ai');
  const paths = routes.map((route) => route.path);

  expect(paths).toEqual(expect.arrayContaining([
    '/brands/brand-1',
    '/brands/brand-1/kit',
    '/brands/brand-1/knowledge',
    '/brands/brand-1/voice',
    '/campaigns/campaign-1',
    '/campaigns/campaign-1/report',
    '/profile/user-1',
    '/share/campaign/share-token',
  ]));
  expect(paths.some((path) => path.includes('__'))).toBe(false);
  expect(urls.every((url) => url.startsWith('https://api.postmill.ai/'))).toBe(true);
});

test('keeps static routes and omits tokens for valid empty fixtures', async () => {
  const { request } = mockRequest({
    '/user/self': { body: { id: 'user-1' } },
    '/campaigns?limit=50': { body: [] },
    '/brands': { body: [] },
  });
  const routes = await resolveRoutes(request, 'http://localhost:4200');

  expect(routes.length).toBeGreaterThan(0);
  expect(routes.some((route) => route.path.startsWith('/campaigns/campaign-'))).toBe(false);
  expect(routes.some((route) => route.path.startsWith('/brands/brand-'))).toBe(false);
});

test('allows explicit RBAC denials without dropping static routes', async () => {
  const { request } = mockRequest({
    '/user/self': { status: 403 },
    '/campaigns?limit=50': { status: 403 },
    '/brands': { status: 403 },
  });
  const fixtures = await resolveFixtures(request, 'https://app.postmill.ai');
  const routes = await resolveRoutes(request, 'https://app.postmill.ai');

  expect(fixtures).toEqual({});
  expect(routes.length).toBeGreaterThan(0);
  expect(routes.every((route) => !route.path.includes('__'))).toBe(true);
});

test('allows billing denials while retaining non-campaign fixtures', async () => {
  const { request } = mockRequest({
    ...successReplies,
    '/campaigns?limit=50': { status: 402 },
  });
  const routes = await resolveRoutes(request, 'https://app.postmill.ai');
  const paths = routes.map((route) => route.path);

  expect(paths).toEqual(expect.arrayContaining(['/brands/brand-1', '/profile/user-1']));
  expect(paths.some((path) => path.startsWith('/campaigns/campaign-1'))).toBe(false);
});

test('fails loudly on transport errors', async () => {
  const { request } = mockRequest({ '/user/self': new Error('connection refused') });
  await expect(resolveFixtures(request, 'https://app.postmill.ai')).rejects.toThrow(
    '/user/self failed: Error: connection refused',
  );
});

test('fails loudly on authentication and unexpected HTTP failures', async () => {
  const { request } = mockRequest({ '/user/self': { status: 401 } });
  await expect(resolveFixtures(request, 'https://app.postmill.ai')).rejects.toThrow(
    '/user/self returned HTTP 401',
  );
});

test('rejects malformed fixture response shapes', async () => {
  const { request } = mockRequest({
    '/user/self': { body: { id: 'user-1' } },
    '/campaigns?limit=50': { body: { campaigns: [] } },
    '/brands': { body: [] },
  });
  await expect(resolveFixtures(request, 'https://app.postmill.ai')).rejects.toThrow(
    '/campaigns?limit=50 returned a non-array response',
  );
});

test('rejects invalid JSON instead of silently dropping routes', async () => {
  const { request } = mockRequest({ '/user/self': { invalidJson: true } });
  await expect(resolveFixtures(request, 'https://app.postmill.ai')).rejects.toThrow(
    '/user/self returned invalid JSON',
  );
});
