'use client';

import React, { useCallback, useMemo, useState } from 'react';
import i18next from '@postmill-ai/react/translation/i18next';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import ProviderIcon from '@postmill-ai/frontend/components/shared/provider-icon';
import ProviderListShell, {
  ProviderConfigItem,
} from '@postmill-ai/frontend/components/settings/shared/provider-list-shell';
import { useProviderCatalog } from '@postmill-ai/frontend/components/settings/shared/use-provider-catalog';
import { ProviderInfoModal } from '@postmill-ai/frontend/components/settings/shared/provider-info-modal';
import ProviderModalTitle from '@postmill-ai/frontend/components/settings/shared/provider-modal-title';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { ProviderSurfaceDescriptor, ProviderRow } from './provider-surface.types';
import { useProviderSurface } from './use-provider-surface';
import { ProviderSearchToolbar } from './provider-search-toolbar';
import { CapabilityBadges } from './capabilities';
import { ProviderConfigForm } from './provider-config-form';
import { ProviderSetupGuide } from './provider-setup-guide';
import { Button } from '@postmill-ai/react/form/button';

/**
 * Top-level surface component (plan Step 1.7). Composes the surface hook + sort
 * (setup recommendation first, otherwise configured → primary → featured → alpha)
 * + filter (search + capability chips) +
 * toolbar + ProviderListShell + the generic config form. The list actions row
 * is uniform: On/Off toggle + Make Primary (when enabled & not primary) +
 * Remove, with a Primary badge replacing the old "Active" pill.
 *
 *   export const ShortlinksTab = () => (
 *     <ProviderSettingsPanel descriptor={shortlinksDescriptor} />
 *   );
 */
export interface ProviderSettingsPanelProps<Meta = any> {
  descriptor: ProviderSurfaceDescriptor<Meta>;
  /** Optional extra return-handler the surface mounts (e.g. OAuth). Rendered as-is. */
  children?: React.ReactNode;
  /** Hide the title/description block (the tab supplies its own chrome). */
  hideHeader?: boolean;
  /** Initial search query (e.g. a `?search=` deep-link prefill). */
  initialSearch?: string;
  /** Beginner-oriented presentation used only by workspace setup. */
  presentation?: 'settings' | 'setup';
  /** Free-tier provider promoted in setup; the catalog must confirm eligibility. */
  recommendedProviderId?: string;
  /** Fired whenever a provider is saved / removed / activated / toggled — lets a
   *  parent (e.g. the setup wizard) react without polling. */
  onChange?: () => void;
}

export function ProviderSettingsPanel<Meta = any>({
  descriptor,
  children,
  hideHeader,
  initialSearch,
  presentation = 'settings',
  recommendedProviderId,
  onChange,
}: ProviderSettingsPanelProps<Meta>) {
  const t = useT();
  const surface = useProviderSurface<Meta>(descriptor);
  const { data, error, mutate, setPrimary, toggle, remove, save, test } = surface;

  // Revalidate the local list AND notify the parent (event-driven — no polling).
  const refresh = useCallback(() => {
    mutate();
    onChange?.();
  }, [mutate, onChange]);
  const { data: catalog } = useProviderCatalog(descriptor.catalogDomain);
  const { openModal } = useModals();

  // Clicking a provider name opens a minimal "what is this?" modal with the
  // provider's localized description + website link (from the catalog).
  const openProviderInfo = useCallback(
    (item: ProviderConfigItem) => {
      const entry = catalog?.find(
        (e) => e.providerId === item.identifier && e.version === item.version,
      );
      const href = descriptor.getProviderHref?.(item.meta as ProviderRow<Meta>);
      openModal({
        title: t('about_provider', 'About this provider'),
        withCloseButton: true,
        center: true,
        children: <ProviderInfoModal entry={entry} href={href} />,
      });
    },
    [catalog, descriptor, openModal, t],
  );

  const [search, setSearch] = useState(initialSearch ?? '');
  const [selectedCaps, setSelectedCaps] = useState<string[]>([]);
  const [showOtherProviders, setShowOtherProviders] = useState(false);
  const isSetup = presentation === 'setup';

  const rows = useMemo(() => data?.rows ?? [], [data]);

  // Platform-curated "featured" providers (from the catalog projection), keyed by
  // providerId → sortOrder. The catalog is already scoped to this surface's domain,
  // so providerId is an unambiguous key here.
  const featuredById = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of catalog ?? []) {
      if (e.featured) m.set(e.providerId, e.featuredSortOrder ?? 0);
    }
    return m;
  }, [catalog]);

  // Free-tier providers (manifest flag) — beginner guidance badge.
  const freeTierById = useMemo(() => {
    const s = new Set<string>();
    for (const e of catalog ?? []) {
      if (e.freeTier) s.add(e.providerId);
    }
    return s;
  }, [catalog]);

  const isRecommended = useCallback(
    (provider: { identifier: string }) =>
      isSetup &&
      provider.identifier === recommendedProviderId &&
      freeTierById.has(provider.identifier),
    [isSetup, recommendedProviderId, freeTierById],
  );

  const recommendedEntry = useMemo(
    () =>
      isSetup
        ? catalog?.find(
            (entry) =>
              entry.providerId === recommendedProviderId &&
              entry.status === 'active' &&
              entry.freeTier,
          )
        : undefined,
    [catalog, isSetup, recommendedProviderId],
  );

  const matchesCap = useCallback(
    (row: ProviderRow<Meta>, key: string) =>
      descriptor.rowMatchesCapability
        ? descriptor.rowMatchesCapability(row, key)
        : row.capabilities.includes(key),
    [descriptor],
  );

  // Tier order: configured (primary first) → featured (by sortOrder) → alphabetical.
  const sorted = useMemo(
    () =>
      [...rows].sort((a, b) => {
        const recommended = isRecommended(a) !== isRecommended(b);
        if (recommended) return isRecommended(a) ? -1 : 1;
        if (a.isConfigured !== b.isConfigured) return a.isConfigured ? -1 : 1;
        if (a.isConfigured) {
          if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
          return a.name.localeCompare(b.name);
        }
        const fa = featuredById.has(a.identifier);
        const fb = featuredById.has(b.identifier);
        if (fa !== fb) return fa ? -1 : 1;
        if (fa && fb) {
          return featuredById.get(a.identifier)! - featuredById.get(b.identifier)!;
        }
        return a.name.localeCompare(b.name);
      }),
    [rows, featuredById, isRecommended],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sorted.filter((p) => {
      if (
        q &&
        !p.name.toLowerCase().includes(q) &&
        !p.identifier.toLowerCase().includes(q)
      ) {
        return false;
      }
      if (selectedCaps.length && !selectedCaps.some((c) => matchesCap(p, c))) {
        return false;
      }
      return true;
    });
  }, [sorted, search, selectedCaps, matchesCap]);

  // Tier of a rendered row: configured → featured → rest. Used to draw a thin
  // divider that brackets the featured group (above it only when configured rows
  // precede it; below it before the alphabetized rest).
  const tierOf = useCallback(
    (p: ProviderRow<Meta>): 'configured' | 'featured' | 'rest' =>
      p.isConfigured
        ? 'configured'
        : featuredById.has(p.identifier)
          ? 'featured'
          : 'rest',
    [featuredById],
  );

  const shellItems: ProviderConfigItem[] = useMemo(
    () =>
      filtered.map((p, i) => {
        const catalogEntry = catalog?.find(
          (e) => e.providerId === p.identifier && e.version === p.version,
        );
        const tier = tierOf(p);
        const prevTier = i > 0 ? tierOf(filtered[i - 1]) : undefined;
        const separatorBefore =
          !isSetup &&
          ((tier === 'featured' && prevTier === 'configured') ||
            (tier === 'rest' && prevTier === 'featured'));
        return {
          id: p.id,
          identifier: p.identifier,
          name: p.name,
          enabled: p.enabled,
          isConfigured: p.isConfigured,
          // Primary is rendered as a custom badge below, not the shell "Active" pill.
          isActive: false,
          capabilities: p.capabilities,
          version: p.version,
          versionStatus: p.versionStatus ?? catalogEntry?.status ?? 'active',
          // Beta badge (workstream E24): false = built without a live key.
          verified: catalogEntry?.verified,
          // Setup replaces platform curation with its single free-tier recommendation.
          featured: !isSetup && featuredById.has(p.identifier),
          separatorBefore,
          sunsetAt: p.sunsetAt ?? catalogEntry?.sunsetAt,
          meta: p,
        };
      }),
    [filtered, catalog, featuredById, tierOf, isSetup],
  );

  const visibleShellItems = useMemo(
    () =>
      isSetup && !showOtherProviders
        ? shellItems.filter((item) =>
            catalog === undefined
              ? item.identifier === recommendedProviderId
              : isRecommended(item),
          )
        : shellItems,
    [
      isSetup,
      showOtherProviders,
      shellItems,
      catalog,
      recommendedProviderId,
      isRecommended,
    ],
  );

  const rowByIdentifier = useCallback(
    (identifier: string) => filtered.find((p) => p.identifier === identifier),
    [filtered],
  );

  const toggleChip = useCallback(
    (key: string) =>
      setSelectedCaps((prev) =>
        prev.includes(key) ? prev.filter((c) => c !== key) : [...prev, key],
      ),
    [],
  );

  // Row click (and any "configure" affordance) opens the shared config form in a
  // modal titled `<icon> <name> Setup|Edit` — the same pattern as channels/comms.
  const openConfig = useCallback(
    (identifier: string) => {
      const row = rowByIdentifier(identifier);
      const configEntry = catalog?.find(
        (e) => e.providerId === identifier && e.version === row?.version,
      );
      // Same localized-description resolution as ProviderInfoModal: the base
      // language code keys the description map; fall back to `en`.
      const lang = i18next.resolvedLanguage || i18next.language;
      const providerDescription =
        (configEntry?.description &&
          (configEntry.description[lang] || configEntry.description.en)) ||
        undefined;
      openModal({
        title: (
          <ProviderModalTitle
            identifier={identifier}
            name={row?.name || identifier}
            action={row?.isConfigured ? 'edit' : 'setup'}
            IconComponent={ProviderIcon}
          />
        ),
        children: (close) => (
          <ProviderConfigForm
            descriptor={descriptor}
            identifier={identifier}
            isConfigured={row?.isConfigured ?? false}
            initialVersion={row?.version}
            meta={row?.meta}
            website={configEntry?.website}
            docsUrl={configEntry?.docsUrl ?? undefined}
            keysUrl={configEntry?.keysUrl ?? undefined}
            description={providerDescription}
            costNote={isSetup ? (configEntry?.costNote ?? undefined) : undefined}
            updatedAt={(row?.meta as any)?.updatedAt ?? null}
            onClose={close}
            onSaved={() => {
              close();
              refresh();
            }}
            onRemoved={() => {
              close();
              refresh();
            }}
            save={save}
            test={test}
            remove={remove}
          />
        ),
      });
    },
    [rowByIdentifier, catalog, openModal, descriptor, refresh, save, test, remove, isSetup],
  );

  if (error) {
    return (
      <div className="bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[24px] flex flex-col items-center gap-[12px]">
        <span className="text-[14px] text-red-500">
          {t('failed_to_load_settings', 'Failed to load settings')}
        </span>
        <button
          className="text-[13px] bg-newBgColorInner border border-newTableBorder rounded-[8px] px-[16px] py-[8px] hover:bg-boxHover transition-colors"
          onClick={() => window.location.reload()}
        >
          {t('try_again', 'Try again')}
        </button>
      </div>
    );
  }

  const primaryEnabled = descriptor.features.primary !== false;
  const toggleEnabled = descriptor.features.toggle === true;
  const toggleLabel = descriptor.features.toggleLabel;

  return (
    <div className="flex flex-col gap-[16px]">
      {children}
      {isSetup && (
        <h3 className="text-[15px] font-semibold text-textColor">
          {t('setup_ai_use_own_key', 'Use my own AI key')}
        </h3>
      )}
      <div
        className={
          isSetup
            ? 'grid gap-[16px] min-[1200px]:grid-cols-[minmax(0,1fr)_300px]'
            : undefined
        }
      >
        <div
          id={isSetup ? 'setup-provider-list' : undefined}
          className="flex min-w-0 flex-col gap-[12px]"
        >
          <ProviderListShell
            title={
              hideHeader
                ? ''
                : descriptor.titleKey
                  ? t(descriptor.titleKey, descriptor.title)
                  : t(`provider_title_${descriptor.key}`, descriptor.title)
            }
            description={
              hideHeader
                ? undefined
                : descriptor.descriptionKey
                  ? t(descriptor.descriptionKey, descriptor.description ?? '')
                  : t(
                      `provider_description_${descriptor.key}`,
                      descriptor.description ?? '',
                    )
            }
            toolbar={
              descriptor.filter.search && (!isSetup || showOtherProviders) ? (
                <ProviderSearchToolbar
                  search={search}
                  onSearch={setSearch}
                  chips={descriptor.filter.capabilityChips}
                  selected={selectedCaps}
                  onToggleChip={toggleChip}
                />
              ) : undefined
            }
            providers={visibleShellItems}
            onConfigure={openConfig}
            onRemove={(id) => remove(id).then((ok) => ok && refresh())}
            ProviderIconComponent={ProviderIcon}
            getProviderHref={
              descriptor.getProviderHref
                ? (item) =>
                    descriptor.getProviderHref!((item.meta as ProviderRow<Meta>) ?? (item as any))
                : undefined
            }
            onProviderNameClick={openProviderInfo}
            // The whole row opens the config modal — no Edit/Configure links.
            onRowClick={(item) => openConfig(item.identifier)}
            renderBadges={(item) => {
              const row = item.meta as ProviderRow<Meta>;
              const showStart = isRecommended(item);
              const showEasiest =
                !isSetup && !row?.isConfigured && featuredById.has(item.identifier);
              const showFreeTier = freeTierById.has(item.identifier);
              const setupMeta = descriptor.setupCapabilityMeta ?? {};
              return (
                <CapabilityBadges
                  keys={
                    isSetup
                      ? (item.capabilities ?? []).filter((key) => setupMeta[key])
                      : (item.capabilities ?? [])
                  }
                  meta={isSetup ? setupMeta : descriptor.capabilityMeta}
                  translationPrefix={
                    isSetup ? 'setup_provider_capability_' : 'provider_capability_'
                  }
                  leading={
                    <>
                      {primaryEnabled && row?.isPrimary && (
                        <span className="text-[10px] rounded-[4px] px-[6px] py-[2px] bg-green-900/20 text-green-900 dark:text-green-400">
                          {t('primary', 'Primary')}
                        </span>
                      )}
                      {row?.unsupported && (
                        <span
                          className="text-[10px] rounded-[4px] px-[6px] py-[2px] bg-red-500/15 text-red-700 dark:text-red-400"
                          title={(row.meta as any)?.setupNotes}
                        >
                          {t('provider_cannot_create_links', 'Cannot create links')}
                        </span>
                      )}
                      {showStart && (
                        <span className="text-[10px] rounded-[4px] px-[6px] py-[2px] bg-btnPrimary/15 text-btnPrimaryAccent">
                          {t('badge_start_here', 'Not sure? Start here')}
                        </span>
                      )}
                      {showEasiest && (
                        <span className="text-[10px] rounded-[4px] px-[6px] py-[2px] bg-amber-500/20 text-amber-800 dark:text-amber-400">
                          {t('badge_easiest_start', 'Easiest to start')}
                        </span>
                      )}
                      {showFreeTier && (
                        <span className="text-[10px] rounded-[4px] px-[6px] py-[2px] bg-emerald-500/20 text-emerald-800 dark:text-emerald-400">
                          {t('badge_free_tier', 'Free tier available')}
                        </span>
                      )}
                    </>
                  }
                />
              );
            }}
            renderDetails={
              isSetup
                ? (item) => (
                    <CapabilityBadges
                      keys={item.capabilities ?? []}
                      meta={descriptor.capabilityMeta}
                    />
                  )
                : undefined
            }
            renderActions={(item) => {
              const row = item.meta as ProviderRow<Meta>;
              return (
                <>
                  {primaryEnabled &&
                    row?.isConfigured &&
                    row?.enabled &&
                    !row?.isPrimary &&
                    !row?.unsupported && (
                      <button
                        className="text-[12px] text-btnPrimaryAccent hover:underline"
                        onClick={() =>
                          setPrimary(item.identifier, row?.version).then(
                            (ok) => ok && onChange?.(),
                          )
                        }
                      >
                        {t('make_primary', 'Make Primary')}
                      </button>
                    )}
                  {descriptor.renderExtraActions?.(row, {
                    configure: openConfig,
                  })}
                  {toggleEnabled && row?.isConfigured && (
                    <label className="flex items-center gap-[4px] cursor-pointer">
                      <span className="text-[11px] text-newTableText">
                        {row.enabled
                          ? toggleLabel?.on ?? t('on', 'On')
                          : toggleLabel?.off ?? t('off', 'Off')}
                      </span>
                      <input
                        type="checkbox"
                        className="accent-btnPrimary w-[14px] h-[14px]"
                        checked={row.enabled}
                        onChange={(e) =>
                          toggle(item.identifier, e.target.checked).then(
                            (ok) => ok && onChange?.(),
                          )
                        }
                      />
                    </label>
                  )}
                </>
              );
            }}
          />
          {isSetup && (
            <Button
              secondary
              aria-expanded={showOtherProviders}
              aria-controls="setup-provider-list"
              className="self-start"
              onClick={() => setShowOtherProviders((visible) => !visible)}
            >
              {showOtherProviders
                ? t('setup_ai_hide_other_providers', 'Hide other providers')
                : t('setup_ai_other_providers', 'Other providers')}
            </Button>
          )}
        </div>
        {isSetup && <ProviderSetupGuide entry={recommendedEntry} />}
      </div>
    </div>
  );
}
