import { useCallback } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { createFetchError } from '@postmill-ai/frontend/components/settings/shared/fetch-error';
import type { BrandColorRoleAssignment, BrandLogoRoleAssignment } from '@postmill-ai/nestjs-libraries/brands/brand-kit';

export interface BrandAsset {
  fileId?: string;
  url: string;
  caption?: string;
  kind?: 'sticker';
}

export interface BrandCustomFont {
  fileId: string;
  family: string;
  path: string;
  weights: number[];
  italic?: boolean;
  serverRender?: boolean;
}

export interface Brand {
  id: string;
  name: string;
  instructions?: string;
  language?: string;
  timezone?: string | null;
  platformInstructions?: Record<string, string>;
  languageProfiles?: Record<string, any>;
  enabled: boolean;
  isDefault: boolean;
  createdAt: string;
  palette?: string[];
  colorRoles?: BrandColorRoleAssignment[];
  fontFamilies?: string[];
  customFonts?: BrandCustomFont[];
  preferredFormats?: string[];
  logoFileIds?: string[];
  logoRoles?: BrandLogoRoleAssignment[];
  introFileId?: string | null;
  outroFileId?: string | null;
  assets?: BrandAsset[];
  templateCount?: number;
  enforcement?: { enabled?: boolean } & Record<string, any>;
}

export const useBrands = (enabled = true) => {
  const fetch = useFetch();
  const user = useUser();
  const load = useCallback(async () => {
    const res = await fetch('/brands');
    if (!res.ok) {
      throw createFetchError(
        'failed_to_load_brands',
        'Failed to load brands',
        res.status
      );
    }
    return res.json();
  }, [fetch]);
  return useSWR<Brand[]>(
    enabled && user?.orgId ? `brands-list-${user.orgId}` : null,
    load,
    {
      revalidateOnFocus: false,
      keepPreviousData: true,
    },
  );
};
