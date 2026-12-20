'use client';

import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ChannelIdentity } from '@postmill-ai/frontend/components/shared/channel-identity';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useShallow } from 'zustand/react/shallow';
import { useExistingData } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { PlatformAvatar as SharedPlatformAvatar } from '@postmill-ai/frontend/components/shared/platform-avatar';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useDecisionModal } from '@postmill-ai/frontend/components/layout/new-modal';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { DropdownArrowIcon } from '@postmill-ai/frontend/components/ui/icons';
import { getChannelPlatformName } from '@postmill-ai/frontend/components/shared/channel-platform-label';
import {
  useConfirmChannelRemoval,
  useRemoveChannelFromPost,
} from '@postmill-ai/frontend/components/composer/use-remove-channel-from-post';
import { Button } from '@postmill-ai/react/form/button';

const CHANNEL_SELECTOR_THRESHOLD = 4;

const PlatformAvatar: FC<{
  integration: Integrations;
  selected: boolean;
  size?: number;
}> = ({ integration, selected, size = 42 }) => (
  <SharedPlatformAvatar
    picture={integration.picture}
    identifier={integration.identifier}
    providerName={integration.providerName}
    selected={selected}
    size={size}
  />
);

export const PicksSocialsComponent: FC<{
  toolTip?: boolean;
  /**
   * When set, only integrations whose `identifier` (provider id, e.g.
   * 'instagram', 'x') is listed are shown/selectable. Used by the Designer's
   * "Create Post" export to limit the picker to channels matching the
   * design's variant types.
   */
  allowedIdentifiers?: string[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTrigger?: boolean;
  forcePanel?: boolean;
  transactional?: boolean;
}> = ({
  toolTip,
  allowedIdentifiers,
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
  forcePanel = false,
  transactional = true,
}) => {
  const t = useT();
  const decision = useDecisionModal();
  const existingData = useExistingData();
  const containerRef = useRef<HTMLDivElement>(null);
  const [internalOpen, setInternalOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [draftSelectedIds, setDraftSelectedIds] = useState<Set<string>>(
    () => new Set(),
  );
  const confirmChannelRemoval = useConfirmChannelRemoval();
  const removeChannel = useRemoveChannelFromPost();
  const open = controlledOpen ?? internalOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setInternalOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  const {
    locked,
    addOrRemoveSelectedIntegration,
    integrations,
    selectedIntegrations,
  } = useLaunchStore(
    useShallow((state) => ({
      integrations: state.integrations,
      selectedIntegrations: state.selectedIntegrations,
      addOrRemoveSelectedIntegration: state.addOrRemoveSelectedIntegration,
      locked: state.locked,
    })),
  );

  const selectableIntegrations = useMemo(
    () =>
      integrations.filter((f) => {
        if (
          allowedIdentifiers?.length &&
          !allowedIdentifiers.includes(f.identifier)
        ) {
          return false;
        }
        if (existingData.integration) {
          return f.id === existingData.integration;
        }
        return !f.inBetweenSteps && !f.disabled;
      }),
    [integrations, existingData.integration, allowedIdentifiers],
  );

  const selectedList = useMemo(
    () =>
      selectedIntegrations.filter((s) =>
        selectableIntegrations.some((i) => i.id === s.integration.id),
      ),
    [selectableIntegrations, selectedIntegrations],
  );

  const [previousOpen, setPreviousOpen] = useState(false);
  if (open !== previousOpen) {
    setPreviousOpen(open);
    if (open) {
      setDraftSelectedIds(
        new Set(selectedList.map(({ integration }) => integration.id)),
      );
      setSearch('');
    }
  }

  const isSelected = useCallback(
    (id: string) =>
      selectedIntegrations.findIndex((p) => p.integration.id === id) !== -1,
    [selectedIntegrations],
  );

  const filteredIntegrations = useMemo(() => {
    if (!search.trim()) return selectableIntegrations;
    const q = search.trim().toLowerCase();
    return selectableIntegrations.filter(
      (i) =>
        i.name?.toLowerCase().includes(q) ||
        i.identifier?.toLowerCase().includes(q) ||
        getChannelPlatformName(i).toLowerCase().includes(q),
    );
  }, [selectableIntegrations, search]);

  const grouped = useMemo(() => {
    const map = new Map<string, { label: string; items: Integrations[] }>();
    for (const integration of filteredIntegrations) {
      const key = getChannelPlatformName(integration);
      const group = map.get(key) || { label: key, items: [] };
      group.items.push(integration);
      map.set(key, group);
    }
    return Array.from(map.entries()).sort(([, a], [, b]) =>
      a.label.localeCompare(b.label),
    );
  }, [filteredIntegrations]);

  const toggle = useCallback(
    async (integration: Integrations) => {
      if (existingData.integration || locked) return;
      if (isSelected(integration.id)) {
        await removeChannel(integration);
        return;
      }
      addOrRemoveSelectedIntegration(integration, {});
    },
    [
      addOrRemoveSelectedIntegration,
      existingData.integration,
      isSelected,
      locked,
      removeChannel,
    ],
  );

  const toggleDraft = useCallback(
    async (integration: Integrations) => {
      if (existingData.integration || locked) return;
      if (!draftSelectedIds.has(integration.id)) {
        setDraftSelectedIds((previous) => new Set(previous).add(integration.id));
        return;
      }
      if (isSelected(integration.id)) {
        const approved = await confirmChannelRemoval(integration);
        if (!approved) return;
      }
      setDraftSelectedIds((previous) => {
        const next = new Set(previous);
        next.delete(integration.id);
        return next;
      });
    },
    [
      confirmChannelRemoval,
      draftSelectedIds,
      existingData.integration,
      isSelected,
      locked,
    ],
  );

  const closePicker = useCallback(() => {
    setOpen(false);
    setSearch('');
  }, [setOpen]);

  const clearDraft = useCallback(async () => {
    const committedCount = selectableIntegrations.filter(
      (integration) =>
        draftSelectedIds.has(integration.id) && isSelected(integration.id),
    ).length;
    if (committedCount > 0) {
      const approved = await decision.open({
        title: t('clear_channels_from_post_title', 'Clear selected channels?'),
        description: t(
          'clear_channels_from_post_description',
          "This post won't go to the {{count}} selected channels. Your accounts stay connected to Postmill.",
          { count: committedCount },
        ),
        approveLabel: t('clear', 'Clear'),
        cancelLabel: t('cancel', 'Cancel'),
        approveDanger: true,
      });
      if (!approved) return;
    }
    setDraftSelectedIds(new Set());
  }, [decision, draftSelectedIds, isSelected, selectableIntegrations, t]);

  const applyDraft = useCallback(() => {
    const committedIds = new Set(
      selectedList.map(({ integration }) => integration.id),
    );
    selectableIntegrations.forEach((integration) => {
      if (
        committedIds.has(integration.id) !== draftSelectedIds.has(integration.id)
      ) {
        addOrRemoveSelectedIntegration(integration, {});
      }
    });
    closePicker();
  }, [
    addOrRemoveSelectedIntegration,
    closePicker,
    draftSelectedIds,
    selectableIntegrations,
    selectedList,
  ]);

  // Click-outside + Escape close, mirroring CreateMenu/UserAvatarMenu.
  useEffect(() => {
    if (!open) return;
    const coveredByDialog = () =>
      Array.from(document.querySelectorAll('[aria-modal="true"]')).some(
        (dialog) => !dialog.contains(containerRef.current),
      );
    const handleMouseDown = (e: MouseEvent) => {
      // Submitting from the composer footer is not a discard gesture: the
      // footer is outside this panel, but the submit handler blocks while the
      // draft is uncommitted instead of silently using the previous selection.
      if ((e.target as HTMLElement | null)?.closest?.('[data-composer-submit]')) {
        return;
      }
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node) &&
        !coveredByDialog()
      ) {
        closePicker();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !coveredByDialog()) {
        closePicker();
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, closePicker]);

  const useDropdown =
    forcePanel || selectableIntegrations.length > CHANNEL_SELECTOR_THRESHOLD;

  if (useDropdown) {
    return (
      <div
        ref={containerRef}
        className={clsx(
          hideTrigger
            ? 'absolute inset-x-0 top-full z-300 px-[20px]'
            : clsx('relative', open && 'z-300'),
          locked && 'pointer-events-none opacity-50',
        )}
      >
        {!hideTrigger && (
          <button
            type="button"
            onClick={() => (open ? closePicker() : setOpen(true))}
            aria-haspopup="dialog"
            aria-expanded={open}
            className={clsx(
              // shrink-0: this pill now shares its row with the brand picker,
              // whose label can be long enough to squeeze "Select Channels" onto
              // two lines.
              'flex h-[36px] shrink-0 items-center gap-[8px] rounded-[8px] border px-[12px] text-[13px] font-[600] text-textColor transition-colors select-none whitespace-nowrap lg:h-[44px] lg:px-[16px] lg:text-[15px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60',
              open ? 'border-btnPrimary' : 'border-newTextColor/10',
            )}
          >
            {selectedList.length > 0 ? (
              <div className="flex space-x-[-10px]">
                {selectedList.slice(0, 4).map(({ integration }) => (
                  <div
                    key={integration.id}
                    className="rounded-full border-2 border-newBgColor"
                  >
                    <PlatformAvatar
                      integration={integration}
                      selected
                      size={24}
                    />
                  </div>
                ))}
                {selectedList.length > 4 && (
                  <div className="flex h-[24px] w-[24px] items-center justify-center rounded-full border-2 border-newBgColor bg-boxHover text-[11px] font-semibold text-textColor">
                    +{selectedList.length - 4}
                  </div>
                )}
              </div>
            ) : (
              <div className="text-newTableText">
                {t('select_channels', 'Select Channels')}
              </div>
            )}
            {selectedList.length > 0 && (
              <span className="whitespace-nowrap">
                {t('selected_channels_count', '{{count}} channel', {
                  count: selectedList.length,
                })}
              </span>
            )}
            <DropdownArrowIcon rotated={open} />
          </button>
        )}

        {open && (
          <div
            role="dialog"
            aria-label={t('channels', 'Channels')}
            className={clsx(
              'z-300 mt-[8px] flex max-h-[440px] w-[360px] max-w-full flex-col rounded-[12px] border border-newTableBorder bg-newBgColorInner shadow-menu',
              hideTrigger ? 'relative' : 'absolute top-full start-0',
            )}
          >
            <div className="flex flex-col gap-[8px] border-b border-newTableBorder p-[12px]">
              <div className="relative">
                <svg
                  className="absolute start-[12px] top-1/2 h-[16px] w-[16px] -translate-y-1/2 text-newTextColor/60"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z"
                  />
                </svg>
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('search_channels', 'Search channels...')}
                  className="h-[40px] w-full rounded-[8px] border border-newTableBorder bg-newBgColorInner ps-[38px] pe-[12px] text-[14px] text-textColor outline-hidden focus:border-btnPrimary"
                />
              </div>
              {transactional && (
                <div className="flex items-center gap-[8px]">
                  <Button
                    secondary
                    className="h-[30px] px-[10px] text-[12px]"
                    disabled={filteredIntegrations.every((integration) =>
                      draftSelectedIds.has(integration.id),
                    )}
                    onClick={() =>
                      setDraftSelectedIds((previous) => {
                        const next = new Set(previous);
                        filteredIntegrations.forEach((integration) =>
                          next.add(integration.id),
                        );
                        return next;
                      })
                    }
                  >
                    {t('select_all', 'Select all')}
                  </Button>
                  <Button
                    secondary
                    className="h-[30px] px-[10px] text-[12px]"
                    disabled={draftSelectedIds.size === 0}
                    onClick={() => void clearDraft()}
                  >
                    {t('clear', 'Clear')}
                  </Button>
                </div>
              )}
            </div>
            <div
              role="listbox"
              aria-label={t('channels', 'Channels')}
              className="flex-1 min-h-0 overflow-y-auto p-[8px]"
            >
              {filteredIntegrations.length === 0 && (
                <div className="py-[16px] text-center text-[13px] text-newTableText">
                  {t('no_channels_found', 'No channels found')}
                </div>
              )}
              {grouped.map(([platform, group]) => (
                <div key={platform} className="mb-[8px]">
                  <div className="sticky top-0 z-1 bg-newBgColorInner px-[8px] py-[4px] text-[11px] uppercase tracking-wider text-newTableText">
                    {group.label}
                  </div>
                  <div className="flex flex-col gap-[2px]">
                    {group.items.map((integration) => {
                      const selected = transactional
                        ? draftSelectedIds.has(integration.id)
                        : isSelected(integration.id);
                      return (
                        <button
                          key={integration.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onClick={() =>
                            void (transactional
                              ? toggleDraft(integration)
                              : toggle(integration))
                          }
                          className={clsx(
                            'flex w-full items-center gap-[10px] rounded-[8px] px-[8px] py-[8px] text-start transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60',
                            selected
                              ? 'bg-btnPrimary/15 text-textColor'
                              : 'text-textColor hover:bg-boxHover',
                          )}
                        >
                          <div
                            className={clsx(
                              'flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[4px] border',
                              selected
                                ? 'border-btnPrimary bg-btnPrimary'
                                : 'border-newTableBorder',
                            )}
                          >
                            {selected && (
                              <svg
                                width="12"
                                height="12"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="white"
                                strokeWidth={3}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="M5 12l5 5L20 7" />
                              </svg>
                            )}
                          </div>
                          <ChannelIdentity
                            identifier={integration.identifier}
                            providerName={integration.providerName}
                            accountName={integration.name}
                            size={24}
                            className="flex-1"
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
            {transactional && (
              <div className="flex items-center gap-[8px] border-t border-newTableBorder p-[12px]">
                <span className="flex-1 text-[13px] text-newTableText">
                  {t('n_selected_count', '{{count}} selected', {
                    count: draftSelectedIds.size,
                  })}
                </span>
                <Button
                  secondary
                  className="h-[32px] px-[12px] text-[13px]"
                  onClick={closePicker}
                >
                  {t('cancel', 'Cancel')}
                </Button>
                <Button
                  className="h-[32px] px-[12px] text-[13px]"
                  data-tour-commit="channels"
                  onClick={applyDraft}
                >
                  {t('done', 'Done')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={clsx('flex', locked && 'pointer-events-none opacity-50')}>
      <div className="flex flex-1">
        <div className="innerComponent flex flex-1">
          <div className="flex flex-1 flex-wrap gap-[12px]">
            {selectableIntegrations.map((integration) => {
              const selected = isSelected(integration.id);
              const label = `${getChannelPlatformName(integration)} · ${integration.name}`;
              return (
                <div
                  key={integration.id}
                  className="flex items-center gap-[8px]"
                >
                  <button
                    type="button"
                    aria-label={label}
                    aria-pressed={selected}
                    onClick={() => void toggle(integration)}
                    {...(toolTip && {
                      'data-tooltip-id': 'tooltip',
                      'data-tooltip-content': label,
                    })}
                    className={clsx(
                      'relative flex cursor-pointer items-center justify-center rounded-full border-2 bg-newTableHeader filter transition-all duration-500 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent/60',
                      selected
                        ? 'border-btnPrimary'
                        : 'border-transparent grayscale',
                    )}
                  >
                    <PlatformAvatar
                      integration={integration}
                      selected={selected}
                    />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
