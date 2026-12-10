'use client';

import { useCallback, useSyncExternalStore } from 'react';
import useSWR, { mutate as globalMutate } from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { getTimezone } from '@postmill-ai/frontend/components/layout/set.timezone';
import { AttentionItemDto, AttentionResponseDto } from '@postmill-ai/nestjs-libraries/dtos/dashboard/attention.dto';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { createFetchError } from '../dashboard.utils';

export type { AttentionItemDto, AttentionResponseDto };

export const useAttention = () => {
  const fetch = useFetch();
  const t = useT();
  const timezone = useSyncExternalStore(
    () => () => {},
    getTimezone,
    () => 'UTC'
  );
  const url = `/dashboard/attention?timezone=${encodeURIComponent(timezone)}`;
  const load = useCallback(
    async (url: string): Promise<AttentionResponseDto> => {
      const res = await fetch(url);
      if (!res.ok) {
        throw createFetchError('attention_fetch_failed', 'Failed to load attention');
      }
      return res.json();
    },
    [fetch]
  );

  const { data, error, isLoading, mutate } = useSWR<AttentionResponseDto>(
    url,
    load,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      refreshInterval: 60_000,
    }
  );

  const retryPost = useCallback(
    async (postId: string): Promise<void> => {
      const res = await fetch(`/posts/${postId}/retry`, {
        method: 'POST',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(
          body.message ||
            t('retry_failed_with_status', 'Retry failed ({{status}})', {
              status: res.status,
            })
        );
      }
      await mutate();
      await globalMutate('/dashboard/summary');
    },
    [fetch, mutate, t]
  );

  const dismissAnomaly = useCallback(
    async (anomalyId: string): Promise<void> => {
      const res = await fetch(`/public/v1/analytics/anomalies/${anomalyId}/dismiss`, {
        method: 'POST',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(
          body.message ||
            t('dismiss_failed_with_status', 'Dismiss failed ({{status}})', {
              status: res.status,
            })
        );
      }
      await mutate();
    },
    [fetch, mutate, t]
  );

  return {
    data,
    error,
    isLoading,
    mutate,
    retryPost,
    dismissAnomaly,
  };
};
