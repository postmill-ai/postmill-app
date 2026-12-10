'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import dayjs from 'dayjs';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';

dayjs.extend(localizedFormat);

export type CalendarShareScope = 'CAMPAIGN' | 'BRAND' | 'ALL';

export interface CalendarShareSettings {
  token: string;
  scope: CalendarShareScope;
  campaignId: string | null;
  brandId: string | null;
  enabled: boolean;
  approvalsEnabled: boolean;
  expiresAt: string;
}

export interface PublicCalendarPost {
  reference: string;
  content: string;
  media: Array<{ path: string; kind: 'image' | 'video' }>;
  platform: {
    identifier: string;
    name: string;
    picture: string | null;
  } | null;
  publishDate: string;
  state: 'QUEUE' | 'PUBLISHED' | 'ERROR' | 'DRAFT' | 'PUBLISHING';
  approvalStatus: 'pending' | 'approved' | 'rejected' | null;
  paused: boolean;
  reviewable: boolean;
  clientApprovedBy: string | null;
  clientApprovedAt: string | null;
  clientChangesRequestedBy: string | null;
  clientChangesRequestedAt: string | null;
  clientChangeNote: string | null;
}

export interface PublicCalendarData {
  title: string;
  scope: CalendarShareScope;
  expiresAt: string;
  approvalsEnabled: boolean;
  posts: PublicCalendarPost[];
}

export const calendarShareTargetQuery = (
  scope: CalendarShareScope,
  campaignId?: string,
  brandId?: string,
) => new URLSearchParams({
  scope,
  ...(scope === 'CAMPAIGN' && campaignId ? { campaignId } : {}),
  ...(scope === 'BRAND' && brandId ? { brandId } : {}),
}).toString();

export const clientCalendarShareUrl = (token: string, origin: string) =>
  new URL(`/share/calendar/${encodeURIComponent(token)}`, origin).toString();

export const formatCalendarShareDate = (value: string) => dayjs(value).format('LLL');

export const useCalendarShare = (query: string | null) => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const response = await fetch(`/calendar-share?${query}`);
    if (!response.ok) throw new Error('Calendar sharing settings unavailable');
    return response.json() as Promise<CalendarShareSettings | null>;
  }, [fetch, query]);
  return useSWR<CalendarShareSettings | null>(query ? `calendar-share-${query}` : null, load, {
    revalidateOnFocus: false,
  });
};

export const usePublicCalendar = (token: string | undefined, startDate: string, endDate: string) => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const query = new URLSearchParams({ startDate, endDate });
    const response = await fetch(`/public/calendar-share/${token}?${query}`);
    if (!response.ok) throw new Error('Calendar preview unavailable');
    return response.json() as Promise<PublicCalendarData>;
  }, [fetch, token, startDate, endDate]);
  return useSWR<PublicCalendarData>(
    token ? `public-calendar-share-${token}-${startDate}-${endDate}` : null,
    load,
    { revalidateOnFocus: false },
  );
};
