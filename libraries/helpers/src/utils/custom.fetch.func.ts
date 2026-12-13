function getCsrfToken(): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]*)/);
  return match ? match[1] : null;
}

function hasAuthHeader(options: RequestInit): boolean {
  if (!options.headers) return false;
  if (options.headers instanceof Headers) {
    return options.headers.has('auth');
  }
  if (Array.isArray(options.headers)) {
    return options.headers.some(([key]) => key.toLowerCase() === 'auth');
  }
  return 'auth' in (options.headers as Record<string, string>);
}

export interface FetchRequestInit extends RequestInit {
  suppressPaymentDialog?: boolean;
  suppressRateLimitToast?: boolean;
}

export interface Params {
  baseUrl: string;
  beforeRequest?: (
    url: string,
    options: FetchRequestInit
  ) => Promise<FetchRequestInit>;
  /**
   * Post-response hook for cross-cutting handling (auth redirects, billing
   * dialogs). Its boolean return value is legacy: the wrapper always settles
   * with the response, so a handled refusal still reaches the caller, which
   * must check `response.ok`. Returning `false` must never strand a caller.
   *
   * It receives a clone of a failure response, so a handler that reads the
   * body (the payment dialog needs the server's message) cannot consume it for
   * the caller — the caller still needs that body to explain the refusal.
   */
  afterRequest?: (
    url: string,
    options: FetchRequestInit,
    response: Response
  ) => Promise<boolean>;
}
export const customFetch = (
  params: Params,
  auth?: string,
  showorg?: string,
  secured: boolean = true
) => {
  return async function newFetch(url: string, options: FetchRequestInit = {}) {
    const loggedAuth =
      typeof window === 'undefined'
        ? undefined
        : new URL(window.location.href).searchParams.get('loggedAuth');
    const newRequestObject = await params?.beforeRequest?.(url, options);

    const method = (options.method || 'GET').toUpperCase();
    const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    const hasExplicitAuth = !!(auth || loggedAuth || hasAuthHeader(options));
    const csrfToken = isMutating && !hasExplicitAuth ? getCsrfToken() : null;

    const fetchRequest = await fetch(params.baseUrl + url, {
      ...(secured ? { credentials: 'include' } : {}),
      ...(newRequestObject || options),
      headers: {
        ...(showorg ? { showorg } : {}),
        ...(options.body instanceof FormData
          ? {}
          : { 'Content-Type': 'application/json' }),
        Accept: 'application/json',
        ...(loggedAuth ? { auth: loggedAuth } : {}),
        ...options?.headers,
        ...(auth ? { auth } : {}),
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      },
      // @ts-ignore
      ...(!options.next && options.cache !== 'force-cache'
        ? { cache: options.cache || 'no-store' }
        : {}),
    });

    if (params?.afterRequest) {
      // Hand the handler a copy for failures: it may read the body (the billing
      // dialog shows the server's message) and the caller must still be able to
      // read the same body to explain the refusal after the dialog closes.
      // Success responses are left alone — cloning a streamed download would
      // buffer it in memory.
      let observed = fetchRequest;
      if (!fetchRequest.ok) {
        try {
          observed = fetchRequest.clone();
        } catch {
          // A body that cannot be cloned (already consumed) is still usable by
          // the handler alone; never let observation break the caller's fetch.
        }
      }
      await params.afterRequest(url, options, observed);
    }

    // Always settle with the response. `afterRequest` may have handled the
    // refusal (billing/trial dialog, workspace redirect), but withholding the
    // response used to leave composer locks, "Merging…" states and the
    // Designer's generating spinner stuck until the user cancelled or reloaded
    // the original tab. Callers check `res.ok` and reset; a handled refusal is
    // not an error to swallow silently.
    return fetchRequest;
  };
};

export const fetchBackend = customFetch({
  get baseUrl() {
    return process.env.BACKEND_URL!;
  },
});
