import http from 'node:http';
import net from 'node:net';
import { Transform, pipeline } from 'node:stream';
import type { Request, Response } from 'express';
import type { ServerConfig } from '@reaatech/media-pipeline-mcp-server';
import type { KeyVault } from '@reaatech/media-pipeline-mcp-keyvault';

/**
 * Helpers for mounting the pinned `@reaatech/media-pipeline-mcp-server` on
 * Postmill's `/media-mcp` route (KAN-1437).
 *
 * The pinned server (0.4.x) has no `startHTTP(req, res)` entrypoint — it owns
 * an HTTP listener. `MCPServer#start()` is the supported API: it binds
 * `config.host:config.port` and serves the Streamable HTTP transport. Postmill
 * therefore starts it on a loopback-only, ephemeral port and reverse-proxies
 * `/media-mcp` to it after Postmill's own auth, RBAC, rate-limit, audit and
 * entitlement gates have run.
 *
 * The 0.4 security release validates the `Host` header (loopback:port passes
 * by default) and any browser `Origin` header against `allowedOrigins`. The
 * proxy strips `Origin` before forwarding: Postmill's CORS and auth already
 * ran in front of the mount, and the upstream only ever sees loopback traffic.
 */

/**
 * Proxy-only header the pinned multi-tenant resolver reads to pick the tenant
 * context. It deliberately is NOT `x-tenant-id`: the pinned server copies a
 * client-supplied `params.arguments._meta.tenantId` into `x-tenant-id` before
 * resolution (0.4.x, `CallToolRequestSchema` handler), so using that header
 * would let an authenticated org-A principal run a tool as org B. The proxy
 * always overwrites this header with the authenticated organization id and
 * drops any client value.
 */
export const MEDIA_MCP_TENANT_HEADER = 'x-postmill-media-tenant';

/** Header the pinned server rewrites from `_meta.tenantId`; never trusted here. */
const PINNED_TENANT_HEADER = 'x-tenant-id';

/** Relative path the pinned local artifact store writes to (it rejects absolute paths). */
const DEFAULT_ARTIFACTS_PATH = './artifacts';

/**
 * Cap request bodies before they cross the loopback boundary. The pinned server
 * buffers whole POST bodies in memory, and `/media-mcp` is mounted before Nest's
 * JSON body parser, so without a cap an authenticated admin could exhaust the
 * backend. 50 MB matches the largest media route limit; override with
 * `MEDIA_MCP_MAX_BODY_BYTES` when needed.
 */
const DEFAULT_MAX_BODY_BYTES = 50 * 1024 * 1024;

export function mediaMcpMaxBodyBytes(): number {
  const configured = Number(process.env.MEDIA_MCP_MAX_BODY_BYTES);
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : DEFAULT_MAX_BODY_BYTES;
}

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
  /** Override the key vault (tests capture the resolved tenant). */
  keyVault?: KeyVault;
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
  keyVault = createMediaMcpKeyVault(),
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

  // `validateConfig` strips unknown top-level keys, and `multiTenant` is an
  // extended ServerConfig field outside the zod schema, so attach it afterwards.
  return {
    ...config,
    multiTenant: {
      enabled: true,
      keyVault,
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
  /** Request-body cap in bytes; defaults to `MEDIA_MCP_MAX_BODY_BYTES` or 50 MB. */
  maxBodyBytes?: number;
}

/**
 * Reverse-proxy a request to the loopback-only pinned media server. The request
 * body is still an unread stream here (startMcp runs before Nest's body
 * parsers), so it is checked against the body cap and piped through a counting
 * limiter unchanged. Response headers are copied minus hop-by-hop headers; the
 * body is piped so Streamable HTTP/SSE stays streaming.
 */
export function proxyMediaMcpRequest({
  port,
  req,
  res,
  tenantId,
  clientIp,
  maxBodyBytes = mediaMcpMaxBodyBytes(),
}: MediaMcpProxyOptions): Promise<void> {
  return new Promise<void>((resolve) => {
    const tooLargeResponse = () =>
      res.status(413).json({
        error: 'payload_too_large',
        error_description: `Media MCP request body exceeds ${maxBodyBytes} bytes`,
      });

    // Reject a declared oversized body immediately, before reading or creating
    // the upstream request. Drain the client stream so it can finish cleanly.
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      req.resume();
      tooLargeResponse();
      resolve();
      return;
    }

    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = name.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'host') continue;
      // Never trust a client-supplied tenant identity, including the internal
      // header name. The proxy sets the resolver header itself below.
      if (lower === MEDIA_MCP_TENANT_HEADER || lower === PINNED_TENANT_HEADER) continue;
      // 0.4 validates Origin against its allowedOrigins list, which defaults to
      // the loopback host only. Postmill already applied CORS/auth in front of
      // the proxy, so drop the browser Origin instead of widening the allowlist.
      if (lower === 'origin') continue;
      headers[lower] = value;
    }
    headers.host = `127.0.0.1:${port}`;
    headers[MEDIA_MCP_TENANT_HEADER] = tenantId;
    if (clientIp) headers['x-forwarded-for'] = clientIp;
    // The pinned server has auth disabled and does not need Postmill's opaque
    // credential; do not forward it beyond the process boundary.
    delete headers.authorization;

    let settled = false;
    let cancelled = false;
    let received = 0;
    let tooLarge = false;
    let onReqAborted: () => void = () => undefined;
    let onResClose: () => void = () => undefined;

    const settle = () => {
      if (settled) return;
      settled = true;
      req.off('aborted', onReqAborted);
      res.off('close', onResClose);
      resolve();
    };

    const cancel = () => {
      if (settled || cancelled) return;
      cancelled = true;
      upstream.destroy();
      limiter.destroy();
      settle();
    };

    // `req`'s 'aborted' event only fires for an incomplete request body. Once a
    // small body has been forwarded, closing the tab is only visible as a
    // premature `res` 'close', so handle both and tear down the loopback
    // pipeline instead of leaving the upstream request running.
    onReqAborted = () => {
      upstream.destroy();
      limiter.destroy();
    };
    onResClose = () => {
      if (res.writableFinished) {
        settle();
        return;
      }
      cancel();
    };
    req.once('aborted', onReqAborted);
    res.once('close', onResClose);

    const upstream = http.request(
      {
        host: '127.0.0.1',
        port,
        method: req.method,
        path: req.originalUrl || '/media-mcp',
        headers,
      },
      (upstreamRes) => {
        if (cancelled || settled) {
          upstreamRes.resume();
          return;
        }
        res.statusCode = upstreamRes.statusCode ?? 502;
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined) continue;
          if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
          res.setHeader(name, value);
        }
        upstreamRes.once('end', settle);
        upstreamRes.once('error', () => {
          if (!cancelled && !res.destroyed && !res.writableEnded) res.end();
          settle();
        });
        upstreamRes.pipe(res);
      },
    );

    upstream.once('error', (err) => {
      // A limit rejection or client disconnect destroys the upstream request on
      // purpose; the pipeline callback or close handler owns that result.
      if (tooLarge || cancelled) return;
      if (!res.headersSent && !res.destroyed) {
        res.status(502).json({
          error: 'bad_gateway',
          error_description: `Media MCP upstream unavailable: ${(err as Error).message}`,
        });
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
      settle();
    });

    // Counting limiter for chunked/unknown-length bodies. The pinned server
    // buffers the whole POST body in memory, so stop forwarding as soon as the
    // cap is crossed and return 413 instead.
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > maxBodyBytes) {
          tooLarge = true;
          callback(new Error('MEDIA_MCP_BODY_TOO_LARGE'));
          return;
        }
        callback(null, chunk);
      },
    });

    pipeline(req, limiter, upstream, (err) => {
      if (cancelled) return;
      if (tooLarge) {
        if (!res.headersSent && !res.destroyed) tooLargeResponse();
        else if (!res.destroyed && !res.writableEnded) res.end();
        settle();
        return;
      }
      if (err) {
        if (!res.headersSent && !res.destroyed) {
          res.status(502).json({
            error: 'bad_gateway',
            error_description: `Media MCP upstream unavailable: ${(err as Error).message}`,
          });
        } else if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
        settle();
      }
    });
  });
}
