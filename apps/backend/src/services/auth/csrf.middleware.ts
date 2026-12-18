import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { getCookieUrlFromDomain } from '@postmill-ai/helpers/subdomain/subdomain.management';
import { isNotSecuredDev } from '@postmill-ai/helpers/utils/not.secured';
import * as crypto from 'crypto';

const CSRF_COOKIE = 'csrf_token';
const CSRF_HEADER = 'x-csrf-token';
const UNSAFE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * Double-submit check shared by the authenticated-controller CSRF middleware and
 * routes that authenticate with a cookie other than `auth` (e.g. `/auth/refresh`).
 * Constant-time compare so cookie/header equality does not leak through timing.
 */
export function hasValidCsrfToken(req: Request): boolean {
  const csrfCookie = req.cookies?.[CSRF_COOKIE];
  const csrfHeader = req.headers?.[CSRF_HEADER] as string | undefined;

  return (
    typeof csrfCookie === 'string' &&
    typeof csrfHeader === 'string' &&
    csrfCookie.length === csrfHeader.length &&
    crypto.timingSafeEqual(Buffer.from(csrfCookie), Buffer.from(csrfHeader))
  );
}

@Injectable()
export class CsrfMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    // Only enforce CSRF for unsafe methods
    if (!UNSAFE_METHODS.includes(req.method.toUpperCase())) {
      next();
      return;
    }

    // Determine auth source: only enforce when auth came from cookie
    const authFromCookie = !!req.cookies?.auth;
    const authFromHeader = !!req.headers?.auth;
    // The public API authenticates header credentials via `Authorization`
    // (API key or OAuth bearer) in PublicAuthMiddleware, which runs first and
    // stamps `authSource`. An ambient dashboard `auth` cookie must not force
    // CSRF proof on a request that selected a header credential instead.
    const authSource = (req as Request & { authSource?: string }).authSource;
    const authFromPublicHeader =
      authSource === 'api-key' || authSource === 'oauth';

    // Exempt: header/API-key/OAuth auth, or no cookie auth. Body fields are NOT
    // an auth source — no CSRF-covered route authenticates via body
    // (`auth.middleware` reads only headers.auth || cookies.auth and public
    // routes use PublicAuthMiddleware; the sole body-`jwt` consumer is a
    // no-auth route), and the frontend always attaches `x-csrf-token`.
    if (!authFromCookie || authFromHeader || authFromPublicHeader) {
      next();
      return;
    }

    // Validate CSRF token with a constant-time compare to avoid leaking
    // cookie/header equality through timing side channels.
    if (!hasValidCsrfToken(req)) {
      res.status(403).json({ error: 'Invalid or missing CSRF token' });
      return;
    }

    next();
  }
}

export function issueCsrfToken(res: Response) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const token = require('crypto').randomBytes(32).toString('hex');
  res.cookie(CSRF_COOKIE, token, {
    domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    // NOT_SECURED relaxes cookie flags ONLY in development (same re-guard as
    // auth.controller.ts) — a stray prod NOT_SECURED must not strip Secure/sameSite.
    ...(!isNotSecuredDev(process.env)
      ? {
          secure: true,
          sameSite: 'none',
        }
      : {}),
    httpOnly: false, // must be readable by JavaScript
    expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30), // 30 days
  });
  return token;
}
