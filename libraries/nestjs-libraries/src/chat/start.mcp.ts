import { INestApplication, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { FeatureFlagsService } from '@postmill-ai/nestjs-libraries/feature-flags';
import { MastraService } from '@postmill-ai/nestjs-libraries/chat/mastra.service';
import { LoadToolsService } from '@postmill-ai/nestjs-libraries/chat/load.tools.service';
import { MCPServer } from '@mastra/mcp';
import { randomUUID, createHash } from 'crypto';
import { OAuthService } from '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service';
import { ApiKeysService } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-keys.service';
import { resolveApiKeyRole } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-key.membership';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';
import { AiSettingsManager } from '@postmill-ai/nestjs-libraries/ai/ai-settings.manager';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { resolveClientIp } from '@postmill-ai/nestjs-libraries/utils/client-ip';
import { runWithContext } from './async.storage';
import { createOAuthMiddleware } from './oauth-middleware';
import {
  buildMediaMcpServerConfig,
  findFreeMediaMcpPort,
  proxyMediaMcpRequest,
} from './media-mcp';
import {
  MEDIA_MCP_AUDIT_CONFIG,
  MEDIA_MCP_RATE_LIMIT,
  MEDIA_MCP_RBAC_CONFIG,
  MEDIA_MCP_REQUIRED_PERMISSION,
  authorizeMediaMcpRequest,
} from './media-mcp-security';
import type { AuthStrategy, AuthResult, AuthContext } from '@reaatech/a2a-reference-auth';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import { stripBearerScheme } from '@postmill-ai/helpers/utils/bearer.scheme';
// Two-layer auth:
// 1. Custom middleware resolves pos_/api-key tokens (backward compatible)
// 2. @reaatech/a2a-reference-auth AuthStrategy enforces scopes on the resolved identity
//
// @reaatech/agent-auth-proxy-server (Fastify plugin, ESM-only @ v2.0.0):
// Future enhancement — run as a separate Fastify proxy in front of MCP for
// API-key/JWT/OAuth2 auth with built-in rate limiting and scope enforcement.
// Currently deferred because it's ESM+Fastify and this app is Express/NestJS.
// For now, scope enforcement via AuthStrategy above fulfills the requirement.

declare module 'express' {
  interface Request {
    auth?: any;
  }
}

const logger = new Logger('startMcp');

// The pinned media server owns a loopback listener; keep a handle so it can be
// stopped explicitly (tests, graceful shutdown) instead of outliving the app.
let mediaMcpRuntime: {
  stop: () => Promise<void>;
  forceClose?: () => void;
} | null = null;

export async function stopMediaMcpServer(timeoutMs = 5_000): Promise<void> {
  const runtime = mediaMcpRuntime;
  mediaMcpRuntime = null;
  if (!runtime) return;
  // The pinned stop() waits for open HTTP connections; a client that has not
  // closed its Streamable HTTP keep-alive would block shutdown. Drop them first
  // and never let cleanup hang the process.
  try {
    runtime.forceClose?.();
  } catch {
    // ignore — stop() still runs
  }
  await Promise.race([
    runtime.stop().catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
}

const fixAcceptHeader = (req: Request) => {
  const value = 'application/json, text/event-stream';
  req.headers.accept = value;
  const idx = req.rawHeaders.findIndex((h) => h.toLowerCase() === 'accept');
  if (idx !== -1) {
    req.rawHeaders[idx + 1] = value;
  } else {
    req.rawHeaders.push('Accept', value);
  }
};

// Log the Redis-down fallback exactly once so a dead Redis is visible in logs
// instead of being masked by a silent `catch {}` on every request.
let redisFallbackLogged = false;
function noteRedisFallback(err: unknown) {
  if (redisFallbackLogged) return;
  redisFallbackLogged = true;
  logger.warn(
    `[startMcp] Redis unavailable for MCP rate-limit/idempotency — using in-memory fallback: ${(err as Error)?.message ?? err}`,
  );
}

// Exported for the subscription-liveness unit tests (same precedent as
// mcpRateLimitKey below); not part of the HTTP surface.
export async function checkMcpAccess(
  subscriptionService: SubscriptionService,
  organizationId: string
): Promise<{ allowed: boolean; reason?: string }> {
  if (!billingEnabled()) {
    return { allowed: true };
  }
  const subscription =
    await subscriptionService.getSubscriptionByOrganizationId(organizationId);
  // A soft-deleted, grace-lapsed or past-cancelAt row is no longer an
  // entitlement (KAN-1353): downgrade it to STARTER exactly like the dashboard
  // gates and PublicAuthMiddleware instead of reading its raw paid tier.
  const effective = isSubscriptionLive(subscription) ? subscription : null;
  // Reached only when Stripe IS configured (self-host returned above), so a
  // subscription-less hosted org must fail closed to STARTER (mcp:false) — mirrors
  // permissions.service.ts and users.controller.ts. Do NOT fall back to SELF_HOST_PLAN
  // here or every subscription-less hosted org would get free AGENCY-tier MCP access.
  const tier = effective?.subscriptionTier || 'STARTER';
  const plan = pricing[tier];
  if (!plan) {
    return { allowed: false, reason: 'Unknown subscription tier' };
  }
  if (!plan.mcp) {
    return {
      allowed: false,
      reason: 'AI-assistant access is not included in this plan. Please upgrade.',
    };
  }
  return { allowed: true };
}

// ── Rate limiter (Redis-backed with in-memory fallback) ──
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 200;

// Opportunistic prune so the fallback maps can't grow unbounded when Redis is
// down (one expired entry swept per call is enough to bound them under load).
function pruneExpired<T extends { resetAt?: number; expiresAt?: number }>(
  map: Map<string, T>,
  now: number,
) {
  for (const [k, v] of map) {
    const exp = v.resetAt ?? v.expiresAt ?? 0;
    if (now > exp) {
      map.delete(k);
      break;
    }
  }
}

async function checkRateLimit(key: string): Promise<boolean> {
  const now = Date.now();
  // Try Redis first
  try {
    const redisKey = `ratelimit:mcp:${key}`;
    const count = await ioRedis.incr(redisKey);
    if (count === 1) {
      await ioRedis.pexpire(redisKey, RATE_LIMIT_WINDOW_MS);
    }
    if (count > RATE_LIMIT_MAX) return false;
    return true;
  } catch (err) {
    // Redis unavailable — fall through to in-memory
    noteRedisFallback(err);
  }
  // In-memory fallback
  pruneExpired(rateLimitMap, now);
  const record = rateLimitMap.get(key);
  if (!record || now > record.resetAt) {
    rateLimitMap.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (record.count >= RATE_LIMIT_MAX) return false;
  record.count++;
  return true;
}

// F9/D4: key MCP rate limits on the real client IP, resolved exactly like the
// HTTP throttler and the WS gateway (TRUST_PROXY_HOPS, Nth-from-right XFF;
// unset/invalid → socket peer). Bare req.ip behind a proxy is the proxy's
// address — one shared bucket for every MCP client. Exported for unit tests.
export const mcpRateLimitKey = (prefix: string, req: Request): string =>
  `${prefix}:${resolveClientIp(req.headers['x-forwarded-for'], req.ip ?? 'unknown')}`;

// ── In-memory idempotency cache (24h TTL) — fallback when Redis is unavailable ──
const idempotencyCache = new Map<string, { expiresAt: number }>();

// MCP answers a repeated x-idempotency-key with 409 instead of replaying the
// first response. The MCP transport writes its response with writeHead/end,
// which a res.json/res.send replay middleware can't capture, so a replay would
// be an empty 200. The claim is held for 15 minutes while the request runs
// (a crash frees it), kept for 24h once the request succeeds, and released
// when the request fails so a retry with the same key runs again.
const IDEMPOTENCY_PENDING_TTL_SECONDS = 900;
const IDEMPOTENCY_TTL_SECONDS = 86_400;
const IDEMPOTENCY_TTL_MS = IDEMPOTENCY_TTL_SECONDS * 1000;

function checkIdempotencyFallback(key: string): boolean {
  const now = Date.now();
  pruneExpired(idempotencyCache, now);
  const existing = idempotencyCache.get(key);
  if (existing && now < existing.expiresAt) return false;
  idempotencyCache.set(key, { expiresAt: now + IDEMPOTENCY_TTL_MS });
  return true;
}

type McpCaller = {
  org: { id: string };
  // Non-secret identifier for the authenticated credential row (API-key or OAuth
  // authorization id). Never the raw token/key.
  callerId: string;
};

// MCP idempotency keys are scoped on non-secret identities only: the
// entrypoint, organization, credential row id and the client's
// x-idempotency-key. The key is assembled, never digested, so no bearer token
// is hashed or embedded and there is no password-hash path at all.
async function runMcpIdempotency(
  req: Request,
  res: Response,
  entrypoint: string,
  caller: McpCaller,
): Promise<boolean> {
  const header = req.headers['x-idempotency-key'];
  const idempotencyKey = Array.isArray(header) ? header[0] : header;
  if (!idempotencyKey) return true;

  const scopedKey = `mcp:idempotency:${JSON.stringify([
    entrypoint,
    caller.org.id,
    caller.callerId,
    idempotencyKey,
  ])}`;

  let release: () => unknown;
  let complete: () => unknown;
  let claimed: boolean;
  try {
    claimed =
      (await ioRedis.set(scopedKey, 'pending', 'EX', IDEMPOTENCY_PENDING_TTL_SECONDS, 'NX')) !==
      null;
    release = () => ioRedis.del(scopedKey);
    complete = () => ioRedis.set(scopedKey, 'done', 'EX', IDEMPOTENCY_TTL_SECONDS);
  } catch (err) {
    noteRedisFallback(err);
    claimed = checkIdempotencyFallback(scopedKey);
    release = () => idempotencyCache.delete(scopedKey);
    complete = () => undefined;
  }

  if (!claimed) {
    res.status(409).json({ error: 'idempotency_conflict', error_description: 'Duplicate request' });
    return false;
  }

  res.once('finish', () => {
    Promise.resolve()
      .then(() => (res.statusCode >= 400 ? release() : complete()))
      // A failed write leaves the pending claim, which expires after 15 minutes.
      .catch(() => undefined);
  });
  return true;
}


// ── CORS helper ──
// Restricts Access-Control-Allow-Origin to the configured frontend URL.
// In development (NODE_ENV=development) a fallback of '*' is used.
// If the request Origin does not match the allowed origin, no CORS
// headers are set so the browser enforces same-origin policy.
const ALLOWED_ORIGINS = (() => {
  const fe = process.env.FRONTEND_URL;
  if (!fe) return new Set<string>();
  return new Set([fe.replace(/\/+$/, '')]);
})();

const DEV_MODE = process.env.NODE_ENV === 'development';

function setCorsHeaders(res: Response, req?: Request) {
  let origin: string | undefined;
  if (DEV_MODE) {
    origin = '*';
  } else if (req) {
    const reqOrigin = req.headers.origin;
    if (reqOrigin && ALLOWED_ORIGINS.has(reqOrigin)) {
      origin = reqOrigin;
    }
  }
  if (!origin) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', '*');
}

export interface McpSettings {
  enabled?: boolean;
  allowedScopes?: string[];
  mediaEnabled?: boolean;
}

// MCP settings are governance-controlled at runtime: `startMcp` mounts the
// routes once, but enablement and the allowedScopes ceiling must be read on
// every request (via AiSettingsManager, which is invalidated on save). Accept a
// static snapshot for pure unit tests and a resolver for the live surface.
type McpSettingsSource =
  | McpSettings
  | null
  | (() => McpSettings | null | Promise<McpSettings | null>);

interface ResolvedMcpAuth {
  auth: any;
  scopes: string[];
  userId?: string;
  role?: string;
  // Non-secret id of the authenticated credential row (API key or OAuth
  // authorization). Used to scope idempotency keys without hashing secrets.
  callerId: string;
}

const DEFAULT_MCP_SCOPES = ['mcp:read'];
const ORG_API_KEY_MCP_SCOPES = ['mcp:read', 'mcp:posts:write'];

export function orgApiKeyMcpScopes(
  role: { key?: string; isSystem?: boolean } | null | undefined,
  isSuperAdmin: boolean,
): string[] {
  const privileged = (!role && isSuperAdmin) ||
    (role?.isSystem === true && (role.key === 'owner' || role.key === 'admin'));
  return privileged ? ORG_API_KEY_MCP_SCOPES : DEFAULT_MCP_SCOPES;
}

const KNOWN_MCP_SCOPES = ['mcp:read', 'mcp:posts:write', 'mcp:admin'];

// Map a persisted OAuth `scope` string (space/comma separated) to the MCP scope
// set, intersecting with the known scopes and flooring at DEFAULT_MCP_SCOPES so
// legacy rows (empty/absent scope) keep working. Without this, granted write
// scopes were ignored and every pos_ token was read-only.
export function mapPersistedScopes(scope: string | null | undefined): string[] {
  const granted = (scope ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => KNOWN_MCP_SCOPES.includes(s));
  return Array.from(new Set([...DEFAULT_MCP_SCOPES, ...granted]));
}

// `mcpsettings.allowedScopes` is an allow-list CEILING, not a requirement: a
// token's scopes outside it are stripped before any per-tool scope check
// (tool.helpers reads `access.scopes`). `mcp:read` is always within the ceiling
// (it is the one scope every request must hold). Unset → no ceiling.
function allowedMcpScopes(mcpSettings: McpSettings | null): string[] | null {
  if (!Array.isArray(mcpSettings?.allowedScopes)) return null;
  const configured = mcpSettings!.allowedScopes!.filter(
    (scope) => typeof scope === 'string' && scope.trim(),
  );
  return Array.from(new Set([...DEFAULT_MCP_SCOPES, ...configured]));
}

async function resolveMcpSettings(
  source: McpSettingsSource,
): Promise<McpSettings | null> {
  return typeof source === 'function' ? source() : source;
}

// ── Typed scope enforcement via AuthStrategy ──
export function createMcpScopeStrategy(
  resolveAuthFn: (token: string) => Promise<ResolvedMcpAuth | null>,
  mcpSettings: McpSettingsSource,
): AuthStrategy {
  return {
    async authenticate(context: AuthContext): Promise<AuthResult> {
      const authHeader = context.headers['authorization'];
      const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
      if (!raw) {
        return { authenticated: false, reason: 'Missing Authorization header' };
      }
      const token = stripBearerScheme(raw);
      const resolved = await resolveAuthFn(token);
      if (!resolved) {
        return { authenticated: false, reason: 'Invalid API Key or OAuth token' };
      }
      const ceiling = allowedMcpScopes(await resolveMcpSettings(mcpSettings));
      const scopes = resolved.scopes.filter(
        (scope) =>
          typeof scope === 'string' && scope.trim() && (!ceiling || ceiling.includes(scope)),
      );
      const authenticated = requireScopes({ authenticated: true, scopes }, DEFAULT_MCP_SCOPES);
      return {
        authenticated,
        principal: resolved.auth.id ?? token,
        scopes,
        reason: authenticated ? undefined : `Requires ${DEFAULT_MCP_SCOPES.join(', ')}`,
      };
    },
  };
}

export function requireScopes(authResult: AuthResult, required: string[]): boolean {
  if (!authResult.scopes) return required.length === 0;
  return required.every((s) => authResult.scopes!.includes(s));
}

export const startMcp = async (app: INestApplication) => {
  let agentDisabled = false;
  try {
    const flags = app.get(FeatureFlagsService, { strict: false });
    if (flags?.isDisabled('mcp')) {
      new Logger('startMcp').log('MCP is disabled via DEV_DISABLE_MCP; skipping MCP/A2A startup');
      return;
    }
    // DEV_DISABLE_AGENT gates only the agent surface: the MCP endpoints and tool
    // union stay up; the Mastra agent map on the MCP server is skipped below.
    agentDisabled = flags?.isDisabled('agent') ?? false;
    if (agentDisabled) {
      new Logger('startMcp').log('Agent is disabled via DEV_DISABLE_AGENT; skipping MCP/A2A agent surface');
    }
  } catch {
    // FeatureFlagsService may not be available in some test contexts — proceed normally.
  }

  const mastraService = app.get(MastraService, { strict: false });
  const oauthService = app.get(OAuthService, { strict: false });
  const apiKeysService = app.get(ApiKeysService, { strict: false });
  const aiSettingsManager = app.get(AiSettingsManager, { strict: false });

  const subscriptionService = app.get(SubscriptionService, { strict: false });

  // Read governance settings through the manager on every request. The manager's
  // cache is refreshed by the governance save path (and invalidated across
  // replicas), so a save takes effect without a process restart. This keeps the
  // route mount itself boot-time (as before) while enablement and the scope
  // ceiling stay live.
  const getMcpSettings = async (): Promise<McpSettings | null> => {
    try {
      const settings = await aiSettingsManager.getSettings();
      return (settings?.mcpSettings as McpSettings | null | undefined) ?? null;
    } catch {
      // MCP settings unavailable — fall back to defaults (enabled, no allowedScopes
      // ceiling, so tokens keep the scopes they were granted; mcp:read still required)
      return { enabled: true, mediaEnabled: false };
    }
  };

  const isMcpEnabled = async (): Promise<boolean> =>
    (await getMcpSettings())?.enabled !== false;

  const initialMcpSettings = await getMcpSettings();

  // Server-side backend URL. NEXT_PUBLIC_BACKEND_URL is a frontend (build-time)
  // var; prefer a dedicated server var and fail loudly at boot if neither is set
  // (a bare `!` would only NPE later, mid-request, on the first URL construction).
  const backendUrl = process.env.BACKEND_URL || process.env.NEXT_PUBLIC_BACKEND_URL;
  if (!backendUrl) {
    throw new Error(
      'startMcp: BACKEND_URL (or NEXT_PUBLIC_BACKEND_URL) must be set to mount the MCP/A2A surface',
    );
  }

  const resolveAuthContext = async (token: string): Promise<ResolvedMcpAuth | null> => {
    if (token.startsWith('pos_')) {
      const authorization = await oauthService.getOrgByOAuthToken(token);
      if (!authorization) return null;
      // The repository loads the granting user's org memberships + roleRef, so
      // an OAuth token maps to the user's ACTUAL role in the organization —
      // media MCP RBAC needs that role (KAN-1165). No membership (e.g. a legacy
      // row without the relation) falls back to the least-privileged role.
      const userOrg = (authorization as any).user?.organizations?.find(
        (o: any) => o.organizationId === authorization.organization.id,
      );
      return {
        auth: authorization.organization,
        userId: (authorization as any).user?.id,
        role: userOrg?.roleRef?.key ?? 'member',
        scopes: mapPersistedScopes((authorization as any).scope),
        callerId: authorization.id,
      };
    }
    // Not password storage: deterministic digest of a high-entropy CSPRNG API
    // key, required for indexed lookup (same pattern as GitHub token storage).
    const hash = createHash('sha256').update(token).digest('hex');
    const apiKey = await apiKeysService.findActiveByHash(hash);
    if (!apiKey) return null;
    // Fail closed when the granting user's membership in the key's org is
    // removed or disabled — no synthetic role fallback.
    const role = resolveApiKeyRole(apiKey);
    if (!role) return null;
    const userOrg = apiKey.user.organizations?.find(
      (o) => o.organizationId === apiKey.organizationId,
    );
    const scopes = orgApiKeyMcpScopes(userOrg?.roleRef, apiKey.user.isSuperAdmin);
    return {
      auth: apiKey.organization,
      userId: apiKey.user.id,
      role,
      scopes,
      callerId: apiKey.id,
    };
  };

  const resolveAuth = async (token: string) => {
    const ctx = await resolveAuthContext(token);
    if (!ctx) return null;
    return { org: ctx.auth, userId: ctx.userId, role: ctx.role, callerId: ctx.callerId };
  };

  // ── Boot-time tool snapshot (hot provider/model changes are OK; tool-set changes need restart) ──
  // Build the MCP/A2A tool union from the in-repo inventory (LoadToolsService),
  // NOT by reflecting Mastra's private `__getStaticAgents()`. Under the supervisor
  // topology `agent.listTools()` returns only the supervisor's two tools; the old
  // union depended on a private internal whose `?? {}` fallback would silently
  // collapse the whole MCP surface on a Mastra rename. `loadTools()` is the
  // authoritative flat inventory (every registered tool, firewall-wrapped).
  const loadToolsService = app.get(LoadToolsService, { strict: false });
  const tools = await loadToolsService.loadTools();

  // Agent-resource surface: expose the supervisor plus any registered sub-agents.
  // This only affects the MCP *agents* map (not the tool union above), so the
  // private-internal fallback here is non-load-bearing. DEV_DISABLE_AGENT skips
  // this block entirely — MCP keeps serving tools with no agents advertised.
  const mcpAgents: Record<string, any> = {};
  if (!agentDisabled) {
    const mastra = await mastraService.mastra();
    const agent = mastra.getAgent('postmill');
    const staticAgents = ((agent as any).__getStaticAgents?.() ?? {}) as Record<string, any>;
    mcpAgents.postmill = agent;
    for (const [key, sub] of Object.entries(staticAgents)) {
      mcpAgents[key] = sub;
    }
  }

  const serverConfig = {
    name: 'Postmill MCP',
    version: '1.0.0',
    tools,
    agents: mcpAgents,
  };

  const server = new MCPServer(serverConfig);

  // ── Scope strategy (typed via @reaatech/a2a-reference-auth) ──
  const scopeStrategy = createMcpScopeStrategy(resolveAuthContext, getMcpSettings);

  const oauthMiddleware = createOAuthMiddleware({
    oauth: {
      resource: new URL('/mcp-oauth', backendUrl).toString(),
      authorizationServers: [backendUrl],
      validateToken: async (token: string) => {
        const org = await resolveAuth(token);
        if (!org) {
          return { valid: false, error: 'invalid_token', errorDescription: 'Invalid API Key or OAuth token' };
        }
        return { valid: true, subject: token };
      },
    },
    mcpPath: '/mcp-oauth',
  });

  if (process.env.OPENAI_APP_CHALLENGE) {
    app.use('/.well-known/openai-apps-challenge', (req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/plain');
      res.send(process.env.OPENAI_APP_CHALLENGE);
    });
  }

  app.use('/.well-known/oauth-protected-resource', async (req: Request, res: Response) => {
    setCorsHeaders(res, req);

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    const url = new URL('/.well-known/oauth-protected-resource', backendUrl);
    const result = await oauthMiddleware(req, res, url);
    if (result?.tokenValidation?.subject) {
      const authResult = await scopeStrategy.authenticate({
        headers: { authorization: `Bearer ${result.tokenValidation.subject}` },
      });
      if (authResult.authenticated && !requireScopes(authResult, ['mcp:read'])) {
        res.status(403).json({ error: 'insufficient_scope', error_description: 'Requires mcp:read' });
        return;
      }
    }
  });

  app.use('/.well-known/oauth-authorization-server', async (req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.writeHead(204);
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'max-age=3600');
    res.json({
      issuer: backendUrl,
      authorization_endpoint: `${process.env.FRONTEND_URL}/oauth/authorize`,
      token_endpoint: `${process.env.NEXT_PUBLIC_OVERRIDE_BACKEND_URL || backendUrl}/oauth/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      // 3.3: no tool enforces mcp:admin, so advertising it overstates the grant.
      // mapPersistedScopes still accepts it (via KNOWN_MCP_SCOPES) for back-compat
      // with already-granted rows; re-advertise here only if real admin tools land.
      scopes_supported: ['mcp:read', 'mcp:posts:write'],
    });
  });

  // ── Entrypoint 1: /mcp-oauth (OAuth2-protected MCP) ──
  app.use('/mcp-oauth', async (req: Request, res: Response, next: () => void) => {
    if (req.path !== '/' && req.path !== '') {
      next();
      return;
    }

    if (!(await isMcpEnabled())) {
      res.status(403).json({ error: 'mcp_disabled', error_description: 'MCP server is disabled' });
      return;
    }

    const rateLimitKey = mcpRateLimitKey('mcp-oauth', req);
    if (!(await checkRateLimit(rateLimitKey))) {
      res.status(429).json({ error: 'too_many_requests', error_description: 'Rate limit exceeded' });
      return;
    }

    const url = new URL('/mcp-oauth', backendUrl);

    const result = await oauthMiddleware(req, res, url);
    if (!result.proceed) return;

    const token = result.tokenValidation?.subject;
    if (!token) {
      res.status(401).json({ error: 'invalid_token', error_description: 'Could not extract token' });
      return;
    }

    const auth = await resolveAuth(token);
    if (!auth) {
      res.status(401).json({ error: 'invalid_token', error_description: 'Could not resolve organization' });
      return;
    }

    const authResult = await scopeStrategy.authenticate({
      headers: { authorization: `Bearer ${token}` },
    });
    if (!authResult.authenticated) {
      res.status(403).json({ error: 'insufficient_scope', error_description: authResult.reason });
      return;
    }
    if (!requireScopes(authResult, ['mcp:read'])) {
      res.status(403).json({ error: 'insufficient_scope', error_description: 'Requires mcp:read' });
      return;
    }

    const mcpAccess = await checkMcpAccess(subscriptionService, auth.org.id);
    if (!mcpAccess.allowed) {
      res.status(402).json({
        statusCode: 402,
        error: 'PaymentRequired',
        message: mcpAccess.reason,
      });
      return;
    }

    if (!(await runMcpIdempotency(req, res, 'mcp-oauth', auth))) {
      return;
    }

    fixAcceptHeader(req);
    await runWithContext(
      {
        // Never seed the request correlation id with the credential: the OTel
        // span processor stamps requestId onto every span (`request.id`), which
        // would export the bearer token to the telemetry backend.
        requestId: randomUUID(),
        auth: auth.org,
        userId: auth.userId,
        access: { mode: 'mcp', scopes: authResult.scopes },
      },
      async () => {
        await server.startHTTP({
          url: url,
          httpPath: url.pathname,
          options: {
            sessionIdGenerator: () => {
              return randomUUID();
            },
            enableJsonResponse: true,
          },
          req,
          res,
        });
      }
    );
  });

  // ── Entrypoint 2: /mcp (Bearer token via Authorization header) ──
  // MCP rate limiting: a separate Express middleware (e.g. express-rate-limit) must be
  // mounted before these routes. The Nest @nestjs/throttler guard does not apply here.
  app.use('/mcp', async (req: Request, res: Response, next: () => void) => {
    if (req.path !== '/' && req.path !== '') {
      next();
      return;
    }

    setCorsHeaders(res, req);

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    if (!(await isMcpEnabled())) {
      res.status(403).json({ error: 'mcp_disabled', error_description: 'MCP server is disabled' });
      return;
    }

    const rateLimitKey = mcpRateLimitKey('mcp', req);
    if (!(await checkRateLimit(rateLimitKey))) {
      res.status(429).json({ error: 'too_many_requests', error_description: 'Rate limit exceeded' });
      return;
    }

    const token = stripBearerScheme(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: 'unauthorized', error_description: 'Missing Authorization header' });
      return;
    }

    const authResult = await scopeStrategy.authenticate({
      headers: { authorization: `Bearer ${token}` },
    });
    if (!authResult.authenticated) {
      res.status(403).send(authResult.reason || 'Insufficient scope');
      return;
    }
    if (!requireScopes(authResult, DEFAULT_MCP_SCOPES)) {
      res.status(403).json({
        error: 'insufficient_scope',
        error_description: `Requires ${DEFAULT_MCP_SCOPES.join(', ')}`,
      });
      return;
    }

    req.auth = await resolveAuth(token);
    if (!req.auth) {
      res.status(401).send('Invalid API Key or OAuth token');
      return;
    }

    const mcpAccess = await checkMcpAccess(subscriptionService, req.auth.org.id);
    if (!mcpAccess.allowed) {
      res.status(402).json({
        statusCode: 402,
        error: 'PaymentRequired',
        message: mcpAccess.reason,
      });
      return;
    }

    if (!(await runMcpIdempotency(req, res, 'mcp', req.auth))) {
      return;
    }

    const url = new URL('/mcp', backendUrl);

    fixAcceptHeader(req);
    await runWithContext(
      {
        // Never seed the request correlation id with the credential (see the
        // /mcp-oauth comment above).
        requestId: randomUUID(),
        auth: req.auth.org,
        userId: req.auth.userId,
        access: { mode: 'mcp', scopes: authResult.scopes },
      },
      async () => {
        await server.startHTTP({
          url,
          httpPath: url.pathname,
          options: {
            sessionIdGenerator: () => {
              return randomUUID();
            },
            enableJsonResponse: true,
          },
          req,
          res,
        });
      }
    );
  });

  // ── Entrypoint 3: /mcp/:id (API key in path param) ──
  app.use('/mcp/:id', async (req: Request, res: Response) => {
    setCorsHeaders(res, req);

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    if (!(await isMcpEnabled())) {
      res.status(403).json({ error: 'mcp_disabled', error_description: 'MCP server is disabled' });
      return;
    }

    // Hash the path API key: the ioredis instrumentation serializes command
    // arguments into `db.statement`, so a raw key here would reach telemetry.
    const rateLimitKey = `mcp-id:${createHash('sha256').update(req.params.id as string).digest('hex')}`;
    if (!(await checkRateLimit(rateLimitKey))) {
      res.status(429).json({ error: 'too_many_requests', error_description: 'Rate limit exceeded' });
      return;
    }

    const id = req.params.id as string;
    const hash = createHash('sha256').update(id).digest('hex');
    const apiKey = await apiKeysService.findActiveByHash(hash);
    if (!apiKey) {
      res.status(401).json({ error: 'unauthorized', error_description: 'Invalid API Key' });
      return;
    }
    const role = resolveApiKeyRole(apiKey);
    if (!role) {
      res.status(401).json({ error: 'unauthorized', error_description: 'Invalid API Key' });
      return;
    }
    req.auth = { org: apiKey.organization, userId: apiKey.user.id, role, callerId: apiKey.id };

    // NOTE: The raw API key from the URL param is passed as `Bearer ${id}` to
    // scopeStrategy.authenticate(). This works correctly for long API keys, but
    // the key will appear as a "bearer token" in auth logs — this is a cosmetic
    // logging concern only, not a functional issue.
    const authResult = await scopeStrategy.authenticate({
      headers: { authorization: `Bearer ${id}` },
    });
    if (!authResult.authenticated) {
      res.status(403).send(authResult.reason || 'Insufficient scope');
      return;
    }
    if (!requireScopes(authResult, ['mcp:read'])) {
      res.status(403).json({ error: 'insufficient_scope', error_description: 'Requires mcp:read' });
      return;
    }

    const mcpAccess = await checkMcpAccess(subscriptionService, req.auth.org.id);
    if (!mcpAccess.allowed) {
      res.status(402).json({
        statusCode: 402,
        error: 'PaymentRequired',
        message: mcpAccess.reason,
      });
      return;
    }

    if (!(await runMcpIdempotency(req, res, 'mcp-id', req.auth))) {
      return;
    }

    const url = new URL(
      `/mcp/${id}`,
      backendUrl
    );

    fixAcceptHeader(req);
    await runWithContext(
      {
        // `id` is the raw API key from the path — keep it out of span attributes.
        requestId: randomUUID(),
        auth: req.auth.org,
        userId: req.auth.userId,
        access: { mode: 'mcp', scopes: authResult.scopes },
      },
      async () => {
        await server.startHTTP({
          url,
          httpPath: url.pathname,
          options: {
            sessionIdGenerator: () => {
              return randomUUID();
            },
            enableJsonResponse: true,
          },
          req,
          res,
        });
      }
    );
  });

  // ── Entrypoints 4 & 5: /sse/:id and /message/:id (SSE transport with API key in param) ──
  app.use(['/sse/:id', '/message/:id'], async (req: Request, res: Response) => {
    setCorsHeaders(res, req);

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    if (!(await isMcpEnabled())) {
      res.status(403).json({ error: 'mcp_disabled', error_description: 'MCP server is disabled' });
      return;
    }

    const id = req.params.id as string;
    // Hash the path API key: the ioredis instrumentation serializes command
    // arguments into `db.statement`, so a raw key here would reach telemetry.
    const rateLimitKey = `sse:${createHash('sha256').update(id).digest('hex')}`;
    if (!(await checkRateLimit(rateLimitKey))) {
      res.status(429).json({ error: 'too_many_requests', error_description: 'Rate limit exceeded' });
      return;
    }

    const hash = createHash('sha256').update(id).digest('hex');
    const apiKey = await apiKeysService.findActiveByHash(hash);
    if (!apiKey) {
      res.status(401).json({ error: 'unauthorized', error_description: 'Invalid API Key' });
      return;
    }
    const sseRole = resolveApiKeyRole(apiKey);
    if (!sseRole) {
      res.status(401).json({ error: 'unauthorized', error_description: 'Invalid API Key' });
      return;
    }
    req.auth = { org: apiKey.organization, userId: apiKey.user.id, role: sseRole, callerId: apiKey.id };

    const authResult = await scopeStrategy.authenticate({
      headers: { authorization: `Bearer ${id}` },
    });
    if (!authResult.authenticated) {
      res.status(403).send(authResult.reason || 'Insufficient scope');
      return;
    }
    if (!requireScopes(authResult, ['mcp:read'])) {
      res.status(403).json({ error: 'insufficient_scope', error_description: 'Requires mcp:read' });
      return;
    }

    const mcpAccess = await checkMcpAccess(subscriptionService, req.auth.org.id);
    if (!mcpAccess.allowed) {
      res.status(402).json({
        statusCode: 402,
        error: 'PaymentRequired',
        message: mcpAccess.reason,
      });
      return;
    }

    if (!(await runMcpIdempotency(req, res, 'mcp-sse', req.auth))) {
      return;
    }

    const url = new URL(req.originalUrl, backendUrl);

    await runWithContext(
      {
        // `id` is the raw API key from the path — keep it out of span attributes.
        requestId: randomUUID(),
        auth: req.auth.org,
        userId: req.auth.userId,
        access: { mode: 'mcp', scopes: authResult.scopes },
      },
      async () => {
        await server.startSSE({
          url,
          ssePath: `/sse/${id}`,
          messagePath: `/message/${id}`,
          req,
          res,
        });
      }
    );
  });

  // ── Media MCP server (§2.4/§8) — second MCP surface for media operations ──
  // Mounting is boot-time (the package is loaded once), but the mediaEnabled
  // toggle is re-read per request below: disabling media stops an already-
  // mounted /media-mcp immediately; enabling it when it was off at boot still
  // needs a restart because the route was never mounted.
  const mediaEnabled = initialMcpSettings?.mediaEnabled === true;

  if (mediaEnabled) {
    try {
      const {
        MCPServer: MediaMCPServer,
        validateConfig: validateMediaServerConfig,
      } = await import('@reaatech/media-pipeline-mcp-server' as any).catch(() => null as any);
      const {
        createRBACMiddleware,
        createRateLimiter,
        createAuditLogger,
      } = await import('@reaatech/media-pipeline-mcp-security' as any).catch(() => null as any);

      // The pinned @reaatech/media-pipeline-mcp-server (0.4.x) has no
      // startHTTP(req, res); it owns an HTTP listener via start()/stop().
      // Detect the supported API on the prototype before validateConfig()/the
      // constructor run (the constructor allocates storage and starts a
      // cleanup timer), then start it on a loopback-only ephemeral port and
      // reverse-proxy /media-mcp to it below.
      if (
        !MediaMCPServer ||
        typeof MediaMCPServer.prototype?.start !== 'function' ||
        typeof validateMediaServerConfig !== 'function'
      ) {
        logger.warn(
          '[startMcp] Pinned media MCP server does not expose start()/validateConfig() — /media-mcp not mounted',
        );
      } else if (createRBACMiddleware && createRateLimiter && createAuditLogger) {
        const mediaPort = await findFreeMediaMcpPort();
        const mediaServerConfig = buildMediaMcpServerConfig({
          port: mediaPort,
          validateConfig: validateMediaServerConfig,
        });
        const mediaServer = new MediaMCPServer(mediaServerConfig);
        try {
          await mediaServer.start();
        } catch (err) {
          await Promise.resolve((mediaServer as any).stop?.()).catch(() => undefined);
          throw err;
        }
        mediaMcpRuntime = {
          stop: async () => (mediaServer as any).stop(),
          forceClose: () => (mediaServer as any).httpServer?.closeAllConnections?.(),
        };

        // Postmill authenticates the opaque API key / OAuth token above; the
        // pinned RBAC middleware is used for authorization only (it cannot
        // verify an opaque token as a JWT). Options match the pinned
        // @reaatech/media-pipeline-mcp-security@0.4.x contract — see
        // media-mcp-security.ts (KAN-1165).
        const rbac = createRBACMiddleware(MEDIA_MCP_RBAC_CONFIG);
        const rateLimiter = createRateLimiter(MEDIA_MCP_RATE_LIMIT);
        const auditLogger = createAuditLogger(MEDIA_MCP_AUDIT_CONFIG);

        app.use('/media-mcp', async (req: Request, res: Response) => {
          setCorsHeaders(res, req);
          if (req.method === 'OPTIONS') {
            res.sendStatus(200);
            return;
          }

          // The master switch applies to every mounted entrypoint, including
          // this one: disabling MCP stops /media-mcp even if mediaEnabled is
          // still true.
          const currentMediaSettings = await getMcpSettings();
          if (currentMediaSettings?.enabled === false) {
            res.status(403).json({
              error: 'mcp_disabled',
              error_description: 'MCP server is disabled',
            });
            return;
          }

          // mediaEnabled is live: a governance save disables or re-enables
          // this surface without waiting for a restart (once it was mounted).
          if (currentMediaSettings?.mediaEnabled !== true) {
            res.status(403).json({
              error: 'media_mcp_disabled',
              error_description: 'Media MCP server is disabled',
            });
            return;
          }

          const clientIp = resolveClientIp(req.headers['x-forwarded-for'], req.ip ?? 'unknown');
          let mediaTenantId = '';

          // Auth check via API key (same as /mcp/:id)
          const authHeader = req.headers.authorization;
          if (authHeader) {
            const token = stripBearerScheme(authHeader);

            // Apply the same scope ceiling and floor as every other MCP
            // entrypoint. Media pipelines spend money, so require the write
            // scope too: a read-only OAuth consent or a token whose scopes
            // the super-admin ceiling stripped must not reach the RBAC gate.
            const authResult = await scopeStrategy.authenticate({
              headers: { authorization: `Bearer ${token}` },
            });
            if (!authResult.authenticated) {
              // The strategy resolves the token itself. An unknown token has
              // no principal; a resolved token lacking mcp:read carries one.
              if (authResult.principal) {
                auditLogger.logAuthorizationFailure(authResult.principal, 'media-mcp', 'mcp:read');
              } else {
                auditLogger.logAuthentication('unknown', 'unknown@postmill.local', false, clientIp);
              }
              res.status(403).json({
                error: 'insufficient_scope',
                error_description: authResult.reason,
              });
              return;
            }
            if (!requireScopes(authResult, ['mcp:read', 'mcp:posts:write'])) {
              auditLogger.logAuthorizationFailure(authResult.principal!, 'media-mcp', 'mcp:posts:write');
              res.status(403).json({
                error: 'insufficient_scope',
                error_description: 'Requires mcp:read, mcp:posts:write',
              });
              return;
            }

            const resolved = await resolveAuth(token);
            if (!resolved) {
              auditLogger.logAuthentication('unknown', 'unknown@postmill.local', false, clientIp);
              res.status(401).json({ error: 'unauthorized', error_description: 'Invalid token' });
              return;
            }
            (req as any).auth = resolved;

            const principalId = resolved.userId ?? resolved.org.id;
            const authorization = authorizeMediaMcpRequest(rbac, {
              userId: principalId,
              organizationId: resolved.org.id,
              role: resolved.role,
            });
            if (!authorization.authorized) {
              auditLogger.logAuthorizationFailure(principalId, 'media-mcp', MEDIA_MCP_REQUIRED_PERMISSION);
              res.status(403).json({ error: 'forbidden', error_description: 'Insufficient permissions' });
              return;
            }
            auditLogger.logAuthentication(principalId, `${principalId}@postmill.local`, true, clientIp);

            const rateResult = rateLimiter.checkLimit(resolved.org.id, 'media-mcp');
            if (!rateResult.allowed) {
              auditLogger.logRateLimitExceeded(resolved.org.id, 'media-mcp');
              res.status(429).json({ error: 'too_many_requests', error_description: 'Rate limit exceeded' });
              return;
            }

            const mcpAccess = await checkMcpAccess(subscriptionService, resolved.org.id);
            if (!mcpAccess.allowed) {
              res.status(402).json({
                statusCode: 402,
                error: 'PaymentRequired',
                message: mcpAccess.reason,
              });
              return;
            }
            mediaTenantId = resolved.org.id;
          } else {
            auditLogger.logAuthentication('unknown', 'unknown@postmill.local', false, clientIp);
            res.status(401).json({ error: 'unauthorized', error_description: 'Missing Authorization header' });
            return;
          }

          await proxyMediaMcpRequest({
            port: mediaPort,
            req,
            res,
            tenantId: mediaTenantId,
            clientIp,
          });
        });

        logger.log(`[startMcp] Media MCP server mounted at /media-mcp (loopback 127.0.0.1:${mediaPort})`);
      } else {
        logger.warn(
          '[startMcp] Media MCP server packages installed but security middleware unavailable — /media-mcp not mounted',
        );
      }
    } catch (err) {
      logger.warn(
        `[startMcp] Media MCP server init failed (may need package install): ${(err as Error).message}`,
      );
    }
  }

  // ── A2A bridge (§8) — DEFERRED, intentionally not mounted ──
  // The previous `/a2a` mount was dead code: it was written against an
  // `@reaatech/a2a-reference-mcp-bridge` API that does not exist in the installed
  // 0.2.0. Verified against dist/index.d.ts: `McpToolAdapter` takes
  // `{ mcpTransport, agentCardBase }` (it builds its surface from the transport,
  // so the passed agent facade + `{serverName, auth}` arg were inert),
  // `A2aAsMcpServer` takes `{ a2aAgentUrl, ... }` and exposes `initialize()`/`run()`/`close()`
  // but NO `handleRequest` — so every `/a2a` request threw
  // `a2aServer.handleRequest is not a function` → a generic 500. No external A2A
  // client could ever have worked against it. Rather than ship a broken route,
  // A2A is tracked as a future feature: a correct build needs an in-process MCP
  // transport pair connected to the existing `MCPServer`, `initialize()`, and an
  // A2A JSON-RPC HTTP layer over `McpToolAdapter.executeTask` — plus a live smoke
  // test against a real A2A consumer. See docs/developer-docs (agent framework)
  // and dev/AI_AGENT_REMEDIATION.md §5.1. The MCP surface (/mcp, /mcp/:id, /sse)
  // is unaffected.
  logger.log('[startMcp] A2A bridge deferred — /a2a not mounted (tracked feature)');
};
