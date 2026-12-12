import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getCookieUrlFromDomain } from '@postmill-ai/helpers/subdomain/subdomain.management';
import { internalFetch } from '@postmill-ai/helpers/utils/internal.fetch';
import { oauthProviderFromState } from '@postmill-ai/helpers/auth/oauth.state';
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
    nextUrl.pathname.startsWith('/p/') ||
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

  // If the URL is logout, delete the cookie and redirect to login
  if (nextUrl.href.indexOf('/auth/logout') > -1) {
    const response = NextResponse.redirect(
      new URL('/auth/login', nextUrl.href)
    );
    response.cookies.set('auth', '', {
      path: '/',
      ...(!process.env.NOT_SECURED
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
    return NextResponse.redirect(new URL('/auth/login', nextUrl.href));
  }

  const org = nextUrl.searchParams.get('org');
  const url = new URL(nextUrl).search;

  // Postmill ID federation: the consent screen is the one authenticated page an
  // external relying party links a COLD browser to. The generic branch below
  // rewrites to `/auth${search}` and so discards the pathname, which strands the
  // visitor on the dashboard after sign-in — the store then waits for a callback
  // that never comes and cannot tell that apart from a crash. Carry the intended
  // destination as returnUrl instead: ReturnUrlComponent (mounted for every
  // /auth* page) parks it in localStorage and navigateAfterAuth restores it,
  // which every sign-in path already reaches via layout.context's reload header.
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
    // Explicit pathname → login-provider map for OAuth login callbacks carrying
    // X's `state=login.<nonce>` or the shared provider tag. Channel-connect
    // callbacks (neither marker) returned above and never reach this branch.
    // /integrations/social/* are the dual-use channel apps.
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
    const additional = !provider
      ? ''
      : (url.indexOf('?') > -1 ? '&' : '?') + `provider=${provider}`;
    return NextResponse.redirect(
      new URL(`/auth${url}${additional}`, nextUrl.href)
    );
  }

  // If the url is /auth and the cookie exists, redirect to /
  if (nextUrl.pathname.startsWith('/auth') && authCookie) {
    return NextResponse.redirect(new URL(`/${url}`, nextUrl.href));
  }
  if (nextUrl.pathname.startsWith('/auth') && !authCookie) {
    if (org) {
      const redirect = NextResponse.redirect(new URL(`/`, nextUrl.href));
      redirect.cookies.set('org', org, {
        ...(!process.env.NOT_SECURED
          ? {
              path: '/',
              secure: true,
              httpOnly: true,
              sameSite: false,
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
          ...(!process.env.NOT_SECURED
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