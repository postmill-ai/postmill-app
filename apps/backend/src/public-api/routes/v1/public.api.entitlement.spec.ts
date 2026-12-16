import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import fs from 'fs';
import path from 'path';
import { ApiKeysController } from '@postmill-ai/backend/api/routes/api-keys.controller';
import {
  AbilityPolicy,
  CHECK_POLICIES_KEY,
} from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { PublicIntegrationsController } from './public.integrations.controller';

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
// Analytics stays intentionally exempt: the dashboard consumes it with a
// session cookie on Starter orgs (`Sections.API` is false there), so gating
// those handlers would break the in-app analytics surface.
// ---------------------------------------------------------------------------

interface RouteHandler {
  name: string;
  httpMethod: number;
  path: string | undefined;
  policies: AbilityPolicy[];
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

// Controllers under the public v1 prefix. A new one must be added here so the
// entitlement decision is explicit rather than silently uncovered.
const PUBLIC_V1_CONTROLLERS = new Set<string>([
  // Every route below carries a non-read API policy (asserted below).
  'PublicIntegrationsController',
  // Documented analytics read parity. The dashboard consumes this surface with
  // a session cookie on Starter orgs, where Sections.API is false, so gating it
  // would break the in-app analytics pages.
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
