'use client';

import React, { FC, useEffect, useId, useMemo, useRef, useState } from 'react';
import { mutate as swrMutate } from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  useCampaigns,
  useCampaignsForEntity,
} from '@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks';
import { CampaignEntitySlug } from '@postmill-ai/frontend/components/campaigns/campaign-types';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';

// One reusable tagger, mounted in every entity edit UI. Tags/untags a campaign
// onto the given (entityType, entityId). When entityId is falsy (item not saved
// yet) it renders a hint instead.
export const CampaignSelector: FC<{
  entityType: CampaignEntitySlug;
  entityId?: string;
  label?: string;
  compact?: boolean;
  id?: string;
}> = ({ entityType, entityId, label, compact, id }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const permissions = usePermissions();
  const canUpdate = !permissions.isResolved || permissions.hasPermission('posts', 'update');
  const { data: allCampaigns } = useCampaigns();
  const { data: tagged } = useCampaignsForEntity(entityType, entityId);

  // Stable fallback so the visible label always names the input, even when a
  // caller does not supply an id.
  const generatedId = React.useId();
  const inputId = id ?? generatedId;

  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();

  const taggedIds = useMemo(() => new Set((tagged || []).map((c) => c.id)), [tagged]);
  const forKey = `campaigns-for-${entityType}-${entityId}`;

  const options = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (allCampaigns || [])
      .filter((c) => !taggedIds.has(c.id))
      .filter((c) => !q || c.name.toLowerCase().includes(q))
      .slice(0, 50);
  }, [allCampaigns, taggedIds, query]);

  const listOpen = open && options.length > 0;
  const activeOption = activeIndex >= 0 ? options[activeIndex] : undefined;

  useEffect(() => {
    if (!listOpen || activeIndex < 0) return;
    // Guarded: not every test/render environment implements scrollIntoView.
    document
      .getElementById(`${listboxId}-option-${activeIndex}`)
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, listOpen, listboxId]);

  const add = async (campaignId: string) => {
    if (!entityId || busy || !canUpdate) return;
    // A keyboard-activated option unmounts when the campaign leaves `options`,
    // so remember whether focus was in the list and restore it to the input.
    const focusInOptions =
      !!containerRef.current?.contains(document.activeElement) &&
      document.activeElement !== inputRef.current;
    setBusy(true);
    try {
      const r = await fetch(`/campaigns/${campaignId}/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entityType, entityId }),
      });
      if (!r.ok) throw new Error();
      await swrMutate(forKey);
      if (focusInOptions) inputRef.current?.focus();
      setQuery('');
      setOpen(false);
      setActiveIndex(-1);
    } catch {
      toaster.show(t('campaign_tag_failed', 'Failed to add to campaign'), 'warning');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (campaignId: string) => {
    if (!entityId || busy || !canUpdate) return;
    setBusy(true);
    try {
      const r = await fetch(`/campaigns/${campaignId}/items/${entityType}/${entityId}`, {
        method: 'DELETE',
      });
      // 404 means the tag is already gone; refresh to drop the stale chip.
      if (r.status === 404) {
        await swrMutate(forKey);
        toaster.show(t('campaign_untag_failed', 'Failed to remove from campaign'), 'warning');
        return;
      }
      if (!r.ok) throw new Error();
      await swrMutate(forKey);
    } catch {
      toaster.show(t('campaign_untag_failed', 'Failed to remove from campaign'), 'warning');
    } finally {
      setBusy(false);
    }
  };

  const openWithFirstOption = () => {
    setOpen(true);
    setActiveIndex(options.length > 0 ? 0 : -1);
  };

  const moveActive = (delta: 1 | -1) => {
    if (options.length === 0) {
      setActiveIndex(-1);
      return;
    }
    setActiveIndex((current) => {
      if (current < 0) return delta === 1 ? 0 : options.length - 1;
      return (current + delta + options.length) % options.length;
    });
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (!listOpen) {
          openWithFirstOption();
        } else {
          moveActive(1);
        }
        return;
      case 'ArrowUp':
        e.preventDefault();
        if (!listOpen) {
          openWithFirstOption();
        } else {
          moveActive(-1);
        }
        return;
      case 'Home':
        if (!listOpen) return;
        e.preventDefault();
        setActiveIndex(0);
        return;
      case 'End':
        if (!listOpen) return;
        e.preventDefault();
        setActiveIndex(options.length - 1);
        return;
      case 'Enter':
        if (!listOpen || !activeOption) return;
        e.preventDefault();
        add(activeOption.id);
        return;
      case 'Escape':
        if (!listOpen) return;
        e.preventDefault();
        // Close only the option list; do not let Escape close a parent modal.
        e.stopPropagation();
        setOpen(false);
        setActiveIndex(-1);
        return;
      default:
        return;
    }
  };

  const handleBlur = (e: React.FocusEvent<HTMLElement>) => {
    const next = e.relatedTarget as Node | null;
    if (!next || !containerRef.current?.contains(next)) {
      setOpen(false);
      setActiveIndex(-1);
    }
  };

  const closeListAndRestoreFocus = () => {
    // Focus first: focusing the input runs onFocus → openWithFirstOption, so
    // closing afterwards leaves the list closed.
    inputRef.current?.focus();
    setOpen(false);
    setActiveIndex(-1);
  };

  const handleOptionKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    // Options are native buttons, so Enter/Space already activates them. This
    // only makes Escape dismiss the list without closing a parent modal.
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeListAndRestoreFocus();
    }
  };

  return (
    <div className="flex flex-col gap-[6px]">
      {!compact && (
        canUpdate ? (
          <label htmlFor={inputId} className="text-[14px] font-[500]">{label || t('campaigns', 'Campaigns')}</label>
        ) : (
          <span className="text-[14px] font-[500]">{label || t('campaigns', 'Campaigns')}</span>
        )
      )}
      {!entityId ? (
        <div className="text-[12px] text-newTableText">
          {t('save_to_tag_campaigns', 'Save this item first to tag it with campaigns.')}
        </div>
      ) : (
        <>
          {(tagged || []).length > 0 && (
            <div className="flex flex-wrap gap-[6px]">
              {(tagged || []).map((c) => (
                <span
                  key={c.id}
                  className="inline-flex items-center gap-[6px] text-[12px] px-[8px] py-[3px] rounded-full bg-newBgColorInner border border-newTableBorder text-textColor"
                >
                  <span
                    className="w-[8px] h-[8px] rounded-full"
                    style={{ backgroundColor: c.color || '#2b5cd3' }}
                  />
                  {c.name}
                  {canUpdate && (
                    <button
                      type="button"
                      onClick={() => remove(c.id)}
                      className="text-newTableText hover:text-textColor"
                      aria-label={t('remove', 'Remove')}
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
          {canUpdate && (
            <div
              ref={containerRef}
              className="relative"
            >
              <input
                ref={inputRef}
                id={inputId}
                type="text"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={listOpen}
                aria-controls={listOpen ? listboxId : undefined}
                aria-activedescendant={
                  listOpen && activeOption
                    ? `${listboxId}-option-${activeIndex}`
                    : undefined
                }
                aria-haspopup="listbox"
                value={query}
                placeholder={t('add_to_campaign', 'Add to campaign…')}
                onFocus={() => {
                  openWithFirstOption();
                }}
                onBlur={handleBlur}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setOpen(true);
                  setActiveIndex(0);
                }}
                onKeyDown={handleInputKeyDown}
                className="w-full h-[38px] px-[12px] rounded-[8px] bg-newBgColorInner border border-newTableBorder text-[13px] text-textColor placeholder-newTableText outline-hidden focus-visible:ring-2 focus-visible:ring-btnPrimary/60"
              />
              {listOpen && (
                <div
                  id={listboxId}
                  role="listbox"
                  aria-label={label || t('campaigns', 'Campaigns')}
                  className="absolute z-20 mt-[4px] w-full max-h-[200px] overflow-y-auto rounded-[8px] border border-newTableBorder bg-newBgColorInner shadow-lg"
                >
                  {options.map((c, index) => (
                    <button
                      key={c.id}
                      id={`${listboxId}-option-${index}`}
                      type="button"
                      role="option"
                      aria-selected={index === activeIndex}
                      onMouseDown={(e) => {
                        // Keep focus on the input so the list does not unmount
                        // before the click/native keyboard activation runs.
                        e.preventDefault();
                      }}
                      onClick={() => add(c.id)}
                      onFocus={() => setActiveIndex(index)}
                      onBlur={handleBlur}
                      onKeyDown={handleOptionKeyDown}
                      className={`flex items-center gap-[8px] w-full text-start px-[12px] py-[7px] text-[13px] text-textColor transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-btnPrimary/60 ${
                        index === activeIndex ? 'bg-boxHover' : 'hover:bg-boxHover'
                      }`}
                    >
                      <span
                        className="w-[8px] h-[8px] rounded-full shrink-0"
                        style={{ backgroundColor: c.color || '#2b5cd3' }}
                      />
                      {c.name}
                      {c.archived && (
                        <span className="text-[10px] text-newTableText">({t('archived', 'archived')})</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};
