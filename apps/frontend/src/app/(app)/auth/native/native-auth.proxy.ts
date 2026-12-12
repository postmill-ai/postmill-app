/**
 * Native (pre-hydration / no-JavaScript) auth fallbacks.
 *
 * The login and registration forms are React Hook Form forms whose hydrated
 * submit handler POSTs to the backend API. Without JavaScript the browser can
 * only follow the form's `action`, so these route handlers proxy the native
 * form POST to the auth API, relay its session cookies and redirect either to
 * the authenticated app (success) or back to the form with a readable error.
 */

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
// account the other site chose (login CSRF). Browsers send Sec-Fetch-Site (or
// at least Origin) on form POSTs; a request carrying neither is let through so
// older browsers keep working.
export const isSameOriginSubmission = (request: Request): boolean => {
  const site = request.headers.get('sec-fetch-site');
  if (site) {
    return site === 'same-origin';
  }
  const origin = request.headers.get('origin');
  if (!origin) {
    return true;
  }
  const allowed = new Set([new URL(request.url).origin]);
  try {
    if (process.env.FRONTEND_URL) {
      allowed.add(new URL(process.env.FRONTEND_URL).origin);
    }
  } catch {
    /* malformed FRONTEND_URL: fall back to the request origin */
  }
  return allowed.has(origin);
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
  const base = authBackendBase();

  if (!base) {
    errorUrl.searchParams.set('error', 'unavailable');
    return redirect(errorUrl);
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
    errorUrl.searchParams.set('error', 'unavailable');
    return redirect(errorUrl);
  }

  if (!upstream.ok) {
    const cookies = setCookies(upstream.headers);
    // Drain the API body so the connection is released; the form only shows a
    // fixed, localized code, never free text from the response or the URL.
    await upstream.text().catch(() => '');
    errorUrl.searchParams.set(
      'error',
      upstream.status === 429
        ? 'throttled'
        : upstream.status >= 500
          ? 'unavailable'
          : options.rejectionCode
    );
    return redirect(errorUrl, cookies);
  }

  const successUrl = new URL(
    upstream.headers.get('activate') === 'true' ? '/auth/activate' : '/',
    request.url
  );
  return redirect(successUrl, setCookies(upstream.headers));
}
