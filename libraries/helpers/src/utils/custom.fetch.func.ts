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
  // Side-effect hook for handled responses (session/billing/trial). Its return
  // value is legacy: the response is always passed back to the caller so the
  // request settles whether or not the hook handled it. Callers must check
  // `response.ok` before reading a body as a result.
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

    // Run the hook for its side effects (redirects, billing/trial dialogs) and
    // always hand the response back. The hook's boolean used to mean "withhold
    // the response", which returned a promise that never settled: every caller
    // awaiting a handled 402/406/403 NO_WORKSPACE (the uploader's save batch,
    // for one) stayed pending forever. A handled refusal is still a response —
    // callers must check `response.ok` and handle the refusal themselves.
    await params?.afterRequest?.(url, options, fetchRequest);

    return fetchRequest;
  };
};

export const fetchBackend = customFetch({
  get baseUrl() {
    return process.env.BACKEND_URL!;
  },
});
