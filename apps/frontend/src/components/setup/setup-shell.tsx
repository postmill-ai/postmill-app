'use client';

import React, { ReactNode, useCallback } from 'react';
import clsx from 'clsx';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { Logo } from '@postmill-ai/frontend/components/new-layout/logo';
import { Wordmark } from '@postmill-ai/frontend/components/new-layout/wordmark';
import { UserAvatarMenu } from '@postmill-ai/frontend/components/new-layout/user-avatar-menu';
import { jakartaSans } from '@postmill-ai/frontend/components/new-layout/jakarta-sans';
import { ContextWrapper } from '@postmill-ai/frontend/components/layout/user.context';
import { ToolTip } from '@postmill-ai/frontend/components/layout/top.tip';
import { Toaster } from '@postmill-ai/react/toaster/toaster';
import { MantineWrapper } from '@postmill-ai/react/helpers/mantine.wrapper';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { FirstBillingComponent } from '@postmill-ai/frontend/components/billing/first.billing.component';
import dynamic from 'next/dynamic';
import {
  SetupGuideButton,
  SetupGuideProvider,
} from '@postmill-ai/frontend/components/setup/setup-guide';

const ModeComponent = dynamic(
  () => import('@postmill-ai/frontend/components/layout/mode.component'),
  { ssr: false }
);

export function SetupShell({ children }: { children: ReactNode }) {
  const fetch = useFetch();
  const t = useT();
  const { billingEnabled, isGeneral } = useVariables();

  const load = useCallback(
    async (path: string) => {
      const res = await fetch(path);
      // Without this check a non-2xx body (notably the throttler's
      // `{"statusCode":429,...}`) is parsed as the user object. Any error body is
      // truthy and lacks `setupCompleted`, so SetupWizard would keep a completed
      // organization in the one-time setup flow. Throw instead so SWR retries and
      // surfaces the terminal recovery UI below.
      if (!res.ok) {
        throw new Error(`Failed to load ${path}: ${res.status}`);
      }
      const user = await res.json();
      if (!user || typeof user !== 'object') {
        throw new Error(`Invalid response from ${path}`);
      }
      return user;
    },
    [fetch]
  );

  const {
    data: user,
    error: userError,
    mutate,
  } = useSWR('/user/self', load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
    revalidateIfStale: false,
    refreshWhenOffline: false,
    refreshWhenHidden: false,
    // Ride out a backend restart (every deploy hard-restarts it); the app-wide
    // default of 3 retries can be exhausted before the API is back. Once these
    // run out the recovery UI below offers a manual Retry.
    errorRetryCount: 10,
  });

  if (!user) {
    // Render nothing while the first request is still in flight. An
    // unauthenticated visitor will be bounced to /auth/login by the fetch
    // interceptor in LayoutContext.
    if (userError) {
      return (
        <div
          className={clsx(
            'min-h-screen flex flex-col gap-[12px] items-center justify-center text-newTextColor',
            jakartaSans.className
          )}
        >
          <div className="text-[14px]">
            {t(
              'could_not_load_your_account',
              'We could not load your account. Please try again.'
            )}
          </div>
          <button
            type="button"
            onClick={() => mutate()}
            className="h-[36px] px-[16px] rounded-[8px] border border-newTableBorder hover:bg-boxHover text-[13px]"
          >
            {t('retry', 'Retry')}
          </button>
        </div>
      );
    }
    return null;
  }

  // Setup configures providers and is part of the app shell: with billing on, a
  // workspace without a live plan must land on the plan picker instead, or a
  // freshly registered owner would reach setup without ever seeing the gate.
  if (billingEnabled && isGeneral && !user.hasLivePlan) {
    return (
      <ContextWrapper user={user}>
        <MantineWrapper>
          <ToolTip />
          <Toaster />
          <div
            className={clsx(
              'flex flex-col min-h-screen min-w-full text-newTextColor p-[12px]',
              jakartaSans.className
            )}
          >
            <FirstBillingComponent />
          </div>
        </MantineWrapper>
      </ContextWrapper>
    );
  }

  return (
    <ContextWrapper user={user}>
      <MantineWrapper>
        <SetupGuideProvider>
          <ToolTip />
          <Toaster />
          <div className="flex flex-col h-screen min-w-full text-newTextColor bg-primary overflow-hidden">
            <header className="flex items-center justify-between h-[60px] px-[20px] border-b border-newBorder shrink-0">
              <div className="flex items-center gap-[10px]">
                <Logo size={28} className="" />
                <Wordmark height={26} className="text-newTextColor" />
              </div>
              <div className="flex items-center gap-[12px]">
                <SetupGuideButton />
                <ModeComponent />
                <UserAvatarMenu />
              </div>
            </header>
            <main className="flex-1 min-h-0 overflow-hidden">{children}</main>
          </div>
        </SetupGuideProvider>
      </MantineWrapper>
    </ContextWrapper>
  );
}
