'use client';

import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useCallback } from 'react';
import useSWR from 'swr';
import { createFetchError } from '../utils';
import { getTimezone } from '@postmill-ai/frontend/components/layout/set.timezone';

export interface RecommendationItem {
  type: string;
  title: string;
  description: string;
  action: string;
  link: string;
  priority: number;
  bestTime?: {
    day: number | null;
    hour: number | null;
    tz: string;
    sampleSize: number;
  };
}

export interface RecommendationsResponse {
  recommendations: RecommendationItem[];
}

export const useRecommendations = () => {
  const fetch = useFetch();
  const endpoint = `/public/v1/analytics/recommendations?${new URLSearchParams({
    tz: getTimezone(),
  }).toString()}`;

  const load = useCallback(async () => {
    const res = await fetch(endpoint);
    if (!res.ok) throw createFetchError('recommendations_fetch_failed', 'Failed to fetch recommendations');
    return res.json() as Promise<RecommendationsResponse>;
  }, [fetch, endpoint]);

  return useSWR(endpoint, load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    refreshWhenHidden: false,
    refreshWhenOffline: false,
  });
};
