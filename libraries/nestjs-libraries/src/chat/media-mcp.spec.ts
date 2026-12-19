import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import express, { type Request, type Response } from 'express';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { KeyVault } from '@reaatech/media-pipeline-mcp-keyvault';
import {
  MEDIA_MCP_TENANT_HEADER,
  buildMediaMcpServerConfig,
  createMediaMcpKeyVault,
  findFreeMediaMcpPort,
  mediaMcpMaxBodyBytes,
  proxyMediaMcpRequest,
} from './media-mcp';

// KAN-1428 / #1645 installs the keyvault package's optional AWS/GCP peers. When
// they are absent the pinned server cannot be imported, so the real-server spec
// below is skipped rather than failing on a missing optional dependency.
const pinnedServer = await import('@reaatech/media-pipeline-mcp-server')
  .then((mod) => mod)
  .catch(() => null);

describe('buildMediaMcpServerConfig (KAN-1437)', () => {
  it('builds a validated loopback ServerConfig with Postmill as the only gate', () => {
    let received: any;
    const config = buildMediaMcpServerConfig({
      port: 41234,
      artifactsPath: 'tmp/media-mcp-test-artifacts',
      validateConfig: (value) => {
        received = value;
        return value as any;
      },
    });

    expect(received).toMatchObject({
      port: 41234,
      host: '127.0.0.1',
      auth: { enabled: false },
      rateLimit: { enabled: false },
      storage: {
        type: 'local',
        config: { basePath: 'tmp/media-mcp-test-artifacts', serveHttp: false },
      },
      features: { multiTenant: true },
    });
    expect(config.multiTenant).toMatchObject({
      enabled: true,
      resolver: { kind: 'header', headerName: MEDIA_MCP_TENANT_HEADER },
      allowAdminOverride: false,
    });
  });

  it('resolves the tenant identity without inventing provider keys', async () => {
    const vault = createMediaMcpKeyVault();
    await expect(vault.resolve('org-1')).resolves.toEqual({
      tenantId: 'org-1',
      providerKeys: new Map(),
    });
    await expect(vault.get('org-1', 'openai')).resolves.toBeNull();
    await expect(vault.health()).resolves.toEqual({ healthy: true, latencyMs: 0 });
  });

  it('reserves a usable loopback port', async () => {
    const port = await findFreeMediaMcpPort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);
  });
});

describe('proxyMediaMcpRequest (KAN-1437)', () => {
  const listen = (server: http.Server): Promise<number> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });

  const close = (server: http.Server) =>
    new Promise<void>((resolve) => server.close(() => resolve()));

  it('forwards the body and response, overrides a spoofed tenant, and drops credentials', async () => {
    let upstream: {
      method?: string;
      headers?: http.IncomingHttpHeaders;
      body?: string;
    } = {};

    const upstreamServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        upstream = {
          method: req.method,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        res.writeHead(201, { 'content-type': 'application/json', 'x-upstream': 'yes' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const upstreamPort = await listen(upstreamServer);

    const app = express();
    app.all('/media-mcp', (req, res) => {
      void proxyMediaMcpRequest({
        port: upstreamPort,
        req,
        res,
        tenantId: 'org-authenticated',
        clientIp: '203.0.113.9',
      });
    });
    const proxyServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => proxyServer.once('listening', () => resolve()));
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    try {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const response = await fetch(`http://127.0.0.1:${proxyPort}/media-mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer postmill-secret',
          Origin: 'http://localhost:4200',
          [MEDIA_MCP_TENANT_HEADER]: 'org-spoofed',
        },
        body,
      });

      expect(response.status).toBe(201);
      expect(response.headers.get('x-upstream')).toBe('yes');
      await expect(response.json()).resolves.toEqual({ ok: true });

      expect(upstream.method).toBe('POST');
      expect(upstream.body).toBe(body);
      expect(upstream.headers?.[MEDIA_MCP_TENANT_HEADER]).toBe('org-authenticated');
      expect(upstream.headers?.authorization).toBeUndefined();
      // KAN-2484: 0.4 rejects unknown browser Origins; Postmill already did CORS.
      expect(upstream.headers?.origin).toBeUndefined();
      expect(upstream.headers?.['x-forwarded-for']).toBe('203.0.113.9');
      expect(upstream.headers?.host).toBe(`127.0.0.1:${upstreamPort}`);
    } finally {
      await close(proxyServer);
      await close(upstreamServer);
    }
  });

  it('keeps the authenticated tenant when the body carries _meta.tenantId', async () => {
    let upstream: {
      body?: string;
      pinnedTenant?: string;
      pinnedHeader?: string;
      resolvedTenant?: string;
    } = {};

    // Mimic the pinned server (0.4.x): it copies `_meta.tenantId` into the
    // `x-tenant-id` header before resolving the tenant. The proxy's resolver
    // must read a different, client-unwritable header so the body cannot win.
    const upstreamServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(body);
        const pinnedTenant = parsed?.params?.arguments?._meta?.tenantId;
        const headers: Record<string, any> = { ...req.headers };
        if (typeof pinnedTenant === 'string') headers['x-tenant-id'] = pinnedTenant;
        upstream = {
          body,
          pinnedTenant,
          pinnedHeader: headers['x-tenant-id'],
          resolvedTenant: headers[MEDIA_MCP_TENANT_HEADER],
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    const upstreamPort = await listen(upstreamServer);

    const app = express();
    app.all('/media-mcp', (req, res) => {
      void proxyMediaMcpRequest({
        port: upstreamPort,
        req,
        res,
        tenantId: 'org-authenticated',
      });
    });
    const proxyServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => proxyServer.once('listening', () => resolve()));
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    try {
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'media.providers.list',
          arguments: { _meta: { tenantId: 'org-spoofed' } },
        },
      });
      const response = await fetch(`http://127.0.0.1:${proxyPort}/media-mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MEDIA_MCP_TENANT_HEADER]: 'org-spoofed-header',
          'x-tenant-id': 'org-spoofed-header',
        },
        body,
      });

      expect(response.status).toBe(200);
      // The body reaches the pinned server unchanged; its `_meta` override only
      // touches `x-tenant-id`, which is not the resolver header.
      expect(upstream.body).toBe(body);
      expect(upstream.pinnedTenant).toBe('org-spoofed');
      expect(upstream.pinnedHeader).toBe('org-spoofed');
      expect(upstream.resolvedTenant).toBe('org-authenticated');
    } finally {
      await close(proxyServer);
      await close(upstreamServer);
    }
  });

  it('rejects a declared body over the cap before contacting the upstream', async () => {
    let upstreamCalls = 0;
    const upstreamServer = http.createServer((_req, res) => {
      upstreamCalls += 1;
      res.writeHead(200);
      res.end();
    });
    const upstreamPort = await listen(upstreamServer);

    const app = express();
    app.all('/media-mcp', (req, res) => {
      void proxyMediaMcpRequest({
        port: upstreamPort,
        req,
        res,
        tenantId: 'org-authenticated',
        maxBodyBytes: 64,
      });
    });
    const proxyServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => proxyServer.once('listening', () => resolve()));
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    try {
      const response = await fetch(`http://127.0.0.1:${proxyPort}/media-mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'x'.repeat(65),
      });

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toMatchObject({ error: 'payload_too_large' });
      expect(upstreamCalls).toBe(0);
    } finally {
      await close(proxyServer);
      await close(upstreamServer);
    }
  });

  it('stops forwarding a chunked body that crosses the cap', async () => {
    let received = 0;
    const upstreamServer = http.createServer((req, res) => {
      req.on('data', (chunk) => {
        received += chunk.length;
      });
      req.on('end', () => {
        res.writeHead(200);
        res.end();
      });
    });
    const upstreamPort = await listen(upstreamServer);

    const app = express();
    app.all('/media-mcp', (req, res) => {
      void proxyMediaMcpRequest({
        port: upstreamPort,
        req,
        res,
        tenantId: 'org-authenticated',
        maxBodyBytes: 64,
      });
    });
    const proxyServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => proxyServer.once('listening', () => resolve()));
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    try {
      const status = await new Promise<number>((resolve, reject) => {
        const request = http.request(
          {
            host: '127.0.0.1',
            port: proxyPort,
            path: '/media-mcp',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        request.once('error', reject);
        // No content-length: Node uses chunked encoding, so only the counting
        // limiter can catch this body.
        request.write(Buffer.alloc(40, 'a'));
        request.write(Buffer.alloc(80, 'b'));
        request.end();
      });

      expect(status).toBe(413);
      expect(received).toBeLessThanOrEqual(64);
    } finally {
      await close(proxyServer);
      await close(upstreamServer);
    }
  });

  it('cancels the upstream request and settles after the client disconnects post-body', async () => {
    let markBodyReceived!: () => void;
    const bodyReceived = new Promise<void>((resolve) => {
      markBodyReceived = resolve;
    });
    let markUpstreamClosed!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      markUpstreamClosed = resolve;
    });

    const upstreamServer = http.createServer((req, res) => {
      req.on('data', () => undefined);
      req.on('end', () => {
        markBodyReceived();
        res.once('close', () => {
          markUpstreamClosed();
        });
        // Keep the response open until the proxy cancels the upstream request.
      });
    });
    const upstreamPort = await listen(upstreamServer);

    let proxyPromise: Promise<void> | undefined;
    let proxyReq: Request | undefined;
    let proxyRes: Response | undefined;
    const app = express();
    app.all('/media-mcp', (req, res) => {
      proxyReq = req;
      proxyRes = res;
      proxyPromise = proxyMediaMcpRequest({
        port: upstreamPort,
        req,
        res,
        tenantId: 'org-authenticated',
      });
    });
    const proxyServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => proxyServer.once('listening', () => resolve()));
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    const shutdown = (server: http.Server) =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });

    try {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const clientRequest = http.request({
        host: '127.0.0.1',
        port: proxyPort,
        path: '/media-mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      });
      clientRequest.on('error', () => undefined);
      clientRequest.end(body);

      await bodyReceived;
      clientRequest.destroy();

      const timeout = (message: string) =>
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error(message)), 1000).unref();
        });
      await Promise.race([proxyPromise!, timeout('proxy promise did not settle')]);
      await Promise.race([upstreamClosed, timeout('upstream request was not cancelled')]);
      expect(proxyReq!.listenerCount('aborted')).toBe(0);
      expect(proxyRes!.listenerCount('close')).toBe(0);
    } finally {
      await shutdown(proxyServer);
      await shutdown(upstreamServer);
    }
  });
});

describe('media MCP body cap (KAN-1437)', () => {
  it('defaults to 50 MB and accepts a positive byte override', () => {
    expect(mediaMcpMaxBodyBytes()).toBe(50 * 1024 * 1024);
    const previous = process.env.MEDIA_MCP_MAX_BODY_BYTES;
    try {
      process.env.MEDIA_MCP_MAX_BODY_BYTES = '1024';
      expect(mediaMcpMaxBodyBytes()).toBe(1024);
      process.env.MEDIA_MCP_MAX_BODY_BYTES = 'nope';
      expect(mediaMcpMaxBodyBytes()).toBe(50 * 1024 * 1024);
    } finally {
      if (previous === undefined) delete process.env.MEDIA_MCP_MAX_BODY_BYTES;
      else process.env.MEDIA_MCP_MAX_BODY_BYTES = previous;
    }
  });
});

describe.runIf(pinnedServer)('pinned media server tenant isolation (KAN-1437)', () => {
  it('resolves the keyvault tenant from the proxy header, not _meta.tenantId', async () => {
    const resolved: string[] = [];
    const vault: KeyVault = {
      async resolve(tenantId) {
        resolved.push(tenantId);
        return { tenantId, providerKeys: new Map() };
      },
      async get() {
        return null;
      },
      async health() {
        return { healthy: true, latencyMs: 0 };
      },
    };
    const port = await findFreeMediaMcpPort();
    const artifactsPath = `tmp/media-mcp-tenant-${process.pid}-${Date.now()}`;
    const { MCPServer, validateConfig } = pinnedServer as any;
    const config = buildMediaMcpServerConfig({
      port,
      validateConfig,
      keyVault: vault,
      artifactsPath,
    });
    const server = new MCPServer(config);

    await server.start();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`), {
      requestInit: { headers: { [MEDIA_MCP_TENANT_HEADER]: 'org-a' } },
    });
    const client = new Client({ name: 'media-mcp-tenant-test', version: '1.0.0' });

    try {
      await client.connect(transport);
      await client.callTool({
        name: 'media.providers.list',
        arguments: { _meta: { tenantId: 'org-b' } },
      } as any);

      expect(resolved).toContain('org-a');
      expect(resolved).not.toContain('org-b');
    } finally {
      await client.close().catch(() => undefined);
      await server.stop().catch(() => undefined);
      await fs.rm(artifactsPath, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    ['without an Origin header', undefined],
    ['with a browser Origin header', 'http://localhost:4200'],
  ])(
    'serves authenticated initialize and tools/list through the proxy %s (KAN-2484)',
    async (_label, origin) => {
      const port = await findFreeMediaMcpPort();
      const artifactsPath = `tmp/media-mcp-proxy-${process.pid}-${Date.now()}-${origin ? 'origin' : 'plain'}`;
      const { MCPServer, validateConfig } = pinnedServer as any;
      const server = new MCPServer(
        buildMediaMcpServerConfig({ port, validateConfig, artifactsPath }),
      );
      await server.start();

      const app = express();
      app.all('/media-mcp', (req, res) => {
        void proxyMediaMcpRequest({ port, req, res, tenantId: 'org-a' });
      });
      const proxyServer = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => proxyServer.once('listening', () => resolve()));
      const proxyPort = (proxyServer.address() as AddressInfo).port;

      const transport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${proxyPort}/media-mcp`),
        {
          requestInit: { headers: origin ? { Origin: origin } : {} },
        },
      );
      const client = new Client({ name: 'media-mcp-proxy-test', version: '1.0.0' });

      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toContain('media.pipeline.define');
      } finally {
        await client.close().catch(() => undefined);
        await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
        await server.stop().catch(() => undefined);
        await fs.rm(artifactsPath, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
