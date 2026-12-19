import { describe, expect, it, vi, beforeEach } from 'vitest';

// Same import-time stubs as start.mcp.spec.ts — start.mcp statically imports
// LoadToolsService/Mastra/Redis, so this suite must not need live infra.
const mcpHarness = vi.hoisted(() => ({
  startHTTP: vi.fn(),
}));

vi.mock('@mastra/mcp', () => ({
  MCPServer: class MockMCPServer {
    startHTTP = mcpHarness.startHTTP;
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

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({
    OrganizationService: class MockOrganizationService {},
  }),
);

vi.mock(
  '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service',
  () => ({
    OAuthService: class MockOAuthService {},
  }),
);

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-settings.manager', () => ({
  AiSettingsManager: class MockAiSettingsManager {},
}));

vi.mock(
  '@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory',
  () => ({
    IdempotencyFactory: class MockIdempotencyFactory {},
  }),
);

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/budget.service', () => ({
  BudgetService: class MockBudgetService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    incr: vi.fn(async () => 1),
    pexpire: vi.fn(async () => 1),
  },
}));

vi.mock('./async.storage', () => ({
  runWithContext: vi.fn(async (_ctx: unknown, fn: () => Promise<void>) => fn()),
}));

vi.mock('./oauth-middleware', () => ({
  createOAuthMiddleware: vi.fn(),
}));

vi.mock('./oauth-types', () => ({
  extractBearerToken: vi.fn(),
}));

import { startMcp } from './start.mcp';
import { FeatureFlagsService } from '@postmill-ai/nestjs-libraries/feature-flags';
import { MastraService } from '@postmill-ai/nestjs-libraries/chat/mastra.service';
import { LoadToolsService } from '@postmill-ai/nestjs-libraries/chat/load.tools.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { IdempotencyFactory } from '@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory';
import { OAuthService } from '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service';
import { ApiKeysService } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-keys.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';

type Handler = (req: any, res: any, next?: () => void) => Promise<void> | void;

function mockResponse() {
  const res: any = {
    status: vi.fn(),
    json: vi.fn(),
    send: vi.fn(),
    sendStatus: vi.fn(),
    setHeader: vi.fn(),
    writeHead: vi.fn(),
    end: vi.fn(),
  };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  res.send.mockReturnValue(res);
  return res;
}

function mockRequest(authorization?: string) {
  return {
    path: '/',
    method: 'POST',
    headers: authorization ? { authorization } : {},
    rawHeaders: [],
    ip: '10.0.0.7',
    originalUrl: '/mcp',
  } as any;
}

describe('POST /mcp Authorization scheme handling', () => {
  let handlers: Map<string, Handler>;
  let getOrgByOAuthToken: ReturnType<typeof vi.fn>;

  const validGrant = {
    organization: { id: 'org-1' },
    scope: 'mcp:read',
    user: { id: 'user-1' },
  };

  const mount = async () => {
    getOrgByOAuthToken = vi.fn(async (token: string) =>
      token === 'pos_valid' ? validGrant : null,
    );

    const app: any = {
      get: (token: any) => {
        if (token === FeatureFlagsService) return { isDisabled: () => false };
        if (token === MastraService) {
          return {
            mastra: async () => ({
              getAgent: () => ({ __getStaticAgents: () => ({}) }),
            }),
          };
        }
        if (token === AiSettingsManager) {
          return {
            getSettings: async () => ({ mcpSettings: { enabled: true } }),
          };
        }
        if (token === LoadToolsService) return { loadTools: async () => ({}) };
        if (token === IdempotencyFactory) return { getMiddleware: () => null };
        if (token === OAuthService) return { getOrgByOAuthToken };
        if (token === ApiKeysService)
          return { findActiveByHash: vi.fn(async () => null) };
        if (token === SubscriptionService)
          return { getSubscriptionByOrganizationId: vi.fn() };
        return {};
      },
      use: (path: string | string[], handler: Handler) => {
        for (const p of Array.isArray(path) ? path : [path]) {
          handlers.set(p, handler);
        }
      },
    };

    await startMcp(app);
    return handlers.get('/mcp')!;
  };

  beforeEach(() => {
    handlers = new Map();
    mcpHarness.startHTTP.mockReset();
    mcpHarness.startHTTP.mockResolvedValue(undefined);
    // Self-host/no-billing posture: skip the plan gate.
    for (const key of [
      'STRIPE_PUBLISHABLE_KEY',
      'PAYPAL_CLIENT_ID',
      'APPLE_IAP_BUNDLE_ID',
      'GOOGLE_PLAY_PACKAGE_NAME',
    ]) {
      vi.stubEnv(key, '');
    }
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
  });

  it.each(['Bearer', 'bearer', 'BEARER'])(
    'accepts an OAuth token presented with the %s scheme',
    async (scheme) => {
      const handler = await mount();
      const res = mockResponse();

      await handler(mockRequest(`${scheme} pos_valid`), res);

      // The scheme is stripped exactly once before the credential is resolved.
      expect(getOrgByOAuthToken).toHaveBeenCalledWith('pos_valid');
      expect(mcpHarness.startHTTP).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalledWith(401);
      expect(res.status).not.toHaveBeenCalledWith(403);
    },
  );

  it('keeps accepting the raw token form (no scheme)', async () => {
    const handler = await mount();
    const res = mockResponse();

    await handler(mockRequest('pos_valid'), res);

    expect(getOrgByOAuthToken).toHaveBeenCalledWith('pos_valid');
    expect(mcpHarness.startHTTP).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing Authorization header with 401', async () => {
    const handler = await mount();
    const res = mockResponse();

    await handler(mockRequest(undefined), res);

    expect(getOrgByOAuthToken).not.toHaveBeenCalled();
    expect(mcpHarness.startHTTP).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'unauthorized',
      error_description: 'Missing Authorization header',
    });
  });

  it('rejects a missing credential after a scheme with 401', async () => {
    const handler = await mount();
    const res = mockResponse();

    await handler(mockRequest('bearer '), res);

    expect(getOrgByOAuthToken).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('rejects an invalid token with 403', async () => {
    const handler = await mount();
    const res = mockResponse();

    await handler(mockRequest('bearer pos_invalid'), res);

    expect(getOrgByOAuthToken).toHaveBeenCalledWith('pos_invalid');
    expect(mcpHarness.startHTTP).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });
});
