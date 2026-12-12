import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { hasValidCsrfToken } from '@postmill-ai/backend/services/auth/csrf.middleware';

// `/auth/refresh` cannot live in `authenticatedController`: AuthMiddleware would
// require a live `auth` cookie, which is exactly what the refresh call replaces.
// That leaves the cookie-only refresh flow outside CsrfMiddleware, which keys off
// the `auth` cookie, so guard it here.
const SAME_SITE_FETCH_VALUES = new Set(['same-origin', 'same-site', 'none']);

function allowedOrigins(): string[] {
  return [process.env.FRONTEND_URL, process.env.MAIN_URL]
    .filter((value): value is string => !!value)
    .flatMap((value) => {
      try {
        return [new URL(value).origin];
      } catch {
        return [];
      }
    });
}

/**
 * A browser request is same-site when its Origin is a configured frontend origin,
 * or — when the browser omitted Origin — its Fetch Metadata says so. `none` is
 * user-initiated navigation; a cross-site form post reports `cross-site`.
 */
export function isSameSiteBrowserRequest(req: Request): boolean {
  const origin = req.headers.origin;
  if (typeof origin === 'string') {
    if (origin === 'null') {
      return false;
    }

    try {
      return allowedOrigins().includes(new URL(origin).origin);
    } catch {
      return false;
    }
  }

  const fetchSite = req.headers['sec-fetch-site'];
  return typeof fetchSite === 'string' && SAME_SITE_FETCH_VALUES.has(fetchSite);
}

@Injectable()
export class AuthRefreshMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    const cookieToken = req.cookies?.refresh_token;
    const bodyToken = (req.body as { refreshToken?: unknown } | undefined)?.refreshToken;

    // Body-token refreshes are not cookie-authenticated (a cross-site attacker
    // cannot know the token) and the controller prefers the body over the cookie.
    if (!cookieToken || bodyToken) {
      next();
      return;
    }

    if (hasValidCsrfToken(req) || isSameSiteBrowserRequest(req)) {
      next();
      return;
    }

    res.status(403).json({ error: 'Cross-site refresh request refused' });
  }
}
