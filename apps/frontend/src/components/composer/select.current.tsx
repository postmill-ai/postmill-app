'use client';

import { FC, useCallback, useMemo } from 'react';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import clsx from 'clsx';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { useShallow } from 'zustand/react/shallow';
import { GlobalIcon, PlusIcon } from '@postmill-ai/frontend/components/ui/icons';
import { RemoveBadge } from '@postmill-ai/frontend/components/ui/remove-badge';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import {
  OverflowTabItem,
  OverflowTabs,
} from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { PlatformIcon } from '@postmill-ai/frontend/components/shared/platform-icon';
import { getChannelPlatformName } from '@postmill-ai/frontend/components/shared/channel-platform-label';
import { useRemoveChannelFromPost } from '@postmill-ai/frontend/components/composer/use-remove-channel-from-post';

export const SelectCurrent: FC<{
  onEditChannels: () => void;
}> = ({ onEditChannels }) => {
  const {
    selectedIntegrations,
    current,
    setCurrent,
    locked,
    providerValidation,
  } = useLaunchStore(
    useShallow((state) => ({
      selectedIntegrations: state.selectedIntegrations,
      current: state.current,
      setCurrent: state.setCurrent,
      locked: state.locked,
      providerValidation: state.providerValidation,
    })),
  );
  const removeChannel = useRemoveChannelFromPost();
  const t = useT();

  const selectTab = useCallback(
    (id: string) => {
      setCurrent(id);
    },
    [setCurrent],
  );

  const items = useMemo<OverflowTabItem[]>(
    () => [
      {
        key: 'global',
        label: t('all_channels', 'All channels'),
        onClick: () => selectTab('global'),
      },
      ...selectedIntegrations.map(({ integration }) => {
        const platform = getChannelPlatformName(integration);
        const label = `${platform} · ${integration.name}`;
        const validation = providerValidation[integration.id];
        const error =
          validation?.valid === false
            ? validation.errors[0] ||
              t('please_fix_your_settings', 'Please fix your settings')
            : null;
        return {
          key: integration.id,
          // The ⋮ menu renders `label` and is built before `renderItem`, so the
          // required-field marker has to live on the item itself too.
          label: error ? (
            <span className="flex items-center gap-[6px]">
              <span
                aria-hidden="true"
                data-validation-indicator={integration.id}
                className="h-[6px] w-[6px] shrink-0 rounded-full bg-dangerText"
              />
              <span>{label}</span>
            </span>
          ) : (
            label
          ),
          ariaLabel: error ? `${label} · ${error}` : label,
          onClick: () => selectTab(integration.id),
        };
      }),
    ],
    [providerValidation, selectTab, selectedIntegrations, t],
  );

  return (
    <div
      className={clsx(
        'w-full select-none px-[20px] lg:custom:px-[12px]',
        locked && 'pointer-events-none opacity-50',
      )}
    >
      <div className="mb-[8px] flex items-center gap-[12px] lg:custom:mb-[4px]">
        <div className="flex-1 text-[11px] font-[600] uppercase tracking-wider text-newTableText">
          {t('post_to_channels', 'Post To · {{count}} channel', {
            count: selectedIntegrations.length,
          })}
        </div>
        <Button
          secondary
          onClick={onEditChannels}
          className="h-[30px] px-[12px] text-[12px]"
        >
          {t('edit_channels', 'Edit channels')}
        </Button>
      </div>
      <div className="flex items-center gap-[8px]">
        <OverflowTabs
          items={items}
          activeKey={current}
          maxVisible={7}
          semantics="tabs"
          ariaLabel={t('more_channels', 'More channels')}
          listAriaLabel={t('post_channels', 'Post channels')}
          className="min-w-0 flex-1"
          // The remove badge sits 5px above each 56px channel tile and its focus
          // ring reaches 9px above it; the track clips vertical overflow, so
          // pad the track and pull the same amount back out to keep the bar's
          // height. Without this the top of the badge (and its ring) is cut.
          trackClassName="py-[10px] -my-[10px]"
          renderItem={(item, { active, slotProps, tabProps }) => {
            if (item.key === 'global') {
              return (
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-label={t('global_all_channels', 'Global (all channels)')}
                  data-tooltip-id="tooltip"
                  data-tooltip-content={t('all_channels', 'All channels')}
                  onClick={item.onClick}
                  {...slotProps}
                  {...tabProps}
                  className={clsx(
                    'me-[6px] flex h-[56px] w-[56px] lg:custom:h-[44px] lg:custom:w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[10px] border bg-newBgColorInner p-0 text-textColor',
                    active ? 'border-btnPrimary' : 'border-newTableBorder',
                    slotProps.className,
                  )}
                >
                  <GlobalIcon />
                </button>
              );
            }

            const selected = selectedIntegrations.find(
              ({ integration }) => integration.id === item.key,
            );
            if (!selected) return null;
            const { integration } = selected;
            const platform = getChannelPlatformName(integration);
            const label = `${platform} · ${integration.name}`;
            const validation = providerValidation[integration.id];
            const invalid = validation?.valid === false;
            const tooltip = invalid
              ? `${label} · ${
                  validation.errors[0] ||
                  t('please_fix_your_settings', 'Please fix your settings')
                }`
              : label;

            return (
              <div
                {...slotProps}
                className={clsx(
                  'group relative me-[6px] h-[56px] w-[56px] lg:custom:h-[44px] lg:custom:w-[44px] shrink-0',
                  slotProps.className,
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-label={tooltip}
                  data-tooltip-id="tooltip"
                  data-tooltip-content={tooltip}
                  onClick={item.onClick}
                  {...tabProps}
                  className={clsx(
                    'relative flex h-full w-full cursor-pointer items-center justify-center rounded-[10px] border bg-newBgColorInner p-0',
                    active ? 'border-btnPrimary' : 'border-newTableBorder',
                  )}
                >
                  <PlatformIcon
                    identifier={integration.identifier}
                    name={platform}
                    size={30}
                    className="rounded-[5px]"
                  />
                  <SafeImage
                    src={integration.picture || '/no-picture.jpg'}
                    className="absolute bottom-[3px] inset-e-[3px] rounded-full border-2 border-newBgColorInner"
                    alt={integration.name}
                    width={20}
                    height={20}
                    onError={(e) => {
                      e.currentTarget.src = '/no-picture.jpg';
                      e.currentTarget.srcset = '/no-picture.jpg';
                    }}
                  />
                </button>
                <RemoveBadge
                  label={t(
                    'remove_from_this_post',
                    'Remove from this post',
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    event.preventDefault();
                    void removeChannel(integration);
                  }}
                  className="absolute -top-[5px] inset-s-[4px] z-10 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
                />
                <IsGlobal id={integration.id} />
                {invalid && (
                  <span
                    aria-hidden="true"
                    data-validation-indicator={item.key}
                    className="absolute bottom-0 inset-s-0 h-[10px] w-[10px] rounded-full border-2 border-newBgColorInner bg-dangerText"
                  />
                )}
              </div>
            );
          }}
        />
        <button
          type="button"
          aria-label={t('add_channels', 'Add channels')}
          data-tooltip-id="tooltip"
          data-tooltip-content={t('add_channels', 'Add channels')}
          onClick={onEditChannels}
          className="flex h-[56px] w-[56px] lg:custom:h-[44px] lg:custom:w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-[10px] border border-dashed border-newTableBorder bg-newBgColorInner p-0 text-newTableText hover:bg-boxHover hover:text-textColor"
        >
          <PlusIcon size={22} />
        </button>
      </div>
    </div>
  );
};

export const IsGlobal: FC<{ id: string }> = ({ id }) => {
  const t = useT();
  const { isInternal } = useLaunchStore(
    useShallow((state) => ({
      isInternal: !!state.internal.find((p) => p.integration.id === id),
    })),
  );

  if (!isInternal) {
    return null;
  }

  return (
    <div
      data-tooltip-id="tooltip"
      data-tooltip-content={t(
        'no_longer_global_mode',
        'No longer in global mode',
      )}
      className="absolute top-0 inset-e-0 h-[10px] w-[10px] rounded-full bg-btnPrimary"
    />
  );
};
