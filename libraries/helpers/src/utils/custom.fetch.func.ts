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
   * Session/billing chokepoint, run before the response reaches the caller.
   *
   * Failure responses are passed as a clone so the handler may read the body
   * (the payment dialog renders the server's message) without consuming it
   * for the caller.
   *
   * The boolean result is legacy and no longer withholds the response: the
   * wrapper always settles once the handler finishes. A `false` result used to
   * strand callers that awaited the request (for example an upload batch
   * waiting on `/files/save-media` after the user chose "Move to billing"),
   * leaving their lock and loading state raised.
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
      // Hand the handler a copy of a failure: it may read the body (the
      // billing dialog shows the server's message) and the caller must still
      // be able to read the same body to explain the refusal. Success
      // responses are left alone -- cloning a streamed download (exports go
      // through this wrapper) would buffer it.
      const observed = fetchRequest.ok ? fetchRequest : fetchRequest.clone();
      await params.afterRequest(url, options, observed);
    }

    // Always settle with the response. A handled refusal (billing/trial
    // dialog, redirect) must not withhold it: the old never-resolving promise
    // left callers awaiting forever, so an upload batch never confirmed the
    // rows that did persist and its composer lock/loading state stayed raised
    // until reload. Callers check `res.ok` and reset their UI.
    return fetchRequest;
  };
};

export const fetchBackend = customFetch({
  get baseUrl() {
    return process.env.BACKEND_URL!;
  },
});
