import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import fs from 'fs';
import path from 'path';
import { ApiKeysController } from '@postmill-ai/backend/api/routes/api-keys.controller';
import {
  AbilityPolicy,
  CHECK_INTEGRATOR_POLICIES_KEY,
  CHECK_POLICIES_KEY,
} from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { PublicIntegrationsController } from './public.integrations.controller';
import { PublicAnalyticsV1Controller } from './public.analytics.v1.controller';

// ---------------------------------------------------------------------------
// KAN-1350 — public API entitlement coverage.
//
// Every route on the public v1 integrations controller is reached by API-key
// and OAuth callers. The analytics read parity waives READ-only policies for
// those credentials, so an API policy only protects them when its action is a
// non-read one (the routes below use Create, mirroring POST /public/v1/posts
// and GET /public/v1/social/:integration). Creating or rotating an API key is
// the same paid capability and carries the same non-read API policy.
//
// KAN-1609 adds the analytics surface: the dashboard consumes it with a
// session cookie on Starter orgs (`Sections.API` is false there), so the API
// entitlement is declared as an integrator-only policy on the mutating
// handlers. Reads stay on the documented read-parity posture.
// ---------------------------------------------------------------------------

interface RouteHandler {
  name: string;
  httpMethod: number;
  path: string | undefined;
  policies: AbilityPolicy[];
  integratorPolicies: AbilityPolicy[];
}

function routeHandlers(ctor: any): RouteHandler[] {
  const handlers: RouteHandler[] = [];
  for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
    if (name === 'constructor') continue;
    const handler = ctor.prototype[name];
    if (typeof handler !== 'function') continue;

    const httpMethod = Reflect.getMetadata(METHOD_METADATA, handler);
    if (httpMethod === undefined) continue;

    handlers.push({
      name,
      httpMethod,
      path: Reflect.getMetadata(PATH_METADATA, handler),
      policies: Reflect.getMetadata(CHECK_POLICIES_KEY, handler) || [],
      integratorPolicies:
        Reflect.getMetadata(CHECK_INTEGRATOR_POLICIES_KEY, handler) || [],
    });
  }
  return handlers;
}

function hasNonReadApiPolicy(handler: RouteHandler): boolean {
  return handler.policies.some(
    ([action, section]) =>
      section === Sections.API && action !== AuthorizationActions.Read
  );
}

// A regular @CheckPolicies API policy binds the dashboard cookie whatever its
// action is. The analytics read-parity waiver only applies to integrators, so a
// READ API policy still returns 402 for a Starter session cookie.
function hasAnyApiPolicy(handler: RouteHandler): boolean {
  return handler.policies.some(([, section]) => section === Sections.API);
}

function dashboardGateOffenders(handlers: RouteHandler[]): RouteHandler[] {
  return handlers.filter(hasAnyApiPolicy);
}

function hasIntegratorApiPolicy(handler: RouteHandler): boolean {
  return handler.integratorPolicies.some(
    ([action, section]) =>
      section === Sections.API && action !== AuthorizationActions.Read
  );
}

const MUTATING_METHODS = new Set<number>([
  RequestMethod.POST,
  RequestMethod.PUT,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
]);

// Controllers under the public v1 prefix. A new one must be added here so the
// entitlement decision is explicit rather than silently uncovered.
const PUBLIC_V1_CONTROLLERS = new Set<string>([
  // Every route below carries a non-read API policy (asserted below).
  'PublicIntegrationsController',
  // Documented analytics read parity + integrator-only mutation gate: reads are
  // ungated for header credentials, mutations require the API entitlement, and
  // the dashboard (session cookie) stays ungated on this surface.
  'PublicAnalyticsV1Controller',
]);

function discoverPublicV1ControllerNames(): string[] {
  const dir = path.resolve(__dirname);
  const names: string[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.controller.ts')) continue;
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    const matches = source.match(/^export class (\w+Controller)/gm);
    if (matches) {
      for (const match of matches) {
        names.push(match.replace(/^export class /, ''));
      }
    }
  }
  return names;
}

describe('public API entitlement coverage — KAN-1350', () => {
  it('every public v1 controller is categorized in this entitlement sweep', () => {
    const discovered = discoverPublicV1ControllerNames();
    const uncategorized = discovered.filter(
      (name) => !PUBLIC_V1_CONTROLLERS.has(name)
    );
    expect(
      uncategorized,
      'New public v1 controller(s) must be categorized: add the entitlement ' +
        'policy to every route, or explicitly document why it is exempt.'
    ).toEqual([]);
  });

  it('discovers the public v1 integrations routes', () => {
    const handlers = routeHandlers(PublicIntegrationsController);
    expect(handlers.length).toBeGreaterThan(15);
  });

  it('every public v1 integrations route declares a non-read API entitlement policy', () => {
    const offenders = routeHandlers(PublicIntegrationsController)
      .filter((handler) => !hasNonReadApiPolicy(handler))
      .map(
        (handler) =>
          `${RequestMethod[handler.httpMethod]} ${handler.path ?? ''} (${handler.name})`
      );

    expect(
      offenders,
      'Public v1 routes must carry @CheckPolicies([AuthorizationActions.Create, Sections.API]) ' +
        'so API-key/OAuth callers cannot bypass the plan entitlement. Add the decorator or, ' +
        'if the route is the documented analytics read-parity surface, move it to a separate ' +
        'controller and extend this exception deliberately.'
    ).toEqual([]);
  });

  it.each(['createKey', 'rotateKey'])(
    'requires the API entitlement to %s an API key',
    (method) => {
      const handler = routeHandlers(ApiKeysController).find(
        (route) => route.name === method
      );
      expect(handler, `${method} route not found`).toBeDefined();
      expect(hasNonReadApiPolicy(handler!)).toBe(true);
    }
  );

  it.each(['listKeys', 'revokeKey'])(
    'does not require the API entitlement to %s',
    (method) => {
      // Reading and revoking existing credentials must stay available so an org
      // that loses the entitlement can still inspect and clean up its keys.
      const handler = routeHandlers(ApiKeysController).find(
        (route) => route.name === method
      );
      expect(handler, `${method} route not found`).toBeDefined();
      expect(hasNonReadApiPolicy(handler!)).toBe(false);
    }
  );
});

describe('public analytics mutation entitlement coverage — KAN-1609', () => {
  const handlers = routeHandlers(PublicAnalyticsV1Controller);
  const mutating = handlers.filter((handler) =>
    MUTATING_METHODS.has(handler.httpMethod)
  );
  const reads = handlers.filter(
    (handler) => !MUTATING_METHODS.has(handler.httpMethod)
  );

  const describeRoute = (handler: RouteHandler) =>
    `${RequestMethod[handler.httpMethod]} ${handler.path ?? ''} (${handler.name})`;

  it('discovers the analytics surface', () => {
    expect(mutating.length).toBeGreaterThanOrEqual(10);
    expect(reads.length).toBeGreaterThan(15);
  });

  it('every mutating analytics route carries the integrator-only API policy', () => {
    const offenders = mutating
      .filter((handler) => !hasIntegratorApiPolicy(handler))
      .map(describeRoute);

    expect(
      offenders,
      'Mutating analytics routes must carry ' +
        '@CheckIntegratorPolicies([AuthorizationActions.Create, Sections.API]) so a ' +
        'Starter API-key/OAuth caller gets 402 without gating the dashboard.'
    ).toEqual([]);
  });

  it('never gates the dashboard with a regular API policy on analytics', () => {
    // A regular @CheckPolicies binds the session cookie for every action,
    // including READ: the read-parity waiver is integrator-only. The dashboard
    // consumes analytics on Starter orgs (Sections.API is false), so any
    // regular API policy would break it.
    const offenders = dashboardGateOffenders(handlers).map(describeRoute);

    expect(
      offenders,
      'Analytics routes must use @CheckIntegratorPolicies for the API ' +
        'entitlement; @CheckPolicies would break the dashboard on Starter.'
    ).toEqual([]);
  });

  it('flags a synthetic handler with a regular read API policy as a dashboard gate', () => {
    // Regression: the sweep used to look only for non-read API policies, so a
    // future @CheckPolicies([Read, API]) on a read analytics route went
    // unnoticed even though the guard returns 402 for a Starter cookie.
    const synthetic: RouteHandler = {
      name: 'syntheticOverview',
      httpMethod: RequestMethod.GET,
      path: 'overview',
      policies: [[AuthorizationActions.Read, Sections.API]],
      integratorPolicies: [],
    };

    expect(hasNonReadApiPolicy(synthetic)).toBe(false);
    expect(dashboardGateOffenders([synthetic])).toEqual([synthetic]);
  });

  it('keeps read analytics routes on the read-parity posture', () => {
    const offenders = reads
      .filter((handler) => hasIntegratorApiPolicy(handler))
      .map(describeRoute);

    expect(
      offenders,
      'Read analytics routes stay ungated for API-key/OAuth callers ' +
        '(documented read parity). Only mutations carry the API entitlement.'
    ).toEqual([]);
  });
});
