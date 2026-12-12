import { afterEach, describe, expect, it, vi } from 'vitest';

const mediaPackage = vi.hoisted(() => ({
  constructed: 0,
  loadConfigCalls: 0,
}));

vi.mock('@mastra/mcp', () => ({
  MCPServer: class MockMCPServer {},
}));

// The pinned @reaatech/media-pipeline-mcp-server 0.3.x exposes start()/stop()
// only. The mount guard must notice this from the prototype before loadConfig()
// or the constructor run — both allocate resources (local storage + timer).
vi.mock('@reaatech/media-pipeline-mcp-server', () => ({
  MCPServer: class MockMediaMCPServer {
    constructor() {
      mediaPackage.constructed += 1;
    }

    async start() {}

    async stop() {}
  },
  ProviderRegistry: class MockMediaProviderRegistry {},
  loadConfig: () => {
    mediaPackage.loadConfigCalls += 1;
    return {};
  },
}));

vi.mock('@reaatech/media-pipeline-mcp-security', () => ({
  createRBACMiddleware: vi.fn(),
  createRateLimiter: vi.fn(),
  createAuditLogger: vi.fn(),
}));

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

import { startMcp } from './start.mcp';
import { FeatureFlagsService } from '@postmill-ai/nestjs-libraries/feature-flags';
import { MastraService } from '@postmill-ai/nestjs-libraries/chat/mastra.service';
import { LoadToolsService } from '@postmill-ai/nestjs-libraries/chat/load.tools.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { IdempotencyFactory } from '@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory';

describe('startMcp /media-mcp mount guard', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    mediaPackage.constructed = 0;
    mediaPackage.loadConfigCalls = 0;
  });

  it('does not mount /media-mcp or build the server when startHTTP is missing', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');

    const mounts: string[] = [];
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
              mcpSettings: { enabled: true, mediaEnabled: true },
            }),
          };
        }
        if (token === LoadToolsService) return { loadTools: async () => ({}) };
        if (token === IdempotencyFactory) return { getMiddleware: () => null };
        return {};
      },
      use: (path: string | string[]) => {
        mounts.push(...(Array.isArray(path) ? path : [path]));
      },
    } as any;

    await startMcp(app);

    expect(mounts).not.toContain('/media-mcp');
    expect(mediaPackage.loadConfigCalls).toBe(0);
    expect(mediaPackage.constructed).toBe(0);
  });
});
