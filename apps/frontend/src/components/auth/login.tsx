'use client';
import { storageSet } from '@postmill-ai/frontend/lib/safe-storage';

import { useForm, SubmitHandler, FormProvider } from 'react-hook-form';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import Link from 'next/link';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import { useMemo, useState } from 'react';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { LoginUserDto } from '@postmill-ai/nestjs-libraries/dtos/auth/login.user.dto';
import { GithubProvider } from '@postmill-ai/frontend/components/auth/providers/github.provider';
import { OauthProvider } from '@postmill-ai/frontend/components/auth/providers/oauth.provider';
import { GoogleProvider } from '@postmill-ai/frontend/components/auth/providers/google.provider';
import { FacebookProvider } from '@postmill-ai/frontend/components/auth/providers/facebook.provider';
import { XProvider } from '@postmill-ai/frontend/components/auth/providers/x.provider';
import { LinkedinProvider } from '@postmill-ai/frontend/components/auth/providers/linkedin.provider';
import { FarcasterProvider } from '@postmill-ai/frontend/components/auth/providers/farcaster.provider';
import { AppleProvider } from '@postmill-ai/frontend/components/auth/providers/apple.provider';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import useSWR from 'swr';
import dynamic from 'next/dynamic';
import { WalletUiProvider } from '@postmill-ai/frontend/components/auth/providers/placeholder/wallet.ui.provider';
import {
  SsoStatusContext,
  SsoStatus,
  navigateAfterAuth,
} from '@postmill-ai/frontend/components/auth/sso-popup';
import { SsoStatusLine } from '@postmill-ai/frontend/components/auth/sso-status';
import { useReturnUrl } from '@postmill-ai/frontend/app/(app)/auth/return.url.component';

const WalletProvider = dynamic(
  () => import('@postmill-ai/frontend/components/auth/providers/wallet.provider'),
  {
    ssr: false,
    loading: () => <WalletUiProvider />,
  }
);

export interface AuthProvider {
  provider: string;
  displayName: string;
}

export const useAuthProviders = () => {
  const fetch = useFetch();
  return useSWR<{ providers: AuthProvider[] }>('auth-providers', async () => {
    const res = await fetch('/auth/providers');
    if (!res.ok) throw new Error('failed_to_fetch_auth_providers');
    return res.json();
  });
};

export const providerComponents: Record<string, React.ComponentType> = {
  LOCAL: () => null,
  GITHUB: GithubProvider,
  GOOGLE: GoogleProvider,
  FACEBOOK: FacebookProvider,
  X: XProvider,
  LINKEDIN: LinkedinProvider,
  FARCASTER: FarcasterProvider,
  GENERIC: OauthProvider,
  WALLET: WalletProvider,
  APPLE: AppleProvider,
};

type Inputs = {
  email: string;
  password: string;
  providerToken: '';
  provider: 'LOCAL';
};
export function Login() {
  const t = useT();
  const { getAndClear: getAndClearReturnUrl } = useReturnUrl();
  const [loading, setLoading] = useState(false);
  const [notActivated, setNotActivated] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [ssoStatus, setSsoStatus] = useState<SsoStatus>({ waiting: false, error: null });
  const { data: providersData, error: providersError } = useAuthProviders();
  // Providers with a real button (LOCAL maps to null) — the "Continue With"
  // label and "OR" divider render only when at least one button will.
  const visibleProviders = (providersData?.providers ?? []).filter(
    (p) => p.provider !== 'LOCAL' && providerComponents[p.provider]
  );
  const resolver = useMemo(() => {
    return classValidatorResolver(LoginUserDto);
  }, []);
  const form = useForm<Inputs>({
    resolver,
    defaultValues: {
      providerToken: '',
      provider: 'LOCAL',
    },
  });
  const fetchData = useFetch();
  const onSubmit: SubmitHandler<Inputs> = async (data) => {
    setLoading(true);
    setNotActivated(false);
    setInviteError(null);
    let signedIn = false;
    try {
      const login = await fetchData('/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          ...data,
          provider: 'LOCAL',
        }),
      });
      if (login.status === 400) {
        const errorMessage = await login.text();
        if (errorMessage === 'User is not activated') {
          setNotActivated(true);
        } else {
          form.setError('email', {
            message: errorMessage,
          });
        }
        return;
      }
      const result = login.ok ? await login.json().catch(() => null) : null;
      if (result?.login !== true) {
        form.setError('email', {
          message: t('error_occurred', 'An error occurred. Please try again.'),
        });
        return;
      }
      storageSet('local', 'lastLogin', new Date().toISOString());
      // Login still succeeded (the auth cookie is set), but a skipped invite
      // join carries the reason so we can explain why the user is not in the
      // invited workspace. The backend suppresses `reload` in that case.
      if (result?.inviteError) {
        setInviteError(result.inviteError);
      } else {
        signedIn = true;
      }
    } catch {
      form.setError('email', {
        message: t('error_occurred', 'An error occurred. Please try again.'),
      });
    } finally {
      if (!signedIn) {
        setLoading(false);
      }
    }
  };

  const inviteErrorMessage =
    inviteError === 'invitation_already_used'
      ? t('invitation_already_used', 'This invitation has already been used.')
      : inviteError === 'workspace_plan_requires_upgrade'
        ? t(
            'invitation_workspace_plan_requires_upgrade',
            "This workspace can't add members on its current plan."
          )
        : inviteError
          ? t(
              'invitation_join_failed',
              'You signed in, but could not join the invited workspace.'
            )
          : null;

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
    // email/password form below is the only login method.
    return null;
  };

  return (
    <FormProvider {...form}>
      <form
        className="flex-1 flex"
        method="post"
        onSubmit={form.handleSubmit(onSubmit)}
      >
        <div className="flex flex-col flex-1">
          <div>
            <h1 className="text-[40px] font-[500] tracking-[-0.8px] text-start cursor-pointer">
              {t('sign_in', 'Sign In')}
            </h1>
          </div>
          {visibleProviders.length > 0 && (
            <div className="text-[14px] mt-[32px] mb-[12px]">
              {t('continue_with', 'Continue With')}
            </div>
          )}
          <div className="flex flex-col">
            {renderProviders()}
            {visibleProviders.length > 0 && (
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
                <Input
                  label="Email"
                  translationKey="label_email"
                  {...form.register('email')}
                  type="email"
                  placeholder={t('email_address', 'Email Address')}
                />
                <Input
                  label="Password"
                  translationKey="label_password"
                  {...form.register('password')}
                  autoComplete="off"
                  type="password"
                  placeholder={t('label_password', 'Password')}
                />
              </div>
              {inviteErrorMessage && (
                <div
                  className="bg-amber-500/10 border border-amber-500/30 rounded-[10px] p-4 mb-4"
                  role="alert"
                >
                  <p className="text-amber-400 text-sm mb-2">
                    {inviteErrorMessage}
                  </p>
                  <Link
                    href="/dashboard"
                    onClick={(e) => {
                      // The backend suppresses the generic `reload` header when
                      // an invite reason is present, so this link has to land
                      // the same way that reload would: honour the stored
                      // returnUrl (e.g. /oauth/authorize) before /dashboard.
                      e.preventDefault();
                      navigateAfterAuth('reload', getAndClearReturnUrl);
                    }}
                    className="text-amber-400 underline hover:font-bold text-sm"
                  >
                    {t('continue_to_dashboard', 'Continue to dashboard')}
                  </Link>
                </div>
              )}
              {notActivated && (
                <div className="bg-amber-500/10 border border-amber-500/30 rounded-[10px] p-4 mb-4">
                  <p className="text-amber-400 text-sm mb-2">
                    {t(
                      'account_not_activated',
                      'Your account is not activated yet. Please check your email for the activation link.'
                    )}
                  </p>
                  <Link
                    href="/auth/activate"
                    className="text-amber-400 underline hover:font-bold text-sm"
                  >
                    {t('resend_activation_email', 'Resend Activation Email')}
                  </Link>
                </div>
              )}
              <div className="text-center mt-6">
                <div className="w-full flex">
                  <Button
                    type="submit"
                    className="flex-1 rounded-[10px] h-[52px]!"
                    loading={loading}
                  >
                    {t('sign_in_1', 'Sign in')}
                  </Button>
                </div>
                <p className="mt-4 text-sm">
                  {t('don_t_have_an_account', "Don't Have An Account?")}&nbsp;
                  <Link href="/auth" className="underline cursor-pointer">
                    {t('sign_up', 'Sign Up')}
                  </Link>
                </p>
                <p className="mt-4 text-sm">
                  <Link
                    href="/auth/forgot"
                    className="underline hover:font-bold cursor-pointer"
                  >
                    {t('forgot_password', 'Forgot password')}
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
