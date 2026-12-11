'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';

export interface BrandHashtagSet {
  id: string;
  brandProfileId: string;
  name: string;
  hashtags: string[];
  createdAt: string;
  updatedAt: string;
}

export const useBrandHashtagSets = (brandId: string | null) => {
  const fetch = useFetch();
  const user = useUser();
  const load = useCallback(
    async (url: string) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error('Failed to load saved hashtag sets');
      return res.json() as Promise<BrandHashtagSet[]>;
    },
    [fetch]
  );

  return useSWR<BrandHashtagSet[]>(
    brandId && user?.orgId
      ? `/brands/${brandId}/hashtag-sets?org=${user.orgId}`
      : null,
    (url: string) => load(url.split('?')[0]),
    { revalidateOnFocus: false }
  );
};
