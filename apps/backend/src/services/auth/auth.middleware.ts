import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { AuthContextResolver } from '@postmill-ai/nestjs-libraries/auth/auth-context.resolver';
import { getCookieUrlFromDomain } from '@postmill-ai/helpers/subdomain/subdomain.management';
import { HttpForbiddenException } from '@postmill-ai/nestjs-libraries/services/exception.filter';
import { issueCsrfToken } from '@postmill-ai/backend/services/auth/csrf.middleware';

export const removeAuth = (res: Response) => {
  res.cookie('auth', '', {
    domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    // NOT_SECURED relaxes cookie flags ONLY in development (same re-guard as
    // auth.controller.ts) — a stray prod NOT_SECURED must not strip Secure/sameSite.
    ...(!process.env.NOT_SECURED || process.env.NODE_ENV !== 'development'
      ? {
          secure: true,
          httpOnly: true,
          sameSite: 'none',
        }
      : {}),
    expires: new Date(0),
    maxAge: -1,
  });
  res.header('logout', 'true');
};

const NO_WORKSPACE_ROUTES = new Set([
  '/user/organizations',
  '/user/join-org',
  '/user/logout',
]);

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  constructor(private _authContextResolver: AuthContextResolver) {}

  async use(req: Request, res: Response, next: NextFunction) {
    const auth = req.headers.auth || req.cookies.auth;
    if (!auth) {
      removeAuth(res);
      throw new HttpForbiddenException();
    }

    const result = await this._authContextResolver.resolve({
      jwt: auth as string,
      showOrgId: req.cookies.showorg || req.headers.showorg,
      impersonateOrgUserId: req.cookies.impersonate || req.headers.impersonate,
    });

    if (result.ok === false) {
      if (result.reason === 'no_org') {
        if (NO_WORKSPACE_ROUTES.has(req.path)) {
          // @ts-expect-error
          req.user = result.user;
          // @ts-expect-error
          req.actorUser = result.user;
          next();
          return;
        }
        res.status(403).json({
          statusCode: 403,
          error: 'NO_WORKSPACE',
          message: 'Your account is not a member of an active workspace',
        });
        return;
      }
      removeAuth(res);
      throw new HttpForbiddenException();
    }

    const { user, actor, org, impersonated, sessionId } = result.context;

    // @ts-expect-error
    req.user = user;
    // @ts-expect-error
    req.actorUser = actor;
    // @ts-expect-error
    req.org = org;

    if (impersonated) {
      // Super-admin impersonation stops here: do not re-issue a JWT for the
      // impersonated user (that would replace the admin's own session cookie).
      next();
      return;
    }

    // Sliding re-issue preserves the session binding. Legacy unbound tokens are
    // left to their existing expiry instead of being renewed without a session.
    // Only the HTTP middleware re-issues; sockets do not.
    const expMs = result.context.expiresAt;
    if (
      sessionId &&
      expMs &&
      expMs * 1000 - Date.now() < 7 * 24 * 60 * 60 * 1000
    ) {
      const newJwt = AuthService.signJWT({ ...user, sid: sessionId });
      res.cookie('auth', newJwt, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        // Dev-only NOT_SECURED relaxation, same as removeAuth above.
        ...(!process.env.NOT_SECURED || process.env.NODE_ENV !== 'development'
          ? {
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
      });
      issueCsrfToken(res);
    }

    next();
  }
}
