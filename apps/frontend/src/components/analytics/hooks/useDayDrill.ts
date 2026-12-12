'use client';

import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useCallback } from 'react';
import useSWR from 'swr';
import { DayDetailResponse, createFetchError } from '../utils';

interface DayDrillParams {
  date: string;
  metric: string;
  integrations: string[];
  /** Campaign filter (1.6) — server-scopes the day drill to these campaigns' posts. */
  campaigns?: string[];
  /** Chart window — lets percent drills reconstruct the series post set. */
  from?: string;
  to?: string;
}

function serializeParams(p: DayDrillParams): string {
  const params = new URLSearchParams({
    date: p.date,
    metric: p.metric,
    integrations: p.integrations.join(','),
  });
  if (p.campaigns?.length) {
    params.set('campaigns', p.campaigns.join(','));
  }
  if (p.from) params.set('from', p.from);
  if (p.to) params.set('to', p.to);
  return `/public/v1/analytics/day?${params.toString()}`;
}

export const useDayDrill = (params: DayDrillParams) => {
  const fetch = useFetch();

  const load = useCallback(async (path: string) => {
    const res = await fetch(path);
    if (!res.ok) throw createFetchError('day_drill_fetch_failed', 'Failed to fetch day drill');
    return res.json() as Promise<DayDetailResponse>;
  }, [fetch]);

  const key = serializeParams(params);

  return useSWR(params.date && params.metric ? key : null, load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    refreshWhenHidden: false,
    refreshWhenOffline: false,
  });
};
