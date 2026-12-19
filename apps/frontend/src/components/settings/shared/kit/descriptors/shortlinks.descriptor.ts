import {
  ProviderRow,
  ProviderSurfaceDescriptor,
  SurfaceFetch,
} from '../provider-surface.types';
import { createFetchError } from '../../fetch-error';
import {
  ShortlinkProviderInfo,
  ShortlinksConfigResponse,
} from '@postmill-ai/frontend/components/settings/shortlinks/hooks/useShortlinksConfig';

/**
 * Short-link provider settings surface descriptor (migrated from
 * `shortlinks/shortlinks.tab.tsx` + `shortlinks/shortlink-provider-form.tsx`).
 *
 * The `/settings/shortlinks/config` envelope already carries the per-org provider
 * state AND the catalog credential field schema on each `providers[]` row, so
 * `load` maps it straight to `ProviderRow`s and forwards the raw object through
 * `meta` (the generic form reads `meta.credentialFields`). Shortlinks has no
 * independent enable toggle — the backend `PUT …/config/:id` always sets
 * `enabled: true` — so `features.toggle` is `false` (configured == enabled).
 */

const CAPABILITY_KEYS = [
  'create',
  'expand',
  'statistics',
  'bulkStatistics',
  'customDomain',
] as const;

const CAPABILITY_LABELS: Record<string, string> = {
  create: 'Create links',
  expand: 'Expand links',
  statistics: 'Stats',
  bulkStatistics: 'Bulk stats',
  customDomain: 'Custom domain',
};

const CAPABILITY_COLORS: Record<string, string> = {
  create: 'bg-blue-500/20 text-blue-800 dark:text-blue-400',
  expand: 'bg-indigo-500/20 text-indigo-800 dark:text-indigo-400',
  statistics: 'bg-purple-500/20 text-purple-800 dark:text-purple-400',
  bulkStatistics: 'bg-amber-500/20 text-amber-800 dark:text-amber-400',
  customDomain: 'bg-emerald-500/20 text-emerald-800 dark:text-emerald-400',
};

export const shortlinksDescriptor: ProviderSurfaceDescriptor<ShortlinkProviderInfo> = {
  key: 'shortlinks',
  basePath: '/settings/shortlinks',
  swrKey: 'org-shortlinks-config',
  catalogDomain: 'shortlink',
  title: 'Shortlinks',
  description:
    'Connect a link-shortening service so long URLs in your posts become short, trackable links.',

  load: async (fetch: SurfaceFetch) => {
    const res = await fetch('/settings/shortlinks/config');
    if (!res.ok) throw createFetchError('failed_to_load_shortlinks_config', 'Failed to load shortlinks config');
    const config: ShortlinksConfigResponse = await res.json();

    const rows: ProviderRow<ShortlinkProviderInfo>[] = (config.providers ?? []).map(
      (p) => ({
        id: p.identifier,
        identifier: p.identifier,
        name: p.name,
        isConfigured: p.isConfigured,
        isPrimary: p.isActive,
        // Shortlinks has no independent enable column today — keep
        // configured == enabled so the prior behaviour is preserved.
        enabled: p.isConfigured,
        // A provider that cannot create links is still listed (so existing
        // configs can be removed or edited) but must not be made primary.
        unsupported: p.capabilities?.create !== true,
        capabilities: CAPABILITY_KEYS.filter((k) => p.capabilities?.[k]),
        version: p.version,
        meta: {
          ...p,
          oauthSessionKey: 'oauth_shortlink_provider',
          oauthTab: 'shortlinks',
          oauthConnectLabel: `Connect with ${p.name}`,
        },
      }),
    );

    return { rows };
  },

  features: { primary: true, toggle: false, remove: true, test: true, multiInstance: true },

  filter: { search: true },

  capabilityMeta: Object.fromEntries(
    CAPABILITY_KEYS.map((key) => [
      key,
      { label: CAPABILITY_LABELS[key], color: CAPABILITY_COLORS[key] },
    ]),
  ),

  form: {
    instanceName: true,
    oauth: true,
    extraFields: [
      { type: 'instance-name', key: 'name' },
      { type: 'oauth-block', key: 'oauth' },
      { type: 'custom-domain', key: 'customDomain' },
    ],
    credentialFieldsFromMeta: (m) => m?.credentialFields ?? [],
    buildBody: (state, meta) => {
      const savedClientId =
        typeof (meta as any)?.oauthClientId === 'string'
          ? (meta as any).oauthClientId
          : '';
      const clientId =
        typeof state.extra.clientId === 'string' ? state.extra.clientId : '';
      const clientSecret =
        typeof state.extra.clientSecret === 'string'
          ? state.extra.clientSecret
          : '';
      // Only send client settings the user actually changed: re-saving an
      // untouched form must not rewrite extraConfig, so resending a seeded
      // clientId would drop the stored client secret.
      const clientIdChanged = clientId !== savedClientId;
      const extraConfig = {
        ...(clientIdChanged ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
      };
      return {
        name: state.name || undefined,
        // Stored secrets are never sent to the form, so a blank credential input
        // is indistinguishable from an untouched one: blank means "keep". Send the
        // map only when the user entered at least one value; the backend merges the
        // supplied keys into the stored map.
        credentials: Object.values(state.credentials).some((v) => v)
          ? state.credentials
          : undefined,
        // `customDomain` is the one saved extra field seeded back into the form, so
        // an empty value is an explicit clear; leaving it untouched omits the key.
        ...(state.extra.customDomain !== undefined
          ? { customDomain: state.extra.customDomain }
          : {}),
        extraConfig:
          Object.keys(extraConfig).length > 0 ? extraConfig : undefined,
        version: state.version || undefined,
      };
    },
    buildTestBody: (state) => ({
      // An untouched edit form starts with `{}`. Omit the key entirely so the
      // backend validates the decrypted stored credentials + saved domain,
      // instead of treating an empty object as a replacement credential set.
      ...(Object.values(state.credentials).some((v) => v?.trim())
        ? { credentials: state.credentials }
        : {}),
      customDomain: state.extra.customDomain || undefined,
    }),
    seedState: (meta) => {
      const extra: Record<string, string> = {};
      if (meta?.customDomain) extra.customDomain = meta.customDomain;
      // Client id is not a secret; seeding it lets the form recognise a saved
      // OAuth setup across openings (the secret stays blank, placeholder only).
      const oauthClientId = (meta as any)?.oauthClientId;
      if (typeof oauthClientId === 'string' && oauthClientId) {
        extra.clientId = oauthClientId;
      }
      return Object.keys(extra).length > 0 ? { extra } : {};
    },
  },
};
