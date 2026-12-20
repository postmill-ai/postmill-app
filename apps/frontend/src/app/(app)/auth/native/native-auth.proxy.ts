/**
 * Native (pre-hydration / no-JavaScript) auth fallbacks.
 *
 * The login and registration forms are React Hook Form forms whose hydrated
 * submit handler POSTs to the backend API. Without JavaScript the browser can
 * only follow the form's `action`, so these route handlers proxy the native
 * form POST to the auth API, relay its session cookies and redirect either to
 * the authenticated app (success) or back to the form with a readable error.
 */

import {
  sameOriginPath,
  RETURN_URL_PARAM,
} from '@postmill-ai/frontend/lib/return-url';
import {
  CONTINUE_PARAM,
  DEFAULT_CONTINUE_PATH,
  INVITE_ERROR_PARAM,
  NATIVE_INVITE_OUTCOME_PATH,
} from '@postmill-ai/frontend/lib/native-invite-outcome';

export const authBackendBase = (): string =>
  (process.env.BACKEND_INTERNAL_URL || process.env.NEXT_PUBLIC_BACKEND_URL || '').replace(
    /\/+$/,
    ''
  );

export const formValue = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
};

export const readCookie = (
  cookieHeader: string | null,
  name: string
): string | undefined => {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
};

const redirect = (url: URL, cookies: string[] = []): Response => {
  // Build the response by hand: Response.redirect() has immutable headers, so
  // the relayed Set-Cookie values could not be appended to it.
  const response = new Response(null, {
    status: 303,
    headers: { location: url.toString(), 'cache-control': 'no-store' },
  });
  for (const cookie of cookies) {
    response.headers.append('set-cookie', cookie);
  }
  return response;
};

// The native forms only ever post from this app. A cross-site page must not be
// able to submit them: the relayed Set-Cookie would sign the visitor into an
// account the other site chose (login CSRF). Require trustworthy same-origin
// source evidence: a same-origin Fetch Metadata header, or a validated
// same-origin Origin/Referer fallback. Requests carrying no source metadata
// fail closed.
export const isSameOriginSubmission = (request: Request): boolean => {
  const site = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (site) {
    return site === 'same-origin';
  }
  const allowed = new Set([new URL(request.url).origin]);
  try {
    if (process.env.FRONTEND_URL) {
      allowed.add(new URL(process.env.FRONTEND_URL).origin);
    }
  } catch {
    /* malformed FRONTEND_URL: fall back to the request origin */
  }
  const isAllowed = (value: string): boolean => {
    try {
      return allowed.has(new URL(value).origin);
    } catch {
      return false;
    }
  };
  const origin = request.headers.get('origin');
  if (origin) {
    return isAllowed(origin);
  }
  const referer = request.headers.get('referer');
  if (referer) {
    return isAllowed(referer);
  }
  return false;
};

const setCookies = (headers: Headers): string[] => {
  const withGetSetCookie = headers as Headers & {
    getSetCookie?: () => string[];
  };
  if (typeof withGetSetCookie.getSetCookie === 'function') {
    return withGetSetCookie.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
};

export const methodNotAllowed = (): Response =>
  Response.json(
    { error: 'Method not allowed' },
    { status: 405, headers: { allow: 'POST' } }
  );

const safeContinueDestination = (
  form: FormData,
  request: Request
): string | null => {
  const candidates: unknown[] = [form.get(CONTINUE_PARAM)];
  try {
    candidates.push(new URL(request.url).searchParams.get(RETURN_URL_PARAM));
  } catch {
    /* malformed request URL: the form value is still checked */
  }
  const referer = request.headers.get('referer');
  if (referer) {
    try {
      candidates.push(
        new URL(referer).searchParams.get(RETURN_URL_PARAM)
      );
    } catch {
      /* malformed referer: ignore it */
    }
  }
  const origins = [new URL(request.url).origin];
  if (process.env.FRONTEND_URL) {
    try {
      origins.push(new URL(process.env.FRONTEND_URL).origin);
    } catch {
      /* malformed FRONTEND_URL: fall back to the request origin */
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue;
    for (const origin of origins) {
      const safe = sameOriginPath(candidate, origin);
      if (safe) return safe;
    }
  }
  return null;
};

export interface NativeAuthOptions {
  backendPath: string;
  errorPath: string;
  /** Error code shown by the form when the API rejects the submission (4xx). */
  rejectionCode: 'credentials' | 'registration';
  buildBody: (form: FormData, request: Request) => Record<string, unknown>;
}

export async function proxyAuthForm(
  request: Request,
  options: NativeAuthOptions
): Promise<Response> {
  if (!isSameOriginSubmission(request)) {
    return Response.json(
      { error: 'Cross-site form submission refused' },
      { status: 403 }
    );
  }

  const form = await request.formData();
  const errorUrl = new URL(options.errorPath, request.url);
  const safeReturnUrl = safeContinueDestination(form, request);
  const redirectToError = (error: string, cookies: string[] = []): Response => {
    const url = new URL(errorUrl);
    url.searchParams.set('error', error);
    // Keep a safe returnUrl across a failed native submission so the
    // re-rendered form still carries it and a later invite-refused login
    // resumes the original destination instead of falling back to /dashboard.
    if (safeReturnUrl) {
      url.searchParams.set(RETURN_URL_PARAM, safeReturnUrl);
    }
    return redirect(url, cookies);
  };
  const base = authBackendBase();

  if (!base) {
    return redirectToError('unavailable');
  }

  const cookieHeader = request.headers.get('cookie');
  let upstream: Response;
  try {
    upstream = await fetch(`${base}${options.backendPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
        ...(request.headers.get('user-agent')
          ? { 'user-agent': request.headers.get('user-agent')! }
          : {}),
        ...(request.headers.get('x-forwarded-for')
          ? { 'x-forwarded-for': request.headers.get('x-forwarded-for')! }
          : {}),
        // The auth API refuses invite-cookie logins without a same-origin
        // Origin/Referer; the browser's own values were checked above.
        ...(request.headers.get('origin')
          ? { origin: request.headers.get('origin')! }
          : {}),
        ...(request.headers.get('referer')
          ? { referer: request.headers.get('referer')! }
          : {}),
      },
      body: JSON.stringify(options.buildBody(form, request)),
      cache: 'no-store',
    });
  } catch {
    return redirectToError('unavailable');
  }

  if (!upstream.ok) {
    const cookies = setCookies(upstream.headers);
    // Drain the API body so the connection is released; the form only shows a
    // fixed, localized code, never free text from the response or the URL.
    await upstream.text().catch(() => '');
    return redirectToError(
      upstream.status === 429
        ? 'throttled'
        : upstream.status >= 500
          ? 'unavailable'
          : options.rejectionCode,
      cookies
    );
  }

  const cookies = setCookies(upstream.headers);
  const payload = await upstream.json().catch(() => null);
  const inviteError =
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    typeof (payload as { inviteError?: unknown }).inviteError === 'string' &&
    (payload as { inviteError: string }).inviteError
      ? (payload as { inviteError: string }).inviteError
      : null;
  if (inviteError) {
    // Login succeeded (the auth cookies are relayed) but the invite could not
    // be joined. Keep the reason and the safe continue destination on a page
    // that explains what happened instead of dropping both on `/`.
    const outcomeUrl = new URL(NATIVE_INVITE_OUTCOME_PATH, request.url);
    outcomeUrl.searchParams.set(INVITE_ERROR_PARAM, inviteError);
    outcomeUrl.searchParams.set(
      CONTINUE_PARAM,
      safeReturnUrl ?? DEFAULT_CONTINUE_PATH
    );
    return redirect(outcomeUrl, cookies);
  }

  const successUrl = new URL(
    upstream.headers.get('activate') === 'true'
      ? '/auth/activate'
      : (safeReturnUrl ?? '/'),
    request.url
  );
  return redirect(successUrl, cookies);
}
