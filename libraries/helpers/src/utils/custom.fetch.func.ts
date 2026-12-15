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
  /**
   * Opt in to settling with the raw `Response` when `afterRequest` reports a
   * handled refusal (402 billing, 406 trial, 403 no-workspace) by returning
   * `false`. Defaults to the legacy withhold: those requests stay pending so an
   * unaudited caller cannot run its success path on a refused mutation. Only
   * pass this from a caller that checks `response.ok` first.
   */
  settleOnHandledResponse?: boolean;
}

export interface Params {
  baseUrl: string;
  beforeRequest?: (
    url: string,
    options: FetchRequestInit
  ) => Promise<FetchRequestInit>;
  /**
   * Session/billing chokepoint. Returning `false` means the refusal was already
   * handled (for example the 402 payment dialog opened billing). By default that
   * withholds the response behind a never-resolving promise, preserving the
   * legacy contract for callers that treat any settled response as success.
   * A caller that inspects `response.ok` may pass `settleOnHandledResponse` to
   * receive the refusal instead — the save-media loop needs that so its batch
   * settles and releases the composer lock.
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
      const handled = await params.afterRequest(url, options, fetchRequest);
      const settle =
        options.settleOnHandledResponse ||
        (newRequestObject as FetchRequestInit | undefined)
          ?.settleOnHandledResponse;
      if (!handled && !settle) {
        // Legacy contract: afterRequest handled the refusal, so withhold the
        // response. Settling it unconditionally made policy-gated callers show
        // success on a refused mutation because they do not inspect
        // `response.ok`. Requests that need settlement (save-media) opt in and
        // check `ok` themselves.
        return new Promise(() => {}) as unknown as Response;
      }
    }

    return fetchRequest;
  };
};

export const fetchBackend = customFetch({
  get baseUrl() {
    return process.env.BACKEND_URL!;
  },
});
