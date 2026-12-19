'use client';

import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useCallback } from 'react';
import useSWR from 'swr';
import { createFetchError } from '../dashboard.utils';

export interface AiBudget {
  monthlyCap: number | null;
  dailyCap: number | null;
  remainingMonthly: number | null;
  remainingDaily: number | null;
}

export interface AiUsageScopeRow {
  scope: string;
  _sum?: { costUsd?: number };
}

export interface AiUsageProviderRow {
  provider: string;
  monthlySpendUsd: number;
  dailySpendUsd: number;
  monthlyCap: number | null;
  dailyCap: number | null;
  remainingMonthly: number | null;
  remainingDaily: number | null;
}

export interface AiUsageResponse {
  byScope: AiUsageScopeRow[];
  byProvider: AiUsageProviderRow[];
  totalSpendUsd: number;
  monthlySpendUsd: number;
  dailySpendUsd: number;
  budget: AiBudget | null;
}

export const useAiUsage = () => {
  const fetch = useFetch();
  const load = useCallback(
    async (url: string): Promise<AiUsageResponse> => {
      const res = await fetch(url);
      if (!res.ok) {
        throw createFetchError(
          'ai_usage_fetch_failed',
          'Failed to load AI usage',
          res.status
        );
      }
      return res.json();
    },
    [fetch]
  );
  return useSWR<AiUsageResponse>('/ai/usage', load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
  });
};
