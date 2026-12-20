import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mediaPackage = vi.hoisted(() => ({
  constructed: 0,
  validateConfigCalls: 0,
  startCalls: 0,
  stopCalls: 0,
  proxyCalls: 0,
}));

const auditLogger = vi.hoisted(() => ({
  log: vi.fn(),
  logAuthentication: vi.fn(),
  logAuthorizationFailure: vi.fn(),
  logRateLimitExceeded: vi.fn(),
}));

vi.mock('@mastra/mcp', () => ({
  MCPServer: class MockMCPServer {},
}));

// The pinned @reaatech/media-pipeline-mcp-server (0.4.x) exposes start()/stop()
// and validateConfig(), not startHTTP(). `/media-mcp` must use the supported API.
vi.mock('@reaatech/media-pipeline-mcp-server', () => ({
  MCPServer: class MockMediaMCPServer {
    config: unknown;

    constructor(config: unknown) {
      this.config = config;
      mediaPackage.constructed += 1;
    }

    async start() {
      mediaPackage.startCalls += 1;
    }

    async stop() {
      mediaPackage.stopCalls += 1;
    }
  },
  validateConfig: (config: unknown) => {
    mediaPackage.validateConfigCalls += 1;
    return config;
  },
}));

// Keep the real RBAC and rate limiter so this suite exercises the pinned
// contract; only the audit logger is replaced with spies.
vi.mock('@reaatech/media-pipeline-mcp-security', async () => {
  const actual = await vi.importActual<typeof import('@reaatech/media-pipeline-mcp-security')>(
    '@reaatech/media-pipeline-mcp-security',
  );
  return { ...actual, createAuditLogger: () => auditLogger };
});

// The reverse proxy is covered end-to-end by media-mcp.mount.spec.ts; here it
// is a spy so the security/audit assertions stay focused.
vi.mock('./media-mcp', async () => {
  const actual = await vi.importActual<typeof import('./media-mcp')>('./media-mcp');
  return {
    ...actual,
    findFreeMediaMcpPort: async () => 41234,
    proxyMediaMcpRequest: vi.fn(async ({ res }: any) => {
      mediaPackage.proxyCalls += 1;
      res.statusCode = 200;
      res.end?.();
    }),
  };
});

// Same import-time stubs as start.mcp.spec.ts — start.mcp statically imports
// LoadToolsService/Mastra/Redis, so this suite must not need live infra.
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

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service', () => ({
  OrganizationService: class MockOrganizationService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service', () => ({
  OAuthService: class MockOAuthService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-settings.manager', () => ({
  AiSettingsManager: class MockAiSettingsManager {},
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory', () => ({
  IdempotencyFactory: class MockIdempotencyFactory {},
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/budget.service', () => ({
  BudgetService: class MockBudgetService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    incr: vi.fn(),
    pexpire: vi.fn(),
  },
}));

vi.mock('./async.storage', () => ({
  runWithContext: vi.fn(),
}));

vi.mock('./oauth-middleware', () => ({
  createOAuthMiddleware: vi.fn(),
}));

vi.mock('./oauth-types', () => ({
  extractBearerToken: vi.fn(),
}));

import { startMcp, stopMediaMcpServer } from './start.mcp';
import { MCPServer as MockMediaMCPServer } from '@reaatech/media-pipeline-mcp-server';
import { FeatureFlagsService } from '@postmill-ai/nestjs-libraries/feature-flags';
import { MastraService } from '@postmill-ai/nestjs-libraries/chat/mastra.service';
import { LoadToolsService } from '@postmill-ai/nestjs-libraries/chat/load.tools.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { IdempotencyFactory } from '@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory';
import { ApiKeysService } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-keys.service';
import { OAuthService } from '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';

const OWNER_TOKEN = 'pm_owner';
const MEMBER_TOKEN = 'pm_member';
const MEMBER_OAUTH_TOKEN = 'pos_member';
const NO_MEMBERSHIP_TOKEN = 'pm_no_membership';
const DISABLED_MEMBERSHIP_TOKEN = 'pm_disabled_membership';

const ownerApiKey = {
  organization: { id: 'org-1' },
  organizationId: 'org-1',
  user: {
    id: 'u-1',
    isSuperAdmin: false,
    // Real system-owner role shape (KAN-716); orgApiKeyMcpScopes only grants
    // write scopes to a system owner/admin roleRef.
    organizations: [{ organizationId: 'org-1', roleRef: { key: 'owner', isSystem: true } }],
  },
};

const noMembershipApiKey = {
  organization: { id: 'org-4' },
  organizationId: 'org-4',
  user: {
    id: 'u-4',
    isSuperAdmin: false,
    organizations: [],
  },
};

const disabledMembershipApiKey = {
  organization: { id: 'org-5' },
  organizationId: 'org-5',
  user: {
    id: 'u-5',
    isSuperAdmin: false,
    organizations: [
      {
        organizationId: 'org-5',
        disabled: true,
        roleRef: { key: 'owner', isSystem: true },
      },
    ],
  },
};

const memberApiKey = {
  organization: { id: 'org-2' },
  organizationId: 'org-2',
  user: {
    id: 'u-2',
    isSuperAdmin: false,
    organizations: [{ organizationId: 'org-2', roleRef: { key: 'member' } }],
  },
};

const memberOAuth = {
  organization: { id: 'org-3' },
  user: {
    id: 'u-3',
    isSuperAdmin: false,
    organizations: [
      {
        organizationId: 'org-3',
        roleRef: { key: 'member', isSystem: true },
      },
    ],
  },
  scope: 'mcp:read mcp:posts:write',
};

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

const makeApp = (
  mediaEnabled = true,
  options: {
    subscription?: any;
    extraApiKeys?: Array<[string, any]>;
  } = {},
) => {
  const handlers = new Map<string, any>();
  const apiKeys = new Map([
    [tokenHash(OWNER_TOKEN), ownerApiKey],
    [tokenHash(MEMBER_TOKEN), memberApiKey],
  ]);
  for (const [token, record] of options.extraApiKeys ?? []) {
    apiKeys.set(tokenHash(token), record);
  }
  const app = {
    get: (token: any) => {
      if (token === FeatureFlagsService) return { isDisabled: () => false };
      if (token === MastraService) {
        return {
          mastra: async () => ({ getAgent: () => ({ __getStaticAgents: () => ({}) }) }),
        };
      }
      if (token === AiSettingsManager) {
        return {
          getSettings: async () => ({
            mcpSettings: { enabled: true, mediaEnabled },
          }),
        };
      }
      if (token === LoadToolsService) return { loadTools: async () => ({}) };
      if (token === IdempotencyFactory) return { getMiddleware: () => null };
      if (token === ApiKeysService) {
        return { findActiveByHash: async (hash: string) => apiKeys.get(hash) ?? null };
      }
      if (token === OAuthService) {
        return {
          getOrgByOAuthToken: async (value: string) =>
            value === MEMBER_OAUTH_TOKEN ? memberOAuth : null,
        };
      }
      if (token === SubscriptionService) {
        return { getSubscriptionByOrganizationId: async () => options.subscription ?? null };
      }
      return {};
    },
    use: (path: string | string[], handler?: any) => {
      if (typeof path === 'string' && handler) handlers.set(path, handler);
    },
  } as any;
  return { app, handlers };
};

const invokeMedia = async (handler: any, token?: string) => {
  const res = {
    statusCode: 200,
    body: undefined as any,
    headers: {} as Record<string, any>,
    setHeader(name: string, value: any) {
      this.headers[name] = value;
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
    end() {
      return this;
    },
  };
  await handler(
    {
      method: 'POST',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ip: '203.0.113.7',
      path: '/',
      originalUrl: '/media-mcp',
    },
    res,
  );
  return res;
};

beforeEach(() => {
  vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
  mediaPackage.constructed = 0;
  mediaPackage.validateConfigCalls = 0;
  mediaPackage.startCalls = 0;
  mediaPackage.stopCalls = 0;
  mediaPackage.proxyCalls = 0;
  for (const spy of Object.values(auditLogger)) spy.mockClear();
});

afterEach(async () => {
  await stopMediaMcpServer();
  vi.unstubAllEnvs();
});

describe('startMcp /media-mcp mount guard', () => {
  it('does not mount /media-mcp or build the server when the pinned start() API is missing', async () => {
    const start = (MockMediaMCPServer.prototype as any).start;
    delete (MockMediaMCPServer.prototype as any).start;

    const mounts: string[] = [];
    const { app } = makeApp();
    app.use = (path: string | string[]) => {
      mounts.push(...(Array.isArray(path) ? path : [path]));
    };

    try {
      await startMcp(app);
    } finally {
      (MockMediaMCPServer.prototype as any).start = start;
    }

    expect(mounts).not.toContain('/media-mcp');
    expect(mediaPackage.validateConfigCalls).toBe(0);
    expect(mediaPackage.constructed).toBe(0);
  });

  it('does not mount /media-mcp when mediaEnabled is false', async () => {
    const mounts: string[] = [];
    const { app } = makeApp(false);
    app.use = (path: string | string[]) => {
      mounts.push(...(Array.isArray(path) ? path : [path]));
    };

    await startMcp(app);

    expect(mounts).not.toContain('/media-mcp');
    expect(mediaPackage.constructed).toBe(0);
  });
});

describe('startMcp /media-mcp audit events', () => {
  it('audits missing credentials, unknown tokens and scope/RBAC denials', async () => {
    const { app, handlers } = makeApp();
    await startMcp(app);
    const handler = handlers.get('/media-mcp');
    expect(handler).toBeTruthy();

    const missing = await invokeMedia(handler);
    expect(missing.statusCode).toBe(401);
    expect(auditLogger.logAuthentication).toHaveBeenCalledWith(
      'unknown',
      'unknown@postmill.local',
      false,
      '203.0.113.7',
    );
    expect(auditLogger.logAuthentication).toHaveBeenCalledTimes(1);

    const unknown = await invokeMedia(handler, 'pm_unknown');
    expect(unknown.statusCode).toBe(403);
    expect(unknown.body).toMatchObject({ error: 'insufficient_scope' });
    // Same arguments as the missing-header event, so assert the count.
    expect(auditLogger.logAuthentication).toHaveBeenCalledTimes(2);
    expect(mediaPackage.proxyCalls).toBe(0);

    const member = await invokeMedia(handler, MEMBER_TOKEN);
    expect(member.statusCode).toBe(403);
    expect(member.body).toMatchObject({ error: 'insufficient_scope' });
    expect(auditLogger.logAuthorizationFailure).toHaveBeenCalledWith(
      'org-2',
      'media-mcp',
      'mcp:posts:write',
    );

    const oauth = await invokeMedia(handler, MEMBER_OAUTH_TOKEN);
    expect(oauth.statusCode).toBe(403);
    expect(oauth.body).toMatchObject({ error: 'insufficient_scope' });
    expect(auditLogger.logAuthorizationFailure).toHaveBeenCalledWith(
      'org-3',
      'media-mcp',
      'mcp:posts:write',
    );
    expect(mediaPackage.proxyCalls).toBe(0);

    const auditArgs = JSON.stringify([
      auditLogger.log.mock.calls,
      auditLogger.logAuthentication.mock.calls,
      auditLogger.logAuthorizationFailure.mock.calls,
      auditLogger.logRateLimitExceeded.mock.calls,
    ]);
    for (const raw of ['pm_unknown', MEMBER_TOKEN, MEMBER_OAUTH_TOKEN]) {
      expect(auditArgs).not.toContain(raw);
    }
  });

  it('audits successful authentication and rate-limit denials for an owner key', async () => {
    const { app, handlers } = makeApp();
    await startMcp(app);
    const handler = handlers.get('/media-mcp');

    for (let i = 0; i < 30; i++) {
      const res = await invokeMedia(handler, OWNER_TOKEN);
      expect(res.statusCode).toBe(200);
    }
    expect(mediaPackage.proxyCalls).toBe(30);
    expect(auditLogger.logAuthentication).toHaveBeenCalledWith(
      'u-1',
      'u-1@postmill.local',
      true,
      '203.0.113.7',
    );
    expect(auditLogger.logAuthentication).toHaveBeenCalledTimes(30);

    const blocked = await invokeMedia(handler, OWNER_TOKEN);
    expect(blocked.statusCode).toBe(429);
    expect(auditLogger.logRateLimitExceeded).toHaveBeenCalledWith('org-1', 'media-mcp');
    expect(mediaPackage.proxyCalls).toBe(30);

    const auditArgs = JSON.stringify([
      auditLogger.log.mock.calls,
      auditLogger.logAuthentication.mock.calls,
      auditLogger.logAuthorizationFailure.mock.calls,
      auditLogger.logRateLimitExceeded.mock.calls,
    ]);
    expect(auditArgs).not.toContain(OWNER_TOKEN);
  });

  it('fails closed for API keys without an enabled membership', async () => {
    const { app, handlers } = makeApp(true, {
      extraApiKeys: [
        [NO_MEMBERSHIP_TOKEN, noMembershipApiKey],
        [DISABLED_MEMBERSHIP_TOKEN, disabledMembershipApiKey],
      ],
    });
    await startMcp(app);
    const handler = handlers.get('/media-mcp');

    for (const token of [NO_MEMBERSHIP_TOKEN, DISABLED_MEMBERSHIP_TOKEN]) {
      const res = await invokeMedia(handler, token);
      expect(res.statusCode).toBe(403);
      expect(res.body).toMatchObject({ error: 'insufficient_scope' });
    }
    expect(mediaPackage.proxyCalls).toBe(0);
    expect(auditLogger.logAuthentication).toHaveBeenCalledWith(
      'unknown',
      'unknown@postmill.local',
      false,
      '203.0.113.7',
    );
    const auditArgs = JSON.stringify([
      auditLogger.log.mock.calls,
      auditLogger.logAuthentication.mock.calls,
      auditLogger.logAuthorizationFailure.mock.calls,
      auditLogger.logRateLimitExceeded.mock.calls,
    ]);
    expect(auditArgs).not.toContain(NO_MEMBERSHIP_TOKEN);
    expect(auditArgs).not.toContain(DISABLED_MEMBERSHIP_TOKEN);
  });
});

describe('startMcp /media-mcp subscription liveness', () => {
  const HOUR = 60 * 60 * 1000;
  const at = (ms: number) => new Date(Date.now() + ms);

  it('allows a live paid subscription to reach the media MCP server', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_123');
    const { app, handlers } = makeApp(true, {
      subscription: { subscriptionTier: 'PRO' },
    });
    await startMcp(app);

    const res = await invokeMedia(handlers.get('/media-mcp'), OWNER_TOKEN);

    expect(res.statusCode).toBe(200);
    expect(mediaPackage.proxyCalls).toBe(1);
  });

  it.each([
    ['soft-deleted', { subscriptionTier: 'PRO', deletedAt: at(-HOUR) }],
    ['grace-lapsed', { subscriptionTier: 'PRO', gracePeriodEnd: at(-1) }],
    ['more than 24h past cancelAt', { subscriptionTier: 'PRO', cancelAt: at(-25 * HOUR) }],
  ])('refuses a %s subscription before proxying to the media MCP server', async (_label, subscription) => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_123');
    const { app, handlers } = makeApp(true, { subscription });
    await startMcp(app);

    const res = await invokeMedia(handlers.get('/media-mcp'), OWNER_TOKEN);

    expect(res.statusCode).toBe(402);
    expect(res.body).toMatchObject({
      statusCode: 402,
      error: 'PaymentRequired',
    });
    expect(mediaPackage.proxyCalls).toBe(0);
  });
});
