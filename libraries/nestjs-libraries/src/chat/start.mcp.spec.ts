import { describe, expect, it, vi, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import { createHash, randomUUID } from 'crypto';

const mcpServerConfigs = vi.hoisted(() => ({
  captured: [] as any[],
  executions: 0,
  statuses: [] as number[],
}));
const mediaMcpMock = vi.hoisted(() => ({ proxy: vi.fn(async () => undefined) }));
const contextCapture = vi.hoisted(() => ({ contexts: [] as any[] }));

vi.mock('@mastra/mcp', () => ({
  MCPServer: class MockMCPServer {
    constructor(config: any) {
      mcpServerConfigs.captured.push(config);
    }

    async startHTTP({ res }: any) {
      mcpServerConfigs.executions++;
      const status = mcpServerConfigs.statuses.shift() ?? 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ execution: mcpServerConfigs.executions }));
    }
  },
}));

// The media surface is mounted only when the optional packages resolve. Keep
// the test on the Postmill-side guards (scope + RBAC), not the third-party API.
// The pinned server exposes start()/stop()/validateConfig(), not startHTTP().
vi.mock('@reaatech/media-pipeline-mcp-server', () => ({
  MCPServer: class MockMediaMCPServer {
    async start() {}
    async stop() {}
  },
  validateConfig: (config: unknown) => config,
}));

// The loopback reverse proxy is covered end-to-end in media-mcp.mount.spec.ts.
vi.mock('./media-mcp', async () => {
  const actual = await vi.importActual<typeof import('./media-mcp')>('./media-mcp');
  return {
    ...actual,
    findFreeMediaMcpPort: async () => 41234,
    proxyMediaMcpRequest: mediaMcpMock.proxy,
  };
});

vi.mock('@reaatech/media-pipeline-mcp-security', () => ({
  createRBACMiddleware: () => ({
    hasPermission: (context: any, permission: string) =>
      context.permissions.includes(permission),
  }),
  createRateLimiter: () => ({ checkLimit: () => ({ allowed: true, remaining: 30 }) }),
  createAuditLogger: () => ({
    log: vi.fn(),
    logAuthentication: vi.fn(),
    logAuthorizationFailure: vi.fn(),
    logRateLimitExceeded: vi.fn(),
  }),
}));

vi.mock('@postmill-ai/nestjs-libraries/chat/mastra.service', () => ({
  MastraService: class MockMastraService {},
}));

// start.mcp now statically imports LoadToolsService (for the in-repo tool union),
// which transitively pulls mastra.store's eager PostgresStore. Stub both so the
// suite doesn't need a live DATABASE_URL at import time.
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

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/budget.service', () => ({
  BudgetService: class MockBudgetService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {
    incr: vi.fn(),
    pexpire: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
  },
}));

vi.mock('./async.storage', () => ({
  runWithContext: vi.fn(async (context, callback) => {
    contextCapture.contexts.push(context);
    return callback();
  }),
}));

vi.mock('./oauth-middleware', () => ({
  createOAuthMiddleware: vi.fn(),
}));

vi.mock('./oauth-types', () => ({
  extractBearerToken: vi.fn(),
}));

import {
  startMcp,
  stopMediaMcpServer,
  createMcpScopeStrategy,
  requireScopes,
  mapPersistedScopes,
  checkMcpAccess,
} from './start.mcp';
import { FeatureFlagsService } from '@postmill-ai/nestjs-libraries/feature-flags';
import { MastraService } from '@postmill-ai/nestjs-libraries/chat/mastra.service';
import { LoadToolsService } from '@postmill-ai/nestjs-libraries/chat/load.tools.service';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { ApiKeysService } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-keys.service';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { IdempotencyFactory } from '@postmill-ai/nestjs-libraries/ai/governance/idempotency.factory';
import { OAuthService } from '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service';
import { requireToolPermission, requireWrite } from './tools/tool.helpers';
import { TOOL_PERMISSIONS, resolveToolPolicy } from './tools/tool-permissions';
import * as startMcpHelpers from './start.mcp';

// The per-tool write gate reads `access.scopes` — the exact set the entrypoints
// pass through from the strategy's authResult.
const mcpToolContext = (scopes: string[] | undefined) => ({
  requestContext: new Map([['access', JSON.stringify({ mode: 'mcp', scopes })]]),
});

describe('startMcp auth helpers', () => {
  const authenticate = (tokenScopes: string[], mcpSettings: any) =>
    createMcpScopeStrategy(
      vi.fn().mockResolvedValue({ auth: { id: 'org-1' }, scopes: tokenScopes }),
      mcpSettings,
    ).authenticate({ headers: { authorization: 'Bearer token' } } as any);

  it('accepts a read-only token when allowedScopes includes write/admin scopes', async () => {
    // allowedScopes is a ceiling, not a requirement — a read-only pos_ token or a
    // member's API key must still connect when the admin allows write scopes.
    const result = await authenticate(['mcp:read'], {
      allowedScopes: ['mcp:read', 'mcp:posts:write', 'mcp:admin'],
    });

    expect(result.authenticated).toBe(true);
    expect(result.principal).toBe('org-1');
    expect(result.scopes).toEqual(['mcp:read']);
  });

  it('does not grant configured scopes to a token that does not have them', async () => {
    const result = await authenticate(['mcp:read'], { allowedScopes: ['mcp:posts:write'] });

    // The token never held mcp:posts:write, so the write-tool gate still rejects it.
    expect(result.authenticated).toBe(true);
    expect(result.scopes).not.toContain('mcp:posts:write');
    expect(() => requireWrite(mcpToolContext(result.scopes))).toThrow(/mcp:posts:write/);
  });

  it('keeps a write scope the token holds when allowedScopes permits it', async () => {
    const result = await authenticate(['mcp:read', 'mcp:posts:write'], {
      allowedScopes: ['mcp:posts:write'],
    });

    expect(result.authenticated).toBe(true);
    expect(result.scopes).toEqual(expect.arrayContaining(['mcp:read', 'mcp:posts:write']));
    expect(() => requireWrite(mcpToolContext(result.scopes))).not.toThrow();
  });

  it('strips a scope the token holds that is outside allowedScopes', async () => {
    const result = await authenticate(['mcp:read', 'mcp:posts:write'], {
      allowedScopes: ['mcp:read'],
    });

    expect(result.authenticated).toBe(true);
    expect(result.scopes).toEqual(['mcp:read']);
    expect(() => requireWrite(mcpToolContext(result.scopes))).toThrow(/mcp:posts:write/);
  });

  it('applies no ceiling when allowedScopes is not configured', async () => {
    const result = await authenticate(['mcp:read', 'mcp:posts:write'], {});

    expect(result.authenticated).toBe(true);
    expect(result.scopes).toEqual(['mcp:read', 'mcp:posts:write']);
  });

  it('still requires mcp:read', async () => {
    const result = await authenticate(['mcp:posts:write'], {
      allowedScopes: ['mcp:read', 'mcp:posts:write'],
    });

    expect(result.authenticated).toBe(false);
    expect(result.reason).toContain('mcp:read');
  });

  it('re-reads the allowedScopes ceiling on every authentication', async () => {
    let currentSettings = { allowedScopes: ['mcp:read', 'mcp:posts:write'] };
    const strategy = createMcpScopeStrategy(
      vi.fn().mockResolvedValue({
        auth: { id: 'org-1' },
        scopes: ['mcp:read', 'mcp:posts:write'],
      }),
      async () => currentSettings,
    );

    const before = await strategy.authenticate({
      headers: { authorization: 'Bearer token' },
    } as any);
    expect(before.scopes).toEqual(expect.arrayContaining(['mcp:read', 'mcp:posts:write']));
    expect(() => requireWrite(mcpToolContext(before.scopes))).not.toThrow();

    // Admin removes the write scope from the ceiling — the next authentication
    // must strip it without restarting the process.
    currentSettings = { allowedScopes: ['mcp:read'] };
    const after = await strategy.authenticate({
      headers: { authorization: 'Bearer token' },
    } as any);
    expect(after.scopes).toEqual(['mcp:read']);
    expect(() => requireWrite(mcpToolContext(after.scopes))).toThrow(/mcp:posts:write/);
  });

  it('requires every requested scope', () => {
    expect(requireScopes({ authenticated: true, scopes: ['mcp:read'] }, ['mcp:read'])).toBe(true);
    expect(requireScopes({ authenticated: true, scopes: ['mcp:read'] }, ['mcp:read', 'mcp:admin'])).toBe(false);
  });
});

describe('organization API key MCP scopes', () => {
  it('gives a non-system admin role only the default read scope', () => {
    const scopes = (startMcpHelpers as any).orgApiKeyMcpScopes?.(
      { key: 'admin', isSystem: false },
      false,
    );
    expect(scopes).toEqual(['mcp:read']);
  });

  it('keeps write scopes for system owner/admin roles and super admins', () => {
    const scopesFor = (startMcpHelpers as any).orgApiKeyMcpScopes;
    expect(scopesFor?.({ key: 'owner', isSystem: true }, false)).toEqual([
      'mcp:read',
      'mcp:posts:write',
    ]);
    expect(scopesFor?.({ key: 'admin', isSystem: true }, false)).toEqual([
      'mcp:read',
      'mcp:posts:write',
    ]);
    expect(scopesFor?.(undefined, true)).toEqual(['mcp:read', 'mcp:posts:write']);
    expect(scopesFor?.({ key: 'member', isSystem: true }, true)).toEqual(['mcp:read']);
  });

  it('gives only the default read scope to members with no role', () => {
    const scopesFor = (startMcpHelpers as any).orgApiKeyMcpScopes;
    expect(scopesFor?.(null, false)).toEqual(['mcp:read']);
    expect(scopesFor?.(undefined, false)).toEqual(['mcp:read']);
    expect(scopesFor?.(null, true)).toEqual(['mcp:read', 'mcp:posts:write']);
  });
});

describe('startMcp feature-flag scoping', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    mcpServerConfigs.captured.length = 0;
  });

  const makeApp = (
    isDisabled: (flag: string) => boolean,
    getSettings: () => Promise<any> = async () => ({}),
  ) => {
    const mounts: string[] = [];
    const handlers = new Map<string, (req: any, res: any) => Promise<void>>();
    const mastraFn = vi.fn(async () => ({
      getAgent: () => ({ __getStaticAgents: () => ({}) }),
    }));
    const app = {
      get: (token: any) => {
        if (token === FeatureFlagsService) return { isDisabled };
        if (token === MastraService) return { mastra: mastraFn };
        if (token === AiSettingsManager) return { getSettings };
        if (token === LoadToolsService) return { loadTools: async () => ({ toolA: {} }) };
        return {};
      },
      use: (path: string | string[], handler?: (req: any, res: any) => Promise<void>) => {
        const paths = Array.isArray(path) ? path : [path];
        mounts.push(...paths);
        if (handler) {
          for (const p of paths) handlers.set(p, handler);
        }
      },
    } as any;
    return { app, mounts, handlers, mastraFn };
  };

  const makeResponse = () => {
    const res: any = { statusCode: 200, body: undefined };
    res.setHeader = vi.fn();
    res.status = vi.fn((code: number) => {
      res.statusCode = code;
      return res;
    });
    res.json = vi.fn((body: any) => {
      res.body = body;
      return res;
    });
    res.send = vi.fn(() => res);
    res.sendStatus = vi.fn((code: number) => {
      res.statusCode = code;
      return res;
    });
    return res;
  };

  it('keeps the MCP surface mounted when only the agent is disabled', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    const { app, mounts, mastraFn } = makeApp((flag) => flag === 'agent');

    await startMcp(app);

    expect(mounts).toEqual(
      expect.arrayContaining([
        '/mcp',
        '/mcp-oauth',
        '/mcp/:id',
        '/sse/:id',
        '/message/:id',
        '/.well-known/oauth-protected-resource',
        '/.well-known/oauth-authorization-server',
      ])
    );
    const config = mcpServerConfigs.captured.at(-1);
    expect(config.tools).toEqual({ toolA: {} });
    expect(config.agents).toEqual({});
    expect(mastraFn).not.toHaveBeenCalled();
  });

  it('advertises authorization-code and refresh-token grants', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    const { app, handlers } = makeApp(() => false);
    await startMcp(app);
    const json = vi.fn();
    const res = { setHeader: vi.fn(), json };

    await handlers.get('/.well-known/oauth-authorization-server')!(
      { method: 'GET' },
      res
    );

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        grant_types_supported: ['authorization_code', 'refresh_token'],
      })
    );
  });

  it('advertises the Mastra agents when the agent is enabled', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    const { app, mastraFn } = makeApp(() => false);

    await startMcp(app);

    expect(mastraFn).toHaveBeenCalled();
    expect(mcpServerConfigs.captured.at(-1).agents).toHaveProperty('postmill');
  });

  it('mounts nothing when MCP itself is disabled', async () => {
    const { app, mounts } = makeApp((flag) => flag === 'mcp');

    await startMcp(app);

    expect(mounts).toEqual([]);
    expect(mcpServerConfigs.captured).toEqual([]);
  });

  it('rejects every MCP entrypoint when governance disables MCP after boot', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    let settings: any = { mcpSettings: { enabled: true, mediaEnabled: false } };
    const { app, handlers } = makeApp(() => false, async () => settings);

    // Boot with MCP enabled; the routes are mounted with that snapshot only for
    // their paths — enablement itself must come from the live manager below.
    await startMcp(app);

    settings = { mcpSettings: { enabled: false, mediaEnabled: false } };

    for (const route of ['/mcp-oauth', '/mcp', '/mcp/:id', '/sse/:id', '/message/:id']) {
      const res = makeResponse();
      await handlers.get(route)!(
        {
          method: 'POST',
          path: '/',
          originalUrl: route,
          headers: { authorization: 'Bearer token' },
          params: { id: 'api-key' },
          rawHeaders: [],
        },
        res,
        () => {},
      );

      expect(res.statusCode, route).toBe(403);
      expect(res.body, route).toEqual({
        error: 'mcp_disabled',
        error_description: 'MCP server is disabled',
      });
    }
  });

  it('refuses /media-mcp per request when governance disables media or MCP after boot', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    vi.stubEnv('JWT_SECRET', 'test-secret');
    let settings: any = { mcpSettings: { enabled: true, mediaEnabled: true } };
    const { app, handlers } = makeApp(() => false, async () => settings);

    // Boot with both surfaces on, so /media-mcp is mounted.
    await startMcp(app);

    // Disabling media stops the already-mounted surface without a restart.
    settings = { mcpSettings: { enabled: true, mediaEnabled: false } };
    let res = makeResponse();
    await handlers.get('/media-mcp')!(
      {
        method: 'POST',
        path: '/',
        originalUrl: '/media-mcp',
        headers: { authorization: 'Bearer token' },
        rawHeaders: [],
      },
      res,
      () => {},
    );

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({
      error: 'media_mcp_disabled',
      error_description: 'Media MCP server is disabled',
    });

    // The master switch also governs /media-mcp, even with mediaEnabled still on.
    settings = { mcpSettings: { enabled: false, mediaEnabled: true } };
    res = makeResponse();
    await handlers.get('/media-mcp')!(
      {
        method: 'POST',
        path: '/',
        originalUrl: '/media-mcp',
        headers: { authorization: 'Bearer token' },
        rawHeaders: [],
      },
      res,
      () => {},
    );

    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({
      error: 'mcp_disabled',
      error_description: 'MCP server is disabled',
    });
  });
});

describe('startMcp /media-mcp scope gate', () => {
  afterEach(async () => {
    await stopMediaMcpServer();
    vi.unstubAllEnvs();
    mediaMcpMock.proxy.mockClear();
  });

  const makeMediaApp = (scope: string, role = 'admin') => {
    const handlers = new Map<string, any>();
    const oauthAuthorization = {
      organization: { id: 'org-1' },
      user: {
        id: 'user-1',
        isSuperAdmin: false,
        organizations: [
          { organizationId: 'org-1', roleRef: { key: role, isSystem: true } },
        ],
      },
      scope,
    };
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
        if (token === OAuthService) {
          return { getOrgByOAuthToken: async () => oauthAuthorization };
        }
        return {};
      },
      use: (path: string, handler: any) => {
        if (typeof path === 'string') handlers.set(path, handler);
      },
    } as any;
    return { app, handlers };
  };

  const invokeMedia = async (handler: any) => {
    const res = {
      statusCode: 200,
      body: undefined as any,
      setHeader: vi.fn(),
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
    };
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer pos_token' },
        path: '/',
        originalUrl: '/media-mcp',
      },
      res,
    );
    return res;
  };

  it('rejects an admin OAuth token whose consent is read-only', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    const { app, handlers } = makeMediaApp('mcp:read');
    await startMcp(app);

    const handler = handlers.get('/media-mcp');
    expect(handler).toBeTruthy();
    const res = await invokeMedia(handler);

    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'insufficient_scope' });
    expect(mediaMcpMock.proxy).not.toHaveBeenCalled();
  });

  it('lets an admin OAuth token with mcp:posts:write reach the RBAC check', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    const { app, handlers } = makeMediaApp('mcp:read mcp:posts:write');
    await startMcp(app);

    const handler = handlers.get('/media-mcp');
    await invokeMedia(handler);

    expect(mediaMcpMock.proxy).toHaveBeenCalledTimes(1);
  });

  it('strips mcp:posts:write from a viewer OAuth token before the media scope gate', async () => {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    const { app, handlers } = makeMediaApp(
      'mcp:read mcp:posts:write',
      'viewer',
    );
    await startMcp(app);

    const handler = handlers.get('/media-mcp');
    const res = await invokeMedia(handler);

    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'insufficient_scope' });
    expect(mediaMcpMock.proxy).not.toHaveBeenCalled();
  });
});

describe('startMcp OAuth token role ceiling', () => {
  afterEach(() => {
    contextCapture.contexts.length = 0;
    mcpServerConfigs.executions = 0;
    mcpServerConfigs.statuses.length = 0;
    vi.unstubAllEnvs();
  });

  const grants: Record<string, any> = {
    pos_viewer: {
      organization: { id: 'org-viewer' },
      scope: 'mcp:read mcp:posts:write mcp:admin',
      user: {
        id: 'user-viewer',
        isSuperAdmin: false,
        organizations: [
          {
            organizationId: 'org-viewer',
            disabled: false,
            roleRef: { key: 'viewer', isSystem: true },
          },
        ],
      },
    },
    pos_owner: {
      organization: { id: 'org-owner' },
      scope: 'mcp:read mcp:posts:write',
      user: {
        id: 'user-owner',
        isSuperAdmin: false,
        organizations: [
          {
            organizationId: 'org-owner',
            disabled: false,
            roleRef: { key: 'owner', isSystem: true },
          },
        ],
      },
    },
  };

  const mount = async () => {
    const handlers = new Map<string, any>();
    const app = {
      get: (token: any) => {
        if (token === FeatureFlagsService) return { isDisabled: () => false };
        if (token === MastraService) {
          return {
            mastra: async () => ({ getAgent: () => ({ __getStaticAgents: () => ({}) }) }),
          };
        }
        if (token === AiSettingsManager) {
          return { getSettings: async () => ({ mcpSettings: { enabled: true } }) };
        }
        if (token === LoadToolsService) return { loadTools: async () => ({}) };
        if (token === OAuthService) {
          return {
            getOrgByOAuthToken: async (value: string) => grants[value] ?? null,
          };
        }
        if (token === ApiKeysService) {
          return { findActiveByHash: async () => null };
        }
        if (token === SubscriptionService) {
          return { getSubscriptionByOrganizationId: async () => null };
        }
        return {};
      },
      use: (path: string, handler: any) => {
        if (typeof path === 'string') handlers.set(path, handler);
      },
    } as any;

    await startMcp(app);
    return handlers.get('/mcp')!;
  };

  const invoke = async (handler: any, token: string) => {
    const res: any = {
      statusCode: 200,
      headers: {},
      setHeader() {},
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json() {
        return this;
      },
      send() {
        return this;
      },
      sendStatus(code: number) {
        this.statusCode = code;
        return this;
      },
      writeHead() {
        return this;
      },
      end() {},
    };
    await handler(
      {
        method: 'POST',
        path: '/',
        originalUrl: '/mcp',
        headers: { authorization: `Bearer ${token}` },
        rawHeaders: [],
        ip: '203.0.113.9',
      },
      res,
      () => {},
    );
    return res;
  };

  const toolContext = (scopes: string[]) => ({
    requestContext: new Map([
      ['access', JSON.stringify({ mode: 'mcp', scopes })],
    ]),
  });

  it('denies a viewer OAuth token every write tool while allowing an owner', async () => {
    for (const key of [
      'STRIPE_PUBLISHABLE_KEY',
      'PAYPAL_CLIENT_ID',
      'APPLE_IAP_BUNDLE_ID',
      'GOOGLE_PLAY_PACKAGE_NAME',
    ]) {
      vi.stubEnv(key, '');
    }
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    const handler = await mount();

    await invoke(handler, 'pos_viewer');
    await invoke(handler, 'pos_owner');

    expect(contextCapture.contexts).toHaveLength(2);
    const viewerScopes = contextCapture.contexts[0].access.scopes as string[];
    const ownerScopes = contextCapture.contexts[1].access.scopes as string[];
    expect(viewerScopes).toEqual(['mcp:read']);
    expect(ownerScopes).toEqual(
      expect.arrayContaining(['mcp:read', 'mcp:posts:write']),
    );

    const writeCases: Array<{ tool: string; input: unknown }> = [];
    for (const tool of Object.keys(TOOL_PERMISSIONS)) {
      for (const input of [{}, { isPicture: true }, { designId: 'design-1' }]) {
        if (resolveToolPolicy(tool, input)?.access === 'write') {
          writeCases.push({ tool, input });
          break;
        }
      }
    }
    expect(writeCases.length).toBeGreaterThan(5);

    const viewerContext = toolContext(viewerScopes);
    const ownerContext = toolContext(ownerScopes);
    for (const { tool, input } of writeCases) {
      expect(
        () => requireToolPermission(viewerContext, tool, input),
        `${tool} must deny a viewer's OAuth token`,
      ).toThrow(/mcp:posts:write/);
      expect(
        () => requireToolPermission(ownerContext, tool, input),
        `${tool} must allow an owner's OAuth token`,
      ).not.toThrow();
    }
  });
});

describe('checkMcpAccess (subscription liveness)', () => {
  const HOUR = 60 * 60 * 1000;
  const at = (ms: number) => new Date(Date.now() + ms);
  const serviceWith = (subscription: unknown) =>
    ({
      getSubscriptionByOrganizationId: vi.fn().mockResolvedValue(subscription),
    }) as any;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows MCP on a live paid subscription', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_123');

    await expect(
      checkMcpAccess(serviceWith({ subscriptionTier: 'PRO' }), 'org-1')
    ).resolves.toEqual({ allowed: true });
  });

  it('still allows MCP inside the cancelAt slack window', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_123');

    await expect(
      checkMcpAccess(serviceWith({ subscriptionTier: 'PRO', cancelAt: at(-HOUR) }), 'org-1')
    ).resolves.toEqual({ allowed: true });
  });

  const lapsedSubscriptions: Array<[string, Record<string, unknown>]> = [
    ['soft-deleted', { subscriptionTier: 'PRO', deletedAt: at(-HOUR) }],
    ['grace-lapsed', { subscriptionTier: 'PRO', gracePeriodEnd: at(-1) }],
    ['more than 24h past cancelAt', { subscriptionTier: 'PRO', cancelAt: at(-25 * HOUR) }],
  ];

  it.each(lapsedSubscriptions)(
    'refuses MCP when the subscription is %s',
    async (_label, subscription) => {
      vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_123');

      const result = await checkMcpAccess(serviceWith(subscription), 'org-1');

      expect(result.allowed).toBe(false);
      expect(result.reason).toBe(
        'AI-assistant access is not included in this plan. Please upgrade.'
      );
    }
  );

  it('self-host (billing disabled) stays allowed without a subscription row', async () => {
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', '');

    await expect(checkMcpAccess(serviceWith(null), 'org-1')).resolves.toEqual({
      allowed: true,
    });
  });
});

describe('mapPersistedScopes (OAuth granted-scope mapping)', () => {
  it('floors an empty/absent scope to mcp:read (legacy rows)', () => {
    expect(mapPersistedScopes(null)).toEqual(['mcp:read']);
    expect(mapPersistedScopes('')).toEqual(['mcp:read']);
    expect(mapPersistedScopes(undefined)).toEqual(['mcp:read']);
  });

  it('maps a granted write scope through (space or comma separated)', () => {
    expect(mapPersistedScopes('mcp:read mcp:posts:write')).toContain('mcp:posts:write');
    expect(mapPersistedScopes('mcp:posts:write,mcp:admin')).toEqual(
      expect.arrayContaining(['mcp:read', 'mcp:posts:write', 'mcp:admin'])
    );
  });

  it('drops unknown scopes and always keeps the mcp:read floor', () => {
    const result = mapPersistedScopes('bogus:scope mcp:posts:write');
    expect(result).toContain('mcp:read');
    expect(result).toContain('mcp:posts:write');
    expect(result).not.toContain('bogus:scope');
  });
});

describe('startMcp idempotency', () => {
  const servers: Server[] = [];
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const waitFor = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (predicate()) return;
      await flush();
    }
    throw new Error('MCP idempotency condition was not met');
  };

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          })
      )
    );
    mcpServerConfigs.executions = 0;
    mcpServerConfigs.statuses.length = 0;
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  async function mountMcp(options: { redisDown?: boolean } = {}) {
    vi.stubEnv('BACKEND_URL', 'http://localhost:3000');
    vi.mocked(ioRedis.incr).mockResolvedValue(1);
    vi.mocked(ioRedis.pexpire).mockResolvedValue(1);

    // The MCP idempotency claim is a single SET NX. Emulate Redis with a Map so
    // an existing key returns null (not claimed) and a released key can be retaken.
    const redisStore = new Map<string, string>();
    if (options.redisDown) {
      vi.mocked(ioRedis.set).mockRejectedValue(new Error('redis down'));
      vi.mocked(ioRedis.del).mockRejectedValue(new Error('redis down'));
    } else {
      vi.mocked(ioRedis.set).mockImplementation(
        async (key: string, value: string, ...args: any[]) => {
          if (args.includes('NX') && redisStore.has(key)) return null;
          redisStore.set(key, value);
          return 'OK';
        }
      );
      vi.mocked(ioRedis.del).mockImplementation(
        async (key: string) => (redisStore.delete(key) ? 1 : 0)
      );
    }

    const idempotencyKey = randomUUID();
    const apiKeys = new Map([
      ...['token-1', 'token-2'].map((token, index) => {
        const organizationId = 'org-1';
        const userId = `user-${index + 1}`;
        return [
          createHash('sha256').update(token).digest('hex'),
          {
            id: `api-key-${index + 1}`,
            organizationId,
            organization: { id: organizationId },
            user: {
              id: userId,
              isSuperAdmin: false,
              organizations: [
                { organizationId, roleRef: { key: 'owner' } },
              ],
            },
          },
        ] as const;
      }),
      // A credential row without a user id: the idempotency key must fall back
      // to the non-secret API-key record id, never the raw credential.
      [
        createHash('sha256').update('token-3').digest('hex'),
        {
          id: 'api-key-3',
          organizationId: 'org-1',
          organization: { id: 'org-1' },
          user: {
            id: undefined,
            isSuperAdmin: false,
            organizations: [
              { organizationId: 'org-1', roleRef: { key: 'owner' } },
            ],
          },
        },
      ] as const,
    ]);

    const expressApp = express();
    expressApp.use(express.json());
    const app = {
      get: (token: any) => {
        if (token === FeatureFlagsService) return { isDisabled: () => false };
        if (token === MastraService) {
          return {
            mastra: async () => ({
              getAgent: () => ({ __getStaticAgents: () => ({}) }),
            }),
          };
        }
        if (token === AiSettingsManager) return { getSettings: async () => ({}) };
        if (token === LoadToolsService) return { loadTools: async () => ({}) };
        if (token === ApiKeysService) {
          return { findActiveByHash: async (hash: string) => apiKeys.get(hash) ?? null };
        }
        if (token === SubscriptionService) {
          return {
            getSubscriptionByOrganizationId: async () => ({
              subscriptionTier: 'AGENCY',
            }),
          };
        }
        return {};
      },
      use: expressApp.use.bind(expressApp),
    } as any;

    await startMcp(app);
    const server = await new Promise<Server>((resolve) => {
      const listening = expressApp.listen(0, '127.0.0.1', () => resolve(listening));
    });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('MCP test server did not bind a TCP port');
    }

    const call = async (token: string) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-idempotency-key': idempotencyKey,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      const text = await response.text();
      let body: any = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Plain-text auth failures are asserted by status.
      }
      return { status: response.status, body };
    };

    const scopedKey = `mcp:idempotency:${JSON.stringify([
      'mcp',
      'org-1',
      'api-key-1',
      idempotencyKey,
    ])}`;

    return { call, redisStore, scopedKey, idempotencyKey };
  }

  it('answers a repeated key from the same caller with 409 and runs once', async () => {
    const { call } = await mountMcp();

    const first = await call('token-1');
    await flush();
    const repeated = await call('token-1');

    expect(first).toEqual({ status: 200, body: { execution: 1 } });
    expect(repeated).toEqual({
      status: 409,
      body: { error: 'idempotency_conflict', error_description: 'Duplicate request' },
    });
    expect(mcpServerConfigs.executions).toBe(1);
  });

  it('holds the claim with SET NX and marks it done after success', async () => {
    const { call, scopedKey } = await mountMcp();

    await call('token-1');
    await waitFor(() => vi.mocked(ioRedis.set).mock.calls.length === 2);

    expect(vi.mocked(ioRedis.set).mock.calls).toEqual([
      [scopedKey, 'pending', 'EX', 900, 'NX'],
      [scopedKey, 'done', 'EX', 86_400],
    ]);
    expect(scopedKey).toContain('"api-key-1"');
  });

  it('derives the key from non-secret identity, never the presented credential', async () => {
    const { call, scopedKey, idempotencyKey } = await mountMcp();

    const first = await call('token-1');
    await waitFor(() => vi.mocked(ioRedis.set).mock.calls.length === 2);

    // The same credential deterministically maps to the same key.
    const expected = `mcp:idempotency:${JSON.stringify([
      'mcp',
      'org-1',
      'api-key-1',
      idempotencyKey,
    ])}`;
    expect(scopedKey).toBe(expected);
    expect(vi.mocked(ioRedis.set).mock.calls[0][0]).toBe(expected);

    // Neither the bearer token nor its digest is embedded in the Redis key.
    expect(scopedKey).not.toContain('token-1');
    expect(scopedKey).not.toContain(createHash('sha256').update('token-1').digest('hex'));

    // A repeat with the same credential reuses that key and is rejected.
    const repeated = await call('token-1');
    expect(first.status).toBe(200);
    expect(repeated.status).toBe(409);
    expect(mcpServerConfigs.executions).toBe(1);
  });

  it('does not deduplicate the same key across callers', async () => {
    const { call } = await mountMcp();

    const first = await call('token-1');
    await flush();
    const otherCaller = await call('token-2');

    expect(first.status).toBe(200);
    expect(otherCaller).toEqual({ status: 200, body: { execution: 2 } });
    expect(mcpServerConfigs.executions).toBe(2);
  });

  it('keys on the non-secret credential id when the caller has no user id', async () => {
    const { call, idempotencyKey } = await mountMcp();

    const first = await call('token-3');
    await waitFor(() => vi.mocked(ioRedis.set).mock.calls.length === 2);
    await flush();
    const repeated = await call('token-3');

    const scopedKey = `mcp:idempotency:${JSON.stringify([
      'mcp',
      'org-1',
      'api-key-3',
      idempotencyKey,
    ])}`;
    expect(vi.mocked(ioRedis.set).mock.calls[0]).toEqual([
      scopedKey,
      'pending',
      'EX',
      900,
      'NX',
    ]);
    expect(scopedKey).not.toContain('token-3');
    expect(first.status).toBe(200);
    expect(repeated.status).toBe(409);
    expect(mcpServerConfigs.executions).toBe(1);
  });

  it('authenticates before claiming a key', async () => {
    const { call } = await mountMcp();

    const before = await call('invalid-token');
    const first = await call('token-1');
    await flush();
    const after = await call('invalid-token');

    expect(before.status).toBe(403);
    expect(first.status).toBe(200);
    expect(after.status).toBe(403);
    expect(mcpServerConfigs.executions).toBe(1);
    expect(vi.mocked(ioRedis.set)).toHaveBeenCalledTimes(2);
  });

  it('releases the claim when the request fails so a retry runs again', async () => {
    const { call, redisStore } = await mountMcp();

    mcpServerConfigs.statuses.push(500);
    const failed = await call('token-1');
    await waitFor(() => redisStore.size === 0);
    const retried = await call('token-1');

    expect(failed.status).toBe(500);
    expect(retried).toEqual({ status: 200, body: { execution: 2 } });
    expect(mcpServerConfigs.executions).toBe(2);
  });

  it('deduplicates with the in-memory fallback when Redis is unavailable', async () => {
    const { call } = await mountMcp({ redisDown: true });

    const first = await call('token-1');
    await flush();
    const repeated = await call('token-1');

    expect(first.status).toBe(200);
    expect(repeated.status).toBe(409);
    expect(repeated.body).toEqual({
      error: 'idempotency_conflict',
      error_description: 'Duplicate request',
    });
    expect(mcpServerConfigs.executions).toBe(1);
  });
});
