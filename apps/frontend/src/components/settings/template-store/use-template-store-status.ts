import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';

export interface TemplateStoreStatus {
  storeOrigin: string;
  organization: { id: string; name: string };
  configuration: {
    trustedRedirect: boolean;
    expectedStoreCallback: string;
    installDiscoveryUrl: string;
    reachabilityRequired: boolean;
  };
  pairing: {
    accountId: string;
    accountName: string;
    scopes: string[];
    needsRepair: boolean;
    repairReason?: string | null;
    connectedAt: string;
  } | null;
}

export const useTemplateStoreStatus = () => {
  const fetch = useFetch();
  return useSWR<TemplateStoreStatus>('/template-store/status', async (url: string) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error('Could not load the store connection');
    return response.json();
  });
};
