'use client';

import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';

export interface SocialProviderCatalogName {
  identifier: string;
  providerName: string;
}

export const useSocialProviderCatalog = <
  T extends SocialProviderCatalogName = SocialProviderCatalogName,
>(enabled = true) => {
  const fetch = useFetch();
  return useSWR<T[]>(enabled ? '/channels/config/providers' : null, (url: string) =>
    fetch(url).then((response) => {
      if (!response.ok) {
        throw new Error('Failed to load provider catalog');
      }
      return response.json();
    })
  );
};
