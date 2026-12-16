'use client';

import { FormProvider, SubmitHandler, useForm } from 'react-hook-form';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import Link from 'next/link';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { CreateOrgUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/create.org.user.dto';
import { useRouter, useSearchParams } from 'next/navigation';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import clsx from 'clsx';
import { useFireEvents } from '@postmill-ai/helpers/utils/use.fire.events';
import { useTrack } from '@postmill-ai/react/helpers/use.track';
import { TrackEnum } from '@postmill-ai/nestjs-libraries/user/track.enum';
import {
  providerComponents,
  useAuthProviders,
} from '@postmill-ai/frontend/components/auth/login';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { normalizeSupportedLanguage } from '@postmill-ai/helpers/translation/languages';
import { oauthProviderFromState } from '@postmill-ai/helpers/auth/oauth.state';
import i18next from 'i18next';
import useCookie from 'react-use-cookie';
import {
  beginSsoCallback,
  completeSsoPopup,
  hasCompletedSsoPopup,
  SsoStatusContext,
  SsoStatus,
} from '@postmill-ai/frontend/components/auth/sso-popup';
import { SsoStatusLine } from '@postmill-ai/frontend/components/auth/sso-status';
import { nativeAuthErrorMessage } from '@postmill-ai/frontend/components/auth/native-auth-error';
import { InviteNotice } from '@postmill-ai/frontend/components/auth/invite-notice';
// Provider-side OAuth denial codes that mean the user backed out of consent —
// not an application failure, so they get a cancellation message instead of
// the raw provider code.
const CANCELLED_OAUTH_ERRORS = new Set([
  'access_denied',
  'user_cancelled_authorize',
  'user_cancelled_login',
  'user_cancelled',
]);
// A provider error code is the only query-string text safe to echo on our own
// sign-in page; anything else (free-form error_description, crafted text) is
// replaced with a generic incomplete-response message.
const OAUTH_ERROR_CODE = /^[a-z0-9_]{1,64}$/i;
// Nest wraps thrown errors as {statusCode, message} (uncaught ones as
// "Internal server error") — show the message, not the JSON, since it ends
// up verbatim on the opener's status line.
function errorMessageFromBody(text: string): string {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const message = Array.isArray(parsed.message)
        ? parsed.message.join(', ')
        : parsed.message;
      if (typeof message === 'string' && message) return message;
    }
  } catch {
    /* plain text body */
  }
  return text;
}

type Inputs = {
  email: string;
  password: string;
  name: string;
  company: string;
  providerToken: string;
  provider: string;
};
export function Register({ initialError }: { initialError?: string } = {}) {
  const getQuery = useSearchParams();
  const fetch = useFetch();
  const t = useT();
  // OAuth state echoed by the provider (X binds its PKCE verifier to it;
  // GitHub and generic OIDC tag it with the login provider).
  const [state] = useState(getQuery?.get('state') || '');
  const [provider] = useState(
    () =>
      getQuery?.get('provider')?.toUpperCase() ||
      // GitHub / generic OIDC callbacks tag their state with the provider that
      // started the login. The proxy normally forwards it as ?provider=, but
      // fall back to the tag so a direct /auth callback never exchanges
      // against LOCAL by accident.
      oauthProviderFromState(state) ||
      undefined
  );
  const [code, setCode] = useState(getQuery?.get('code') || '');
  // A provider that denied/cancelled consent returns error (+ optional
  // error_description) and no code. Read it here so the callback never falls
  // through to the spinner or the local signup form. The native form fallback
  // reuses `error` for a fixed local error code; leave those to RegisterAfter.
  const queryError = getQuery?.get('error') || '';
  const [callbackError] = useState(
    nativeAuthErrorMessage(queryError) ? '' : queryError,
  );
  // A denial has no code to exchange, and a provider callback with neither a
  // code nor an error is broken — both must finish on an outcome instead of
  // spinning forever. Compute the message once, without touching browser-only
  // state, so the server and client render the same thing.
  const [callbackFailure] = useState<{ message: string } | null>(() => {
    if (!callbackError && !(provider && !code)) {
      return null;
    }
    const message = callbackError
      ? CANCELLED_OAUTH_ERRORS.has(callbackError)
        ? t('sso_sign_in_cancelled', 'Sign-in was cancelled. Please try again.')
        : callbackError === 'missing_code'
          ? t(
              'sso_sign_in_incomplete',
              'The sign-in response was incomplete. Please try again.'
            )
          : OAUTH_ERROR_CODE.test(callbackError)
            ? callbackError
            : t(
                'sso_sign_in_incomplete',
                'The sign-in response was incomplete. Please try again.'
              )
      : t(
          'sso_sign_in_incomplete',
          'The sign-in response was incomplete. Please try again.'
        );
    return { message };
  });
  const [show, setShow] = useState(false);
  // Set when the provider returned no email (e.g. Apple with a hidden relay
  // address) — RegisterAfter then re-prompts for one alongside Company.
  const [emailRequired, setEmailRequired] = useState(false);
  // Exchange failure (expired code, provider rejected, PKCE slot gone…).
  // Without this the page sat on the spinner forever.
  const [error, setError] = useState<{ message: string; popup: boolean } | null>(
    callbackFailure ? { ...callbackFailure, popup: false } : null
  );
  // A successful sign-in whose invite could not be joined (already used, or a
  // STARTER workspace). The response carries no `reload` header then, so this
  // full-page callback shows the same notice the login page does.
  const [inviteError, setInviteError] = useState<string | null>(null);
  const load = useCallback(() => {
    // Decide once whether this callback runs inside the sign-in popup — the
    // `reload` / `onboarding` response headers are then handed to the opener
    // by LayoutContext.afterRequest instead of reloading the popup.
    const popup = beginSsoCallback() === 'popup';
    fetch(`/auth/oauth/${provider?.toUpperCase() || 'LOCAL'}/exists`, {
      method: 'POST',
      body: JSON.stringify({
        code,
        ...(state ? { state } : {}),
      }),
    })
      .then(async (response) => {
        if (!response.ok) {
          const text = (await response.text().catch(() => '')) || '';
          throw new Error(
            errorMessageFromBody(text) || `Sign-in failed (${response.status})`
          );
        }
        return response.json();
      })
      .then(
        ({
          token,
          emailRequired,
          inviteError,
        }: {
          token?: string;
          emailRequired?: boolean;
          inviteError?: string;
        }) => {
          if (inviteError) {
            setInviteError(inviteError);
            if (popup) {
              // Hand the reason to the opener; the login page shows the
              // notice (with its returnUrl-aware dashboard link). The inline
              // notice above is the fallback when close() is ignored.
              completeSsoPopup({ action: 'reload', inviteError });
            }
            return;
          }
          if (token) {
            setCode(token);
            setEmailRequired(!!emailRequired);
            setShow(true);
          }
        }
      )
      .catch((e: unknown) => {
        // A fetch aborted because the popup is already closing (success
        // signalled by afterRequest) is not a failure to report.
        if (hasCompletedSsoPopup()) return;
        const message = e instanceof Error && e.message ? e.message : String(e);
        setError({ message, popup });
        if (popup) {
          // Hand the failure to the opener and close; if close() is ignored
          // this is the user's tab and the inline message below stays.
          completeSsoPopup({ action: 'error', message });
        }
      });
  }, [provider, code, state, fetch]);
  // The oauth code exchange must run exactly once on mount (load() itself
  // replaces `code` with the returned token) — guard with a ref.
  const exchangedRef = useRef(false);
  useEffect(() => {
    if (exchangedRef.current) {
      return;
    }
    exchangedRef.current = true;
    // Provider denial/cancellation: notify the opener promptly when this is
    // the popup; in the user's own tab the inline outcome renders directly.
    if (callbackFailure) {
      if (beginSsoCallback() === 'popup') {
        completeSsoPopup({
          action: 'error',
          message: callbackFailure.message,
        });
      }
      return;
    }
    if (provider && code) {
      load();
    }
  }, [provider, code, callbackFailure, load]);
  if (!code && !provider && !callbackError) {
    return <RegisterAfter token="" provider="LOCAL" initialError={initialError} />;
  }
  if (error) {
    return (
      <div className="flex flex-col gap-[16px] flex-1" role="alert">
        <h1 className="text-[28px] font-[500] tracking-[-0.5px]">
          {t('sso_sign_in_failed', 'Sign-in failed')}
        </h1>
        <p className="text-[14px] text-red-400 break-words">{error.message}</p>
        <p className="text-[14px]">
          {error.popup
            ? t('sso_close_window', 'You can close this window and try again.')
            : null}
          {!error.popup && (
            <Link href="/auth/login" className="underline cursor-pointer">
              {t('back_to_login', 'Back to login')}
            </Link>
          )}
        </p>
      </div>
    );
  }
  if (inviteError) {
    // Signed in, but the invite was refused — explain it and let the user
    // continue into their own workspace.
    return (
      <div className="flex flex-col gap-[16px] flex-1">
        <InviteNotice inviteError={inviteError} />
      </div>
    );
  }
  if (!show) {
    return <LoadingComponent />;
  }
  return (
    <RegisterAfter
      token={code}
      provider={provider?.toUpperCase() || 'LOCAL'}
      emailRequired={emailRequired}
      initialError={initialError}
    />
  );
}
export function RegisterAfter({
  token,
  provider,
  emailRequired = false,
  initialError,
}: {
  token: string;
  provider: string;
  // True when the OAuth provider returned no email (see AuthService.checkExists)
  // — the email input then stays visible in the provider registration form.
  emailRequired?: boolean;
  initialError?: string;
}) {
  const t = useT();
  const { data: providersData, error: providersError } = useAuthProviders();
  const nativeError = nativeAuthErrorMessage(initialError);
  // Providers with a real button (LOCAL maps to null) — the "Continue With"
  // label and "OR" divider render only when at least one button will.
  const visibleProviders = (providersData?.providers ?? []).filter(
    (p) => p.provider !== 'LOCAL' && providerComponents[p.provider]
  );
  const [loading, setLoading] = useState(false);
  const [ssoStatus, setSsoStatus] = useState<SsoStatus>({ waiting: false, error: null });
  const router = useRouter();
  const fireEvents = useFireEvents();
  const track = useTrack(undefined);
  const [datafast_visitor_id] = useCookie('datafast_visitor_id');
  const isAfterProvider = useMemo(() => {
    return !!token && !!provider;
  }, [token, provider]);
  const resolver = useMemo(() => {
    return classValidatorResolver(CreateOrgUserDto);
  }, []);
  const form = useForm<Inputs>({
    resolver,
    defaultValues: {
      providerToken: token,
      provider: provider,
    },
  });
  const fetchData = useFetch();
  const onSubmit: SubmitHandler<Inputs> = async (data) => {
    setLoading(true);
    try {
      const response = await fetchData('/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          ...data,
          datafast_visitor_id,
          preferredLanguage: normalizeSupportedLanguage(i18next.resolvedLanguage) || 'en',
        }),
      });
      if (response.status === 200) {
        fireEvents('register');
        await track(TrackEnum.CompleteRegistration);
        if (response.headers.get('activate') === 'true') {
          router.push('/auth/activate');
        } else {
          router.push('/auth/login');
        }
      } else {
        form.setError('email', {
          message: errorMessageFromBody(await response.text()),
        });
      }
    } catch (e) {
      form.setError('email', {
        message: t(
          'registration_general_error',
          'General error: {{error}}. Please check your browser console.',
          { error: String(e) }
        ),
      });
    } finally {
      setLoading(false);
    }
  };
  const renderProviders = () => {
    if (visibleProviders.length > 0) {
      return (
        <SsoStatusContext.Provider value={{ status: ssoStatus, setStatus: setSsoStatus }}>
          <div className="gap-[8px] flex flex-wrap">
            {visibleProviders.map((p) => {
              const Component = providerComponents[p.provider];
              return <Component key={p.provider} />;
            })}
          </div>
          <SsoStatusLine status={ssoStatus} />
          <InviteNotice inviteError={ssoStatus.inviteError} />
        </SsoStatusContext.Provider>
      );
    }

    if (providersError) {
      return (
        <div className="text-red-500 text-sm">
          {t('failed_to_fetch_auth_providers', 'Failed to fetch auth providers')}
        </div>
      );
    }

    // No configured OAuth providers (LOCAL maps to no social button) — the
    // email/password form below is the only registration method.
    return null;
  };
  return (
    <FormProvider {...form}>
      <form
        className="flex-1 flex"
        method="post"
        action="/auth/native/register"
        onSubmit={form.handleSubmit(onSubmit)}
      >
        <div className="flex flex-col flex-1">
          <div>
            <h1 className="text-[40px] font-[500] tracking-[-0.8px] text-start cursor-pointer">
              {t('sign_up', 'Sign Up')}
            </h1>
          </div>
          {nativeError && (
            <div
              role="alert"
              className="mt-[16px] rounded-[10px] border border-red-500/30 bg-red-500/10 p-3 text-[13px] text-red-400"
            >
              {t(nativeError.key, nativeError.fallback)}
            </div>
          )}
          {!isAfterProvider && visibleProviders.length > 0 && (
            <div className="text-[14px] mt-[32px] mb-[12px]">
              {t('continue_with', 'Continue With')}
            </div>
          )}
          <div className="flex flex-col">
            {!isAfterProvider && renderProviders()}
            {!isAfterProvider && visibleProviders.length > 0 && (
              <div className="h-[20px] mb-[24px] mt-[24px] relative">
                <div className="absolute w-full h-px bg-newTableBorder top-[50%] translate-y-[-50%]" />
                <div
                  className={`absolute z-1 justify-center items-center w-full start-0 top-[-4px] flex`}
                >
                  <div className="px-[16px]">{t('or', 'OR')}</div>
                </div>
              </div>
            )}
            <div className="flex flex-col gap-[12px]">
              <div className="text-textColor">
                {(!isAfterProvider || emailRequired) && (
                  <Input
                    label="Email"
                    translationKey="label_email"
                    {...form.register('email')}
                    type="email"
                    placeholder={t('email_address', 'Email Address')}
                  />
                )}
                {!isAfterProvider && (
                  <>
                    <Input
                      label="Password"
                      translationKey="label_password"
                      {...form.register('password')}
                      autoComplete="off"
                      type="password"
                      placeholder={t('label_password', 'Password')}
                    />
                    <Input
                      label="Name"
                      translationKey="label_name"
                      {...form.register('name')}
                      autoComplete="name"
                      type="text"
                      placeholder={t('label_name', 'Name')}
                    />
                  </>
                )}
                <Input
                  label="Company"
                  translationKey="label_company"
                  {...form.register('company')}
                  autoComplete="off"
                  type="text"
                  placeholder={t('label_company', 'Company')}
                />
              </div>
              <div className={clsx('text-[12px]')}>
                {t(
                  'by_registering_you_agree_to_our',
                  'By registering you agree to our'
                )}
                &nbsp;
                <a
                  href={`https://postmill.ai/terms`}
                  className="underline hover:font-bold"
                  rel="nofollow"
                >
                  {t('terms_of_service', 'Terms of Service')}
                </a>
                &nbsp;
                {t('and', 'and')}&nbsp;
                <a
                  href={`https://postmill.ai/privacy`}
                  rel="nofollow"
                  className="underline hover:font-bold"
                >
                  {t('privacy_policy', 'Privacy Policy')}
                </a>
                &nbsp;
              </div>
              <div className="text-center mt-6">
                <div className="w-full flex">
                  <Button
                    type="submit"
                    className="flex-1 rounded-[10px] h-[52px]!"
                    loading={loading}
                  >
                    {t('create_account', 'Create Account')}
                  </Button>
                </div>
                <p className="mt-4 text-sm">
                  {t('already_have_an_account', 'Already Have An Account?')}
                  &nbsp;
                  <Link
                    href="/auth/login"
                    className="underline  cursor-pointer"
                  >
                    {t('sign_in', 'Sign In')}
                  </Link>
                </p>
              </div>
            </div>
          </div>
        </div>
      </form>
    </FormProvider>
  );
}
