import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PoliciesGuard } from './permissions.guard';
import { PermissionsService } from './permissions.service';
import {
  AbilityPolicy,
  CHECK_INTEGRATOR_POLICIES_KEY,
  CHECK_POLICIES_KEY,
} from './permissions.ability';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from './permission.exception.class';

interface MockPermissionsService {
  check: ReturnType<typeof vi.fn>;
}

function buildContext(request: Record<string, unknown>): ExecutionContext {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;
}

function buildAbility(grants: Array<[AuthorizationActions, Sections]>) {
  return {
    can: (action: AuthorizationActions, section: Sections) =>
      grants.some(([a, s]) => a === action && s === section),
  };
}

// The guard reads two metadata keys. Route policies bind every caller;
// integrator policies bind only API-key / pos_ OAuth callers.
function mockPolicies(
  reflector: Reflector,
  policies?: AbilityPolicy[],
  integratorPolicies?: AbilityPolicy[]
) {
  (reflector.get as ReturnType<typeof vi.fn>).mockImplementation(
    (key: string) => {
      if (key === CHECK_POLICIES_KEY) return policies;
      if (key === CHECK_INTEGRATOR_POLICIES_KEY) return integratorPolicies;
      return undefined;
    }
  );
}

describe('PoliciesGuard', () => {
  let reflector: Reflector;
  let permissionsService: MockPermissionsService;
  let guard: PoliciesGuard;

  beforeEach(() => {
    reflector = {
      get: vi.fn(),
    } as unknown as Reflector;
    permissionsService = {
      check: vi.fn(),
    };
    guard = new PoliciesGuard(
      reflector,
      permissionsService as unknown as PermissionsService
    );
  });

  it('allows requests with no @CheckPolicies metadata', async () => {
    mockPolicies(reflector);
    const result = await guard.canActivate(
      buildContext({ path: '/user/foo', org: { id: 'o1', createdAt: new Date() } })
    );
    expect(result).toBe(true);
    expect(permissionsService.check).not.toHaveBeenCalled();
  });

  it.each(['api-key', 'oauth'])(
    'bypasses read-only entitlement policies for public-API integrator auth (%s)',
    async (authSource) => {
      // Stamped by PublicAuthMiddleware — the documented analytics read parity
      // carries no entitlement gate for header credentials.
      mockPolicies(reflector, [
        [AuthorizationActions.Read, Sections.ADMIN],
      ]);

      const result = await guard.canActivate(
        buildContext({ path: '/public/v1/analytics/share', authSource }),
      );

      expect(result).toBe(true);
      expect(permissionsService.check).not.toHaveBeenCalled();
    }
  );

  it.each(['api-key', 'oauth'])(
    'enforces Create entitlement policies for public-API integrator auth (%s)',
    async (authSource) => {
      // KAN-1045: the analytics read parity must not waive POST /public/v1/posts
      // (API plan entitlement + monthly post quota) for API-key/OAuth callers.
      const policies: Array<[AuthorizationActions, Sections]> = [
        [AuthorizationActions.Create, Sections.API],
        [AuthorizationActions.Create, Sections.POSTS_PER_MONTH],
      ];
      mockPolicies(reflector, policies);
      permissionsService.check.mockResolvedValue(buildAbility([]));

      await expect(
        guard.canActivate(
          buildContext({
            path: '/public/v1/posts',
            authSource,
            org: { id: 'o1', createdAt: new Date(), users: [] },
          })
        )
      ).rejects.toThrow(SubscriptionException);

      expect(permissionsService.check).toHaveBeenCalledTimes(1);
      expect(permissionsService.check.mock.calls[0][3]).toEqual(policies);
    }
  );

  it.each(['api-key', 'oauth'])(
    'does not bypass a mix of read and Create policies for integrator auth (%s)',
    async (authSource) => {
      mockPolicies(reflector, [
        [AuthorizationActions.Read, Sections.ADMIN],
        [AuthorizationActions.Create, Sections.API],
      ]);
      permissionsService.check.mockResolvedValue(
        buildAbility([[AuthorizationActions.Read, Sections.ADMIN]])
      );

      await expect(
        guard.canActivate(
          buildContext({
            path: '/public/v1/posts',
            authSource,
            org: { id: 'o1', createdAt: new Date(), users: [] },
          })
        )
      ).rejects.toThrow(SubscriptionException);

      expect(permissionsService.check).toHaveBeenCalled();
    }
  );

  it.each(['api-key', 'oauth'])(
    'allows Create entitlement policies when the plan grants them (%s)',
    async (authSource) => {
      const policies: Array<[AuthorizationActions, Sections]> = [
        [AuthorizationActions.Create, Sections.API],
        [AuthorizationActions.Create, Sections.POSTS_PER_MONTH],
      ];
      mockPolicies(reflector, policies);
      permissionsService.check.mockResolvedValue(buildAbility(policies));

      await expect(
        guard.canActivate(
          buildContext({
            path: '/public/v1/posts',
            authSource,
            org: { id: 'o1', createdAt: new Date(), users: [] },
          })
        )
      ).resolves.toBe(true);

      expect(permissionsService.check).toHaveBeenCalledTimes(1);
    }
  );

  // KAN-1609: `/public/v1/analytics/*` mutations are shared by the dashboard
  // (session cookie) and integrators. The dashboard must stay ungated on plans
  // without API access, so the API entitlement is declared as an
  // integrator-only policy and binds header credentials only.
  it.each(['api-key', 'oauth'])(
    'enforces integrator-only policies for public-API integrator auth (%s)',
    async (authSource) => {
      const integratorPolicies: AbilityPolicy[] = [
        [AuthorizationActions.Create, Sections.API],
      ];
      mockPolicies(reflector, undefined, integratorPolicies);
      permissionsService.check.mockResolvedValue(buildAbility([]));

      await expect(
        guard.canActivate(
          buildContext({
            path: '/public/v1/analytics/alert-rules',
            authSource,
            org: { id: 'o1', createdAt: new Date(), users: [] },
          })
        )
      ).rejects.toThrow(SubscriptionException);

      expect(permissionsService.check.mock.calls[0][3]).toEqual(
        integratorPolicies
      );
    }
  );

  it.each(['api-key', 'oauth'])(
    'allows integrator-only policies when the plan grants them (%s)',
    async (authSource) => {
      const integratorPolicies: AbilityPolicy[] = [
        [AuthorizationActions.Create, Sections.API],
      ];
      mockPolicies(reflector, undefined, integratorPolicies);
      permissionsService.check.mockResolvedValue(
        buildAbility(integratorPolicies)
      );

      await expect(
        guard.canActivate(
          buildContext({
            path: '/public/v1/analytics/alert-rules',
            authSource,
            org: { id: 'o1', createdAt: new Date(), users: [] },
          })
        )
      ).resolves.toBe(true);
    }
  );

  it.each(['api-key', 'oauth'])(
    'does not let a regular read policy waive the integrator-only gate (%s)',
    async (authSource) => {
      // A route can carry both kinds: e.g. a read-parity policy plus an
      // integrator-only write gate. The read-only waiver applies to the whole
      // merged list, so it must not short-circuit when a non-read integrator
      // policy is present.
      const routePolicies: AbilityPolicy[] = [
        [AuthorizationActions.Read, Sections.COMPETITORS],
      ];
      const integratorPolicies: AbilityPolicy[] = [
        [AuthorizationActions.Create, Sections.API],
      ];
      mockPolicies(reflector, routePolicies, integratorPolicies);
      permissionsService.check.mockResolvedValue(buildAbility(routePolicies));

      const err = await guard
        .canActivate(
          buildContext({
            path: '/public/v1/analytics/watchlist',
            authSource,
            org: { id: 'o1', createdAt: new Date(), users: [] },
          })
        )
        .catch((e) => e);

      expect(err).toBeInstanceOf(SubscriptionException);
      expect(err.getResponse()).toEqual({
        section: Sections.API,
        action: AuthorizationActions.Create,
        message:
          'The developer API is not included in your plan. Please upgrade your subscription to enable API access.',
      });
      expect(permissionsService.check.mock.calls[0][3]).toEqual([
        ...routePolicies,
        ...integratorPolicies,
      ]);
    }
  );

  it('ignores integrator-only policies for dashboard cookie sessions', async () => {
    mockPolicies(reflector, undefined, [
      [AuthorizationActions.Create, Sections.API],
    ]);

    const result = await guard.canActivate(
      buildContext({
        path: '/public/v1/analytics/alert-rules',
        authSource: 'cookie',
        org: { id: 'o1', createdAt: new Date() },
      })
    );

    expect(result).toBe(true);
    expect(permissionsService.check).not.toHaveBeenCalled();
  });

  it('still enforces entitlement policies for dashboard cookie sessions', async () => {
    mockPolicies(reflector, [
      [AuthorizationActions.Read, Sections.ADMIN],
    ]);
    permissionsService.check.mockResolvedValue(buildAbility([]));

    await expect(
      guard.canActivate(
        buildContext({
          path: '/public/v1/analytics/share',
          authSource: 'cookie',
          org: { id: 'o1', createdAt: new Date() },
        })
      )
    ).rejects.toThrow();
    expect(permissionsService.check).toHaveBeenCalled();
  });

  it('allows when the ability grants the requested policy', async () => {
    mockPolicies(reflector, [
      [AuthorizationActions.Read, Sections.ADMIN],
    ]);
    permissionsService.check.mockResolvedValue(
      buildAbility([[AuthorizationActions.Read, Sections.ADMIN]])
    );

    const result = await guard.canActivate(
      buildContext({
        path: '/user/oauth-app',
        org: { id: 'o1', createdAt: new Date() },
      })
    );

    expect(result).toBe(true);
  });

  // AUTH-01 acceptance: a non-admin org member must no longer pass a
  // Sections.ADMIN billing policy check. The unconditional grant was removed
  // from PermissionsService.check, so the ability returned for a normal member
  // cannot Read Sections.ADMIN, and PoliciesGuard must throw SubscriptionException
  // (HTTP 402) rather than letting the request through.
  it('throws SubscriptionException (402) for a non-admin member on Sections.ADMIN policy', async () => {
    mockPolicies(reflector, [
      [AuthorizationActions.Read, Sections.ADMIN],
    ]);
    permissionsService.check.mockResolvedValue(
      buildAbility([
        [AuthorizationActions.Create, Sections.POSTS_PER_MONTH],
        [AuthorizationActions.Read, Sections.CHANNEL],
      ])
    );

    await expect(
      guard.canActivate(
        buildContext({
          path: '/user/oauth-app',
          org: { id: 'o1', createdAt: new Date() },
        })
      )
    ).rejects.toThrow(SubscriptionException);

    const checkCall = permissionsService.check.mock.calls[0];
    expect(checkCall[3]).toEqual([[AuthorizationActions.Read, Sections.ADMIN]]);
  });

  it('passes a video render idempotency key into the entitlement check', async () => {
    (reflector.get as ReturnType<typeof vi.fn>).mockReturnValue([
      [AuthorizationActions.Create, Sections.VIDEO_EXPORTS],
    ]);
    permissionsService.check.mockResolvedValue(
      buildAbility([[AuthorizationActions.Create, Sections.VIDEO_EXPORTS]])
    );

    await guard.canActivate(buildContext({
      path: '/media/designs/render-video',
      body: { idempotencyKey: 'output-attempt-1' },
      org: { id: 'o1', createdAt: new Date() },
    }));

    expect(permissionsService.check.mock.calls[0][5]).toBe('output-attempt-1');
  });

  it('does not throw ForbiddenException for a failed policy check', async () => {
    mockPolicies(reflector, [
      [AuthorizationActions.Read, Sections.ADMIN],
    ]);
    permissionsService.check.mockResolvedValue(buildAbility([]));

    let thrown: Error | undefined;
    try {
      await guard.canActivate(
        buildContext({
          path: '/user/oauth-app',
          org: { id: 'o1', createdAt: new Date() },
        })
      );
    } catch (err) {
      thrown = err as Error;
    }

    expect(thrown).toBeInstanceOf(SubscriptionException);
    expect(thrown).not.toBeInstanceOf(ForbiddenException);
  });
});
