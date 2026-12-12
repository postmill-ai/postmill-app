'use client';

import { useEffect, useMemo, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { getTimezone } from '@postmill-ai/frontend/components/layout/set.timezone';

interface FindSlotResponse {
  date: string;
}

interface DefaultPostDateLookup {
  paramsKey: string;
  data?: FindSlotResponse;
  error?: Error;
}

export const useDefaultPostDate = (
  enabled: boolean,
  integrationIds: string[],
  timezone = getTimezone(),
) => {
  const fetch = useFetch();
  const ids = integrationIds.join(',');
  const paramsKey = useMemo(() => {
    const params = new URLSearchParams({ tz: timezone });
    if (ids) params.set('integrations', ids);
    return params.toString();
  }, [ids, timezone]);
  const [lookup, setLookup] = useState<DefaultPostDateLookup | null>(null);

  useEffect(() => {
    if (!enabled) {
      setLookup(null);
      return;
    }

    const controller = new AbortController();
    let active = true;
    setLookup({ paramsKey });

    const load = async () => {
      try {
        const res = await fetch(`/posts/find-slot?${paramsKey}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error('Failed to find a publishing slot');
        const data = await res.json();
        if (active) setLookup({ paramsKey, data });
      } catch (error) {
        if (!active || (error as Error).name === 'AbortError') return;
        setLookup({ paramsKey, error: error as Error });
      }
    };

    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled, fetch, paramsKey]);

  return {
    data: enabled && lookup?.paramsKey === paramsKey ? lookup.data : undefined,
    error: enabled && lookup?.paramsKey === paramsKey ? lookup.error : undefined,
    isLoading:
      enabled && (!lookup || lookup.paramsKey !== paramsKey || (!lookup.data && !lookup.error)),
  };
};
