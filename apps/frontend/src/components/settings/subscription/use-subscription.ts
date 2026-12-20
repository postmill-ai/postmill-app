'use client';

import { useCallback } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR, { mutate as globalMutate, type ScopedMutator } from 'swr';
import { createFetchError } from '@postmill-ai/frontend/components/settings/shared/fetch-error';
import type { Subscription } from '@prisma/client';

export type SubscriptionTier = 'STARTER' | 'PRO' | 'TEAM' | 'AGENCY';

export interface UsageLimits {
  postsPerMonth: number | boolean;
  channels: number | boolean;
  teamMembers: number | boolean;
  storageGb: number;
  videoExports: number;
  competitors: number;
  webhooks: number;
  brandKits: number;
}

export interface UsageData {
  postsThisCycle: number;
  channels: number;
  teamMembers: number;
  storageBytes: number;
  videoExports: number;
  competitors: number;
  webhooks: number;
  brandKits: number;
}

export interface UsageResponse {
  billingEnabled: boolean;
  tier?: string;
  byoStorageActive?: boolean;
  limits?: UsageLimits;
  usage?: UsageData;
}

export const SUBSCRIPTION_KEY = 'subscription-row';
export const USAGE_KEY = '/dashboard/usage';
// The local Subscription row is written by the provider webhook, so wait for
// it to land before replacing the optimistic tier with a server re-read.
export const SUBSCRIPTION_WEBHOOK_SETTLE_MS = 1000;
export const SUBSCRIPTION_CONFIRMATION_RETRY_MS = 1000;
// Stop retrying after this long and keep the optimistic row; the next visit
// reads the authoritative server state.
export const SUBSCRIPTION_CONFIRMATION_TIMEOUT_MS = 15000;

export const useSubscription = () => {
  const fetch = useFetch();
  const load = useCallback(async (): Promise<Subscription> => {
    const res = await fetch('/billing/');
    if (!res.ok) {
      throw createFetchError(
        'subscription_fetch_failed',
        'Failed to load subscription'
      );
    }
    return res.json();
  }, [fetch]);

  return useSWR<Subscription>(SUBSCRIPTION_KEY, load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  });
};

export const useSubscriptionUsage = () => {
  const fetch = useFetch();
  const load = useCallback(
    async (url: string): Promise<UsageResponse> => {
      const res = await fetch(url);
      if (!res.ok) {
        throw createFetchError('usage_fetch_failed', 'Failed to load usage');
      }
      return res.json();
    },
    [fetch]
  );

  return useSWR<UsageResponse>(USAGE_KEY, load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  });
};

export const refreshSubscriptionData = (mutate: ScopedMutator = globalMutate) =>
  Promise.all([mutate(SUBSCRIPTION_KEY), mutate(USAGE_KEY)]);
