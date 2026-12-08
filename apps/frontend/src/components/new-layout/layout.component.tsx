'use client';

import React, { ReactNode, useCallback, useState, useRef, useEffect } from 'react';
import { Logo } from '@postmill-ai/frontend/components/new-layout/logo';
import { Wordmark } from '@postmill-ai/frontend/components/new-layout/wordmark';
import { UserAvatarMenu } from '@postmill-ai/frontend/components/new-layout/user-avatar-menu';
import { jakartaSans } from '@postmill-ai/frontend/components/new-layout/jakarta-sans';
const ModeComponent = dynamic(
  () => import('@postmill-ai/frontend/components/layout/mode.component'),
  {
    ssr: false,
  }
);

import clsx from 'clsx';
import dynamic from 'next/dynamic';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { CheckPayment } from '@postmill-ai/frontend/components/layout/check.payment';
import { ToolTip } from '@postmill-ai/frontend/components/layout/top.tip';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { ShowLinkedinCompany } from '@postmill-ai/frontend/components/launches/helpers/linkedin.component';
import { MediaSettingsLayout } from '@postmill-ai/frontend/components/launches/helpers/media.settings.component';
import { Toaster } from '@postmill-ai/react/toaster/toaster';
import { ShowPostSelector } from '@postmill-ai/frontend/components/post-url-selector/post.url.selector';
import { NewSubscription } from '@postmill-ai/frontend/components/layout/new.subscription';
import { Support } from '@postmill-ai/frontend/components/layout/support';
import { ContinueProvider } from '@postmill-ai/frontend/components/layout/continue.provider';
import { ContextWrapper } from '@postmill-ai/frontend/components/layout/user.context';
import { CopilotProvider } from '@postmill-ai/frontend/components/layout/copilot.provider';
import { MantineWrapper } from '@postmill-ai/react/helpers/mantine.wrapper';
import { AnnouncementBanner } from '@postmill-ai/frontend/components/layout/announcement.banner';
import { Title } from '@postmill-ai/frontend/components/layout/title';
import { TopMenu } from '@postmill-ai/frontend/components/layout/top.menu';
import { ChromeExtensionComponent } from '@postmill-ai/frontend/components/layout/chrome.extension.component';
import NotificationComponent from '@postmill-ai/frontend/components/notifications/notification.component';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { OrganizationSelector } from '@postmill-ai/frontend/components/layout/organization.selector';
import { StreakComponent } from '@postmill-ai/frontend/components/layout/streak.component';
import { PreConditionComponent } from '@postmill-ai/frontend/components/layout/pre-condition.component';
import { AttachToFeedbackIcon } from '@postmill-ai/frontend/components/new-layout/sentry.feedback.component';
import { FirstBillingComponent } from '@postmill-ai/frontend/components/billing/first.billing.component';
import { TrialTracker } from '@postmill-ai/frontend/components/layout/gtm.component';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { BottomTabBar } from '@postmill-ai/frontend/components/new-layout/bottom-tab-bar';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useAddProvider } from '@postmill-ai/frontend/components/launches/add.provider.component';
import { usePreferredLanguageSync } from '@postmill-ai/frontend/components/layout/use-preferred-language-sync';

// Lazy — only loaded when "New campaign" is actually chosen (keeps the campaign-modal
// dependency graph out of the global layout bundle).
const CreateEditCampaignModal = dynamic(
  () =>
    import(
      '@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal'
    ).then((m) => m.CreateEditCampaignModal),
  { ssr: false }
);

// Lazy — the CSV bulk-import surface is only pulled in when "Bulk import posts" is chosen.
const BulkImport = dynamic(
  () =>
    import('@postmill-ai/frontend/components/composer/bulk/bulk.import').then(
      (m) => m.BulkImport
    ),
  { ssr: false }
);

export const LayoutComponent = ({ children }: { children: ReactNode }) => {
  const fetch = useFetch();
  const t = useT();

  const { billingEnabled, isGeneral } = useVariables();

  // Feedback icon component attaches Sentry feedback to a top-bar icon when DSN is present
  const searchParams = useSearchParams();
  const load = useCallback(
    async (path: string) => {
      const res = await fetch(path);
      // Without this check a non-2xx body (notably the throttler's
      // `{"statusCode":429,...}`) is parsed as the user object; `setupCompleted`
      // is then `undefined` and the layout ejects a perfectly healthy user to
      // /setup. Throwing keeps `user` undefined and lets SWR retry instead.
      if (!res.ok) {
        throw new Error(`Failed to load ${path}: ${res.status}`);
      }
      return await res.json();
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
    // Same ride-out-a-restart budget as /settings/roles/me (use-permissions):
    // the app-wide default of 3 retries can be exhausted by a deploy's backend
    // restart, after which only the manual Retry button below would recover.
    errorRetryCount: 10,
  });
  usePreferredLanguageSync(user, fetch);

  const router = useRouter();
  const pathname = usePathname();
  // The header wordmark shows ONLY on the dashboard route (other pages show their
  // own <Title/> in the header instead).
  const isDashboard = pathname === '/dashboard';
  // Only gate once `user` has loaded. `!user?.setupCompleted` is truthy while the
  // SWR request is still in flight (user === undefined), which would redirect to
  // /setup on every reload before we even know the real value.
  //
  // Setup configures org-level providers (AI/channels/…) — an owner/admin concern. A member
  // CANNOT complete the required LLM step (the AI-config endpoints 403), so forcing them onto
  // /setup is a dead-end. Only redirect users who can actually finish it; everyone else
  // proceeds into the app, which runs in the existing no-AI state until an admin configures a
  // provider. Wait for permissions to resolve before deciding, so a member is never trapped.
  const permissions = usePermissions();
  const canCompleteSetup =
    permissions.isSuperAdmin || permissions.isOwner || permissions.isAdmin;
  const setupIncomplete = !!user && !user.setupCompleted;
  const mustSetup = setupIncomplete && permissions.isResolved && canCompleteSetup;

  useEffect(() => {
    if (mustSetup) {
      router.replace('/setup');
    }
  }, [mustSetup, router]);

  if (!user) {
    // SWR has run out of retries (a throttled or otherwise failing /user/self).
    // Offer a way back instead of leaving the user on a permanently blank page.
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
  // Hold rendering while setup is incomplete and we don't yet know the role — avoids briefly
  // flashing the app to someone who is about to be redirected to /setup. Gate on `isLoaded`,
  // not `isResolved`: a failed /settings/roles/me (e.g. throttled) leaves `isResolved` false
  // forever, which used to blank the page permanently. Once the lookup has settled either way
  // we render the app — an unresolvable role simply can't complete setup.
  if (setupIncomplete && !permissions.isLoaded) return null;
  if (mustSetup) return null;

  return (
    <ContextWrapper user={user}>
      <CopilotProvider>
        <MantineWrapper>
          <ToolTip />
          <Toaster />
          <TrialTracker />
          <CheckPayment
            check={searchParams.get('check') || ''}
            providerRef={searchParams.get('subscription_id') || searchParams.get('ref') || undefined}
            mutate={mutate}
          >
            <ShowLinkedinCompany />
            <MediaSettingsLayout />
            <ShowPostSelector />
            <PreConditionComponent />
            <NewSubscription />
            <ContinueProvider />
            <div
              className={clsx(
                'flex flex-col min-h-screen min-w-full text-newTextColor p-[12px] mobile:pb-[72px]',
                jakartaSans.className
              )}
            >
              {user.tier === 'FREE' && isGeneral && billingEnabled ? (
                <FirstBillingComponent />
              ) : (
                <>
                  <AnnouncementBanner />
                  <div className="flex-1 flex gap-[8px]">
                    <Support />
                    <div className="mobile:hidden flex flex-col bg-newBgColorInner w-[80px] rounded-[12px]">
                      <div
                        id="left-menu"
                        className={clsx(
                          'fixed h-full w-[64px] inset-s-[17px] flex flex-1 top-0'
                        )}
                      >
                        <div className="flex flex-col h-full gap-[32px] flex-1 py-[12px]">
                          <Link href="/" aria-label={t('home', 'Home')}>
                            <Logo />
                          </Link>
                          <TopMenu />
                        </div>
                      </div>
                    </div>
                    <div className="flex-1 min-w-0 bg-newBgLineColor rounded-[12px] overflow-hidden flex flex-col gap-px blurMe">
                      <div className="flex bg-newBgColorInner h-[56px] lg:h-[80px] px-[20px] items-center">
                        <div className="text-[24px] font-[600] flex flex-1 items-center gap-[10px] min-w-0">
                          {/* Mobile: the left rail is hidden, so always show the
                              icon; add the wordmark only on the dashboard. */}
                          <Link
                            href="/"
                            aria-label={t('home', 'Home')}
                            className="mobile:flex hidden items-center gap-[8px] shrink-0"
                          >
                            <Logo size={34} className="" />
                            {isDashboard && (
                              <Wordmark height={26} className="text-textColor" />
                            )}
                          </Link>
                          {/* Desktop: the icon lives in the left rail; show the
                              wordmark only on the dashboard (other pages show the
                              <Title/> instead). */}
                          {isDashboard && (
                            <Link
                              href="/"
                              aria-label={t('home', 'Home')}
                              className="mobile:hidden flex shrink-0"
                            >
                              <Wordmark height={34} className="text-textColor" />
                            </Link>
                          )}
                          {/* The dashboard header already shows the wordmark; the
                              page Title (which resolves to "Home" for /dashboard)
                              would be redundant, so it's shown only off-dashboard. */}
                          {!isDashboard && <Title />}
                        </div>
                        <div className="flex gap-[20px] text-textItemBlur items-center">
                          {/* Secondary utilities collapse into the avatar menu on mobile. */}
                          <div className="contents mobile:hidden">
                            <div className="flex items-center justify-center w-[36px] h-[36px]">
                              <StreakComponent />
                            </div>
                            <div className="w-px h-[20px] bg-blockSeparator" />
                            <OrganizationSelector />
                            <div className="hover:text-newTextColor flex items-center justify-center w-[36px] h-[36px]">
                              <ModeComponent />
                            </div>
                            <div className="flex items-center justify-center w-[36px] h-[36px] empty:hidden">
                              <ChromeExtensionComponent />
                            </div>
                            <div className="w-px h-[20px] bg-blockSeparator" />
                            <div className="flex items-center justify-center w-[36px] h-[36px] empty:hidden">
                              <AttachToFeedbackIcon />
                            </div>
                          </div>
                          <CreateMenu />
                          <div className="flex items-center justify-center w-[36px] h-[36px]">
                            <NotificationComponent />
                          </div>
                          <div className="flex items-center justify-center w-[36px] h-[36px]">
                            <UserAvatarMenu />
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-1 gap-px">{children}</div>
                    </div>
                  </div>
                  <BottomTabBar />
                </>
              )}
            </div>
          </CheckPayment>
        </MantineWrapper>
      </CopilotProvider>
    </ContextWrapper>
  );
};

// GitHub-style "create" control. The header shows a bordered "+" button (with a caret)
// at every viewport size. New post / New design are plain navigations; New campaign opens
// the shared campaign modal; Connect a channel (admin-only) opens the add-channel flow.
const createMenuRow =
  'w-full flex items-center gap-[10px] px-[14px] py-[8px] text-textColor hover:bg-boxHover text-start';
const createMenuLabel = 'text-[13px]';

const useCreateActions = () => {
  const t = useT();
  const modals = useModals();
  const { mutate } = useSWRConfig();
  const addChannel = useAddProvider(() => mutate('/integrations'), false);

  const openCampaign = useCallback(() => {
    modals.openModal({
      title: t('new_campaign', 'New campaign'),
      withCloseButton: true,
      children: (
        <CreateEditCampaignModal
          editing={null}
          onDone={() => {
            modals.closeAll();
            mutate('/campaigns');
          }}
        />
      ),
    });
  }, [modals, mutate, t]);

  const openBulkImport = useCallback(() => {
    modals.openModal({
      title: t('bulk_import', 'Bulk import posts'),
      withCloseButton: true,
      children: <BulkImport />,
    });
  }, [modals, t]);

  return { openCampaign, openChannel: addChannel, openBulkImport };
};

// The create actions as menu rows for the top-bar "+" dropdown. `onSelect` closes
// the menu; `showChannel` gates the admin-only channel row.
const CreateMenuItems: React.FC<{ onSelect?: () => void; showChannel: boolean }> = ({
  onSelect,
  showChannel,
}) => {
  const t = useT();
  const { openCampaign, openChannel, openBulkImport } = useCreateActions();
  return (
    <>
      <a
        href="/posts/post"
        role="menuitem"
        onClick={onSelect}
        className={createMenuRow}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
        <span className={createMenuLabel}>{t('new_post', 'New post')}</span>
      </a>
      <a
        href="/media/designer"
        role="menuitem"
        onClick={onSelect}
        className={createMenuRow}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="9" cy="9" r="2" />
          <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
        </svg>
        <span className={createMenuLabel}>{t('new_design', 'New design')}</span>
      </a>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onSelect?.();
          openCampaign();
        }}
        className={createMenuRow}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m3 11 18-5v12L3 14v-3Z" />
          <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" />
        </svg>
        <span className={createMenuLabel}>
          {t('new_campaign', 'New campaign')}
        </span>
      </button>
      <div
        role="separator"
        className="my-[4px] border-t border-newTableBorder"
      />
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onSelect?.();
          openBulkImport();
        }}
        className={createMenuRow}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M14 3v4a1 1 0 0 0 1 1h4" />
          <path d="M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2Z" />
          <path d="M12 18v-6" />
          <path d="m9 15 3 3 3-3" />
        </svg>
        <span className={createMenuLabel}>
          {t('bulk_import', 'Bulk import posts')}
        </span>
      </button>
      {showChannel && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onSelect?.();
            openChannel();
          }}
          className={createMenuRow}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="16" />
            <line x1="8" y1="12" x2="16" y2="12" />
          </svg>
          <span className={createMenuLabel}>
            {t('new_channel', 'Connect a channel')}
          </span>
        </button>
      )}
    </>
  );
};

const CreateMenu = () => {
  const t = useT();
  const permissions = usePermissions();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    if (open) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [open]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    if (open) {
      document.addEventListener('keydown', handleKeyDown);
      return () => document.removeEventListener('keydown', handleKeyDown);
    }
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-haspopup={true}
        aria-label={t('create_new', 'Create new')}
        title={t('create_new', 'Create new')}
        className="flex items-center gap-[4px] h-[32px] px-[8px] rounded-[8px] border border-newTableBorder hover:text-newTextColor hover:bg-boxHover"
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {open && (
        <div
          className="absolute right-0 top-[40px] w-[210px] bg-newBgColorInner border border-newTableBorder rounded-[8px] shadow-lg z-300 py-[4px]"
          role="menu"
        >
          <CreateMenuItems
            onSelect={() => setOpen(false)}
            showChannel={permissions.isAdmin}
          />
        </div>
      )}
    </div>
  );
};


