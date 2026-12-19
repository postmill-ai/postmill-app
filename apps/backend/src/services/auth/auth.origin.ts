import { ForbiddenException } from '@nestjs/common';
import { Request } from 'express';

const FORM_CONTENT_TYPES = [
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'text/plain',
];

const parseOrigin = (value?: string | string[]): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

const getTrustedOrigins = (): string[] =>
  [process.env.FRONTEND_URL, process.env.MAIN_URL]
    .map((origin) => parseOrigin(origin))
    .filter((origin): origin is string => !!origin);

const isFormContentType = (value?: string | string[]): boolean => {
  if (typeof value !== 'string') {
    return false;
  }

  const contentType = value.split(';', 1)[0].trim().toLowerCase();
  return FORM_CONTENT_TYPES.includes(contentType);
};

/**
 * Reject cross-site browser submissions to auth routes that set session cookies.
 *
 * A cross-site HTML form POST is a CORS "simple request": there is no preflight,
 * so the backend sees it like any other login. Browsers label those requests
 * with an untrusted `Origin` (and `Sec-Fetch-Site: cross-site`), so refuse them
 * before any credentials, invites, or cookies are processed.
 *
 * Non-browser clients (the frontend's server-side native-auth proxy, API tests,
 * CLI clients) don't always send fetch metadata. Those stay working when they
 * speak JSON: JSON cannot be produced by an HTML form and a cross-origin JSON
 * request requires a CORS preflight. Form content types without a trusted
 * Origin fail closed.
 */
export const assertTrustedAuthOrigin = (req: Request): void => {
  const headers = req.headers ?? {};
  const origin = headers.origin;
  if (origin !== undefined) {
    const source = parseOrigin(origin);
    if (!source || !getTrustedOrigins().includes(source)) {
      throw new ForbiddenException(
        'Authentication requires a same-origin request'
      );
    }
    return;
  }

  const referer = headers.referer;
  if (referer !== undefined) {
    const source = parseOrigin(referer);
    if (!source || !getTrustedOrigins().includes(source)) {
      throw new ForbiddenException(
        'Authentication requires a same-origin request'
      );
    }
    return;
  }

  const fetchSite = headers['sec-fetch-site'];
  if (typeof fetchSite === 'string') {
    const site = fetchSite.trim().toLowerCase();
    if (site !== 'same-origin' && site !== 'none') {
      throw new ForbiddenException(
        'Authentication requires a same-origin request'
      );
    }
    return;
  }

  if (isFormContentType(headers['content-type'])) {
    throw new ForbiddenException(
      'Authentication requires a same-origin request'
    );
  }
};
