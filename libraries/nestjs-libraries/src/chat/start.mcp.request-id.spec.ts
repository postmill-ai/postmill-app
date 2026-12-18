import { describe, expect, it, vi, afterEach } from 'vitest';

vi.mock('@mastra/mcp', () => ({
  MCPServer: class MockMCPServer {
    async startHTTP() {}
    async startSSE() {}
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/chat/mastra.service', () => ({
  MastraService: class MockMastraService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/chat/mastra.store', () => ({
  pStore: { _type: 'mock.mastra.store' },
}));

vi.mock('@postmill-ai/nestjs-libraries/chat/load.tools.service', () => ({
  LoadToolsService: class MockLoadToolsService {
    async loadTools() {
      return {};
    }
  },
  SUPERVISOR_TOOL_NAMES: ['integrationList'],
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service', () => ({
  OAuthService: class MockOAuthService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service', () => ({
  SubscriptionService: class MockSubscriptionService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-settings.manager', () => ({
  AiSettingsManager: class MockAiSettingsManager {},
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory', () => ({
  IdempotencyFactory: class MockIdempotencyFactory {},
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    incr: vi.fn(async () => 1),
    pexpire: vi.fn(async () => 1),
  },
}));

vi.mock('@postmill-ai/helpers/billing/payments.env', () => ({
  billingEnabled: () => false,
}));

const runWithContextCalls = vi.hoisted(() => ({ contexts: [] as any[] }));

vi.mock('./async.storage', () => ({
  runWithContext: vi.fn(async (ctx: any, fn: () => Promise<any>) => {
    runWithContextCalls.contexts.push(ctx);
    return fn();
  }),
}));

vi.mock('./oauth-middleware', () => ({
  createOAuthMiddleware: vi.fn(),
}));

import { createHash } from 'crypto';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { startMcp } from './start.mcp';
import { FeatureFlagsService } from '@postmill-ai/nestjs-libraries/feature-flags';
import { MastraService } from '@postmill-ai/nestjs-libraries/chat/mastra.service';
import { LoadToolsService } from '@postmill-ai/nestjs-libraries/chat/load.tools.service';
import { ApiKeysService } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-keys.service';
import { OAuthService } from '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { IdempotencyFactory } from '@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A credential that is unmistakably not a correlation id: the assertions below
// fail loudly if any entrypoint seeds the request context with it.
const CREDENTIAL = 'pos_live_credential_value_1234567890';

const makeApp = () => {
  const handlers = new Map<string, (req: any, res: any, next: () => void) => Promise<void> | void>();
  const apiKey = {
    organizationId: 'org-1',
    organization: { id: 'org-1', name: 'Acme' },
    user: {
      id: 'user-1',
      isSuperAdmin: false,
      organizations: [{ organizationId: 'org-1', roleRef: { key: 'owner' } }],
    },
  };
  const app = {
    get: (token: any) => {
      if (token === FeatureFlagsService) return { isDisabled: () => false };
      if (token === MastraService) return { mastra: async () => ({ getAgent: () => ({}) }) };
      if (token === LoadToolsService) return { loadTools: async () => ({}) };
      if (token === AiSettingsManager) return { getSettings: async () => ({}) };
      if (token === IdempotencyFactory) return { getMiddleware: () => null };
      if (token === ApiKeysService) return { findActiveByHash: async () => apiKey };
      if (token === OAuthService)
        return {
          getOrgByOAuthToken: async () => ({
            organization: apiKey.organization,
            user: { id: 'user-1' },
            scope: 'mcp:read',
          }),
        };
      return {};
    },
    use: (path: string | string[], handler: any) => {
      for (const p of Array.isArray(path) ? path : [path]) handlers.set(p, handler);
      return app;
    },
  } as any;
  return { app, handlers };
};

const makeRes = () => {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as any,
    setHeader(k: string, v: string) {
      this.headers[k.toLowerCase()] = v;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: any) {
      this.body = body;
      return this;
    },
    send(body: any) {
      this.body = body;
      return this;
    },
    sendStatus(code: number) {
      this.statusCode = code;
      return this;
    },
    writeHead(code: number) {
      this.statusCode = code;
      return this;
    },
    end() {
      return this;
    },
  };
  return res;
};

const makeReq = (overrides: Record<string, any>) => ({
  path: '/',
  method: 'POST',
  headers: {},
  params: {},
  rawHeaders: [],
  ip: '203.0.113.7',
  originalUrl: '/mcp',
  ...overrides,
});

describe('startMcp request correlation id', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    runWithContextCalls.contexts.length = 0;
  });

  it('never seeds the request context with the bearer credential (/mcp)', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    const { app, handlers } = makeApp();
    await startMcp(app);

    const handler = handlers.get('/mcp')!;
    const res = makeRes();
    await handler(
      makeReq({ headers: { authorization: `Bearer ${CREDENTIAL}` } }),
      res,
      () => {},
    );

    expect(runWithContextCalls.contexts).toHaveLength(1);
    const ctx = runWithContextCalls.contexts[0];
    expect(ctx.auth).toEqual({ id: 'org-1', name: 'Acme' });
    expect(ctx.requestId).not.toBe(CREDENTIAL);
    expect(ctx.requestId).toMatch(UUID);
    expect(JSON.stringify(ctx)).not.toContain(CREDENTIAL);
  });

  it('never seeds the request context with the path API key (/mcp/:id, /sse/:id)', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    const { app, handlers } = makeApp();
    await startMcp(app);

    for (const mount of ['/mcp/:id', '/sse/:id']) {
      const res = makeRes();
      await handlers.get(mount)!(
        makeReq({ path: `/${mount.slice(1).replace(':id', CREDENTIAL)}`, params: { id: CREDENTIAL }, originalUrl: `/sse/${CREDENTIAL}` }),
        res,
        () => {},
      );
      expect(res.statusCode).toBeLessThan(400);
    }

    // /sse/:id and /message/:id share one handler, so the loop above produced
    // one context for /mcp/:id and one for /sse/:id.
    expect(runWithContextCalls.contexts).toHaveLength(2);
    for (const ctx of runWithContextCalls.contexts) {
      expect(ctx.auth).toEqual({ id: 'org-1', name: 'Acme' });
      expect(ctx.requestId).not.toBe(CREDENTIAL);
      expect(ctx.requestId).toMatch(UUID);
      expect(JSON.stringify(ctx)).not.toContain(CREDENTIAL);
    }

    // The ioredis instrumentation serializes command arguments into
    // db.statement, so the rate-limit keys must not carry the raw path key.
    const redisCalls = JSON.stringify([
      (ioRedis.incr as any).mock.calls,
      (ioRedis.pexpire as any).mock.calls,
    ]);
    expect((ioRedis.incr as any).mock.calls.length).toBeGreaterThan(0);
    expect((ioRedis.pexpire as any).mock.calls.length).toBeGreaterThan(0);
    expect(redisCalls).not.toContain(CREDENTIAL);
    const hashed = createHash('sha256').update(CREDENTIAL).digest('hex');
    expect((ioRedis.incr as any).mock.calls.map((call: any[]) => call[0])).toEqual([
      `ratelimit:mcp:mcp-id:${hashed}`,
      `ratelimit:mcp:sse:${hashed}`,
    ]);
  });
});
