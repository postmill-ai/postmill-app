import { SetMetadata } from '@nestjs/common';
import { AuthorizationActions, Sections } from './permission.exception.class';

export const CHECK_POLICIES_KEY = 'check_policy';
export type AbilityPolicy = [AuthorizationActions, Sections];
export const CheckPolicies = (...handlers: AbilityPolicy[]) =>
  SetMetadata(CHECK_POLICIES_KEY, handlers);

// Policies that bind only public-API credentials (API key / pos_ OAuth token),
// never the dashboard session cookie. Some public routes are dual-consumed:
// `/public/v1/analytics/*` feeds both integrators and the in-app analytics
// pages, and the API entitlement must gate integrators without breaking the
// dashboard for plans that lack API access. A regular `@CheckPolicies` would
// bind both callers, so route authors use this decorator when the gate is
// credential-specific. Stamped auth source: PublicAuthMiddleware.
export const CHECK_INTEGRATOR_POLICIES_KEY = 'check_integrator_policy';
export const CheckIntegratorPolicies = (...handlers: AbilityPolicy[]) =>
  SetMetadata(CHECK_INTEGRATOR_POLICIES_KEY, handlers);
