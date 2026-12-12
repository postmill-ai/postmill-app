import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it } from 'vitest';
import {
  MEDIA_MCP_TENANT_HEADER,
  buildMediaMcpServerConfig,
  createMediaMcpKeyVault,
  findFreeMediaMcpPort,
  proxyMediaMcpRequest,
} from './media-mcp';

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
      expect(upstream.headers?.['x-forwarded-for']).toBe('203.0.113.9');
      expect(upstream.headers?.host).toBe(`127.0.0.1:${upstreamPort}`);
    } finally {
      await close(proxyServer);
      await close(upstreamServer);
    }
  });
});
