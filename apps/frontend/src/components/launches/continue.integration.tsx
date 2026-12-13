'use client';

import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HttpStatusCode } from 'axios';
import * as Sentry from '@sentry/nextjs';
import { useRouter } from 'next/navigation';
import { Redirect } from '@postmill-ai/frontend/components/layout/redirect';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import dayjs from 'dayjs';
import { continueProviderList } from '@postmill-ai/frontend/components/composer/providers/continue-provider/list';
import { IntegrationContext } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { useSocialProviderCatalog } from '@postmill-ai/frontend/components/shared/use-social-provider-catalog';

interface TwoStepState {
  integrationId: string;
  providerName?: string;
  onboarding: boolean;
  pages: any[];
  returnURL?: string;
}

interface SuccessState {
  message: string;
}

export const ContinueIntegration: FC<{
  provider: string;
  searchParams: any;
  logged: boolean;
}> = (props) => {
  const { provider, searchParams, logged } = props;
  const { push } = useRouter();
  const t = useT();
  const fetch = useFetch();
  const { extensionId, backendUrl } = useVariables();
  const [error, setError] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [twoStepState, setTwoStepState] = useState<TwoStepState | null>(null);
  const [successState, setSuccessState] = useState<SuccessState | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const { data: providerCatalog } = useSocialProviderCatalog(logged);

  // OAuth completing inside a connect popup (window.open from the channel
  // config modal). A popup gets postMessage+close on success and must NEVER
  // be redirected — a redirect in the tiny window hides errors and results.
  const isPopup =
    typeof window !== 'undefined' && !!window.opener && window.opener !== window;

  // t is NOT referentially stable — depending on it would re-fire the connect
  // effect per render (and the OAuth state is single-use). Read it via a ref.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  });

  // The OAuth state AND code are single-use, and several deps above can
  // change identity on unrelated re-renders — without this guard a second
  // effect fire re-POSTs the spent state/code, the provider rejects it, and
  // a SUCCESSFUL connect ends on a false "Could not add provider" screen in
  // the popup (observed live on Pinterest, 2026-09-06).
  const firedRef = useRef(false);

  // Helper to handle navigation - redirects if logged or returnURL exists, otherwise shows inline
  const navigateOrShow = useCallback(
    (path: string, returnURL: string | undefined, successMessage: string) => {
      // OAuth completing inside a connect popup (window.open from the channel
      // config modal): hand the result to the opener and close the popup
      // instead of navigating it. Full-page flows are untouched.
      if (isPopup) {
        try {
          window.opener.postMessage(
            {
              type: 'postmill:channel-connected',
              provider,
              message: successMessage,
            },
            window.location.origin
          );
          window.close();
          return;
        } catch {
          // Opener unreachable — fall through to normal in-window navigation.
        }
      }
      if (returnURL) {
        // If returnURL exists, always redirect to it with the path params
        const params = path.includes('?') ? path.split('?')[1] : '';
        push(params ? `${returnURL}?${params}` : returnURL);
      } else if (logged) {
        // If logged in without returnURL, use normal navigation
        push(path);
      } else {
        // If not logged in without returnURL, show success inline
        setSuccessState({ message: successMessage });
      }
    },
    [logged, push, provider, isPopup]
  );
  const modifiedParams = useMemo(() => {
    if (provider === 'mewe') {
      return {
        state: searchParams.state || '',
        code: searchParams.loginRequestToken || '',
        refresh: searchParams.refresh || '',
      };
    }
    if (provider === 'x') {
      return {
        state: searchParams.oauth_token || '',
        code: searchParams.oauth_verifier || '',
        refresh: searchParams.refresh || '',
      };
    }

    if (provider === 'vk') {
      return {
        ...searchParams,
        state: searchParams.state || '',
        code: searchParams.code + '&&&&' + searchParams.device_id,
      };
    }

    // Misskey-family MiAuth: the callback carries only `?session=<uuid>` (no
    // state/code). The session UUID IS the OAuth state (generated as a UUID in
    // the family base's generateAuthUrl), so map it onto both.
    if (provider === 'misskey' || provider === 'sharkey') {
      return {
        state: searchParams.session || '',
        code: searchParams.session || '',
        refresh: searchParams.refresh || '',
      };
    }

    if (provider === 'mewe') {
      const hash =
        typeof window !== 'undefined' ? window.location.hash.substring(1) : '';
      const hashParams = new URLSearchParams(hash);
      return {
        state: hashParams.get('state') || searchParams.state || '',
        code: hashParams.get('loginRequestToken') || '',
        refresh: searchParams.refresh || '',
      };
    }

    return searchParams;
  }, [provider, searchParams]);

  useEffect(() => {
    if (firedRef.current) return;
    firedRef.current = true;
    (async () => {
      const timezone = String(dayjs.tz().utcOffset());

      // A callback with no authorization code can never succeed — POSTing it
      // just 400s on the DTO with a raw "code must be a string" validation
      // message that leaks into the UI and Sentry (POSTMILL-APP-9). This
      // happens on OAuth error redirects (?error=...) — user denial or a
      // misconfigured app — and on stray hits of the callback URL. Intercept
      // before the POST and show a clean reason instead.
      if (!modifiedParams.code) {
        // X (OAuth 1.0a) signals denial as ?denied=<token>.
        const denied =
          ['access_denied', 'user_cancelled_login', 'user_cancelled_authorize'].includes(
            searchParams.error
          ) || !!searchParams.denied;
        const expectedProviderOutcome =
          denied || searchParams.error === 'consent_required';
        const providerError = searchParams.error
          ? `${searchParams.error}${
              searchParams.error_description
                ? `: ${searchParams.error_description}`
                : ''
            }`
          : null;
        if (!expectedProviderOutcome) {
          Sentry.captureException(
            new Error(
              `Channel connect failed for ${provider}: ${
                providerError || 'callback missing authorization code'
              }`
            ),
            {
              extra: {
                provider,
                error: searchParams.error,
                errorDescription: searchParams.error_description,
              },
            }
          );
        }
        setErrorMessage(
          denied
            ? tRef.current(
                'channel_authorization_cancelled',
                'Authorization was cancelled — nothing was connected.'
              )
            : providerError
              ? tRef.current(
                  'channel_authorization_failed',
                  'Authorization failed: {{error}}',
                  { error: providerError }
                )
              : tRef.current(
                  'channel_authorization_missing_code',
                  'Authorization did not complete — no authorization code was returned. Please try connecting again.'
                )
        );
        setError(true);
        return;
      }

      // The POST body must stay within ConnectIntegrationDto's whitelist
      // (state/code/refresh/timezone): the global forbidNonWhitelisted pipe
      // rejects any other callback param — Discord sends guild_id/permissions,
      // Google sends scope (same disease as the two-step save, PR #65).
      const connectBody = () =>
        JSON.stringify({
          state: modifiedParams.state,
          code: modifiedParams.code,
          refresh: modifiedParams.refresh,
          timezone,
        });

      // Try public endpoint first (handles both public and fallback scenarios)
      let data = await fetch(`/integrations/social-connect/${provider}`, {
        method: 'POST',
        body: connectBody(),
      });

      // Parse the 400 body ONCE — Response bodies are single-read; a second
      // .json() throws and the real reason is lost (this hid the Discord
      // guild_id 400 behind a message-less "Could not add provider").
      let errorData: any = null;

      // If public endpoint fails with specific errors, try authenticated endpoint
      if (data.status === HttpStatusCode.BadRequest) {
        errorData = await data.json().catch(() => ({}));
        // "Invalid connection type" means this wasn't started as a public flow
        if (
          errorData.message?.includes('Invalid connection type') ||
          errorData.message?.includes('Invalid or expired state')
        ) {
          data = await fetch(`/integrations/social-connect/${provider}`, {
            method: 'POST',
            body: connectBody(),
          });
          errorData = null; // new response — body not yet read
        }
      }

      if (data.status === HttpStatusCode.PreconditionFailed) {
        const { returnURL } = await data.json().catch(() => ({}));
        navigateOrShow(
          `/posts?precondition=true`,
          returnURL,
          'Precondition failed'
        );
        return;
      }

      if (data.status === HttpStatusCode.NotAcceptable) {
        const { msg, returnURL } = await data.json();
        navigateOrShow(`/posts?msg=${msg}`, returnURL, msg);
        return;
      }

      if (
        data.status !== HttpStatusCode.Ok &&
        data.status !== HttpStatusCode.Created
      ) {
        const body = errorData ?? (await data.json().catch(() => ({})));
        const rawMessage = body.message || body.msg;
        // ValidationPipe messages arrive as an array — join for display.
        const message = Array.isArray(rawMessage)
          ? rawMessage.join(', ')
          : rawMessage;
        // Expected provider rejections are user-correctable and already logged
        // by the backend. Unexpected responses still need full Sentry context.
        if (body.code !== 'CHANNEL_AUTHORIZATION_REJECTED') {
          Sentry.captureException(
            new Error(
              `Channel connect failed for ${provider}: ${
                message || `HTTP ${data.status}`
              }`
            ),
            { extra: { provider, status: data.status, body } }
          );
        }
        setErrorMessage(
          message ||
            tRef.current(
              'could_not_add_provider_with_status',
              'Could not add provider (error {{status}})',
              { status: String(data.status) }
            )
        );
        setError(true);
        return;
      }

      const {
        inBetweenSteps,
        id,
        providerName,
        onboarding: resOnboarding,
        pages,
        returnURL,
        extensionToken,
      } = await data.json();
      const onboarding = resOnboarding || searchParams.onboarding === 'true';

      // Store refresh token in extension for background cookie refresh
      if (
        extensionToken &&
        extensionId &&
        typeof chrome !== 'undefined' &&
        chrome?.runtime?.sendMessage
      ) {
        try {
          chrome.runtime.sendMessage(
            extensionId,
            {
              type: 'STORE_REFRESH_TOKEN',
              provider,
              integrationId: id,
              jwt: extensionToken,
              backendUrl,
            },
            () => {}
          );
        } catch {
          // Silently ignore — extension may not be available
        }
      }

      // If it's a two-step provider, show the selection UI inline
      if (inBetweenSteps && !searchParams.refresh) {
        setTwoStepState({
          integrationId: id,
          providerName,
          onboarding,
          pages: pages || [],
          returnURL,
        });
        return;
      }

      navigateOrShow(
        `/posts?added=${provider}&msg=Channel Updated${
          onboarding ? '&onboarding=true' : ''
        }`,
        returnURL,
        'Channel Updated'
      );
    })().catch((err) => {
      // Network-level failure (fetch threw) — without this the page hangs on
      // "Adding Channel" forever with nothing logged anywhere.
      Sentry.captureException(err, { extra: { provider } });
      setErrorMessage(
        tRef.current('network_error_adding_channel', 'Network error while connecting the channel')
      );
      setError(true);
    });
  }, [
    fetch,
    modifiedParams,
    provider,
    navigateOrShow,
    extensionId,
    backendUrl,
    searchParams.onboarding,
    searchParams.refresh,
    searchParams.error,
    searchParams.error_description,
    searchParams.denied,
  ]);

  const onSave = useCallback(
    async (data: any) => {
      if (!twoStepState) return;

      setIsSaving(true);
      setErrorMessage(null);

      try {
        // Use public or authenticated endpoint based on the flow
        const endpoint = logged
          ? `/integrations/provider/${twoStepState.integrationId}/connect`
          : `/integrations/public/provider/${twoStepState.integrationId}/connect`;

        const response = await fetch(endpoint, {
          method: 'POST',
          // Only the selection fields + state. Spreading the OAuth callback
          // params (code & co.) trips the global forbidNonWhitelisted pipe —
          // "property code should not exist" (observed live on Facebook page
          // save). `state` stays: the public endpoint resolves the org by it.
          body: JSON.stringify({ state: modifiedParams.state, ...data }),
        });

        if (
          response.status !== HttpStatusCode.Ok &&
          response.status !== HttpStatusCode.Created
        ) {
          const errorData = await response.json().catch(() => ({}));
          const message =
            errorData.message || 'Failed to save channel configuration';
          // Two-step (Select Page) keeps its UI on failure — surface the reason
          // inline instead of swapping to the full-page error (which the
          // two-step branch's render order would swallow anyway). Report it so
          // silent save failures stay visible in Sentry.
          Sentry.captureException(
            new Error(`Two-step provider save failed: ${message}`),
            { extra: { provider, status: response.status } }
          );
          // twoStepState is guaranteed here (early return above) — the two-step
          // UI stays up and shows the reason inline.
          setErrorMessage(message);
          return;
        }

        navigateOrShow(
          `/posts?added=${provider}&msg=Channel Added${
            twoStepState.onboarding ? '&onboarding=true' : ''
          }`,
          twoStepState.returnURL,
          'Channel Added'
        );
      } catch (err) {
        Sentry.captureException(err);
        setErrorMessage('Failed to save channel configuration');
      } finally {
        setIsSaving(false);
      }
    },
    [twoStepState, fetch, modifiedParams, provider, navigateOrShow, logged]
  );

  const Provider = useMemo(() => {
    return (
      continueProviderList[provider as keyof typeof continueProviderList] ||
      null
    );
  }, [provider]);

  const providerDisplayName =
    twoStepState?.providerName ||
    providerCatalog?.find((entry) => entry.identifier === provider)
      ?.providerName ||
    t('unavailable_platform', 'Unavailable platform');

  // Success state for non-logged users without returnURL
  if (successState) {
    return (
      <div className="flex flex-1 items-center justify-center text-textColor relative overflow-hidden">
        {/* Background gradient decoration */}
        <div className="absolute inset-0 opacity-30">
          <div className="absolute top-[20%] left-[10%] w-[300px] h-[300px] bg-btnPrimary rounded-full blur-[120px]" />
          <div className="absolute bottom-[20%] right-[10%] w-[250px] h-[250px] bg-ai rounded-full blur-[120px]" />
        </div>

        <div className="relative z-10 text-center">
          <div className="w-[80px] h-[80px] mx-auto mb-[24px] rounded-full bg-green-500/20 flex items-center justify-center">
            <svg
              className="w-[40px] h-[40px] text-green-500"
              fill="currentColor"
              viewBox="0 0 20 20"
            >
              <path
                fillRule="evenodd"
                d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                clipRule="evenodd"
              />
            </svg>
          </div>
          <div className="text-[28px] font-semibold mb-[12px]">
            {t('channel_connected', 'Channel Connected!')}
          </div>
          <div className="text-[16px] text-newTableText max-w-[400px]">
            {successState.message ||
              t(
                'channel_connected_description',
                'Your {{provider}} channel has been successfully connected. You can close this window now.',
                { provider: providerDisplayName }
              )}
          </div>
        </div>
      </div>
    );
  }

  // Show the two-step selection UI
  if (twoStepState && Provider) {
    return (
      <div className="flex flex-1 items-center justify-center text-textColor relative overflow-hidden">
        {/* Background gradient decoration */}
        <div className="absolute inset-0 opacity-30">
          <div className="absolute top-[20%] left-[10%] w-[300px] h-[300px] bg-btnPrimary rounded-full blur-[120px]" />
          <div className="absolute bottom-[20%] right-[10%] w-[250px] h-[250px] bg-ai rounded-full blur-[120px]" />
        </div>

        {/* Content */}
        <div className="relative z-10 w-full max-w-[550px] mx-auto px-[20px]">
          <div className="bg-newBgColorInner rounded-[16px] p-[32px] flex flex-col gap-[24px]">
            <div className="flex flex-col gap-[8px] text-center">
              <h1 className="text-[24px] font-semibold">
                {t('configure_your_channel', 'Configure Your Channel')}
              </h1>
              <p className="text-[14px] text-newTableText">
                {t(
                  'select_the_page_or_account',
                  'Select the {{provider}} page or account you want to connect.',
                  { provider: providerDisplayName }
                )}
              </p>
              {!!errorMessage && (
                <div
                  role="alert"
                  className="rounded-[8px] border border-red-500/30 bg-red-500/10 px-[12px] py-[10px] text-[13px] text-dangerText"
                >
                  {errorMessage}
                </div>
              )}
            </div>

            <IntegrationContext.Provider
              value={{
                date: newDayjs(),
                value: [],
                allIntegrations: [],
                integration: {
                  editor: 'normal',
                  additionalSettings: '',
                  display: '',
                  time: [{ time: 0 }],
                  id: twoStepState.integrationId,
                  type: '',
                  name: '',
                  picture: '',
                  inBetweenSteps: true,
                  changeNickName: false,
                  changeProfilePicture: false,
                  identifier: provider,
                },
              }}
            >
              <Provider
                onSave={onSave}
                existingId={[]}
                initialData={twoStepState.pages}
                isSaving={isSaving}
              />
            </IntegrationContext.Provider>
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-1 items-center justify-center text-textColor relative overflow-hidden">
        {/* Background gradient decoration */}
        <div className="absolute inset-0 opacity-30">
          <div className="absolute top-[20%] left-[10%] w-[300px] h-[300px] bg-btnPrimary rounded-full blur-[120px]" />
          <div className="absolute bottom-[20%] right-[10%] w-[250px] h-[250px] bg-ai rounded-full blur-[120px]" />
        </div>

        <div className="relative z-10 text-center">
          <div className="w-[80px] h-[80px] mx-auto mb-[24px] rounded-full bg-red-500/20 flex items-center justify-center">
            <svg
              className="w-[40px] h-[40px] text-red-500"
              fill="currentColor"
              viewBox="0 0 20 20"
            >
              <path
                fillRule="evenodd"
                d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z"
                clipRule="evenodd"
              />
            </svg>
          </div>
          <div className="text-[28px] font-semibold mb-[12px]">
            {t('could_not_add_provider', 'Could not add provider.')}
          </div>
          <div className="text-[16px] text-newTableText max-w-[400px]">
            {errorMessage ||
              (isPopup
                ? t(
                    'you_can_close_this_window',
                    'You can close this window and try again.'
                  )
                : t(
                    'you_are_being_redirected_back',
                    'You are being redirected back'
                  ))}
          </div>
          {/* A popup must never redirect — it is a tiny OAuth window, and a
              redirect hides the error before it can be read. */}
          {logged && !isPopup && <Redirect url="/posts" delay={3000} />}
        </div>
      </div>
    );
  }

  // Loading state
  return (
    <div className="flex flex-1 items-center justify-center text-textColor relative overflow-hidden">
      {/* Background gradient decoration */}
      <div className="absolute inset-0 opacity-30">
        <div className="absolute top-[20%] left-[10%] w-[300px] h-[300px] bg-btnPrimary rounded-full blur-[120px]" />
        <div className="absolute bottom-[20%] right-[10%] w-[250px] h-[250px] bg-ai rounded-full blur-[120px]" />
      </div>

      <div className="relative z-10 text-center">
        <div className="text-[28px] font-semibold mb-[12px]">
          {t('adding_channel', 'Adding Channel')}
        </div>
        <div className="text-[16px] text-newTableText">
          {t('please_wait', 'Please wait while we connect your account...')}
        </div>
        {/* Loading spinner */}
        <div className="mt-[32px] flex justify-center">
          <div className="w-[48px] h-[48px] border-[3px] border-btnPrimary border-t-transparent rounded-full animate-spin" />
        </div>
      </div>
    </div>
  );
};
