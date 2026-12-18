import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { ExecutionContext, HttpStatus, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { PoliciesGuard } from '@postmill-ai/backend/services/auth/permissions/permissions.guard';
import { PermissionsService } from '@postmill-ai/backend/services/auth/permissions/permissions.service';
import {
  AbilityPolicy,
  CheckPolicies,
} from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { PublicAnalyticsV1Controller } from './public.analytics.v1.controller';

// ---------------------------------------------------------------------------
// KAN-1609 — acceptance tests for the analytics mutation gate.
//
// The real guard + the real handler metadata are exercised with the auth source
// PublicAuthMiddleware stamps:
//   - Starter API key / pos_ OAuth token → 402 on every analytics mutation.
//   - Starter dashboard session cookie → still allowed (dashboard parity).
//   - Pro header credential → allowed.
// ---------------------------------------------------------------------------

type RouteMethod = (...args: unknown[]) => unknown;

const MUTATING_METHODS = new Set<number>([
  RequestMethod.POST,
  RequestMethod.PUT,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
]);

// Production uses Nest's Reflector; `Reflect.getMetadata` is its only behavior
// the guard depends on for this test.
const reflector = {
  get: (key: string, target: any) => Reflect.getMetadata(key, target),
} as unknown as Reflector;

function buildContext(handler: RouteMethod, request: Record<string, unknown>) {
  return {
    getHandler: () => handler,
    getClass: () => PublicAnalyticsV1Controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

// A bare handler with optional regular @CheckPolicies metadata. Used to prove
// that a READ API policy on an analytics read route still gates the dashboard:
// the read-parity waiver only applies to API-key/OAuth integrators.
function syntheticReadHandler(...policies: AbilityPolicy[]): RouteMethod {
  const handler = () => undefined;
  if (policies.length) {
    CheckPolicies(...policies)(handler);
  }
  return handler;
}

function buildAbility(grants: Array<[AuthorizationActions, Sections]>) {
  return {
    can: (action: AuthorizationActions, section: Sections) =>
      grants.some(([a, s]) => a === action && s === section),
  };
}

function mutatingHandlers(): Array<[string, RouteMethod]> {
  const routes: Array<[string, RouteMethod]> = [];
  for (const name of Object.getOwnPropertyNames(
    PublicAnalyticsV1Controller.prototype,
  )) {
    if (name === 'constructor') continue;
    const handler = PublicAnalyticsV1Controller.prototype[name] as
      RouteMethod | undefined;
    if (typeof handler !== 'function') continue;
    const httpMethod = Reflect.getMetadata(METHOD_METADATA, handler);
    if (httpMethod === undefined) continue;
    if (!MUTATING_METHODS.has(httpMethod)) continue;
    routes.push([name, handler]);
  }
  return routes;
}

const routes = mutatingHandlers();
const org = { id: 'org-1', createdAt: new Date(), users: [] };
const path = (name: string) => `/public/v1/analytics/${name}`;

function guardFor(ability: Array<[AuthorizationActions, Sections]>): {
  guard: PoliciesGuard;
  check: ReturnType<typeof vi.fn>;
} {
  const check = vi.fn().mockResolvedValue(buildAbility(ability));
  const guard = new PoliciesGuard(reflector, {
    check,
  } as unknown as PermissionsService);
  return { guard, check };
}

describe('analytics mutation entitlement — KAN-1609', () => {
  it('discovers every mutating analytics route', () => {
    expect(routes.map(([name]) => name).sort()).toEqual(
      [
        'addWatchlistEntry',
        'createAlertRule',
        'deleteAlertRule',
        'deleteWatchlistEntry',
        'dismissAnomaly',
        'disableShare',
        'mintShare',
        'narrate',
        'refreshChannel',
        'updateAlertRule',
        'updateWatchlistEntry',
      ].sort(),
    );
  });

  it.each(routes)(
    'a Starter API key gets 402 on %s',
    async (_name, handler) => {
      // Starter grants no API entitlement; the check returns an ability with
      // no matching grants.
      const { guard, check } = guardFor([]);

      const err = await guard
        .canActivate(
          buildContext(handler, {
            path: path(_name),
            authSource: 'api-key',
            org,
          }),
        )
        .catch((e) => e);

      expect(err).toBeInstanceOf(SubscriptionException);
      expect(err.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
      expect(check).toHaveBeenCalledTimes(1);
    },
  );

  it.each(routes)(
    'a Starter pos_ OAuth token gets 402 on %s',
    async (_name, handler) => {
      const { guard, check } = guardFor([]);

      const err = await guard
        .canActivate(
          buildContext(handler, {
            path: path(_name),
            authSource: 'oauth',
            org,
          }),
        )
        .catch((e) => e);

      expect(err).toBeInstanceOf(SubscriptionException);
      expect(err.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
      expect(check).toHaveBeenCalledTimes(1);
    },
  );

  it.each(routes)(
    'a Starter dashboard cookie is still allowed on %s',
    async (_name, handler) => {
      // Grant the route-specific policies (e.g. the competitors limit on
      // POST /watchlist) so this test isolates the API entitlement: the
      // dashboard is never evaluated against Sections.API on this surface.
      const { guard, check } = guardFor([
        [AuthorizationActions.Create, Sections.COMPETITORS],
      ]);

      await expect(
        guard.canActivate(
          buildContext(handler, {
            path: path(_name),
            authSource: 'cookie',
            org,
          }),
        ),
      ).resolves.toBe(true);

      const requested = check.mock.calls.flatMap((call) => call[3]);
      expect(requested).not.toContainEqual([
        AuthorizationActions.Create,
        Sections.API,
      ]);
    },
  );

  it.each(routes)('a Pro API key is allowed on %s', async (_name, handler) => {
    const { guard, check } = guardFor([
      [AuthorizationActions.Create, Sections.API],
      [AuthorizationActions.Create, Sections.COMPETITORS],
    ]);

    await expect(
      guard.canActivate(
        buildContext(handler, {
          path: path(_name),
          authSource: 'api-key',
          org,
        }),
      ),
    ).resolves.toBe(true);

    expect(check).toHaveBeenCalledTimes(1);
  });

  it.each(routes)(
    'a Pro dashboard cookie is allowed on %s',
    async (_name, handler) => {
      const { guard, check } = guardFor([
        [AuthorizationActions.Create, Sections.API],
        [AuthorizationActions.Create, Sections.COMPETITORS],
      ]);

      await expect(
        guard.canActivate(
          buildContext(handler, {
            path: path(_name),
            authSource: 'cookie',
            org,
          }),
        ),
      ).resolves.toBe(true);

      // The API entitlement is integrator-only: it is never requested for the
      // dashboard, even when the plan grants it.
      const requested = check.mock.calls.flatMap((call) => call[3]);
      expect(requested).not.toContainEqual([
        AuthorizationActions.Create,
        Sections.API,
      ]);
    },
  );

  it('a Starter API key is blocked by the API entitlement, not the competitors cap, on POST /watchlist', async () => {
    // `POST /watchlist` also carries a regular competitors limit. Grant it so
    // the 402 is unambiguously the integrator-only API policy, not the route's
    // existing billing policy.
    const handler = routes.find(
      ([name]) => name === 'addWatchlistEntry'
    )?.[1];
    expect(handler).toBeDefined();
    const { guard, check } = guardFor([
      [AuthorizationActions.Create, Sections.COMPETITORS],
    ]);

    const err = await guard
      .canActivate(
        buildContext(handler!, {
          path: '/public/v1/analytics/watchlist',
          authSource: 'api-key',
          org,
        }),
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(SubscriptionException);
    expect(err.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
    expect(err.getResponse()).toEqual({
      section: Sections.API,
      action: AuthorizationActions.Create,
      message:
        'The developer API is not included in your plan. Please upgrade your subscription to enable API access.',
    });
    expect(check.mock.calls[0][3]).toEqual(
      expect.arrayContaining([
        [AuthorizationActions.Create, Sections.API],
      ]),
    );
  });

  it('a regular read API policy would gate a Starter dashboard cookie', async () => {
    // Guards the metadata sweeper: @CheckPolicies([Read, API]) must not be used
    // on the analytics reads, because it binds the cookie caller too.
    const handler = syntheticReadHandler([
      AuthorizationActions.Read,
      Sections.API,
    ]);
    const { guard, check } = guardFor([]);

    const err = await guard
      .canActivate(
        buildContext(handler, {
          path: '/public/v1/analytics/overview',
          authSource: 'cookie',
          org,
        }),
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(SubscriptionException);
    expect(err.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('allows a Starter dashboard cookie when no regular API policy is present', async () => {
    const handler = syntheticReadHandler();
    const { guard, check } = guardFor([]);

    await expect(
      guard.canActivate(
        buildContext(handler, {
          path: '/public/v1/analytics/overview',
          authSource: 'cookie',
          org,
        }),
      ),
    ).resolves.toBe(true);

    expect(check).not.toHaveBeenCalled();
  });
});
