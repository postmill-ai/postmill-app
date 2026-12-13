import { useCallback, useMemo } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { createFetchError } from '@postmill-ai/frontend/components/settings/shared/fetch-error';
import { getBrandCardLogoId, type BrandCardFile } from './brand-card';
import type { Brand } from './use-brands';

const FILE_BATCH_SIZE = 100;

export const useBrandCardLogos = (brands?: Brand[]) => {
  const fetch = useFetch();
  const user = useUser();
  const permissions = usePermissions();
  const ids = useMemo(() => [...new Set((brands || []).map(getBrandCardLogoId).filter((id): id is string => !!id))].sort(), [brands]);
  const canReadMedia = !permissions.isResolved || permissions.hasPermission('media', 'read');

  const load = useCallback(async (): Promise<{ results: BrandCardFile[] }> => {
    const results: BrandCardFile[] = [];
    for (let offset = 0; offset < ids.length; offset += FILE_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + FILE_BATCH_SIZE);
      const res = await fetch(`/files/by-ids?ids=${encodeURIComponent(batch.join(','))}`);
      if (!res.ok) throw createFetchError('failed_to_load_brand_logos', 'Failed to load brand logos');
      const body = await res.json() as { results?: BrandCardFile[] };
      results.push(...(body.results || []));
    }
    return { results };
  }, [fetch, ids]);

  return useSWR(
    user?.orgId && canReadMedia && ids.length
      ? `brand-card-logos-${user.orgId}-${ids.join(',')}`
      : null,
    load,
    { revalidateOnFocus: false, keepPreviousData: true },
  );
};
