/**
 * Where the browser should land after signing in.
 *
 * The destination travels through two attacker-influenced channels: the
 * `?returnUrl=` query string (proxy → auth page, session expiry → logout) and
 * `localStorage` (auth page → every sign-in path). It is therefore accepted
 * only as a same-origin value: a rooted path, an absolute URL on the current
 * origin, or nothing. Protocol-relative (`//host`) and backslash (`/\host`)
 * forms are rejected because browsers normalise them into an authority, and
 * control characters are rejected because they are never part of a route.
 *
 * Auth pages themselves are never a destination: a successful sign-in would
 * immediately bounce back out of the page it just landed on.
 */

export const RETURN_URL_PARAM = 'returnUrl';

const AUTH_PATH_PREFIX = /^\/auth(?:[/?#]|$)/;

/**
 * Normalise `value` into the path (plus query/hash) it addresses on `origin`,
 * or `null` when it must not be used as a post-authentication destination.
 * Pass `origin` for absolute values; rooted paths do not need it.
 */
export function sameOriginPath(
  value: string | null | undefined,
  origin?: string
): string | null {
  if (!value) {
    return null;
  }
  if (value.includes('\\')) {
    return null;
  }
  // C0 controls and DEL: URL splitting / header injection, never a route.
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  // An absolute value needs a real origin to compare against; a rooted one
  // resolves against any base and keeps that base's origin.
  if (!value.startsWith('/') && !origin) {
    return null;
  }

  let base: URL;
  let parsed: URL;
  try {
    base = new URL(origin ?? 'http://return-url.invalid');
    parsed = new URL(value, base);
  } catch {
    return null;
  }
  if (parsed.origin !== base.origin) {
    return null;
  }

  const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (!path.startsWith('/') || path.startsWith('//')) {
    return null;
  }
  if (AUTH_PATH_PREFIX.test(path)) {
    return null;
  }
  return path;
}

/**
 * The URL the client navigates to when its session has expired (or been
 * revoked). It must remember the page that triggered the failure so that
 * re-authentication resumes it; the proxy turns the parked destination into
 * the login page's return URL.
 *
 * `/` recovers nothing (the dashboard is where a plain sign-in lands anyway),
 * and an auth page is where this URL is already going.
 */
export function signOutUrl(pathname: string, search: string): string {
  const destination = sameOriginPath(`${pathname}${search}`);
  if (!destination || destination === '/') {
    return '/auth/logout';
  }
  return `/auth/logout?${RETURN_URL_PARAM}=${encodeURIComponent(destination)}`;
}
