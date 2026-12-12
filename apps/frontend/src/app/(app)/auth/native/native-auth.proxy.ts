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

const errorMessageFromBody = (text: string): string | undefined => {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    const message = Array.isArray(parsed?.message)
      ? parsed.message.join(', ')
      : parsed?.message;
    if (typeof message === 'string' && message.trim()) {
      return message.trim();
    }
  } catch {
    /* plain-text error body */
  }
  return trimmed;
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
  buildBody: (form: FormData, request: Request) => Record<string, unknown>;
}

export async function proxyAuthForm(
  request: Request,
  options: NativeAuthOptions
): Promise<Response> {
  const form = await request.formData();
  const errorUrl = new URL(options.errorPath, request.url);
  const base = authBackendBase();

  if (!base) {
    errorUrl.searchParams.set(
      'error',
      'Sign-in is temporarily unavailable. Please try again.'
    );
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
      },
      body: JSON.stringify(options.buildBody(form, request)),
      cache: 'no-store',
    });
  } catch {
    errorUrl.searchParams.set(
      'error',
      'Sign-in is temporarily unavailable. Please try again.'
    );
    return redirect(errorUrl);
  }

  if (!upstream.ok) {
    const cookies = setCookies(upstream.headers);
    const message =
      errorMessageFromBody(await upstream.text().catch(() => '')) ||
      'Unable to complete the request. Please try again.';
    errorUrl.searchParams.set('error', message.slice(0, 300));
    return redirect(errorUrl, cookies);
  }

  const successUrl = new URL(
    upstream.headers.get('activate') === 'true' ? '/auth/activate' : '/',
    request.url
  );
  return redirect(successUrl, setCookies(upstream.headers));
}
