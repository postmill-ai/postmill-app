'use client';

import { FC, useCallback, useEffect, useMemo, useRef } from 'react';
import { orderBy } from 'lodash';
import { CalendarWeekProvider } from '@postmill-ai/frontend/components/launches/calendar.context';
import { useCalendar } from '@postmill-ai/frontend/components/launches/calendar';
import { pushAgentUiContext } from '@postmill-ai/frontend/components/agent/agent-context-bridge';
import { Filters } from '@postmill-ai/frontend/components/launches/filters';
import { LoadingComponent } from '@postmill-ai/frontend/components/layout/loading';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useFireEvents } from '@postmill-ai/helpers/utils/use.fire.events';
import { Calendar, UndatedDraftsTray } from './calendar';
import { DNDProvider } from '@postmill-ai/frontend/components/launches/helpers/dnd.provider';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useIntegrationList } from '@postmill-ai/frontend/components/launches/helpers/use.integration.list';
import { OnboardingEmptyState } from '@postmill-ai/frontend/components/ui/onboarding-empty-state';
import { CalendarIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { PauseBanner } from '@postmill-ai/frontend/components/launches/post-pause';
import { useGuidedTourRegistration } from '@postmill-ai/frontend/components/guided-tour/registration';
import { POSTS_TOUR } from '@postmill-ai/frontend/components/guided-tour/definitions';
import { useBrands } from '@postmill-ai/frontend/components/settings/brand/use-brands';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';

// Kept as a shared export — imported by agents/agent.tsx.
export const SVGLine = () => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="5"
      height="52"
      viewBox="0 0 5 52"
      fill="none"
      className="rtl:rotate-180"
    >
      <path
        d="M0.5 4C0.5 1.79086 2.29086 0 4.5 0V52C2.29086 52 0.5 50.2091 0.5 48V4Z"
        fill="url(#paint0_linear_1930_1119)"
      />
      <path
        d="M0.5 4C0.5 1.79086 2.29086 0 4.5 0V52C2.29086 52 0.5 50.2091 0.5 48V4Z"
        fill="url(#paint1_radial_1930_1119)"
      />
      <defs>
        <linearGradient
          id="paint0_linear_1930_1119"
          x1="-7"
          y1="-27.7727"
          x2="-2.58929"
          y2="-28.6843"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor="#662FDA" />
          <stop offset="1" stopColor="#5720CB" />
        </linearGradient>
        <radialGradient
          id="paint1_radial_1930_1119"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(1.19333 7.45342) rotate(21.2064) scale(16.1503 188.627)"
        >
          <stop stopColor="#8C66FF" />
          <stop offset="1" stopColor="#8C66FF" stopOpacity="0" />
        </radialGradient>
      </defs>
    </svg>
  );
};

// Producer for the `/agents` view context (2.3): while the launches calendar is
// mounted, expose the current week + the ids of the posts on screen so the agent
// ("move this to Monday") can resolve them later. The producer never co-mounts
// with the agent chat, so on unmount the snapshot is KEPT and flagged stale
// (`leftViewAt`) as the user's last-viewed context, not deleted.
const LaunchesAgentContext: FC = () => {
  const { startDate, endDate, posts } = useCalendar();
  const visiblePostIds = useMemo(
    () => (posts || []).map((p) => p.id).slice(0, 50),
    [posts]
  );
  useEffect(() => {
    return pushAgentUiContext({
      view: 'launches',
      calendarWeek: `${startDate}/${endDate}`,
      visiblePostIds,
    });
  }, [startDate, endDate, visiblePostIds]);
  return null;
};

/**
 * `/posts?post=<id>` — a shareable URL for one post, which the calendar had no
 * way to express. The dashboard's schedule chips link here.
 *
 * The modal is lazy-loaded at open time (same reason as the inbox card: a static
 * import pulls the whole composer tree into this bundle), and the param is
 * dropped once opened so closing the modal doesn't leave a URL that reopens it.
 */
const PostDeepLink: FC = () => {
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { openModal } = useModals();
  const fetch = useFetch();
  const { data: brands, isLoading: brandsLoading } = useBrands();
  const postId = search.get('post');
  const openedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!postId || openedFor.current === postId || brandsLoading) return;
    let cancelled = false;
    (async () => {
      const { PostDetailModal } = await import(
        '@postmill-ai/frontend/components/launches/post-detail/post.detail.modal'
      );
      let timezone: string | undefined;
      try {
        const response = await fetch(`/posts/${postId}`);
        const linkedPost = response.ok ? await response.json() : null;
        timezone = brands?.find(
          (brand) => brand.id === linkedPost?.posts?.[0]?.brandId
        )?.timezone || undefined;
      } catch {
        timezone = undefined;
      }
      if (cancelled || openedFor.current === postId) return;
      openedFor.current = postId;
      openModal({
        title: '',
        closeOnClickOutside: true,
        closeOnEscape: true,
        withCloseButton: false,
        flush: true,
        classNames: { modal: 'w-[100%] max-w-[min(1100px,calc(100vw-24px))] text-textColor' },
        children: <PostDetailModal postId={postId} timezone={timezone} />,
        size: '80%',
      });
      router.replace(pathname, { scroll: false });
    })();
    return () => {
      cancelled = true;
    };
  }, [postId, openModal, router, pathname, fetch, brands, brandsLoading]);

  return null;
};

export const LaunchesComponent = () => {
  const search = useSearchParams();
  const toast = useToaster();
  const fireEvents = useFireEvents();
  const t = useT();
  const { isLoading, data: integrationsRaw, mutate, error } = useIntegrationList();
  // Guard at the consumer: `integrations` is iterated in a render `useMemo`
  // (`orderBy`), so a non-array value (error/edge response) throws during render
  // and white-screens the page. Coerce to an array so usage is always safe.
  const integrations: any[] = Array.isArray(integrationsRaw)
    ? integrationsRaw
    : [];

  const sortedIntegrations = useMemo(() => {
    return orderBy(
      integrations,
      ['type', 'disabled', 'identifier'],
      ['desc', 'asc', 'asc']
    );
  }, [integrations]);
  useGuidedTourRegistration({
    definition: POSTS_TOUR,
    enabled: !isLoading && !error && sortedIntegrations.length > 0,
  });

  const isSameOrigin = useCallback((opener: Window | null) => {
    // Reading `.location.origin` on a cross-origin window throws a SecurityError
    // (a throwing getter is NOT guarded by optional chaining) — swallow it and
    // treat cross-origin as "not same origin" so the calendar never crashes.
    try {
      return !!opener && opener.location.origin === window.location.origin;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    if (search.get('msg')) {
      toast.show(search.get('msg')!, 'success');
      if (isSameOrigin(window.opener)) {
        window.opener.postMessage(
          {
            msg: search.get('msg')!,
            success: false,
          },
          window.location.origin
        );
      }
    }
    if (search.get('added')) {
      fireEvents('channel_added');
      if (isSameOrigin(window.opener)) {
        window.opener.postMessage(
          {
            msg: t('channel_added', 'Channel added'),
            success: true,
          },
          window.location.origin
        );
      }
    }
    // Only auto-close when we were opened as an OAuth popup carrying a result
    // (`msg`/`added`); a normal opener (e.g. a same-tab navigation) must not
    // close the calendar out from under the user.
    if (window.opener && (search.get('msg') || search.get('added'))) {
      window.close();
    }
  }, [search, toast, fireEvents, t, isSameOrigin]);

  if (isLoading) {
    return (
      <div className="bg-newBgColorInner p-[20px] flex flex-1 flex-col gap-[15px] transition-all items-center justify-center">
        <LoadingComponent />
      </div>
    );
  }

  return (
    <DNDProvider>
      <CalendarWeekProvider integrations={sortedIntegrations}>
        <LaunchesAgentContext />
        <PostDeepLink />
        <div className="bg-newBgColorInner flex-1 min-w-0 flex-col flex p-[20px] mobile:p-[12px] gap-[12px]">
          <UndatedDraftsTray />
          {error ? (
            <div className="flex-1 flex items-center justify-center">
              <div className="flex flex-col gap-[12px] text-center p-[16px]">
                <div className="text-red-500 text-[14px] font-[500]">
                  {t('could_not_load_channels', "Couldn't load channels")}
                </div>
                <div className="text-[12px] text-textColor">
                  {t(
                    'retry_or_check_connection',
                    'Check your connection and retry'
                  )}
                </div>
                <div>
                  <button
                    onClick={() => mutate()}
                    className="bg-btnPrimary text-white px-[24px] py-[8px] rounded-[8px] text-[12px] cursor-pointer"
                  >
                    {t('retry', 'Retry')}
                  </button>
                </div>
              </div>
            </div>
          ) : sortedIntegrations.length === 0 ? (
            <div className="flex-1 flex items-center justify-center">
              <OnboardingEmptyState
                icon={<CalendarIcon />}
                title={t('no_channels', 'No channels yet')}
                description={t(
                  'posts_no_channels_description',
                  'Connect a social channel to plan, publish and schedule your first post.'
                )}
                className="w-full max-w-[520px]"
              />
            </div>
          ) : (
            <>
              <PauseBanner />
              <Filters />
              <div className="flex-1 flex" data-tour="posts-calendar">
                <Calendar />
              </div>
            </>
          )}
        </div>
      </CalendarWeekProvider>
    </DNDProvider>
  );
};
