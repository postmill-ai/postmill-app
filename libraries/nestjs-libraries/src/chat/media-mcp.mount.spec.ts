import { createHash } from 'crypto';
import fs from 'node:fs/promises';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The pinned media server, its RBAC middleware and its rate limiter are real in
// this suite: these tests prove /media-mcp actually reaches the pipeline tools
// over the loopback proxy. Only the audit logger is stubbed (it writes files).
const auditLogger = vi.hoisted(() => ({
  log: vi.fn(),
  logAuthentication: vi.fn(),
  logAuthorizationFailure: vi.fn(),
  logRateLimitExceeded: vi.fn(),
}));

vi.mock('@reaatech/media-pipeline-mcp-security', async () => {
  const actual = await vi.importActual<typeof import('@reaatech/media-pipeline-mcp-security')>(
    '@reaatech/media-pipeline-mcp-security',
  );
  return { ...actual, createAuditLogger: () => auditLogger };
});

vi.mock('@mastra/mcp', () => ({
  MCPServer: class MockMCPServer {},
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

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startMcp, stopMediaMcpServer } from './start.mcp';
import { FeatureFlagsService } from '@postmill-ai/nestjs-libraries/feature-flags';
import { MastraService } from '@postmill-ai/nestjs-libraries/chat/mastra.service';
import { LoadToolsService } from '@postmill-ai/nestjs-libraries/chat/load.tools.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { IdempotencyFactory } from '@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory';
import { ApiKeysService } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-keys.service';
import { OAuthService } from '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';

const ADMIN_OAUTH_TOKEN = 'pos_admin';
const MEMBER_API_KEY = 'pm_member';

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

// KAN-1428 / #1645 installs the keyvault package's optional AWS/GCP peers.
// Until that prerequisite lands, the pinned server cannot be imported, so the
// end-to-end test would be testing a missing dependency rather than this mount.
// The mocked suite (start.mcp.media.spec.ts) still exercises the route gates.
const mediaServerAvailable = await import('@reaatech/media-pipeline-mcp-server')
  .then(() => true)
  .catch(() => false);

const adminOAuth = {
  organization: { id: 'org-admin' },
  user: {
    id: 'user-admin',
    isSuperAdmin: false,
    organizations: [
      {
        organizationId: 'org-admin',
        roleRef: { key: 'admin', isSystem: true },
      },
    ],
  },
  scope: 'mcp:read mcp:posts:write',
};

const memberApiKey = {
  organization: { id: 'org-member' },
  organizationId: 'org-member',
  user: {
    id: 'user-member',
    isSuperAdmin: false,
    organizations: [{ organizationId: 'org-member', roleRef: { key: 'member' } }],
  },
};

let artifactsPath = '';
let artifactsCounter = 0;

const makeApp = (mediaEnabled = true) => {
  const expressApp = express();
  const apiKeys = new Map([[tokenHash(MEMBER_API_KEY), memberApiKey]]);

  const nestApp = {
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
            value === ADMIN_OAUTH_TOKEN ? adminOAuth : null,
        };
      }
      if (token === SubscriptionService) {
        return { getSubscriptionByOrganizationId: async () => null };
      }
      return {};
    },
    use: (...args: any[]) => (expressApp as any).use(...args),
  } as any;

  return { expressApp, nestApp };
};

const listen = (expressApp: express.Express): Promise<{ server: Server; baseUrl: string }> =>
  new Promise((resolve, reject) => {
    const server = expressApp.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Could not resolve test listener address'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
    server.once('error', reject);
  });

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

beforeEach(() => {
  artifactsCounter += 1;
  artifactsPath = `tmp/media-mcp-artifacts-${process.pid}-${artifactsCounter}`;
  vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
  vi.stubEnv('MEDIA_MCP_ARTIFACTS_PATH', artifactsPath);
  vi.stubEnv('STRIPE_PUBLISHABLE_KEY', '');
  vi.stubEnv('PAYPAL_CLIENT_ID', '');
  vi.stubEnv('APPLE_IAP_BUNDLE_ID', '');
  vi.stubEnv('GOOGLE_PLAY_PACKAGE_NAME', '');
  for (const spy of Object.values(auditLogger)) spy.mockClear();
});

afterEach(async () => {
  await stopMediaMcpServer();
  await fs.rm(artifactsPath, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await stopMediaMcpServer();
});

describe.runIf(mediaServerAvailable)('startMcp /media-mcp reaches the pinned media server', () => {
  it.each([
    ['without an Origin header', undefined],
    ['with a browser Origin header', 'http://localhost:4200'],
  ])(
    'lets an admin OAuth token with mcp:posts:write list a pipeline tool %s',
    async (_label, origin) => {
      const { expressApp, nestApp } = makeApp(true);
      await startMcp(nestApp);
      const { server, baseUrl } = await listen(expressApp);

      try {
        const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/media-mcp`), {
          requestInit: {
            headers: {
              Authorization: `Bearer ${ADMIN_OAUTH_TOKEN}`,
              ...(origin ? { Origin: origin } : {}),
            },
          },
        });
        const client = new Client({ name: 'media-mcp-test', version: '1.0.0' });
        try {
          await client.connect(transport);
          const { tools } = await client.listTools();
          expect(tools.map((tool) => tool.name)).toContain('media.pipeline.define');
        } finally {
          await client.close();
        }
      } finally {
        await closeServer(server);
      }
    },
  );

  it('rejects a read-only member API key before it reaches the media server', async () => {
    const { expressApp, nestApp } = makeApp(true);
    await startMcp(nestApp);
    const { server, baseUrl } = await listen(expressApp);

    try {
      const res = await fetch(`${baseUrl}/media-mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${MEMBER_API_KEY}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'media-mcp-test', version: '1.0.0' },
          },
        }),
      });

      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({ error: 'insufficient_scope' });
    } finally {
      await closeServer(server);
    }
  });

  it('does not mount /media-mcp when mediaEnabled is false', async () => {
    const { expressApp, nestApp } = makeApp(false);
    await startMcp(nestApp);
    const { server, baseUrl } = await listen(expressApp);

    try {
      const res = await fetch(`${baseUrl}/media-mcp`, { method: 'POST' });
      expect(res.status).toBe(404);
    } finally {
      await closeServer(server);
    }
  });
});
