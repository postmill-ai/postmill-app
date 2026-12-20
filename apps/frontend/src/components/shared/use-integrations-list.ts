'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';

export interface IntegrationsListData {
  integrations: any[];
}

/**
 * Shared loader for the integration picker used by the Webhook and Autopost
 * forms. Both forms read the list through the same `'integrations'` SWR key, so
 * keeping the loader in one place guarantees the cache only ever holds
 * `{ integrations: [...] }` — never a raw error envelope that PickPlatforms
 * would crash on — and that a refused read throws with its HTTP status so final
 * 4xx refusals are not retried.
 */
export const useIntegrationsList = () => {
  const fetch = useFetch();
  const t = useT();

  const load = useCallback(async (): Promise<IntegrationsListData> => {
    const res = await fetch('/integrations/list');
    // The shared fetch returns the response instead of throwing on 4xx/5xx.
    // PickPlatforms calls integrations.filter(...), so an error envelope (or a
    // 2xx without the integrations array) must not reach it as data.
    if (!res.ok) {
      const message = await readErrorMessage(
        res,
        t('failed_loading_integrations', 'Failed to load integrations')
      );
      throw Object.assign(new Error(message), { status: res.status });
    }
    const data = await res.json().catch(() => null);
    return { integrations: Array.isArray(data?.integrations) ? data.integrations : [] };
  }, [fetch, t]);

  return useSWR<IntegrationsListData, Error>('integrations', load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    revalidateOnMount: true,
    refreshWhenHidden: false,
    refreshWhenOffline: false,
    shouldRetryOnError: shouldRetryReadError,
  });
};
