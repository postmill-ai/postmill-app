import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getCookieUrlFromDomain } from '@postmill-ai/helpers/subdomain/subdomain.management';
import { internalFetch } from '@postmill-ai/helpers/utils/internal.fetch';
import {
  RETURN_URL_PARAM,
  sameOriginPath,
} from '@postmill-ai/frontend/lib/return-url';
import { NATIVE_INVITE_OUTCOME_PATH } from '@postmill-ai/frontend/lib/native-invite-outcome';
import { oauthProviderFromState } from '@postmill-ai/helpers/auth/oauth.state';
import { isNotSecuredDev } from '@postmill-ai/helpers/utils/not.secured';
import acceptLanguage from 'accept-language';
import {
  cookieName,
  headerName,
  languages,
} from '@postmill-ai/react/translation/i18n.config';
acceptLanguage.languages(languages);

// This function can be marked `async` if using `await` inside
export async function proxy(request: NextRequest) {
  const nextUrl = request.nextUrl;
  // Destinations a browser may be sent to after this proxy. Only same-origin
  // values are honoured, whether they arrive as `?returnUrl=` or as the page
  // the visitor asked for.
  const safeDestination = (value: string | null) =>
    sameOriginPath(value, nextUrl.origin);
  const safeReturnUrl = (params: URLSearchParams) =>
    safeDestination(params.get(RETURN_URL_PARAM));
  // A stray production NOT_SECURED must not drop Secure/HttpOnly from these
  // cookies; only the documented development relaxation may do that.
  const notSecuredDev = isNotSecuredDev({
    NODE_ENV: process.env.NODE_ENV,
    NOT_SECURED: process.env.NOT_SECURED,
  });
  if (nextUrl.pathname === '/.well-known/postmill-identity') {
    const backendUrl = process.env.BACKEND_INTERNAL_URL!.replace(/\/+$/, '');
    return NextResponse.rewrite(
      `${backendUrl}${nextUrl.pathname}${nextUrl.search}`
    );
  }

  const authCookie =
    request.cookies.get('auth') ||
    request.headers.get('auth') ||
    nextUrl.searchParams.get('loggedAuth');
  const lng = request.cookies.has(cookieName)
    ? acceptLanguage.get(request.cookies.get(cookieName).value)
    : acceptLanguage.get(
        request.headers.get('Accept-Language') ||
          request.headers.get('accept-language')
      );

  const requestHeaders = new Headers(request.headers);
  if (lng) {
    requestHeaders.set(headerName, lng);
  }

  const topResponse = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  if (lng) {
    topResponse.headers.set(cookieName, lng);
  }

  if (nextUrl.pathname.startsWith('/modal/') && !authCookie) {
    return NextResponse.redirect(new URL(`/auth/login-required`, nextUrl.href));
  }

  if (
    nextUrl.pathname.startsWith('/uploads/') ||
    nextUrl.pathname.startsWith('/provider/') ||
    nextUrl.pathname.startsWith('/share/') ||
    nextUrl.pathname.startsWith('/icons/') ||
    nextUrl.pathname.startsWith('/fonts/')
  ) {
    return topResponse;
  }

  const callbackState = nextUrl.searchParams.get('state');
  // Login callbacks carry either X's `login.<nonce>` state or the shared
  // `postmill:<provider>:<nonce>` tag. Channel-connect callbacks have neither
  // and are passed through to the integrations page.
  const isLoginCallback =
    nextUrl.href.indexOf('state=login') > -1 ||
    !!oauthProviderFromState(callbackState);
  if (
    nextUrl.pathname.startsWith('/integrations/social/') &&
    !isLoginCallback
  ) {
    return topResponse;
  }

  // If the route is logout, delete the cookie and redirect to login. Match the
  // path, not the whole URL: a query value that merely mentions `/auth/logout`
  // must not be able to force a sign-out. A session that expired on a protected
  // page arrives here with that page as `returnUrl` (see LayoutContext): carry
  // it into the login redirect so the visitor resumes where they were after
  // re-authenticating. Only a same-origin destination is ever forwarded.
  if (nextUrl.pathname.startsWith('/auth/logout')) {
    const loginUrl = new URL('/auth/login', nextUrl.href);
    const returnUrl = safeReturnUrl(nextUrl.searchParams);
    if (returnUrl) {
      loginUrl.searchParams.set(RETURN_URL_PARAM, returnUrl);
    }
    const response = NextResponse.redirect(loginUrl);
    response.cookies.set('auth', '', {
      path: '/',
      ...(!notSecuredDev
        ? {
            secure: true,
            httpOnly: true,
            sameSite: false,
          }
        : {}),
      maxAge: -1,
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    });
    return response;
  }

  if (
    nextUrl.pathname.startsWith('/auth/register') &&
    process.env.DISABLE_REGISTRATION === 'true'
  ) {
    const loginUrl = new URL('/auth/login', nextUrl.href);
    const returnUrl = safeReturnUrl(nextUrl.searchParams);
    if (returnUrl) {
      loginUrl.searchParams.set(RETURN_URL_PARAM, returnUrl);
    }
    return NextResponse.redirect(loginUrl);
  }

  const org = nextUrl.searchParams.get('org');
  const url = new URL(nextUrl).search;

  // Postmill ID federation: the consent screen is the one authenticated page an
  // external relying party links a COLD browser to. It keeps its explicit branch
  // even though the generic branch now preserves deep links: this branch sends
  // the visitor straight to `/auth/login`, and `/settings/templates/callback`
  // (handled below) needs its own branch because its `code` would look like a
  // GitHub callback to the generic branch and would not be parked. Carry the
  // intended destination as returnUrl: ReturnUrlComponent (mounted for every
  // /auth* page) parks it in localStorage, keyed by the authentication attempt,
  // and navigateAfterAuth restores it, which every sign-in path already reaches
  // via layout.context's reload header.
  if (nextUrl.pathname === '/oauth/authorize' && !authCookie) {
    // Keep this relative: ReturnUrlComponent and navigateAfterAuth resolve it
    // against the browser's public origin. nextUrl.origin can be the internal
    // Next.js listener when the app sits behind a reverse proxy.
    const target = nextUrl.pathname + nextUrl.search;
    return NextResponse.redirect(
      new URL(`/auth/login?returnUrl=${encodeURIComponent(target)}`, nextUrl.href)
    );
  }

  if (nextUrl.pathname === '/settings/templates/callback' && !authCookie) {
    const target = nextUrl.pathname + nextUrl.search;
    return NextResponse.redirect(
      new URL(`/auth/login?returnUrl=${encodeURIComponent(target)}`, nextUrl.href)
    );
  }

  if (!nextUrl.pathname.startsWith('/auth') && !authCookie) {
    // Explicit pathname → login-provider map for OAuth callbacks carrying
    // state=login (channel-connect callbacks without state=login returned
    // above and never reach this branch). /integrations/social/* are the
    // dual-use channel apps.
    //
    // /settings is shared by GitHub and generic OIDC, so its pathname alone
    // cannot identify the provider. Both adapters tag the OAuth `state` with
    // the provider that started the login; trust that tag so a DB-only OIDC
    // config and a simultaneous GitHub config each exchange against the right
    // adapter. The env fallback only chooses a route for an untagged callback;
    // the adapter then refuses it because no stored nonce matches.
    const callbackProvider: Record<string, string> = {
      '/integrations/social/youtube': 'GOOGLE',
      '/integrations/social/facebook': 'FACEBOOK',
      '/integrations/social/x': 'X',
      '/integrations/social/linkedin': 'LINKEDIN',
    };
    const isOAuthCallback =
      (nextUrl.pathname.startsWith('/settings') ||
        nextUrl.pathname.startsWith('/integrations/social/')) &&
      (nextUrl.searchParams.has('code') || nextUrl.searchParams.has('error'));
    let provider = callbackProvider[nextUrl.pathname];
    if (nextUrl.pathname.startsWith('/settings')) {
      // /settings only ever carries the two shared-callback providers.
      const tagged = oauthProviderFromState(nextUrl.searchParams.get('state'));
      provider =
        tagged === 'GITHUB' || tagged === 'GENERIC'
          ? tagged
          : process.env.POSTMILL_GENERIC_OAUTH === 'true'
            ? 'GENERIC'
            : 'GITHUB';
    }
    // Any other signed-out page is a deep link the visitor asked for: park its
    // full pathname and query so the login page can resume it after sign-in.
    // Callbacks are excluded — their one-shot `code` was not exchanged yet and
    // replaying the URL afterwards would fail, while the real destination (if
    // any) is already parked from the page that started the sign-in. Invite
    // links (`?org=`) keep their own join flow and are not preserved.
    const destination = isOAuthCallback || nextUrl.searchParams.has('org')
      ? null
      : safeDestination(`${nextUrl.pathname}${nextUrl.search}`);
    // `/` needs no destination: signing in lands on the dashboard anyway.
    const returnUrl = destination === '/' ? null : destination;

    const params = new URLSearchParams(nextUrl.search);
    if (returnUrl) {
      params.set(RETURN_URL_PARAM, returnUrl);
    }
    // Only a real OAuth callback may pick a login provider. Sending one for a
    // plain `/settings*` deep link leaves Register with a provider but no code:
    // it never starts the exchange and renders the loading state forever, and
    // under DISABLE_REGISTRATION it also skips the "registration disabled"
    // screen.
    if (provider && isOAuthCallback) {
      params.set('provider', provider);
    }
    const query = params.toString();
    const authPath = isOAuthCallback || nextUrl.searchParams.has('org')
      ? '/auth'
      : '/auth/login';
    return NextResponse.redirect(
      new URL(`${authPath}${query ? `?${query}` : ''}`, nextUrl.href)
    );
  }

  // If the url is /auth and the cookie exists, redirect to / — or to the
  // destination the auth page was opened for, so a signed-in visitor who
  // follows an auth link still lands on the page they wanted. The native
  // invite-outcome page is itself the landing page after a native login that
  // could not join the invited workspace, so it must stay reachable while
  // signed in (and must not bounce to its own returnUrl before showing it).
  if (nextUrl.pathname.startsWith('/auth') && authCookie) {
    if (
      nextUrl.pathname === NATIVE_INVITE_OUTCOME_PATH ||
      nextUrl.pathname.startsWith('/auth/verify-email/')
    ) {
      return topResponse;
    }
    const returnUrl = safeReturnUrl(nextUrl.searchParams);
    return NextResponse.redirect(
      new URL(returnUrl ?? `/${url}`, nextUrl.href)
    );
  }
  if (nextUrl.pathname.startsWith('/auth') && !authCookie) {
    if (org) {
      const redirect = NextResponse.redirect(new URL(`/auth`, nextUrl.href));
      redirect.cookies.set('org', org, {
        sameSite: 'lax',
        ...(!notSecuredDev
          ? {
              path: '/',
              secure: true,
              httpOnly: true,
              domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
            }
          : {}),
        // Match the invite JWT's 1-hour timeLimit — a 15-minute cookie made
        // slow registrations silently land the invitee in a fresh personal
        // tenant instead of the inviter's org.
        expires: new Date(Date.now() + 60 * 60 * 1000),
      });
      return redirect;
    }
    return topResponse;
  }
  try {
    if (org) {
      const { id } = await (
        await internalFetch('/user/join-org', {
          body: JSON.stringify({
            org,
          }),
          method: 'POST',
        })
      ).json();
      const redirect = NextResponse.redirect(
        new URL(`/?added=true`, nextUrl.href)
      );
      if (id) {
        redirect.cookies.set('showorg', id, {
          ...(!notSecuredDev
            ? {
                path: '/',
                secure: true,
                httpOnly: true,
                sameSite: false,
                domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
              }
            : {}),
          expires: new Date(Date.now() + 15 * 60 * 1000),
        });
      }
      return redirect;
    }
    if (nextUrl.pathname === '/') {
      return NextResponse.redirect(
        new URL('/dashboard', nextUrl.href)
      );
    }

    return topResponse;
  } catch (err) {
    console.log('err', err);
    return NextResponse.redirect(new URL('/auth/logout', nextUrl.href));
  }
}

// See "Matching Paths" below to learn more
export const config = {
  matcher: '/((?!api/|_next/|_static/|_vercel|[\\w-]+\\.\\w+).*)',
};