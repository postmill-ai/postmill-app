'use client';

import React, {
  FC,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Post } from '@prisma/client';
import useSWR, { useSWRConfig } from 'swr';
import clsx from 'clsx';
import Link from 'next/link';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import {
  releaseUrlDestinationLabel,
  splitReleaseUrls,
} from '@postmill-ai/helpers/utils/release.urls';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { Button } from '@postmill-ai/react/form/button';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { pushAgentUiContext } from '@postmill-ai/frontend/components/agent/agent-context-bridge';
import { readableTextColor } from '@postmill-ai/frontend/components/shared/readable-text-color';
import {
  getTimezone,
  getTimezoneAbbr,
  newDayjs,
} from '@postmill-ai/frontend/components/layout/set.timezone';
import { useCalendar } from '@postmill-ai/frontend/components/launches/calendar.context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { isUSCitizen } from '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils';
import { DatePicker } from '@postmill-ai/frontend/components/launches/helpers/date.picker';
import type { Dayjs } from 'dayjs';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import {
  KebabMenu,
  KebabMenuItem,
} from '@postmill-ai/frontend/components/ui/kebab-menu';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { IntegrationContext } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { GeneralPreviewComponent } from '@postmill-ai/frontend/components/launches/general.preview.component';
import { Providers } from '@postmill-ai/frontend/components/composer/providers/show.all.providers';
import { getProviderSettingsMeta } from '@postmill-ai/frontend/components/composer/providers/high.order.provider';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { CommentThread } from './comment.thread';
import { CreationMethodBadge } from '@postmill-ai/frontend/components/launches/creation.method.badge';
import { getPostPlatformName } from '@postmill-ai/frontend/components/launches/helpers/post-platform';
import { usePostRecovery } from '@postmill-ai/frontend/components/launches/helpers/use.post.recovery';
import { PostMetadataEditor } from './post.metadata';
import { PostNotes } from './post.notes';
import { nextBestTimeDate } from '@postmill-ai/frontend/components/analytics/best-time.utils';
import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';
import type { BestTimeResponse } from '@postmill-ai/frontend/components/analytics/hooks/useBestTime';

interface PostDetailModalProps {
  postId: string;
  // Calendar openers pass the active calendar zone because the modal renders
  // through ModalManager, outside CalendarContext, so the context default is
  // the user's zone.
  timezone?: string;
  // Calendar occurrence date. Recurring occurrences are synthetic calendar
  // entries that share the root post id, so the `/posts/:id` payload only
  // knows the series root date. The calendar forwards the selected
  // occurrence's date here so the header, details and preview stay in sync
  // with the card the user opened.
  occurrenceDate?: string | Date;
  // Calendar card actions, wired through openPostDetail. All optional so the
  // modal also renders standalone (tests, future call sites).
  onEdit?: (post: Post) => void;
  onEditTags?: () => void;
  onDuplicate?: () => void;
  onDelete?: () => void;
  onDeleteFromPlatforms?: () => void;
  onChangeColor?: () => void;
}

const usePostDetail = (postId: string) => {
  const fetch = useFetch();
  const loadPost = useCallback(async () => {
    const res = await fetch(`/posts/${postId}`);
    if (!res.ok) {
      throw new Error('failed_to_load_post');
    }
    return res.json();
  }, [postId, fetch]);
  return useSWR(`/posts/${postId}`, loadPost);
};

const usePostStatistics = (postId: string, enabled: boolean) => {
  const fetch = useFetch();
  const loadStats = useCallback(async () => {
    const res = await fetch(`/posts/${postId}/statistics`);
    if (!res.ok) {
      return null;
    }
    return res.json();
  }, [postId, fetch]);
  return useSWR(enabled ? `/posts/${postId}/statistics` : null, loadStats, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  });
};

const DATE_RANGES = [7, 30, 90];

const usePostAnalytics = (postId: string, date: number, enabled: boolean) => {
  const fetch = useFetch();
  const loadAnalytics = useCallback(async () => {
    const res = await fetch(`/public/v1/analytics/post/${postId}?date=${date}`);
    if (!res.ok) {
      return null;
    }
    return res.json();
  }, [postId, date, fetch]);
  return useSWR(
    enabled ? `/public/v1/analytics/post/${postId}?date=${date}` : null,
    loadAnalytics,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      revalidateOnMount: true,
      refreshWhenHidden: false,
      refreshWhenOffline: false,
    },
  );
};

const useDraftBestTime = (
  integrationId: string | undefined,
  requested: string | null,
  timezone: string
) => {
  const fetch = useFetch();
  const params = useMemo(() => {
    const value = new URLSearchParams();
    value.set('tz', timezone);
    if (integrationId) {
      value.set('integration', integrationId);
    }
    return value.toString();
  }, [integrationId, timezone]);
  const enabled = !!integrationId && requested === integrationId;
  const load = useCallback(async () => {
    const res = await fetch(`/public/v1/analytics/best-time?${params}`);
    if (!res.ok) {
      throw new Error('best_time_fetch_failed');
    }
    return res.json();
  }, [fetch, params]);
  return useSWR<BestTimeResponse>(
    enabled ? `/public/v1/analytics/best-time?${params}` : null,
    load,
    { revalidateOnFocus: false, revalidateOnReconnect: false },
  );
};

// All per-channel posts of the group (multi-channel tabs). Optional — the
// modal falls back to the single-channel payload of /posts/:id.
const usePostGroup = (group?: string) => {
  const fetch = useFetch();
  const loadGroup = useCallback(async () => {
    const res = await fetch(`/posts/group/${group}`);
    if (!res.ok) {
      return null;
    }
    return res.json();
  }, [group, fetch]);
  return useSWR(group ? `/posts/group/${group}` : null, loadGroup);
};

// Campaign name for the details section — only fires when the post belongs to
// a campaign.
const useCampaign = (campaignId?: string | null) => {
  const fetch = useFetch();
  const loadCampaign = useCallback(async () => {
    const res = await fetch(`/campaigns/${campaignId}`);
    if (!res.ok) {
      return null;
    }
    return res.json();
  }, [campaignId, fetch]);
  return useSWR(campaignId ? `/campaigns/${campaignId}` : null, loadCampaign, {
    revalidateOnFocus: false,
  });
};

// Org team, fetched only when an approver id needs resolving to a name.
const useTeam = (approvedById?: string | null) => {
  const fetch = useFetch();
  const loadTeam = useCallback(async () => {
    const res = await fetch(`/settings/team`);
    if (!res.ok) {
      return null;
    }
    return res.json();
  }, [fetch]);
  return useSWR(approvedById ? `/settings/team` : null, loadTeam, {
    revalidateOnFocus: false,
  });
};

const PLATFORM_LABELS: Record<string, string> = {
  x: 'X',
  twitter: 'Twitter',
  bluesky: 'Bluesky',
  linkedin: 'LinkedIn',
  'linkedin-page': 'LinkedIn',
  youtube: 'YouTube',
  tiktok: 'TikTok',
  facebook: 'Facebook',
  instagram: 'Instagram',
  'instagram-standalone': 'Instagram',
};

const platformLabel = (identifier?: string) => {
  if (!identifier) {
    return null;
  }
  return (
    PLATFORM_LABELS[identifier] ||
    identifier
      .split('-')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  );
};

const formatDateTime = (
  value?: string | Date | null,
  timezone: string = getTimezone()
) =>
  value
    ? formatDateForLanguage(
        newDayjs(value, timezone).local(),
        isUSCitizen() ? 'MMM D, YYYY hh:mm A' : 'MMM D, YYYY HH:mm'
      )
    : null;

const StatePill: FC<{ state: string; error?: string | null }> = ({
  state,
  error,
}) => {
  const t = useT();

  const config: Record<string, { bg: string; label: string; pulse?: boolean }> =
    {
      PUBLISHED: { bg: 'bg-green-500', label: t('published', 'Published') },
      QUEUE: { bg: 'bg-blue-500', label: t('scheduled', 'Scheduled') },
      DRAFT: { bg: 'bg-amber-500', label: t('draft', 'Draft') },
      // 0.7: transient claim state while the publish worker is posting.
      PUBLISHING: {
        bg: 'bg-blue-500',
        label: t('publishing', 'Publishing'),
        pulse: true,
      },
      ERROR: { bg: 'bg-red-500', label: t('failed', 'Failed') },
    };

  const pill = config[state] || config.QUEUE;
  return (
    <div
      className={`inline-flex items-center gap-[4px] ${pill.bg} text-white text-xs px-[6px] py-[2px] rounded-full shrink-0`}
      {...(state === 'ERROR'
        ? {
            'data-tooltip-id': 'tooltip',
            'data-tooltip-content':
              error ||
              t(
                'post_error_occurred',
                'An error occurred while publishing this post',
              ),
          }
        : {})}
    >
      <div
        className={clsx(
          'w-[6px] h-[6px] rounded-full bg-white',
          pill.pulse && 'animate-pulse',
        )}
      />
      {pill.label}
    </div>
  );
};

const KpiCard: FC<{
  label: string;
  total: number | string;
  percentageChange?: number | null;
  sparklineData?: number[];
}> = ({ label, total, percentageChange, sparklineData }) => {
  const isPositive =
    percentageChange !== null &&
    percentageChange !== undefined &&
    percentageChange >= 0;
  const changeColor = isPositive ? 'text-[#22c55e]' : 'text-[#f97066]';
  const arrow = isPositive ? '↑' : '↓';

  return (
    <div className="bg-newTableHeader border border-newTableBorder rounded-[12px] p-[14px] flex flex-col gap-[4px]">
      <div className="text-newTableText text-[13px]">{label}</div>
      <div className="text-[28px] font-semibold leading-[32px]">{total}</div>
      {percentageChange !== null && percentageChange !== undefined && (
        <div
          className={`${changeColor} text-[12px] flex items-center gap-[2px]`}
        >
          {arrow} {Math.abs(percentageChange).toFixed(1)}%
        </div>
      )}
      {sparklineData && sparklineData.length > 1 && (
        <svg
          width="100%"
          height="24"
          className="mt-[4px]"
          preserveAspectRatio="none"
        >
          <polyline
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={sparklineData
              .map(
                (v, i, arr) =>
                  `${(i / Math.max(arr.length - 1, 1)) * 100},${24 - (v / Math.max(...arr, 1)) * 20}`,
              )
              .join(' ')}
          />
        </svg>
      )}
    </div>
  );
};

const tryParseJSON = (str: string | null | undefined, fallback: any) => {
  try {
    return JSON.parse(str || '[]');
  } catch {
    return fallback;
  }
};

// One label/value pair in the details grid.
const DetailRow: FC<{ label: string; children: React.ReactNode }> = ({
  label,
  children,
}) => (
  <div className="flex flex-col gap-[2px] min-w-0">
    <div className="text-[11px] text-newTableText">{label}</div>
    <div className="text-[13px] min-w-0 wrap-break-word">{children}</div>
  </div>
);

const LockIcon: FC = () => (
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
    <rect x="5" y="10" width="14" height="10" rx="2" />
    <path d="M8 10V7a4 4 0 0 1 8 0v3" />
  </svg>
);

// A mono id that copies itself on click (post id, group id).
const CopyableId: FC<{ value: string }> = ({ value }) => {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          // clipboard unavailable (permissions) — the id is still selectable
        }
      }}
      className="font-mono text-[12px] text-left truncate max-w-full hover:text-btnPrimaryAccent transition-colors"
      data-tooltip-id="tooltip"
      data-tooltip-content={
        copied ? t('copied', 'Copied!') : t('click_to_copy', 'Click to copy')
      }
      // `copy_id` reads "Copy Channel ID", which named every ID here wrongly.
      aria-label={`${value}, ${t('click_to_copy', 'Click to copy')}`}
    >
      {copied ? '✓ ' : ''}
      {value}
    </button>
  );
};

// Map the API's integration projection onto the composer's Integrations shape
// (`identifier` / `display`) that previews expect from IntegrationContext.
const toContextIntegration = (integration: any) =>
  integration
    ? {
        ...integration,
        identifier:
          integration.identifier || integration.providerIdentifier || '',
        display: integration.display || integration.profile || '',
      }
    : undefined;

// Static lookup of each provider's CustomPreviewComponent, built once at module
// scope (the underlying components are static — a per-render memo would re-run
// the react-hooks/static-components rule).
const CUSTOM_PREVIEW_BY_IDENTIFIER: Record<
  string,
  FC<{ maximumCharacters?: number }> | undefined
> = {};
for (const entry of Providers) {
  CUSTOM_PREVIEW_BY_IDENTIFIER[entry.identifier] = getProviderSettingsMeta(
    entry.component,
  )?.CustomPreviewComponent;
}

// The composer's own preview for one channel: IntegrationContext feeds the
// post's content + media, the provider's CustomPreviewComponent (when any)
// renders the channel chrome, GeneralPreviewComponent is the fallback.
const ChannelPreview: FC<{
  integration: any;
  thread: any[];
  allIntegrations: any[];
  publishDate?: string | Date;
  postState?: Post['state'];
}> = ({ integration, thread, allIntegrations, publishDate, postState }) => {
  // The previews read `current` from the launch store to decide global vs.
  // channel chrome — pin it to this channel while the preview is mounted.
  useEffect(() => {
    const previous = useLaunchStore.getState().current;
    useLaunchStore.getState().setCurrent(integration?.id || 'global');
    return () => {
      useLaunchStore.getState().setCurrent(previous);
    };
  }, [integration?.id]);

  const contextValue = useMemo(
    () =>
      ({
        date: publishDate ? newDayjs(publishDate) : newDayjs(),
        postState,
        integration: toContextIntegration(integration),
        allIntegrations: allIntegrations.map(toContextIntegration),
        value: thread.map((p: any) => ({
          id: p.id,
          content: p.content || '',
          image: Array.isArray(p.image) ? p.image : tryParseJSON(p.image, []),
        })),
      } as any),
    [integration, allIntegrations, thread, publishDate, postState]
  );

  const CustomPreviewComponent =
    CUSTOM_PREVIEW_BY_IDENTIFIER[integration?.providerIdentifier || ''];

  return (
    <IntegrationContext.Provider value={contextValue}>
      {/* Custom previews (e.g. YouTube) are absolutely positioned to fill their
          composer pane — contain them in a bounded relative box, or they cover
          the whole modal. The general preview flows naturally. */}
      <div
        className={clsx(
          'border border-borderPreview rounded-[12px] shadow-previewShadow overflow-hidden',
          CustomPreviewComponent && 'relative h-[420px] overflow-y-auto',
        )}
      >
        {CustomPreviewComponent ? (
          <CustomPreviewComponent maximumCharacters={100000000} />
        ) : (
          <GeneralPreviewComponent maximumCharacters={100000000} />
        )}
      </div>
    </IntegrationContext.Provider>
  );
};

// Loading placeholder mirroring the modal's real layout — header band,
// preview + analytics grid, details box, replies box.
const PostDetailSkeleton: FC = () => (
  <div
    className="flex flex-col text-textColor animate-pulse"
    data-testid="post-detail-skeleton"
  >
    {/* header band */}
    <div className="rounded-tl-[11px] rounded-tr-[11px] flex items-center gap-[10px] ps-[12px] pe-[6px] py-[8px] bg-newTableHeader">
      <div className="w-[36px] h-[36px] min-w-[36px] rounded-[8px] bg-newTableBorder" />
      <div className="flex-1 flex flex-col gap-[6px]">
        <div className="h-[14px] w-[140px] rounded-[4px] bg-newTableBorder" />
        <div className="h-[11px] w-[100px] rounded-[4px] bg-newTableBorder" />
      </div>
      <div className="h-[20px] w-[80px] rounded-full bg-newTableBorder" />
      <div className="w-[24px] h-[24px] rounded-[6px] bg-newTableBorder" />
      <div className="w-[24px] h-[24px] rounded-[6px] bg-newTableBorder" />
    </div>
    {/* body */}
    <div className="flex flex-col gap-[16px] p-[16px] md:p-[24px]">
      {/* channel tabs */}
      <div className="flex items-center gap-[6px]">
        <div className="h-[26px] w-[130px] rounded-full bg-newTableBorder" />
        <div className="h-[26px] w-[150px] rounded-full bg-newTableBorder" />
      </div>
      {/* preview + analytics */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_340px] gap-[16px] items-start">
        <div className="flex flex-col gap-[8px] min-w-0">
          <div className="h-[14px] w-[60px] rounded-[4px] bg-newTableBorder" />
          <div className="border border-newTableBorder rounded-[12px] p-[15px] flex flex-col gap-[10px]">
            <div className="flex items-center gap-[8px]">
              <div className="w-[40px] h-[40px] min-w-[40px] rounded-full bg-newTableBorder" />
              <div className="flex flex-col gap-[6px]">
                <div className="h-[14px] w-[120px] rounded-[4px] bg-newTableBorder" />
                <div className="h-[11px] w-[90px] rounded-[4px] bg-newTableBorder" />
              </div>
            </div>
            <div className="h-[12px] w-full rounded-[4px] bg-newTableBorder" />
            <div className="h-[12px] w-[70%] rounded-[4px] bg-newTableBorder" />
            <div className="h-[180px] w-full rounded-[16px] bg-newTableBorder" />
          </div>
        </div>
        <div className="flex flex-col gap-[10px] min-w-0">
          <div className="flex items-center justify-between gap-[8px]">
            <div className="h-[14px] w-[80px] rounded-[4px] bg-newTableBorder" />
            <div className="h-[24px] w-[170px] rounded-full bg-newTableBorder" />
          </div>
          <div className="grid grid-cols-2 gap-[12px]">
            {[1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="bg-newTableHeader border border-newTableBorder rounded-[12px] p-[14px] flex flex-col gap-[8px]"
              >
                <div className="h-[13px] w-[60px] bg-newTableBorder rounded-[4px]" />
                <div className="h-[28px] w-[80px] bg-newTableBorder rounded-[4px]" />
                <div className="h-[12px] w-[40px] bg-newTableBorder rounded-[4px]" />
              </div>
            ))}
          </div>
        </div>
      </div>
      {/* details */}
      <div className="flex flex-col gap-[8px]">
        <div className="h-[16px] w-[70px] rounded-[4px] bg-newTableBorder" />
        <div className="bg-newTableHeader border border-newTableBorder rounded-[8px] p-[14px] grid grid-cols-2 md:grid-cols-3 gap-x-[16px] gap-y-[12px]">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div key={i} className="flex flex-col gap-[4px]">
              <div className="h-[11px] w-[50px] rounded-[4px] bg-newTableBorder" />
              <div className="h-[13px] w-[110px] rounded-[4px] bg-newTableBorder" />
            </div>
          ))}
        </div>
      </div>
      {/* replies */}
      <div className="flex flex-col gap-[8px]">
        <div className="h-[16px] w-[80px] rounded-[4px] bg-newTableBorder" />
        <div className="bg-newTableHeader border border-newTableBorder rounded-[8px] h-[80px]" />
      </div>
    </div>
  </div>
);

export const PostDetailModal: FC<PostDetailModalProps> = ({
  postId,
  occurrenceDate,
  onEdit,
  onEditTags,
  onDuplicate,
  onDelete,
  onDeleteFromPlatforms,
  onChangeColor,
  timezone: calendarTimezone,
}) => {
  const t = useT();
  const calendar = useCalendar();
  const timezone = calendarTimezone ?? calendar.timezone;
  const { userTimezone } = calendar;
  const { mutate } = useSWRConfig();
  const modal = useModals();
  const toaster = useToaster();
  const permissions = usePermissions();

  const fetch = useFetch();
  const markedPostIdsRef = useRef(new Set<string>());
  const [dateRange, setDateRange] = useState(30);
  const [channelIndex, setChannelIndex] = useState(0);
  const [bestTimeRequested, setBestTimeRequested] = useState<string | null>(
    null,
  );
  const [draftDateSelection, setDraftDateSelection] = useState<{
    postId: string;
    date: string;
  } | null>(null);
  const [pendingAction, setPendingAction] = useState<
    'approve' | 'reject' | 'schedule' | 'date' | null
  >(null);
  const canUpdate =
    !permissions.isResolved || permissions.hasPermission('posts', 'update');
  const canMarkCommentsRead = permissions.hasPermission('comments', 'update');

  const {
    data: postData,
    error: postError,
    isLoading: postLoading,
  } = usePostDetail(postId);
  const { data: groupData } = usePostGroup(postData?.group);

  // One channel per thread root. Falls back to the single-channel /posts/:id
  // payload while the group fetch is in flight (or when it fails).
  const channels = useMemo(() => {
    const source: any[] = groupData?.posts?.length
      ? groupData.posts
      : postData?.posts || [];
    if (!source.length) {
      return [] as { root: any; integration: any; thread: any[] }[];
    }
    const byId = new Map<string, any>(source.map((p: any) => [p.id, p]));
    const rootOf = (p: any): any => {
      let current = p;
      const seen = new Set<string>();
      while (
        current?.parentPostId &&
        byId.has(current.parentPostId) &&
        !seen.has(current.id)
      ) {
        seen.add(current.id);
        current = byId.get(current.parentPostId);
      }
      return current;
    };
    const grouped = new Map<
      string,
      { root: any; integration: any; thread: any[] }
    >();
    for (const post of source) {
      const root = rootOf(post);
      if (!root) {
        continue;
      }
      if (!grouped.has(root.id)) {
        grouped.set(root.id, {
          root,
          integration: root.integration,
          thread: [],
        });
      }
      grouped.get(root.id)!.thread.push(post);
    }
    const list = [...grouped.values()];
    // The channel of the post that was clicked comes first.
    const ownsPost = (channel: { thread: any[] }) =>
      channel.thread.some((p: any) => p.id === postId) ? 1 : 0;
    list.sort((a, b) => ownsPost(b) - ownsPost(a));
    return list;
  }, [groupData, postData, postId]);

  // The selected channel tab drives the header, actions, analytics and replies
  // below. Single-channel posts stay on the post that was clicked.
  const activeChannel =
    channels[Math.min(channelIndex, Math.max(channels.length - 1, 0))] || null;
  const activePostId =
    channels.length > 1 ? activeChannel?.root?.id || postId : postId;

  // Resolve the selected post before enabling engagement requests. Unknown and
  // draft states both keep the SWR keys null, so opening a draft is inert.
  const detailsPost =
    (channels.length > 1 ? activeChannel?.root : null) || postData?.posts?.[0];
  const isDraft = detailsPost?.state === 'DRAFT';
  const shouldLoadEngagement = !!detailsPost && !isDraft;
  const { data: analyticsData, isLoading: analyticsLoading } = usePostAnalytics(
    activePostId,
    dateRange,
    shouldLoadEngagement,
  );
  const { data: statsData } = usePostStatistics(
    activePostId,
    shouldLoadEngagement,
  );

  // Details-section lookups — campaign name and approver name resolve over SWR;
  // both keys stay null until the post payload lands, so nothing fires early.
  const { data: campaignData } = useCampaign(detailsPost?.campaignId);
  const { data: teamData } = useTeam(
    detailsPost?.approvedById || detailsPost?.createdById,
  );

  const refreshActivePost = useCallback(() => {
    void mutate(`/posts/${activePostId}`);
    const group = detailsPost?.group || postData?.group;
    if (group) {
      void mutate(`/posts/group/${group}`);
    }
    void mutate((key: any) => typeof key === 'string' && key.startsWith('/posts-'));
  }, [activePostId, detailsPost?.group, mutate, postData?.group]);
  const {
    retryPost,
    reconnectChannel,
    retryingPostId,
    reconnectingChannelId,
  } = usePostRecovery(refreshActivePost);
  const {
    data: bestTimeData,
    error: bestTimeError,
    isLoading: bestTimeLoading,
    mutate: mutateBestTime,
  } = useDraftBestTime(
    detailsPost?.integration?.id,
    isDraft && canUpdate ? bestTimeRequested : null,
    timezone
  );

  const approverName = useMemo(() => {
    if (!detailsPost?.approvedById || !teamData?.users) {
      return null;
    }
    const hit = teamData.users.find(
      (u: any) => u?.user?.id === detailsPost.approvedById,
    );
    return hit?.user?.profile?.name || hit?.user?.email || null;
  }, [detailsPost, teamData]);

  // Who created the post (composer/campaign paths). Null for system/agent/API
  // creations — the created row then shows only the date + creationMethod.
  const creator = useMemo(() => {
    if (!detailsPost?.createdById || !teamData?.users) {
      return null;
    }
    const hit = teamData.users.find(
      (u: any) => u?.user?.id === detailsPost.createdById,
    );
    if (!hit?.user) {
      return null;
    }
    return {
      name: hit.user.profile?.name || hit.user.email,
      email: hit.user.email as string,
    };
  }, [detailsPost, teamData]);

  useEffect(() => {
    // Only PUBLISHED posts with a real release id can have synced social
    // comments to mark read — firing the POST + global calendar mutate on every
    // modal open (drafts/queued included) was wasteful and needlessly churned
    // the calendar SWR cache.
    const main = detailsPost;
    if (
      !canMarkCommentsRead ||
      !main ||
      main.state !== 'PUBLISHED' ||
      !main.releaseId ||
      main.releaseId === 'missing' ||
      markedPostIdsRef.current.has(activePostId)
    ) {
      return;
    }
    markedPostIdsRef.current.add(activePostId);
    // The mark-read POST always upserts a read timestamp regardless of whether
    // anything was actually unread (its response carries no unread signal), and
    // postData has no unread count — so probe the unread count first and only
    // revalidate every cached calendar window when marking read actually cleared
    // an unread badge. Nothing unread ⇒ the calendar view is unchanged.
    (async () => {
      let hadUnread = true;
      try {
        const countRes = await fetch(
          `/posts/${activePostId}/social-comments/unread-count`,
        );
        if (countRes.ok) {
          const { unreadCount } = await countRes.json();
          hadUnread = (unreadCount ?? 0) > 0;
        }
      } catch {
        // fall through — treat as possibly-unread so we don't drop a real update
      }

      const res = await fetch(`/posts/${activePostId}/social-comments/read`, {
        method: 'POST',
      });
      if (!res.ok || !hadUnread) {
        return;
      }
      mutate(
        (key: any) => typeof key === 'string' && key.startsWith('/posts-'),
      );
    })().catch(() => {});
  }, [activePostId, canMarkCommentsRead, detailsPost, mutate, fetch]);

  // Producer for the `/agents` view context (2.3): while this post's detail is
  // open, expose its id (merged on top of the launches keys) so the agent
  // ("move this post to Monday") can resolve it. On unmount the snapshot is KEPT
  // and flagged stale (`leftViewAt`) as the user's last-viewed context; a fresh
  // producer mount clears the stale marker so a newer view wins.
  useEffect(() => {
    return pushAgentUiContext({ currentPostId: postId });
  }, [postId]);

  // NOTE: this memo must stay above the early returns below — calling a hook
  // conditionally (after a loading/empty return) breaks the rules of hooks.
  const kpiCards = useMemo(() => {
    const metrics = analyticsData?.metrics;
    const metricEntries = metrics ? Object.entries(metrics) : [];

    const knownLabels: Record<string, string> = {
      views: t('views', 'Views'),
      likes: t('likes', 'Likes'),
      comments: t('comments', 'Comments'),
      comments_metric: t('comments', 'Comments'),
      impressions: t('impressions', 'Impressions'),
    };

    const cards = metricEntries
      .slice(0, 8)
      .map(([key, series]: [string, any]) => {
        const sorted = Array.isArray(series)
          ? [...series].sort(
              (a: any, b: any) =>
                new Date(a.date).getTime() - new Date(b.date).getTime(),
            )
          : [];
        const total = sorted.length
          ? sorted.reduce(
              (acc: number, s: any) => acc + (Number(s.value) || 0),
              0,
            )
          : 0;
        const sparklineData = sorted.map((s: any) => Number(s.value) || 0);

        let percentageChange: number | null = null;
        if (sorted.length > 1) {
          const mid = Math.floor(sorted.length / 2);
          const firstHalf = sorted
            .slice(0, mid)
            .reduce((acc: number, s: any) => acc + (Number(s.value) || 0), 0);
          const secondHalf = sorted
            .slice(mid)
            .reduce((acc: number, s: any) => acc + (Number(s.value) || 0), 0);
          if (firstHalf > 0) {
            percentageChange = ((secondHalf - firstHalf) / firstHalf) * 100;
          }
        }

        const label = knownLabels[key] || key.replace(/_/g, ' ');
        return {
          label,
          total: Math.round(total).toLocaleString(),
          metric: key,
          percentageChange,
          sparklineData,
        };
      });

    // Clicks from short-link statistics
    const totalClicks =
      (statsData as any)?.clicks?.reduce(
        (sum: number, item: any) => sum + (Number(item.clicks) || 0),
        0,
      ) || 0;

    if (totalClicks > 0) {
      cards.push({
        label: t('clicks', 'Clicks'),
        total: totalClicks.toLocaleString(),
        metric: 'clicks',
        percentageChange: null,
        sparklineData: [],
      });
    }

    // Engagement rate from analytics metrics
    const sumMetric = (key: string) => {
      const series = metrics?.[key];
      if (!Array.isArray(series)) return 0;
      return series.reduce(
        (acc: number, s: any) => acc + (Number(s.value) || 0),
        0,
      );
    };
    const impressions = sumMetric('impressions');
    if (impressions > 0) {
      const likes = sumMetric('likes');
      const comments = sumMetric('comments') || sumMetric('comments_metric');
      const engagementRate = ((likes + comments) / impressions) * 100;
      cards.push({
        label: t('engagement_rate', 'Engagement Rate'),
        total: engagementRate.toFixed(1) + '%',
        metric: 'engagement_rate',
        percentageChange: null,
        sparklineData: [],
      });
    }

    return cards;
  }, [analyticsData, statsData, t]);

  // Only the post itself gates the whole modal; analytics + comments each have
  // their own per-section loading so the header/thread show immediately.
  if (postLoading) {
    return <PostDetailSkeleton />;
  }

  if (postError || !postData) {
    // The modal chrome's own close button is hidden for post details (the
    // loaded view's header carries it), so this state needs its own way out.
    return (
      <div className="flex flex-col items-center gap-[16px] py-[60px] text-center text-newTableText">
        {t('post_not_found', 'Post not found')}
        <Button secondary onClick={() => modal.closeCurrent()}>
          {t('close', 'Close')}
        </Button>
      </div>
    );
  }

  const { posts = [], integrationPicture } = postData || {};

  const mainPost = posts?.[0];
  // In a multi-channel group the active tab's root post drives the header,
  // actions, analytics and replies; otherwise it's the clicked post.
  const activePost =
    (channels.length > 1 ? activeChannel?.root : null) || mainPost;
  // The root post payload holds the series date for recurring posts. When the
  // calendar opened a synthetic occurrence, prefer that occurrence's date for
  // every date shown as the post's schedule.
  const displayPublishDate = occurrenceDate ?? activePost?.publishDate;
  const state = activePost?.state || 'QUEUE';
  const isPublished = state === 'PUBLISHED';
  const integration = activePost?.integration || mainPost?.integration;
  const platform = getPostPlatformName(integration?.providerIdentifier);

  // The calendar card, expanded: same heading colour cascade (per-post colour,
  // then first tag colour, then the default primary blue).
  const headerColor =
    postData?.settings?.color || mainPost?.tags?.[0]?.tag?.color || undefined;
  const headerTextColor = headerColor
    ? readableTextColor(headerColor)
    : '#ffffff';

  const previewThread = activeChannel?.thread?.length
    ? activeChannel.thread
    : posts;

  const releaseUrls = splitReleaseUrls(activePost?.releaseURL);
  const hasValidReleaseUrl = releaseUrls.length > 0;
  const releaseIds = (activePost?.releaseId || '')
    .split(',')
    .map((releaseId: string) => releaseId.trim())
    .filter(Boolean);
  const releaseLinkLabel = (url: string, index: number) => {
    const label = t('view_on_platform', 'View on {{platform}}', { platform });
    if (releaseUrls.length === 1) return label;
    const destination = releaseUrlDestinationLabel(url);
    return destination ? `${label} (${destination})` : `${label} (${index + 1})`;
  };
  const releaseRowLabel = (url: string, index: number) => {
    const destination = releaseUrlDestinationLabel(url);
    if (destination) return destination;
    if (releaseUrls.length === 1) {
      return activePost?.releaseId || t('open_on_platform', 'Open on platform');
    }
    return (
      releaseIds[index] ||
      `${t('open_on_platform', 'Open on platform')} (${index + 1})`
    );
  };

  // Details-section derivations (rows below render only when data exists).
  const createdAtFormatted = formatDateTime(activePost?.createdAt);
  const updatedAtFormatted = formatDateTime(activePost?.updatedAt);
  const showUpdated =
    !!updatedAtFormatted &&
    !!activePost?.createdAt &&
    new Date(activePost.updatedAt).getTime() -
      new Date(activePost.createdAt).getTime() >
      60_000;
  const creationMethodLabels: Record<string, string> = {
    WEB: t('creation_method_web', 'composer (web)'),
    MCP: t('creation_method_mcp', 'agent (MCP)'),
    API: t('creation_method_api', 'API'),
    AUTOPOST: t('creation_method_autopost', 'auto-post'),
    CLI: t('creation_method_cli', 'CLI'),
    IMPORT: t('creation_method_import', 'channel import'),
  };
  const creationMethodLabel =
    creationMethodLabels[activePost?.creationMethod || ''] || null;
  const approvalStyles: Record<string, { cls: string; label: string }> = {
    approved: { cls: 'text-green-500', label: t('approved', 'Approved') },
    pending: {
      cls: 'text-amber-500',
      label: t('pending_approval', 'Pending approval'),
    },
    rejected: { cls: 'text-red-500', label: t('rejected', 'Rejected') },
  };
  // Campaign drafts created before the approval flow (or tagged into a campaign
  // later) can have no stored status. Planning treats those as pending, so the
  // detail rail must too — otherwise Schedule is blocked with no way to approve.
  const approvalStatus =
    activePost?.approvalStatus ||
    (isDraft && activePost?.campaignId ? 'pending' : '');
  const approval = approvalStyles[approvalStatus] || null;
  // The draft rail schedules the stored post, not the synthetic calendar
  // occurrence, so it must show the date Schedule will actually queue.
  const selectedDraftDateValue =
    draftDateSelection && draftDateSelection.postId === activePost?.id
      ? draftDateSelection.date
      : activePost?.publishDate;
  const selectedDraftDate = selectedDraftDateValue
    ? newDayjs(selectedDraftDateValue, timezone)
    : newDayjs(undefined, timezone);
  const bestTimeSlots = bestTimeData?.bestSlots?.slice(0, 3) || [];
  const needsApproval =
    !!activePost?.campaignId && activePost?.approvalStatus !== 'approved';
  const draftDateInPast =
    !!selectedDraftDateValue && selectedDraftDate.isBefore(newDayjs());
  const scheduleDisabled =
    !canUpdate ||
    !!pendingAction ||
    !selectedDraftDateValue ||
    !integration?.id ||
    needsApproval ||
    draftDateInPast;
  const accountName = integration?.name || null;
  const channelPlatform = platformLabel(integration?.providerIdentifier);
  const headerTitle =
    channelPlatform && accountName && channelPlatform !== accountName
      ? `${channelPlatform} · ${accountName}`
      : accountName || channelPlatform || t('post', 'Post');

  const refreshPostCaches = async (campaignId?: string | null) => {
    const group = activePost?.group || postData?.group;
    await Promise.all([
      mutate(`/posts/${postId}`),
      group ? mutate(`/posts/group/${group}`) : Promise.resolve(),
      campaignId ? mutate(`campaign-drafts-${campaignId}`) : Promise.resolve(),
      mutate(
        (key: any) => typeof key === 'string' && key.startsWith('/posts-'),
      ),
    ]);
  };

  const handleApproval = async (action: 'approve' | 'reject') => {
    const campaignId = activePost?.campaignId;
    if (!campaignId || !activePost?.id || pendingAction) {
      return;
    }
    setPendingAction(action);
    try {
      const res = await fetch(
        `/campaigns/${campaignId}/drafts/${activePost.id}/${action}`,
        { method: 'POST' },
      );
      if (!res.ok) {
        toaster.show(
          action === 'approve'
            ? t('approve_failed', 'Failed to approve draft')
            : t('reject_failed', 'Failed to reject draft'),
          'warning',
        );
        return;
      }
      toaster.show(
        action === 'approve'
          ? t('draft_approved', 'Draft approved')
          : t('draft_rejected', 'Draft rejected'),
        'success',
      );
      await refreshPostCaches(campaignId);
    } catch {
      toaster.show(
        t('network_error_try_again', 'Network error, please try again'),
        'warning',
      );
    } finally {
      setPendingAction(null);
    }
  };

  const updateDraftDate = async (date: Dayjs) => {
    if (!activePost?.id || pendingAction || !canUpdate) {
      return;
    }
    const utcDate = date.utc().format('YYYY-MM-DDTHH:mm:ss');
    setDraftDateSelection({
      postId: activePost.id,
      date: date.utc().toISOString(),
    });
    setPendingAction('date');
    try {
      const res = await fetch(`/posts/${activePost.id}/date`, {
        method: 'PUT',
        body: JSON.stringify({ date: utcDate, action: 'update' }),
      });
      if (!res.ok) {
        setDraftDateSelection(null);
        toaster.show(
          t('date_update_failed', 'Failed to update the draft date'),
          'warning',
        );
        return;
      }
      toaster.show(t('draft_date_updated', 'Draft date updated'), 'success');
      await refreshPostCaches(activePost.campaignId);
    } catch {
      setDraftDateSelection(null);
      toaster.show(
        t('network_error_try_again', 'Network error, please try again'),
        'warning',
      );
    } finally {
      setPendingAction(null);
    }
  };

  const scheduleDraft = async () => {
    if (scheduleDisabled || !activePost?.id) {
      return;
    }
    setPendingAction('schedule');
    try {
      const res = await fetch(`/posts/${activePost.id}/status`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'schedule' }),
      });
      if (!res.ok) {
        // A 429 already gets the shared localized rate-limit notice from
        // LayoutContext.afterRequest; echoing the server body would replace it
        // with raw framework text.
        if (res.status !== 429) {
          toaster.show(
            await readErrorMessage(
              res,
              t('schedule_failed', 'Failed to schedule draft')
            ),
            'warning',
          );
        }
        return;
      }
      toaster.show(t('draft_scheduled', 'Draft scheduled'), 'success');
      await refreshPostCaches(activePost.campaignId);
      modal.closeCurrent();
    } catch {
      toaster.show(
        t('network_error_try_again', 'Network error, please try again'),
        'warning',
      );
    } finally {
      setPendingAction(null);
    }
  };

  const copySupportId = async () => {
    const value = [
      `Post ID: ${activePost?.id || postId}`,
      (activePost?.group || postData?.group) &&
        `Group: ${activePost?.group || postData?.group}`,
    ]
      .filter(Boolean)
      .join('\n');
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(value);
      toaster.show(t('post_id_copied', 'Post ID copied'), 'success');
    } catch {
      toaster.show(t('copy_failed', 'Copy failed'), 'warning');
    }
  };

  const runAndClose = (fn?: () => void) => () => {
    modal.closeAll();
    fn?.();
  };

  const editActivePost = runAndClose(() => onEdit?.(activePost));

  const actionItems: KebabMenuItem[] = [
    ...(onEdit && !isPublished
      ? [
          {
            label: isDraft
              ? t('edit_draft', 'Edit draft')
              : t('edit_post', 'Edit post'),
            onClick: editActivePost,
          },
        ]
      : []),
    ...(onDuplicate
      ? [
          {
            label: isPublished
              ? t('duplicate_as_new_post', 'Duplicate as new post')
              : t('duplicate_post', 'Duplicate post'),
            onClick: runAndClose(onDuplicate),
          },
        ]
      : []),
    ...(onEditTags
      ? [{ label: t('edit_tags', 'Edit tags'), onClick: onEditTags }]
      : []),
    ...(hasValidReleaseUrl
      ? releaseUrls.map((url, index) => ({
          label: releaseLinkLabel(url, index),
          onClick: () => window.open(url, '_blank', 'noopener,noreferrer'),
        }))
      : []),
    // Opens its own stacked modal (its Apply closes all) — do not close first.
    ...(onChangeColor
      ? [{ label: t('change_color', 'Change color'), onClick: onChangeColor }]
      : []),
    ...(isDraft
      ? [
          {
            label: t('copy_post_id_support', 'Copy post ID (for support)'),
            onClick: copySupportId,
          },
        ]
      : []),
    ...(onDelete || onDeleteFromPlatforms ? [{ divider: true as const }] : []),
    ...(onDeleteFromPlatforms
      ? [
          {
            label: t('delete_from_platforms_menu', 'Delete from platforms too'),
            onClick: runAndClose(onDeleteFromPlatforms),
            danger: true,
          },
        ]
      : []),
    ...(onDelete
      ? [
          {
            label: isPublished
              ? t('remove_from_postmill_only', 'Remove from Postmill only')
              : t('delete_post', 'Delete post'),
            onClick: runAndClose(onDelete),
            danger: true,
          },
        ]
      : []),
  ];

  return (
    <div className="flex flex-col text-textColor">
      {/* Modal header — the calendar card, expanded. Flush edge-to-edge:
          openPostDetail opens the modal with `flush: true` (and
          `withCloseButton: false`), which strips the chrome's container
          padding, so this band IS the modal header, with the close button
          inside it right of the post menu. */}
      <div
        className="rounded-tl-[11px] rounded-tr-[11px] flex items-center gap-[10px] ps-[12px] pe-[6px] py-[8px] bg-btnPrimary"
        style={{
          backgroundColor: headerColor,
          color: headerTextColor,
        }}
      >
        <div className="relative min-w-[36px]">
          <SafeImage
            src={
              integration?.picture || integrationPicture || '/no-picture.jpg'
            }
            className="w-[36px] h-[36px] rounded-[8px]"
            alt={integration?.name || ''}
            width={36}
            height={36}
          />
          {integration?.providerIdentifier && (
            <SafeImage
              src={`/icons/platforms/${integration.providerIdentifier}.png`}
              className="w-[14px] h-[14px] rounded-[4px] absolute bottom-[-4px] inset-e-[-4px] border border-newTableBorder"
              alt={integration.providerIdentifier}
              width={14}
              height={14}
            />
          )}
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-[15px] font-[500] leading-[20px] truncate">
            {headerTitle}
          </div>
          {!isDraft && displayPublishDate && (
            <div className="text-[12px] opacity-80 leading-[16px]">
              <div>
                {newDayjs(displayPublishDate, timezone).format(
                  isUSCitizen() ? 'MMM D, YYYY hh:mm A' : 'MMM D, YYYY HH:mm'
                )}
              </div>
              {timezone !== userTimezone && (
                <div>
                  {t('your_time', '{{time}} your time', {
                    time: newDayjs(displayPublishDate, userTimezone).format(
                      isUSCitizen() ? 'MMM D, YYYY hh:mm A' : 'MMM D, YYYY HH:mm'
                    ),
                  })}
                </div>
              )}
            </div>
          )}
        </div>
        <StatePill state={state} error={activePost?.error} />
        {activePost?.creationMethod === 'IMPORT' && (
          <CreationMethodBadge creationMethod="IMPORT" size="sm" />
        )}
        {actionItems.length > 0 && (
          <KebabMenu
            ariaLabel={t('post_actions', 'Post actions')}
            align="right"
            size={24}
            width={188}
            items={actionItems}
            triggerClassName={clsx(
              'text-inherit!',
              headerTextColor === '#000000'
                ? 'hover:bg-black/10!'
                : 'hover:bg-white/25!',
            )}
          />
        )}
        {/* The band IS the modal header — the close button lives here, right of
            the post menu (the chrome's own close is hidden by openPostDetail). */}
        <button
          type="button"
          onClick={() => modal.closeCurrent()}
          aria-label={t('close', 'Close')}
          className={clsx(
            'shrink-0 w-[24px] h-[24px] rounded-[6px] flex items-center justify-center transition-colors',
            headerTextColor === '#000000'
              ? 'hover:bg-black/10!'
              : 'hover:bg-white/25!',
          )}
        >
          <svg
            viewBox="0 0 15 15"
            fill="none"
            width="13"
            height="13"
            aria-hidden="true"
          >
            <path
              d="M11.7816 4.03157C12.0062 3.80702 12.0062 3.44295 11.7816 3.2184C11.5571 2.99385 11.193 2.99385 10.9685 3.2184L7.50005 6.68682L4.03164 3.2184C3.80708 2.99385 3.44301 2.99385 3.21846 3.2184C2.99391 3.44295 2.99391 3.80702 3.21846 4.03157L6.68688 7.49999L3.21846 10.9684C2.99391 11.193 2.99391 11.557 3.21846 11.7816C3.44301 12.0061 3.80708 12.0061 4.03164 11.7816L7.50005 8.31316L10.9685 11.7816C11.193 12.0061 11.5571 12.0061 11.7816 11.7816C12.0062 11.557 12.0062 11.193 11.7816 10.9684L8.31322 7.49999L11.7816 4.03157Z"
              fill="currentColor"
              fillRule="evenodd"
              clipRule="evenodd"
            />
          </svg>
        </button>
      </div>

      {/* Modal body — padded; everything below the header band. */}
      <div className="flex flex-col gap-[16px] p-[16px] md:p-[24px]">
        {/* Error banner */}
        {state === 'ERROR' && (
          <div className="bg-red-500/10 border border-red-500/30 rounded-[8px] p-[10px]">
            <div className="text-[12px] text-red-500 font-[500] mb-[2px]">
              {t('error_details', 'Error details')}
            </div>
            <div className="text-[12px] text-dangerText wrap-break-word">
              {activePost?.error ||
                (activePost?.errors || [])
                  .map((e: any) => e.message || e.error)
                  .filter(Boolean)
                  .join('; ') ||
                t(
                  'post_error_occurred',
                  'An error occurred while publishing this post',
                )}
            </div>
            <div className="flex flex-wrap gap-[8px] mt-[8px]">
              {canUpdate && (
                <Button
                  secondary
                  loading={retryingPostId === activePost?.id}
                  onClick={() => retryPost(activePost.id)}
                >
                  {t('retry', 'Retry')}
                </Button>
              )}
              {integration?.refreshNeeded && (
                <Button
                  secondary
                  loading={reconnectingChannelId === integration?.id}
                  onClick={() => reconnectChannel(integration)}
                >
                  {t('reconnect', 'Reconnect')}
                </Button>
              )}
            </div>
          </div>
        )}

        {isPublished && (
          <section className="rounded-[8px] border border-newTableBorder bg-newTableHeader p-[14px]">
            <div className="flex items-center gap-[6px] text-[14px] font-[500] text-newTableText">
              <LockIcon />
              {t('posted_locked', 'Posted · locked')}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-[12px] mt-[12px]">
              <DetailRow label={t('when', 'When')}>
                <span className="flex items-center gap-[6px]">
                  <LockIcon />
                  {formatDateTime(displayPublishDate)}
                </span>
              </DetailRow>
              <DetailRow label={t('channel', 'Channel')}>
                <span className="flex items-center gap-[6px]">
                  <LockIcon />
                  {integration?.name}
                </span>
              </DetailRow>
              <DetailRow label={t('media', 'Media')}>
                <span className="flex items-center gap-[6px]">
                  <LockIcon />
                  {t('media_locked', 'Locked')}
                </span>
              </DetailRow>
            </div>
            <p className="text-[12px] text-newTableText mt-[12px]">
              {t('edit_caption_on_platform', 'To change the caption, edit it on {{platform}}.', { platform })}
            </p>
          </section>
        )}

        {/* Channel tabs (multi-channel groups only) */}
        {channels.length > 1 && (
          <OverflowTabs
            items={channels.map((channel) => ({
              key: channel.root.id,
              label: channel.integration?.name ?? '',
            }))}
            activeKey={channels[channelIndex]?.root.id}
            onSelect={(key) =>
              setChannelIndex(channels.findIndex((c) => c.root.id === key))
            }
            variant="pill"
            ariaLabel={t('more_channels', 'More channels')}
            listAriaLabel={t('channels', 'Channels')}
            renderItem={(item, { active, slotProps, tabProps }) => {
              const channel = channels.find((c) => c.root.id === item.key);
              return (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-overflow-slot={slotProps['data-overflow-slot']}
                  onClick={() =>
                    setChannelIndex(
                      channels.findIndex((c) => c.root.id === item.key),
                    )
                  }
                  {...tabProps}
                  className={clsx(
                    'flex items-center gap-[6px] shrink-0 ps-[4px] pe-[10px] py-[3px] rounded-full border text-[12px] whitespace-nowrap transition-colors',
                    slotProps.className,
                    active
                      ? 'border-btnPrimary bg-btnPrimary/10 text-textColor'
                      : 'border-newTableBorder text-newTableText hover:text-textColor',
                  )}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element -- external channel avatar */}
                  <img
                    src={channel?.integration?.picture || '/no-picture.jpg'}
                    alt=""
                    className="w-[20px] h-[20px] rounded-full"
                  />
                  {item.label}
                </button>
              );
            }}
          />
        )}

        {/* Preview + state-aware task rail */}
        <div
          className={clsx(
            'grid grid-cols-1 gap-[16px] items-start',
            isDraft
              ? 'lg:grid-cols-[minmax(0,1fr)_320px]'
              : 'lg:grid-cols-[minmax(0,1fr)_340px]',
          )}
        >
          <div className="flex flex-col gap-[8px] min-w-0">
            <div className="text-[14px] font-[500] text-newTableText">
              {t('preview', 'Preview')}
            </div>
            <ChannelPreview
              key={activeChannel?.root?.id || 'single'}
              integration={integration}
              thread={previewThread}
              allIntegrations={channels
                .map((c) => c.integration)
                .filter(Boolean)}
              publishDate={displayPublishDate}
              postState={activePost?.state}
            />
          </div>
          {isDraft ? (
            <div
              className="flex flex-col gap-[12px] min-w-0"
              data-testid="draft-task-rail"
            >
              <section className="bg-newTableHeader border border-newTableBorder rounded-[12px] p-[14px] flex flex-col gap-[12px]">
                <div className="text-[14px] font-[500]">
                  {t('schedule', 'Schedule')}
                </div>
                <div className="text-[12px] text-newTableText">
                  {selectedDraftDateValue
                    ? formatDateTime(selectedDraftDateValue, timezone)
                    : t('no_date_yet', 'No date yet · pick a date and time')}
                </div>
                {canUpdate && (
                  <DatePicker
                    date={selectedDraftDate}
                    onChange={updateDraftDate}
                    timezone={timezone}
                    secondaryClose
                    popoverBelow
                  />
                )}
                <div className="text-[11px] text-newTableText -mt-[6px]">
                  {getTimezoneAbbr(selectedDraftDate, timezone)}
                </div>
                {canUpdate && integration?.id && (
                  <Button
                    secondary
                    className="w-full px-[10px]!"
                    loading={
                      bestTimeRequested === integration.id && bestTimeLoading
                    }
                    disabled={!!pendingAction}
                    onClick={() => {
                      if (bestTimeRequested === integration.id) {
                        mutateBestTime();
                      } else {
                        setBestTimeRequested(integration.id);
                      }
                    }}
                  >
                    {t('draft_best_time', 'Best time')}
                  </Button>
                )}
                {bestTimeRequested === integration?.id && bestTimeError && (
                  <div className="text-[12px] text-dangerText">
                    {t(
                      'best_time_unavailable',
                      'Best-time suggestions are unavailable',
                    )}
                  </div>
                )}
                {bestTimeRequested === integration?.id &&
                  !bestTimeLoading &&
                  !bestTimeError &&
                  bestTimeData &&
                  bestTimeSlots.length === 0 && (
                    <div className="text-[12px] text-newTableText">
                      {t('no_best_time_yet', 'No best-time suggestions yet')}
                    </div>
                  )}
                {bestTimeRequested === integration?.id &&
                  bestTimeSlots.length > 0 && (
                    <div className="flex flex-col gap-[6px]">
                      <div className="text-[12px] text-newTableText">
                        {t('suggested_times', 'Suggested times')}
                      </div>
                      {bestTimeSlots.map((slot) => {
                        const date = nextBestTimeDate(
                          slot,
                          newDayjs(undefined, timezone)
                        );
                        return (
                          <Button
                            secondary
                            key={`${slot.day}-${slot.hour}`}
                            className="w-full px-[8px]! h-auto! min-h-[36px] text-[12px]!"
                            disabled={!!pendingAction}
                            onClick={() => updateDraftDate(date)}
                          >
                            {formatDateTime(date.toISOString(), timezone)}
                          </Button>
                        );
                      })}
                    </div>
                  )}
                {needsApproval && (
                  <div className="text-[12px] text-newTableText">
                    {t(
                      'approve_before_schedule',
                      'Approve this draft before scheduling.',
                    )}
                  </div>
                )}
                {draftDateInPast && !needsApproval && (
                  <div
                    className="text-[12px] text-newTableText"
                    data-testid="draft-date-in-past"
                  >
                    {t(
                      'choose_future_date',
                      'Choose a future date before scheduling.',
                    )}
                  </div>
                )}
              </section>

              {approval && activePost?.campaignId && (
                <section className="bg-newTableHeader border border-newTableBorder rounded-[12px] p-[14px] flex flex-col gap-[10px]">
                  <div className="text-[14px] font-[500]">
                    {t('approval', 'Approval')}
                  </div>
                  <div className="text-[13px]">
                    <span className={approval.cls}>{approval.label}</span>
                    {!!activePost?.approvedAt && (
                      <div className="text-newTableText text-[12px] mt-[3px]">
                        {formatDateTime(activePost.approvedAt)}
                      </div>
                    )}
                    {approverName && (
                      <div className="text-newTableText text-[12px] mt-[3px]">
                        {t('by', 'by')} {approverName}
                      </div>
                    )}
                  </div>
                  {canUpdate && (
                    <div className="flex flex-wrap gap-[8px]">
                      {activePost.approvalStatus !== 'approved' && (
                        <Button
                          secondary
                          className="flex-1 px-[10px]!"
                          loading={pendingAction === 'approve'}
                          disabled={
                            !!pendingAction && pendingAction !== 'approve'
                          }
                          onClick={() => handleApproval('approve')}
                        >
                          {t('approve', 'Approve')}
                        </Button>
                      )}
                      {activePost.approvalStatus !== 'rejected' && (
                        <Button
                          danger
                          className="flex-1 px-[10px]!"
                          loading={pendingAction === 'reject'}
                          disabled={
                            !!pendingAction && pendingAction !== 'reject'
                          }
                          onClick={() => handleApproval('reject')}
                        >
                          {t('reject', 'Reject')}
                        </Button>
                      )}
                    </div>
                  )}
                </section>
              )}
              <div className="text-[12px] text-newTableText px-[2px]">
                {t(
                  'results_after_publish',
                  "Results and replies will show here once it's published",
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-[10px] min-w-0">
              <div className="flex items-center justify-between gap-[8px] flex-wrap">
                <div className="text-[14px] font-[500] text-newTableText">
                  {isPublished
                    ? t('results_so_far', 'Results so far')
                    : t('analytics', 'Analytics')}
                </div>
                {isPublished && activePost?.analyticsUpdatedAt && (
                  <div className="w-full text-[11px] text-newTableText">
                    {t('results_updated_at', 'Updated {{date}}', {
                      date: formatDateTime(activePost.analyticsUpdatedAt) || '',
                    })}
                  </div>
                )}
                <div
                  className="flex items-center gap-[6px]"
                  role="group"
                  aria-label={t('analytics_date_range', 'Analytics date range')}
                >
                  {DATE_RANGES.map((days) => (
                    <button
                      key={days}
                      type="button"
                      aria-pressed={dateRange === days}
                      onClick={() => setDateRange(days)}
                      className={`text-[12px] px-[10px] py-[4px] rounded-full border ${
                        dateRange === days
                          ? 'bg-btnPrimary text-white border-btnPrimary'
                          : 'border-newTableBorder text-newTableText hover:text-textColor'
                      }`}
                    >
                      {t('last_n_days', 'Last {{count}} days', { count: days })}
                    </button>
                  ))}
                </div>
              </div>
              {analyticsLoading ? (
                <div
                  data-testid="kpi-skeleton"
                  className="grid grid-cols-2 gap-[12px]"
                >
                  {[1, 2, 3, 4].map((i) => (
                    <div
                      key={i}
                      className="bg-newTableHeader border border-newTableBorder rounded-[12px] p-[14px] flex flex-col gap-[8px] animate-pulse"
                    >
                      <div className="h-[13px] w-[60px] bg-newTableBorder rounded-[4px]" />
                      <div className="h-[28px] w-[80px] bg-newTableBorder rounded-[4px]" />
                      <div className="h-[12px] w-[40px] bg-newTableBorder rounded-[4px]" />
                    </div>
                  ))}
                </div>
              ) : kpiCards.length > 0 ? (
                <div className="grid grid-cols-2 gap-[12px]">
                  {kpiCards.map((kpi) => (
                    <KpiCard
                      key={kpi.metric}
                      label={kpi.label}
                      total={kpi.total}
                      percentageChange={kpi.percentageChange ?? null}
                      sparklineData={kpi.sparklineData}
                    />
                  ))}
                </div>
              ) : (
                <div className="bg-newTableHeader border border-newTableBorder rounded-[8px] p-[16px] text-center">
                  <div className="text-newTableText text-[13px]">
                    {t('no_analytics_yet', 'No analytics yet')}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Details — delivery fields stay read-only; published organizational
          metadata and internal notes use the dedicated editors above. */}
        <div className="flex flex-col gap-[8px]">
          <div className="text-[16px] font-[500]">
            {t('details', 'Details')}
          </div>
          {isPublished && (
            <>
              {canUpdate && (
                <PostMetadataEditor
                  key={activePost.id}
                  postId={activePost.id}
                  campaignId={activePost.campaignId}
                  initialTags={(activePost.tags || []).map((wrapper: any) => ({
                    value: wrapper.tag?.name,
                    label: wrapper.tag?.name,
                  }))}
                  onSaved={refreshActivePost}
                />
              )}
              <PostNotes key={`notes-${activePost.id}`} postId={activePost.id} />
            </>
          )}
          <div className="bg-newTableHeader border border-newTableBorder rounded-[8px] p-[14px] grid grid-cols-2 md:grid-cols-3 gap-x-[16px] gap-y-[12px]">
            {!isDraft && (
              <DetailRow label={t('post_id', 'Post ID')}>
                <CopyableId value={activePost?.id || postId} />
              </DetailRow>
            )}
            {createdAtFormatted && (
              <DetailRow label={t('created', 'Created')}>
                <span className="flex items-center gap-[6px] min-w-0 flex-wrap">
                  {creator && (
                    <Link
                      href="/settings"
                      className="flex items-center gap-[5px] min-w-0 text-btnPrimaryAccent hover:underline"
                    >
                      <span className="w-[18px] h-[18px] rounded-full bg-btnPrimary text-white text-[9px] font-bold flex items-center justify-center shrink-0">
                        {creator.name
                          .split(/\s+/)
                          .map((w: string) => w[0])
                          .filter(Boolean)
                          .slice(0, 2)
                          .join('')
                          .toUpperCase()}
                      </span>
                      <span className="truncate">{creator.name}</span>
                    </Link>
                  )}
                  <span className="text-newTableText">
                    {creator ? '· ' : ''}
                    {createdAtFormatted}
                    {creationMethodLabel
                      ? ` · ${t('via', 'via')} ${creationMethodLabel}`
                      : ''}
                  </span>
                </span>
              </DetailRow>
            )}
            {showUpdated && (
              <DetailRow label={t('last_updated', 'Last updated')}>
                {updatedAtFormatted}
              </DetailRow>
            )}
            {!isDraft && activePost?.group && (
              <DetailRow label={t('group', 'Group')}>
                <span className="flex items-center gap-[8px] min-w-0 flex-wrap">
                  <CopyableId value={activePost.group} />
                  {channels.length > 1 && (
                    <span className="flex items-center gap-[4px]">
                      {/* Channel avatars double as tab switchers — same behaviour
                        as the channel tabs above the preview. */}
                      {channels.map((channel, index) => (
                        <button
                          key={channel.root.id}
                          type="button"
                          onClick={() => setChannelIndex(index)}
                          aria-label={t(
                            'switch_to_channel',
                            'Switch to {{name}}',
                            {
                              name: channel.integration?.name || '',
                            },
                          )}
                          data-tooltip-id="tooltip"
                          data-tooltip-content={channel.integration?.name}
                          className={clsx(
                            'rounded-full transition-all',
                            index === channelIndex
                              ? 'ring-2 ring-btnPrimary'
                              : 'opacity-70 hover:opacity-100',
                          )}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element -- external channel avatar */}
                          <img
                            src={
                              channel.integration?.picture || '/no-picture.jpg'
                            }
                            alt=""
                            className="w-[18px] h-[18px] rounded-full"
                          />
                        </button>
                      ))}
                      <span className="text-newTableText text-[12px] ms-[2px]">
                        {t('n_channels', '{{count}} channels', {
                          count: channels.length,
                        })}
                      </span>
                    </span>
                  )}
                </span>
              </DetailRow>
            )}
            {previewThread.length > 1 && (
              <DetailRow label={t('thread', 'Thread')}>
                {t('n_posts_in_thread', '{{count}} posts in this thread', {
                  count: previewThread.length,
                })}
              </DetailRow>
            )}
            {!isPublished && activePost?.campaignId && (
              <DetailRow label={t('campaign', 'Campaign')}>
                <Link
                  href={`/campaigns/${activePost.campaignId}`}
                  className="text-btnPrimaryAccent hover:underline break-all"
                >
                  {campaignData?.name || activePost.campaignId}
                </Link>
              </DetailRow>
            )}
            {approval && !isDraft && (
              <DetailRow label={t('approval', 'Approval')}>
                <span className={approval.cls}>{approval.label}</span>
                {!!activePost?.approvedAt && (
                  <span className="text-newTableText">
                    {' '}
                    · {formatDateTime(activePost.approvedAt)}
                  </span>
                )}
                {approverName && (
                  <span className="text-newTableText">
                    {' '}
                    · {t('by', 'by')} {approverName}
                  </span>
                )}
                {!!activePost?.clientApprovedAt && (
                  <span className="text-newTableText">
                    {' '}
                    · {t('by', 'by')} {activePost.clientApprovedBy || t('client', 'Client')}
                    {' '}
                    · {formatDateTime(activePost.clientApprovedAt)}
                  </span>
                )}
                {!!activePost?.clientChangesRequestedAt && (
                  <span className="text-newTableText">
                    {' '}
                    · {t('by', 'by')} {activePost.clientChangesRequestedBy || t('client', 'Client')}
                    {' '}
                    · {formatDateTime(activePost.clientChangesRequestedAt)}
                  </span>
                )}
                {!!activePost?.clientChangeNote && (
                  <div className="mt-[4px] whitespace-pre-wrap text-newTableText">
                    {activePost.clientChangeNote}
                  </div>
                )}
              </DetailRow>
            )}
            {(activePost?.intervalInDays ?? 0) > 0 && (
              <DetailRow label={t('recurring', 'Recurring')}>
                {t('repeats_every_n_days', 'Repeats every {{count}} days', {
                  count: activePost.intervalInDays,
                })}
              </DetailRow>
            )}
            {hasValidReleaseUrl && (
              <DetailRow label={t('release', 'Release')}>
                <span className="flex flex-col gap-[2px]">
                  {releaseUrls.map((url, index) => (
                    <a
                      key={`${url}-${index}`}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-[4px] text-btnPrimaryAccent hover:underline break-all"
                    >
                      {releaseRowLabel(url, index)}
                      <svg
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="shrink-0"
                        aria-hidden="true"
                      >
                        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                        <path d="M15 3h6v6" />
                        <path d="M10 14L21 3" />
                      </svg>
                    </a>
                  ))}
                </span>
              </DetailRow>
            )}
            {!isPublished && !!activePost?.tags?.length && (
              <DetailRow label={t('tags', 'Tags')}>
                <span className="flex flex-wrap gap-x-[10px] gap-y-[4px]">
                  {activePost.tags.map((tw: any) => (
                    <span
                      key={tw.tag?.id || tw.tag?.name}
                      className="inline-flex items-center gap-[4px]"
                    >
                      <span
                        className="w-[8px] h-[8px] rounded-full shrink-0"
                        style={{ backgroundColor: tw.tag?.color || '#2b5cd3' }}
                      />
                      {tw.tag?.name}
                    </span>
                  ))}
                </span>
              </DetailRow>
            )}
          </div>
        </div>

        {/* Replies (synced social comments) */}
        {!isDraft && (
          <div className="flex flex-col gap-[8px]">
            <div className="text-[16px] font-[500]">
              {t('replies', 'Replies')}
            </div>
            {state !== 'PUBLISHED' ? (
              <div className="bg-newTableHeader border border-newTableBorder rounded-[8px] p-[20px] text-center">
                <div className="text-newTableText text-[14px]">
                  {t(
                    'scheduled_not_published_yet',
                    'Scheduled / not yet published — no engagement yet',
                  )}
                </div>
              </div>
            ) : (
              <CommentThread
                postId={activePost?.id || postId}
                integrationId={activePost?.integration?.id || ''}
                releaseId={activePost?.releaseId || ''}
                integrationName={activePost?.integration?.name || ''}
                postContent={activePost?.content || ''}
                channel={activePost?.integration}
                onReconnect={reconnectChannel}
                reconnecting={
                  !!activePost?.integration?.id &&
                  reconnectingChannelId === activePost.integration.id
                }
              />
            )}
          </div>
        )}
      </div>

      {isPublished && (onDuplicate || hasValidReleaseUrl) && (
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-[12px] border-t border-newTableBorder p-[16px] md:px-[24px]">
          <div className="text-[12px] text-newTableText">
            {t('published_original_stays_unchanged', 'Duplicating creates a new editable post. The published original stays unchanged.')}
          </div>
          <div className="flex flex-wrap gap-[8px]">
            {releaseUrls.map((url, index) => (
              <Button
                key={`${url}-${index}`}
                secondary
                onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
              >
                {releaseLinkLabel(url, index)}
              </Button>
            ))}
            {onDuplicate && (
              <Button onClick={runAndClose(onDuplicate)}>
                {t('duplicate_as_new_post', 'Duplicate as new post')}
              </Button>
            )}
          </div>
        </div>
      )}

      {isDraft && (
        <div
          className="border-t border-newTableBorder p-[16px] md:px-[24px] flex items-center justify-end gap-[10px]"
          data-testid="draft-footer"
        >
          {onEdit && canUpdate && (
            <Button secondary onClick={editActivePost}>
              {t('edit_draft', 'Edit draft')}
            </Button>
          )}
          <Button
            data-testid="schedule-draft"
            loading={pendingAction === 'schedule'}
            disabled={scheduleDisabled}
            onClick={scheduleDraft}
          >
            {t('schedule', 'Schedule')}
          </Button>
        </div>
      )}
    </div>
  );
};
