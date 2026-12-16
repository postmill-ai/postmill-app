import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRBACMiddleware,
  createRateLimiter,
} from '@reaatech/media-pipeline-mcp-security';
import {
  MEDIA_MCP_AUDIT_CONFIG,
  MEDIA_MCP_RATE_LIMIT,
  MEDIA_MCP_RBAC_CONFIG,
  MEDIA_MCP_REQUIRED_PERMISSION,
  authorizeMediaMcpRequest,
  createMediaMcpAuthContext,
  mediaRoleForPostmillRole,
} from './media-mcp-security';

afterEach(() => {
  vi.useRealTimers();
});

describe('media MCP security adaptation (KAN-1165)', () => {
  it('maps Postmill organization roles onto the pinned role vocabulary', () => {
    expect(mediaRoleForPostmillRole('owner')).toBe('admin');
    expect(mediaRoleForPostmillRole('admin')).toBe('admin');
    expect(mediaRoleForPostmillRole('operator')).toBe('viewer');
    expect(mediaRoleForPostmillRole('member')).toBe('viewer');
    expect(mediaRoleForPostmillRole('custom-analyst')).toBe('viewer');
    expect(mediaRoleForPostmillRole(undefined)).toBe('viewer');
  });

  it('adapts an owner/admin principal into an authorized AuthContext', () => {
    const context = createMediaMcpAuthContext({
      userId: 'user_1',
      organizationId: 'org_1',
      role: 'owner',
    });

    expect(context.authenticated).toBe(true);
    expect(context.tenantId).toBe('org_1');
    expect(context.user).toEqual(
      expect.objectContaining({ id: 'user_1', role: 'admin', tenantId: 'org_1' }),
    );
    expect(context.permissions).toEqual(
      expect.arrayContaining(['pipeline:run', 'pipeline:define', 'artifact:read', 'cost:read']),
    );
  });

  it('keeps non-admin roles read-only so media pipelines stay admin-gated', () => {
    const context = createMediaMcpAuthContext({
      userId: 'user_2',
      organizationId: 'org_1',
      role: 'member',
    });

    expect(context.permissions).toEqual(['artifact:read', 'cost:read']);
    expect(context.permissions).not.toContain(MEDIA_MCP_REQUIRED_PERMISSION);
  });

  it('authorizes a valid Postmill API key principal via the pinned RBAC check', () => {
    const rbac = createRBACMiddleware(MEDIA_MCP_RBAC_CONFIG);
    const result = authorizeMediaMcpRequest(rbac, {
      userId: 'user_1',
      organizationId: 'org_1',
      role: 'admin',
    });

    expect(result.authorized).toBe(true);
    expect(rbac.hasPermission(result.context, 'pipeline:run')).toBe(true);
    // The package's own operation -> permission mapping is honoured too.
    expect(rbac.canPerformOperation(result.context, 'image.generate')).toBe(true);
  });

  it('authorizes a valid OAuth principal when the granting user is an admin', () => {
    // resolveAuthContext now derives the role from the OAuth user's membership.
    const rbac = createRBACMiddleware(MEDIA_MCP_RBAC_CONFIG);
    const result = authorizeMediaMcpRequest(rbac, {
      userId: 'user_1',
      organizationId: 'org_1',
      role: 'admin',
    });

    expect(result.authorized).toBe(true);
  });

  it('rejects a member/merged principal with insufficient media permissions', () => {
    const rbac = createRBACMiddleware(MEDIA_MCP_RBAC_CONFIG);
    const result = authorizeMediaMcpRequest(rbac, {
      userId: 'user_2',
      organizationId: 'org_1',
      role: 'member',
    });

    expect(result.authorized).toBe(false);
    expect(rbac.canPerformOperation(result.context, 'image.generate')).toBe(false);
  });

  it('rejects an OAuth principal with no resolvable organization role', () => {
    const rbac = createRBACMiddleware(MEDIA_MCP_RBAC_CONFIG);
    const result = authorizeMediaMcpRequest(rbac, {
      userId: 'user_3',
      organizationId: 'org_1',
      role: undefined,
    });

    expect(result.authorized).toBe(false);
    expect(result.context.user?.role).toBe('viewer');
  });

  it('documents why an opaque Postmill token cannot be handed to authenticate()', async () => {
    // Regression guard: the pre-fix call passed { secret, roles } and then sent
    // the opaque Postmill Bearer token to authenticate(), which only verifies
    // JWTs signed with jwtSecret — so every valid credential was rejected.
    const rbac = createRBACMiddleware({
      secret: 'x'.repeat(40),
      roles: { admin: ['pipeline:run'] },
    } as any);

    const context = await rbac.authenticate({ authorization: 'Bearer pos_valid_token' });
    expect(context.authenticated).toBe(false);
  });
});

describe('media MCP rate limiter configuration (KAN-1165)', () => {
  it('uses finite, positive limits', () => {
    expect(MEDIA_MCP_RATE_LIMIT.clientRequestsPerMinute).toBeGreaterThan(0);
    expect(MEDIA_MCP_RATE_LIMIT.clientBurstSize).toBeGreaterThan(0);
    expect(Number.isFinite(MEDIA_MCP_RATE_LIMIT.clientRequestsPerMinute)).toBe(true);
    expect(Number.isFinite(MEDIA_MCP_RATE_LIMIT.clientBurstSize)).toBe(true);
  });

  it('permits normal traffic and rejects only actual excess', () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    const limiter = createRateLimiter(MEDIA_MCP_RATE_LIMIT);
    const burst = Array.from({ length: MEDIA_MCP_RATE_LIMIT.clientBurstSize }, () =>
      limiter.checkLimit('org_1', 'media-mcp'),
    );

    expect(burst.every((result) => result.allowed)).toBe(true);
    expect(burst.every((result) => Number.isFinite(result.remaining))).toBe(true);

    const blocked = limiter.checkLimit('org_1', 'media-mcp');
    expect(blocked.allowed).toBe(false);
    expect(Number.isFinite(blocked.remaining)).toBe(true);
    expect(blocked.remaining).toBe(0);
    // 30 requests/minute => 0.5 token/second, so one token takes 2s to refill.
    expect(blocked.retryAfter).toBe(2_000);

    vi.setSystemTime(t0 + 2_000);
    expect(limiter.checkLimit('org_1', 'media-mcp').allowed).toBe(true);
  });

  it('meters each organization independently', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z').getTime());

    const limiter = createRateLimiter(MEDIA_MCP_RATE_LIMIT);
    for (let i = 0; i < MEDIA_MCP_RATE_LIMIT.clientBurstSize; i++) {
      expect(limiter.checkLimit('org_1', 'media-mcp').allowed).toBe(true);
    }
    expect(limiter.checkLimit('org_1', 'media-mcp').allowed).toBe(false);
    expect(limiter.checkLimit('org_2', 'media-mcp').allowed).toBe(true);
  });

  it('documents why the pre-fix { windowMs, maxRequests } options denied everything', () => {
    // Regression guard: the pinned RateLimitConfig has no windowMs/maxRequests,
    // so the bucket fields were undefined and the first request already failed.
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 30 } as any);
    const result = limiter.checkLimit('org_1', 'media-mcp');

    expect(result.allowed).toBe(false);
    expect(Number.isNaN(result.remaining)).toBe(true);
  });
});

describe('media MCP audit logger configuration (KAN-1418)', () => {
  it('uses finite buffering settings the pinned AuditLogger understands', () => {
    expect(MEDIA_MCP_AUDIT_CONFIG.retentionDays).toBeGreaterThan(0);
    expect(MEDIA_MCP_AUDIT_CONFIG.bufferSize).toBeGreaterThan(0);
    expect(MEDIA_MCP_AUDIT_CONFIG.flushInterval).toBeGreaterThan(0);
    expect(Number.isFinite(MEDIA_MCP_AUDIT_CONFIG.bufferSize)).toBe(true);
    expect(Number.isFinite(MEDIA_MCP_AUDIT_CONFIG.flushInterval)).toBe(true);
  });

  it('does not use the unsupported exporters/path shape that never flushed', () => {
    // Regression guard: { exporters: [...] } left bufferSize/flushInterval
    // undefined, so log() never flushed and the process had no flush timer.
    expect(MEDIA_MCP_AUDIT_CONFIG).not.toHaveProperty('exporters');
    expect(MEDIA_MCP_AUDIT_CONFIG).not.toHaveProperty('path');
  });
});
