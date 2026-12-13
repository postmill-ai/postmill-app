'use client';

import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useCallback } from 'react';
import useSWR from 'swr';
import { createFetchError } from '../utils';

// One data-health row from GET /public/v1/analytics/health (6.6). Shape mirrors the
// backend `getDataHealth` response (DataHealthItem in analytics.types.ts).
export interface HealthItem {
  integrationId: string;
  name: string;
  identifier: string;
  providerName?: string;
  picture: string | null;
  // provider implements analytics() — false = "not supported by <provider>"
  supportsAnalytics: boolean;
  lastSnapshotDate: string | null;
  lastSyncedAt: string | null;
  // window coverage fraction (0..1)
  coverage: number;
  // no snapshot in the last 48h (only meaningful when supportsAnalytics)
  stale: boolean;
  refreshNeeded: boolean;
  disabled: boolean;
}

/**
 * Data-health / trust surface (6.6). SWR over `GET /public/v1/analytics/health`;
 * lists every integration with whether its provider supports analytics, its
 * last snapshot date, window coverage, and a stale flag. One hook per resource.
 */
export const useHealth = () => {
  const fetch = useFetch();

  const load = useCallback(
    async (path: string) => {
      const res = await fetch(path);
      if (!res.ok) throw createFetchError('health_fetch_failed', 'Failed to fetch data health');
      return res.json() as Promise<HealthItem[]>;
    },
    [fetch]
  );

  return useSWR('/public/v1/analytics/health', load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  });
};
