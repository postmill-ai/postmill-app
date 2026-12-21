'use client';

import React, { useCallback, useEffect, useMemo, type FC } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { UserDetailDto } from '@postmill-ai/nestjs-libraries/dtos/users/user.details.dto';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import i18next from '@postmill-ai/react/translation/i18next';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import { ProfileComponent } from '@postmill-ai/frontend/components/settings/profile.component';
import MetricComponent from '@postmill-ai/frontend/components/settings/metric.component';
import ChangePasswordComponent from '@postmill-ai/frontend/components/settings/change-password.component';
import EmailVerificationComponent from '@postmill-ai/frontend/components/settings/email-verification.component';
import { NotificationPreferencesPanel } from '@postmill-ai/frontend/components/settings/notifications/notification-preferences.panel';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { useParams, useRouter } from 'next/navigation';

const tabs = [
  { key: 'profile', label: 'Profile' },
  { key: 'security', label: 'Security' },
  { key: 'notifications', label: 'Notifications' },
] as const;
// Keys profile/notifications already exist in translation.json; security is added
// in the same i18n backfill so all three tabs translate consistently.

type TabKey = (typeof tabs)[number]['key'];

export default function ProfilePage() {
  const t = useT();
  const fetch = useFetch();
  const toast = useToaster();
  const router = useRouter();
  // Tabs are real paths (/user/me, /user/me/security, /user/me/notifications)
  // so they're linkable — e.g. the "account settings" footer in system emails
  // goes straight to /user/me/notifications. `/user/me` (and `/user/me/profile`)
  // is the default profile view; anything unknown falls back to it.
  const params = useParams<{ tab?: string[] }>();
  const rawTab = params.tab?.[0];
  const tab: TabKey = tabs.some(({ key }) => key === rawTab)
    ? (rawTab as TabKey)
    : 'profile';

  useEffect(() => {
    if (rawTab && rawTab !== tab) {
      router.replace('/user/me');
    }
  }, [rawTab, tab, router]);

  const resolver = useMemo(() => classValidatorResolver(UserDetailDto), []);
  const form = useForm<UserDetailDto>({ resolver });

  const loadProfile = useCallback(async () => {
    const personal = await (await fetch('/user/personal')).json();
    // One "Name" field, as at sign-up: older profiles split the name, and every
    // display joins name + lastName, so merge them here and save as one.
    form.setValue(
      'fullname',
      [personal.name, personal.lastName].filter(Boolean).join(' ')
    );
    form.setValue('lastName', '');
    form.setValue('bio', personal.bio || '');
    form.setValue('picture', personal.picture);
  }, [form, fetch]);

  useEffect(() => {
    loadProfile();
  }, [loadProfile]);

  const submit = useCallback(async (val: UserDetailDto) => {
    await fetch('/user/personal', {
      method: 'POST',
      body: JSON.stringify(val),
    });
    toast.show(t('profile_updated', 'Profile updated'), 'success');
  }, [fetch, toast, t]);

  return (
    <div className="flex flex-col max-w-[800px] mx-auto w-full p-[24px]">
      {/* The top bar names this page ("Profile"); "Settings" here was
          confused with the workspace Settings. */}
      <OverflowTabs
        items={tabs.map(({ key, label }) => ({ key, label: t(key, label) }))}
        activeKey={tab}
        onSelect={(key) =>
          router.push(key === 'profile' ? '/user/me' : `/user/me/${key}`)
        }
        ariaLabel={t('more_tabs', 'More tabs')}
        listAriaLabel={t('profile', 'Profile')}
        className="mb-[24px]"
      />

      {tab === 'profile' && (
        <FormProvider {...form}>
          <form onSubmit={form.handleSubmit(submit)}>
            <ProfileComponent form={form} isLoading={false} />
            <MetricComponent />
          </form>
        </FormProvider>
      )}

      {tab === 'security' && (
        <>
          <EmailVerificationComponent />
          <ChangePasswordComponent />
          <div className="bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[24px] mt-[16px] flex flex-col gap-[24px]">
            <h4 className="text-[16px] font-[600]">{t('active_sessions', 'Active sessions')}</h4>
            <SessionsList />
            <button
              type="button"
              onClick={async () => {
                const confirmed = await deleteDialog(
                  t('logout_all_devices_confirm', 'Are you sure you want to log out all devices? You will be redirected to the login page.'),
                  t('logout_all', 'Log out all devices'),
                  t('confirm_logout', 'Confirm log out')
                );
                if (confirmed) {
                  await fetch('/user/sessions/revoke-all', { method: 'POST' });
                  await fetch('/user/logout', { method: 'POST' });
                  window.location.href = '/auth/login';
                }
              }}
              className="bg-red/10 border border-red/30 text-red rounded-[6px] px-[16px] py-[10px] text-[13px] font-[500] w-fit cursor-pointer hover:bg-red/20 transition-colors"
            >
              {t('logout_all', 'Log out all devices')}
            </button>
          </div>
        </>
      )}

      {tab === 'notifications' && <NotificationPreferencesPanel />}
    </div>
  );
}

interface Session {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastUsedAt: string;
  current: boolean;
}

function parseUA(ua: string, t: ReturnType<typeof useT>) {
  let browserKey = 'browser_unknown';
  let browserDefault = 'Unknown Browser';
  let osKey = 'os_unknown';
  let osDefault = 'Unknown OS';
  let isMobile = false;

  if (/Edge?|Edg?\//.test(ua)) {
    browserKey = 'browser_edge';
    browserDefault = 'Edge';
  } else if (/Chrome/.test(ua) && !/Edg/.test(ua)) {
    browserKey = 'browser_chrome';
    browserDefault = 'Chrome';
  } else if (/Firefox/.test(ua)) {
    browserKey = 'browser_firefox';
    browserDefault = 'Firefox';
  } else if (/Safari/.test(ua) && !/Chrome/.test(ua)) {
    browserKey = 'browser_safari';
    browserDefault = 'Safari';
  }

  if (/Windows/.test(ua)) {
    osKey = 'os_windows';
    osDefault = 'Windows';
  } else if (/Mac/.test(ua) && !/iPhone|iPad/.test(ua)) {
    osKey = 'os_macos';
    osDefault = 'macOS';
  } else if (/Android/.test(ua)) {
    osKey = 'os_android';
    osDefault = 'Android';
  } else if (/iPhone|iPad/.test(ua)) {
    osKey = 'os_ios';
    osDefault = 'iOS';
  } else if (/Linux/.test(ua)) {
    osKey = 'os_linux';
    osDefault = 'Linux';
  }

  if (/Mobi|Android|iPhone|iPad|iPod/.test(ua)) isMobile = true;

  return {
    browser: t(browserKey, browserDefault),
    os: t(osKey, osDefault),
    isMobile,
  };
}

function formatDate(iso: string) {
  try {
    return new Intl.DateTimeFormat(i18next.resolvedLanguage || 'en', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

const useSessions = () => {
  const fetch = useFetch();

  const load = useCallback(async (): Promise<Session[]> => {
    return (await fetch('/user/sessions')).json();
  }, [fetch]);

  return useSWR<Session[]>('user-sessions', load);
};

const SessionsList: FC = () => {
  const t = useT();
  const fetch = useFetch();
  const { data, mutate } = useSessions();
  const sessions = data || [];

  const revokeSession = useCallback(async (id: string) => {
    await fetch(`/user/sessions/${id}/revoke`, { method: 'POST' });
    mutate();
  }, [fetch, mutate]);

  return (
    <div className="flex flex-col gap-[12px]">
      {sessions.map((session) => {
        const parsed = session.userAgent
          ? parseUA(session.userAgent, t)
          : {
              browser: t('unknown', 'Unknown'),
              os: t('unknown', 'Unknown'),
              isMobile: false,
            };
        const current = session.current;

        return (
          <div key={session.id} className="flex items-center gap-[12px] bg-newBgColor border border-newTableBorder rounded-[6px] px-[16px] py-[12px]">
            <div className="w-[32px] h-[32px] rounded-full bg-btnPrimary/20 flex items-center justify-center text-[14px]">
              {parsed.isMobile ? '📱' : '💻'}
            </div>
            <div className="flex-1">
              <p className="text-[14px] font-[500] text-textColor">
                {current
                  ? t('current_device', 'Current device')
                  : t('browser_on_os', '{{browser}} on {{os}}', {
                      browser: parsed.browser,
                      os: parsed.os,
                    })}
                {session.ip && !current && (
                  <span className="text-textColor/40 font-[400] ml-[8px] text-[12px]">
                    {session.ip}
                  </span>
                )}
              </p>
              <p className="text-[12px] text-textColor/40 mt-[2px]">
                {t('last_used', 'Last used')}: {formatDate(session.lastUsedAt)}
              </p>
            </div>
            {current && (
              <span className="text-[11px] text-green font-[500] bg-green/10 px-[8px] py-[2px] rounded-full">
                {t('active', 'Active')}
              </span>
            )}
            {!current && (
              <button
                type="button"
                onClick={() => revokeSession(session.id)}
                className="text-[11px] text-red font-[500] bg-red/10 px-[8px] py-[2px] rounded-full hover:bg-red/20 transition-colors"
              >
                {t('revoke', 'Revoke')}
              </button>
            )}
          </div>
        );
      })}
      {sessions.length === 0 && (
        <p className="text-[13px] text-textColor/40">{t('no_sessions', 'No active sessions')}</p>
      )}
    </div>
  );
};
