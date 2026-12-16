import type {
  AuditExportConfig,
  AuthConfig,
  AuthContext,
  AuthMiddleware,
  RateLimitConfig,
  Role,
} from '@reaatech/media-pipeline-mcp-security';

/**
 * Adaptation layer between Postmill's own authentication and the pinned
 * `@reaatech/media-pipeline-mcp-security@0.3.x` contract (KAN-1165).
 *
 * The pinned `AuthMiddleware` only understands JWTs signed with `jwtSecret`
 * (or a static `apiKeys` map). Postmill credentials are opaque (`pos_` OAuth
 * tokens and hashed API keys), so handing the same Bearer token to
 * `rbac.authenticate()` always returns `authenticated: false` and every valid
 * Postmill credential got a 403. Postmill therefore stays the authenticator
 * and this module adapts the resolved principal into the package's
 * `AuthContext`; `hasPermission`/`canPerformOperation` still enforce the
 * package's permission model.
 */

export type MediaMcpRole = Extract<Role, 'admin' | 'viewer'>;

export interface MediaMcpPrincipal {
  userId: string;
  organizationId: string;
  /** Postmill organization role key (`owner`, `admin`, `member`, custom). */
  role?: string;
  email?: string;
}

/**
 * Permissions granted per adapted role. `admin` mirrors the four permissions
 * the old (invalid) `roles: { admin: [...] }` option intended to grant;
 * `viewer` is read-only, so a non-admin Postmill principal cannot execute
 * media pipelines (the route requires `pipeline:run`).
 */
export const MEDIA_MCP_ROLE_PERMISSIONS: Record<MediaMcpRole, readonly string[]> = {
  admin: ['pipeline:run', 'pipeline:define', 'artifact:read', 'cost:read'],
  viewer: ['artifact:read', 'cost:read'],
};

/** Route-level permission every media MCP request must hold. */
export const MEDIA_MCP_REQUIRED_PERMISSION = 'pipeline:run';

/**
 * RBAC is used for authorization only: Postmill has already authenticated the
 * opaque token, so the middleware must not try to verify it as a JWT.
 */
export const MEDIA_MCP_RBAC_CONFIG: AuthConfig = { requireAuth: false };

/**
 * The old call passed `{ windowMs, maxRequests }`, which the pinned
 * `RateLimitConfig` ignores: the token bucket was created with `capacity`,
 * `tokens` and `refillRate` all `undefined`, so even the first request was
 * rejected (`undefined >= 1` is false) with `remaining: NaN`. These are the
 * package's real knobs, finite by construction.
 */
export const MEDIA_MCP_RATE_LIMIT: RateLimitConfig = {
  clientRequestsPerMinute: 30,
  clientBurstSize: 30,
};

/**
 * The old call passed `{ exporters: [...] }`, which the pinned
 * `AuditExportConfig` does not have. `bufferSize` and `flushInterval` were
 * therefore `undefined`: `log()`'s `buffer.length >= bufferSize` check was
 * always false and no flush timer was created, so no event was ever written
 * anywhere. The pinned package has no configurable file path — it writes to
 * `<cwd>/logs/audit/audit-<date>.jsonl`. It also never reads `retentionDays`
 * (nothing deletes old files); the value is present only because
 * `AuditExportConfig` requires it.
 */
export const MEDIA_MCP_AUDIT_CONFIG: AuditExportConfig = {
  retentionDays: 30,
  bufferSize: 100,
  flushInterval: 10_000,
};

/**
 * Map a Postmill organization role onto the pinned package's role vocabulary.
 * Custom roles (and members) fall back to `viewer` — least privilege. Postmill
 * has no system `operator` role, and custom-role keys are free text, so a
 * custom role named `operator` must not be treated as privileged.
 */
export function mediaRoleForPostmillRole(postmillRole?: string | null): MediaMcpRole {
  switch (postmillRole) {
    case 'owner':
    case 'admin':
      return 'admin';
    default:
      return 'viewer';
  }
}

export function createMediaMcpAuthContext(principal: MediaMcpPrincipal): AuthContext {
  const role = mediaRoleForPostmillRole(principal.role);
  const permissions = [...MEDIA_MCP_ROLE_PERMISSIONS[role]];
  return {
    authenticated: true,
    user: {
      id: principal.userId,
      email: principal.email ?? `${principal.userId}@postmill.local`,
      role,
      permissions,
      tenantId: principal.organizationId,
    },
    permissions,
    tenantId: principal.organizationId,
  };
}

export interface MediaMcpAuthorization {
  authorized: boolean;
  context: AuthContext;
}

/**
 * Authorize an already-authenticated Postmill principal against the pinned
 * RBAC middleware. Never re-parses the opaque Bearer token.
 */
export function authorizeMediaMcpRequest(
  rbac: Pick<AuthMiddleware, 'hasPermission'>,
  principal: MediaMcpPrincipal,
  permission: string = MEDIA_MCP_REQUIRED_PERMISSION,
): MediaMcpAuthorization {
  const context = createMediaMcpAuthContext(principal);
  return {
    authorized: rbac.hasPermission(context, permission),
    context,
  };
}
