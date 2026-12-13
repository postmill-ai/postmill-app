'use client';

import { useCallback } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR from 'swr';
import { createFetchError } from './fetch-error';

export interface CatalogCredentialField {
  key: string;
  label: string;
  type: string;
  required: boolean;
  placeholder?: string;
  help?: string;
  options?: { label: string; value: string }[];
}

export type ProviderVersionStatus = 'preview' | 'active' | 'deprecated' | 'retired';

export interface ProviderCatalogEntry {
  domain: string;
  providerId: string;
  version: string;
  displayName: string;
  status: ProviderVersionStatus;
  /** Live-key verification: false = built without a live key (Beta badge). */
  verified?: boolean;
  capabilities?: unknown;
  authType?: string;
  defaultDomain?: string;
  setupNotes?: string;
  credentialFields?: CatalogCredentialField[];
  deprecatedAt?: string;
  sunsetAt?: string;
  /** Platform-curated "featured" flag + order (super-admin managed). */
  featured?: boolean;
  featuredSortOrder?: number | null;
  /** Official provider homepage (for the info modal "Visit website" link). */
  website?: string;
  /** Manifest docs link (rendered in the config modal, comms precedent). */
  docsUrl?: string | null;
  /** Direct link to the provider's API-key page (beginner help). */
  keysUrl?: string | null;
  /** Manifest flag: the provider offers a usable free tier (badge in the UI). */
  freeTier?: boolean;
  /** Human-written provider billing guidance, without structured pricing. */
  costNote?: string | null;
  /** Short provider-specific setup instructions. */
  setupSteps?: string[] | null;
  /** Localized one-line provider description (keyed by language code, `en` required). */
  description?: Partial<Record<string, string>>;
}

/**
 * Versions an org may newly select for a provider — `active` and `preview` only
 * (deprecated reject new writes, retired are gone). Sorted newest-first.
 */
export function selectableVersions(
  catalog: ProviderCatalogEntry[] | undefined,
  providerId: string,
): ProviderCatalogEntry[] {
  return (catalog || [])
    .filter(
      (e) =>
        e.providerId === providerId &&
        (e.status === 'active' || e.status === 'preview'),
    )
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
}

/** The version a fresh config / upgrade should default to. */
export function latestActiveVersion(
  catalog: ProviderCatalogEntry[] | undefined,
  providerId: string,
): string | undefined {
  const selectable = selectableVersions(catalog, providerId);
  return (
    selectable.find((e) => e.status === 'active')?.version ??
    selectable[0]?.version
  );
}

export function useProviderCatalog(domain?: string) {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const url = domain ? `/providers/catalog?domain=${encodeURIComponent(domain)}` : '/providers/catalog';
    const res = await fetch(url);
    if (!res.ok) throw createFetchError('failed_to_load_provider_catalog', 'Failed to load provider catalog');
    return res.json();
  }, [fetch, domain]);

  return useSWR<ProviderCatalogEntry[]>(`provider-catalog-${domain ?? 'all'}`, load, {
    revalidateOnFocus: false,
  });
}
