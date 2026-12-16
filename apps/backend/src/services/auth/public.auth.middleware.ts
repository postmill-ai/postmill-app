import { HttpStatus, Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { OAuthService } from '@postmill-ai/nestjs-libraries/database/prisma/oauth/oauth.service';
import { ApiKeysService } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-keys.service';
import { resolveApiKeyRole } from '@postmill-ai/nestjs-libraries/database/prisma/api-keys/api-key.membership';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { HttpForbiddenException } from '@postmill-ai/nestjs-libraries/services/exception.filter';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';
import * as crypto from 'crypto';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';

// How the caller authenticated on the public API. Stamped on the request so
// downstream guards can apply the right policy posture:
// - 'api-key' / 'oauth' → integrators: throttled; RBAC uses the granting user's
//   current organization permissions, while billing policy enforcement follows
//   PoliciesGuard (read-only analytics parity is waived, mutations and the public
//   v1 API entitlement are enforced).
// - 'cookie' → dashboard session: RBAC + entitlement enforced exactly as on
//   the app routes, mutations protected by CsrfMiddleware.
export type PublicAuthSource = 'api-key' | 'oauth' | 'cookie';

// Public GET routes that are writes in disguise: they start a flow, persist
// state, or otherwise mutate the organization. OAuth clients must hold the
// write scope for these exactly as for a mutating verb. API keys have no
// scopes, so this only narrows OAuth grants. Keep this list in sync with the
// controllers mounted behind PublicAuthMiddleware in public.api.module.ts.
const WRITE_LIKE_GET_ROUTES: RegExp[] = [
  // GET /public/v1/social/:integration starts a channel OAuth connect flow and
  // stores the connect/reconnect state; completing consent adds or reconnects
  // a channel on the organization.
  // Case-insensitive: Express matches routes case-insensitively by default, so
  // the middleware must recognise the same paths the router does.
  /^\/public\/v1\/social\/[^/]+\/?$/i,
];

// Writes are mutating verbs plus the GET routes above. Express routes HEAD to
// the matching GET handler, so HEAD on a write-like GET can start the flow too.
// OPTIONS is a preflight and never reaches the handler.
function isWriteRequest(req: Request): boolean {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') return false;
  if (!['GET', 'HEAD'].includes(method)) return true;

  let pathname = req.path || '';
  if (!pathname) {
    pathname = (req.originalUrl || req.url || '').split('?')[0];
  }
  // Match the raw and the decoded path. Express matches the raw path, so a
  // caller can hide a segment separator behind an escape (`%2F`); testing the
  // raw path as well keeps this check fail-closed for those spellings.
  const candidates = [pathname];
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded !== pathname) candidates.push(decoded);
  } catch {
    // Malformed escapes cannot match a registered route; use the raw path.
  }
  return WRITE_LIKE_GET_ROUTES.some((route) =>
    candidates.some((candidate) => route.test(candidate))
  );
}

// RFC 7235 auth-schemes are case-insensitive. The published OpenAPI contract
// declares an HTTP bearer scheme, so generated clients present OAuth access
// tokens as `Authorization: Bearer pos_...`; the human docs also allow the raw
// header form. Strip the scheme (when present) and resolve the credential the
// same way in both cases, for API keys as well as OAuth tokens.
const BEARER_SCHEME = /^Bearer[ \t]+/i;

const stripBearerScheme = (header: string): string =>
  header.replace(BEARER_SCHEME, '').trim();

@Injectable()
export class PublicAuthMiddleware implements NestMiddleware {
  constructor(
    private _oauthService: OAuthService,
    private _apiKeysService: ApiKeysService,
    private _authContextResolver: AuthContextResolver
  ) {}
  async use(req: Request, res: Response, next: NextFunction) {
    const auth = (req.headers.authorization ||
      req.headers.Authorization) as string;

    // Dual auth: no Authorization header → fall back to the dashboard's
    // session cookie (the public API is the ONE API — the app consumes it too).
    if (!auth) {
      return this.useCookieSession(req, res, next);
    }
    try {
      const credential = stripBearerScheme(auth);
      if (credential.startsWith('pos_')) {
        const authorization =
          await this._oauthService.getOrgByOAuthToken(credential);
        if (!authorization) {
          res
            .status(HttpStatus.UNAUTHORIZED)
            .json({ msg: 'Invalid OAuth token' });
          return;
        }

        const org = authorization.organization;
        // Billing gate: a public credential only authorizes a LIVE subscription,
        // not merely a non-null relation. Soft-deleted, grace-lapsed and
        // past-cancelAt rows all stay in the database after teardown; without
        // this check an unrevoked key/token outlives the paid entitlement.
        if (billingEnabled() && !isSubscriptionLive(org.subscription)) {
          res
            .status(HttpStatus.UNAUTHORIZED)
            .json({ msg: 'No subscription found' });
          return;
        }

        // 1.1: enforce the consented OAuth scopes instead of granting blanket
        // SUPERADMIN. Reject writes — mutating HTTP verbs AND the GET routes
        // that mutate state (see WRITE_LIKE_GET_ROUTES) — when the token was
        // not granted the write scope.
        const scopes = (authorization.scope || '')
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (isWriteRequest(req) && !scopes.includes('mcp:posts:write')) {
          res.status(HttpStatus.FORBIDDEN).json({
            msg: 'Insufficient OAuth scope: mcp:posts:write required',
          });
          return;
        }

        // Map the pos_ token to the granting user's ACTUAL org role (mirror the
        // API-key branch) — never hard-code SUPERADMIN. Fail closed when the
        // granting membership is gone or disabled: OAuthService already
        // enforces this, and keeping the check here means a future caller that
        // bypasses that service still cannot fall back to a synthetic role.
        const oauthUserOrg = authorization.user?.organizations?.find(
          (o) => o.organizationId === authorization.organizationId
        );
        if (!oauthUserOrg || oauthUserOrg.disabled) {
          res
            .status(HttpStatus.UNAUTHORIZED)
            .json({ msg: 'Invalid OAuth token' });
          return;
        }
        const oauthRoleKey = oauthUserOrg.roleRef?.key ?? 'member';

        // @ts-ignore
        req.oauthScopes = scopes;
        // @ts-ignore
        req.authSource = 'oauth' satisfies PublicAuthSource;
        // @ts-ignore
        req.user = authorization.user;
        // @ts-ignore
        req.org = {
          ...org,
          users: [
            {
              roleId: oauthUserOrg?.roleId ?? undefined,
              roleRef: oauthUserOrg?.roleRef ?? undefined,
              users: { role: oauthRoleKey },
            },
          ],
        };
        // The pos_ token was granted by a specific user. Stamp it like the
        // API-key path so public routes (e.g. async media jobs) can attribute
        // the request to its initiator.
        // @ts-ignore
        req.user = authorization.user;
      } else {
        const hash = crypto.createHash('sha256').update(credential).digest('hex');
        const apiKey = await this._apiKeysService.findActiveByHash(hash);
        if (!apiKey) {
          res
            .status(HttpStatus.UNAUTHORIZED)
            .json({ msg: 'Invalid API key' });
          return;
        }

        if (billingEnabled() && !isSubscriptionLive(apiKey.organization.subscription)) {
          res
            .status(HttpStatus.UNAUTHORIZED)
            .json({ msg: 'No subscription found' });
          return;
        }

        const userOrg = apiKey.user.organizations?.find(
          (o) => o.organizationId === apiKey.organizationId,
        );
        // Fail closed: no enabled membership in the key's own org means the
        // credential no longer grants an organization context. Never synthesize
        // a member/owner role for a removed or seat-disabled member.
        const roleKey = resolveApiKeyRole(apiKey);
        if (!userOrg || !roleKey) {
          res
            .status(HttpStatus.UNAUTHORIZED)
            .json({ msg: 'Invalid API key' });
          return;
        }
        // @ts-ignore
        req.authSource = 'api-key' satisfies PublicAuthSource;
        // @ts-ignore
        req.org = {
          ...apiKey.organization,
          users: [{ roleId: userOrg.roleId ?? undefined, users: { role: roleKey } }],
        };
        // @ts-ignore
        req.user = apiKey.user;

        this._apiKeysService.touchLastUsed(apiKey.id, apiKey.organizationId).catch(() => {});
      }
    } catch (err) {
      throw new HttpForbiddenException();
    }
    next();
  }

  // Dashboard session path: same JWT cookie the app API's AuthMiddleware
  // validates, resolved through the same AuthContextResolver (showorg /
  // impersonate honored). Sliding JWT re-issue stays with the app API — the
  // dashboard always calls app routes alongside, which refresh the session.
  private async useCookieSession(req: Request, res: Response, next: NextFunction) {
    const cookie = req.cookies?.auth;
    if (!cookie) {
      res
        .status(HttpStatus.UNAUTHORIZED)
        .json({ msg: 'No credentials found' });
      return;
    }

    const result = await this._authContextResolver.resolve({
      jwt: cookie,
      showOrgId: req.cookies.showorg || req.headers.showorg,
      impersonateOrgUserId: req.cookies.impersonate || req.headers.impersonate,
    });

    if (!result.ok) {
      res.status(HttpStatus.UNAUTHORIZED).json({ msg: 'Invalid session' });
      return;
    }

    // @ts-ignore
    req.user = result.context.user;
    // @ts-ignore
    req.actorUser = result.context.actor;
    // @ts-ignore
    req.org = result.context.org;
    // @ts-ignore
    req.authSource = 'cookie' satisfies PublicAuthSource;
    next();
  }
}
