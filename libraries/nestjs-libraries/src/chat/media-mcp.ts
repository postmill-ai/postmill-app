import http from 'node:http';
import net from 'node:net';
import type { Request, Response } from 'express';
import type { ServerConfig } from '@reaatech/media-pipeline-mcp-server';
import type { KeyVault } from '@reaatech/media-pipeline-mcp-keyvault';

/**
 * Helpers for mounting the pinned `@reaatech/media-pipeline-mcp-server` on
 * Postmill's `/media-mcp` route (KAN-1437).
 *
 * The pinned server (0.3.x) has no `startHTTP(req, res)` entrypoint — it owns
 * an HTTP listener. `MCPServer#start()` is the supported API: it binds
 * `config.host:config.port` and serves the Streamable HTTP transport. Postmill
 * therefore starts it on a loopback-only, ephemeral port and reverse-proxies
 * `/media-mcp` to it after Postmill's own auth, RBAC, rate-limit, audit and
 * entitlement gates have run.
 */

/** Header the pinned multi-tenant resolver reads to pick the tenant context. */
export const MEDIA_MCP_TENANT_HEADER = 'x-tenant-id';

/** Relative path the pinned local artifact store writes to (it rejects absolute paths). */
const DEFAULT_ARTIFACTS_PATH = './artifacts';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Reserve an ephemeral loopback port for the pinned server. `MCPServer#start()`
 * returns no handle, so the port has to be chosen before the config is built.
 * The tiny close/listen gap is acceptable at boot; if another process wins the
 * race the media server fails to start and `/media-mcp` stays unmounted.
 */
export async function findFreeMediaMcpPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/**
 * The pinned server resolves provider keys and budget caps per tenant. Postmill
 * stores credentials in its own per-org configuration, so this vault supplies
 * the tenant identity (used for artifact isolation) without inventing keys.
 */
export function createMediaMcpKeyVault(): KeyVault {
  return {
    async resolve(tenantId) {
      return { tenantId, providerKeys: new Map() };
    },
    async get() {
      return null;
    },
    async health() {
      return { healthy: true, latencyMs: 0 };
    },
  };
}

export interface MediaMcpConfigOptions {
  port: number;
  /** The pinned package's `validateConfig`, injected so this module stays import-free. */
  validateConfig: (config: unknown) => ServerConfig;
  /** Relative path for the pinned local artifact store. */
  artifactsPath?: string;
}

/**
 * Build a valid `ServerConfig` for the pinned server. The previous code passed a
 * camelCase object to `loadConfig`, which treats its argument as `process.env`
 * and silently ignored every option (including the multi-tenant/keyvault shape).
 * `validateConfig` parses the real `ServerConfig` schema instead.
 *
 * Auth and rate limiting stay disabled inside the pinned server: Postmill is
 * the authenticator and applies its own RBAC/scope/rate-limit/audit gates before
 * proxying, so a second, differently-keyed gate would only reject valid traffic.
 */
export function buildMediaMcpServerConfig({
  port,
  validateConfig,
  artifactsPath = process.env.MEDIA_MCP_ARTIFACTS_PATH || DEFAULT_ARTIFACTS_PATH,
}: MediaMcpConfigOptions): ServerConfig {
  const config = validateConfig({
    port,
    host: '127.0.0.1',
    logLevel: 'warn',
    storage: {
      type: 'local',
      config: { basePath: artifactsPath, serveHttp: false },
    },
    providers: [],
    auth: { enabled: false },
    rateLimit: { enabled: false },
    budget: { dailyLimit: 10, monthlyLimit: 100, alertThreshold: 0.9 },
    features: {
      idempotency: true,
      budgetCaps: true,
      multiTenant: true,
      provenance: false,
      streaming: true,
      safetyGate: true,
      routing: false,
      variants: false,
      batch: false,
      subtitles: false,
      contentCache: false,
      resumablePipelines: false,
      dryRun: false,
      webhooks: false,
      runContext: false,
      mcpResources: false,
      sttStream: false,
    },
  });

  // `validateConfig` strips unknown keys, and `multiTenant` is not part of the
  // zod schema (it is an extended ServerConfig field), so attach it afterwards.
  return {
    ...config,
    multiTenant: {
      enabled: true,
      keyVault: createMediaMcpKeyVault(),
      resolver: { kind: 'header', headerName: MEDIA_MCP_TENANT_HEADER },
      defaultBudgetCaps: { dailyUsd: 10, monthlyUsd: 100 },
      // Cross-tenant artifact access would need an admin token + audit reason
      // that this route does not implement — keep it off.
      allowAdminOverride: false,
    },
  };
}

export interface MediaMcpProxyOptions {
  port: number;
  req: Request;
  res: Response;
  /** Authenticated organization id; overrides any client-supplied tenant header. */
  tenantId: string;
  /** Resolved client IP, forwarded for the pinned server's logs. */
  clientIp?: string;
}

/**
 * Reverse-proxy a request to the loopback-only pinned media server. The request
 * body is still an unread stream here (startMcp runs before Nest's body
 * parsers), so it can be piped unchanged. Response headers are copied minus
 * hop-by-hop headers; the body is piped so Streamable HTTP/SSE stays streaming.
 */
export function proxyMediaMcpRequest({
  port,
  req,
  res,
  tenantId,
  clientIp,
}: MediaMcpProxyOptions): Promise<void> {
  return new Promise<void>((resolve) => {
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = name.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'host') continue;
      headers[lower] = value;
    }
    headers.host = `127.0.0.1:${port}`;
    headers[MEDIA_MCP_TENANT_HEADER] = tenantId;
    if (clientIp) headers['x-forwarded-for'] = clientIp;
    // The pinned server has auth disabled and does not need Postmill's opaque
    // credential; do not forward it beyond the process boundary.
    delete headers.authorization;

    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const upstream = http.request(
      {
        host: '127.0.0.1',
        port,
        method: req.method,
        path: req.originalUrl || '/media-mcp',
        headers,
      },
      (upstreamRes) => {
        res.statusCode = upstreamRes.statusCode ?? 502;
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined) continue;
          if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
          res.setHeader(name, value);
        }
        upstreamRes.once('end', settle);
        upstreamRes.once('error', () => {
          res.end();
          settle();
        });
        upstreamRes.pipe(res);
      },
    );

    upstream.once('error', (err) => {
      if (!res.headersSent) {
        res.status(502).json({
          error: 'bad_gateway',
          error_description: `Media MCP upstream unavailable: ${(err as Error).message}`,
        });
      } else {
        res.end();
      }
      settle();
    });

    // A client disconnect should not leave the upstream request running.
    req.once('aborted', () => upstream.destroy());
    req.pipe(upstream);
  });
}
