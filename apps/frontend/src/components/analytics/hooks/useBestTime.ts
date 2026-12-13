'use client';

import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR from 'swr';
import { useCallback } from 'react';
import { createFetchError } from '../utils';
import { formatBestTimeCompactHour } from '../best-time.utils';
import { getTimezone } from '@postmill-ai/frontend/components/layout/set.timezone';

export type BestTimeConfidence = 'high' | 'medium' | 'low' | 'none';

export interface BestTimeEntry {
  day: number;
  hour: number;
  engagement: number;
  postCount: number;
  avgEngagement: number;
  // 6.4 — sample-size confidence tier; may be absent (fall back to postCount).
  confidence?: BestTimeConfidence;
}

export interface BestTimeSlot {
  day: number;
  hour: number;
  avgEngagement: number;
  // 6.4 — added by the backend so the UI can flag low-sample slots honestly.
  postCount?: number;
  confidence?: BestTimeConfidence;
}

export interface BestTimeResponse {
  heatmap: BestTimeEntry[];
  bestSlots: BestTimeSlot[];
  tz: string | null;
}

interface BestTimeLabel {
  key: string;
  fallback: string;
}

const DAY_LABELS: BestTimeLabel[] = [
  { key: 'day_short_sun', fallback: 'Sun' },
  { key: 'day_short_mon', fallback: 'Mon' },
  { key: 'day_short_tue', fallback: 'Tue' },
  { key: 'day_short_wed', fallback: 'Wed' },
  { key: 'day_short_thu', fallback: 'Thu' },
  { key: 'day_short_fri', fallback: 'Fri' },
  { key: 'day_short_sat', fallback: 'Sat' },
];

// Read the US/global rule at render time rather than import time so the header
// matches the date picker when the preference changes.
const getHourLabels = (): BestTimeLabel[] =>
  Array.from({ length: 24 }, (_, i) => ({
    key: `hour_label_clock_${i}`,
    fallback: formatBestTimeCompactHour(i),
  }));

/**
 * Best-time heatmap data (6.4). Always sends the user's IANA timezone. `integration`
 * (single, optional) scopes to one channel via the heatmap's channel select;
 * `integrations` (the active dashboard filter) is sent when no single channel
 * is chosen.
 */
export const useBestTime = (
  integrations?: string[],
  integration?: string,
  enabled = true,
  timezone = getTimezone(),
) => {
  const fetch = useFetch();
  const params = new URLSearchParams();
  params.set('tz', timezone);
  if (integration) {
    params.set('integration', integration);
  } else if (integrations?.length) {
    params.set('integrations', integrations.join(','));
  }

  const paramsKey = params.toString();

  const load = useCallback(async () => {
    const res = await fetch(`/public/v1/analytics/best-time?${paramsKey}`);
    if (!res.ok) throw createFetchError('best_time_fetch_failed', 'Failed to load best time data');
    return res.json();
  }, [fetch, paramsKey]);

  const { data, error, isLoading, mutate } = useSWR<BestTimeResponse>(
    enabled ? `best-time-${paramsKey}` : null,
    load,
    { revalidateOnFocus: false, revalidateOnReconnect: false }
  );

  return {
    data,
    error,
    isLoading,
    mutate,
    DAY_LABELS,
    HOUR_LABELS: getHourLabels(),
  };
};
