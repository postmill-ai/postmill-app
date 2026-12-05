'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { getTimezone } from '@postmill-ai/frontend/components/layout/set.timezone';

interface FindSlotResponse {
  date: string;
}

export const useDefaultPostDate = (
  enabled: boolean,
  integrationIds: string[],
) => {
  const fetch = useFetch();
  const params = new URLSearchParams({ tz: getTimezone() });
  const ids = integrationIds.join(',');
  if (ids) params.set('integrations', ids);
  const paramsKey = params.toString();

  const load = useCallback(async (): Promise<FindSlotResponse> => {
    const res = await fetch(`/posts/find-slot?${paramsKey}`);
    if (!res.ok) throw new Error('Failed to find a publishing slot');
    return res.json();
  }, [fetch, paramsKey]);

  return useSWR<FindSlotResponse>(
    enabled ? `default-post-date-${paramsKey}` : null,
    load,
    { revalidateOnFocus: false, revalidateOnReconnect: false },
  );
};
