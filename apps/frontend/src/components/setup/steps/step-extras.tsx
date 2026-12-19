'use client';

import React, { ReactNode, useCallback, useEffect, useState } from 'react';
import { StepFrame } from '@postmill-ai/frontend/components/setup/step-frame';
import { MediaProvidersTab } from '@postmill-ai/frontend/components/settings/media-providers/media-providers.tab';
import { ContentPacksTab } from '@postmill-ai/frontend/components/settings/content-packs/content-packs.tab';
import { StorageTab } from '@postmill-ai/frontend/components/settings/storage/storage.tab';
import { ShortlinksTab } from '@postmill-ai/frontend/components/settings/shortlinks/shortlinks.tab';
import { VpnTab } from '@postmill-ai/frontend/components/settings/vpn/vpn.tab';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';

type ExtraSection = 'ai-media' | 'content-packs' | 'advanced' | 'storage' | 'shortlinks' | 'vpn';

const EXTRA_SECTION_IDS: ExtraSection[] = [
  'ai-media',
  'content-packs',
  'advanced',
  'storage',
  'shortlinks',
  'vpn',
];
// Survives the OAuth connect round-trip (the page unloads and remounts this
// step), so a returning user still sees the section they just expanded.
const OPEN_SECTIONS_KEY = 'setup:extras:open';

const loadOpenSections = (): Set<ExtraSection> => {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.sessionStorage.getItem(OPEN_SECTIONS_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((s): s is ExtraSection => EXTRA_SECTION_IDS.includes(s as ExtraSection)));
  } catch {
    return new Set();
  }
};

const saveOpenSections = (sections: Set<ExtraSection>) => {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(OPEN_SECTIONS_KEY, JSON.stringify([...sections]));
  } catch {
    // Storage unavailable (cookies blocked, some private modes): sections just
    // won't survive a reload. Never let this take the step down.
  }
};

function CollapsibleSection({
  id,
  title,
  description,
  open,
  onToggle,
  children,
  nested = false,
}: {
  id: string;
  title: string;
  description: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  nested?: boolean;
}) {
  const contentId = `setup-extra-${id}`;
  const buttonId = `${contentId}-button`;
  return (
    <section className="bg-newBgColorInner border border-newTableBorder rounded-[12px]">
      <Button
        id={buttonId}
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        onClick={onToggle}
        className="w-full h-auto! min-h-[40px] bg-transparent! text-textColor! hover:bg-boxHover border-0 rounded-[12px] px-[16px]! py-[14px]"
        innerClassName="w-full justify-between! gap-[16px]"
      >
        <span className="flex flex-col items-start gap-[3px] text-start">
          <span className="text-[14px] font-[600]">{title}</span>
          <span className="text-[12px] font-normal text-newTableText">{description}</span>
        </span>
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </Button>
      {open && (
        <div
          id={contentId}
          role="region"
          aria-labelledby={buttonId}
          className={nested ? 'px-[12px] pb-[12px] flex flex-col gap-[12px]' : 'px-[20px] pb-[20px] border-t border-newTableBorder'}
        >
          {children}
        </div>
      )}
    </section>
  );
}

export function StepExtras() {
  const t = useT();
  const permissions = usePermissions();
  const [openSections, setOpenSections] = useState<Set<ExtraSection>>(loadOpenSections);
  const allowed = permissions.hasPermission('media-config', 'manage');

  const toggle = useCallback((section: ExtraSection) => {
    setOpenSections((current) => {
      const next = new Set(current);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  }, []);

  // Persist outside the state updater: React runs updaters during render, so a
  // throwing setItem there would crash the step instead of just losing the state.
  useEffect(() => {
    saveOpenSections(openSections);
  }, [openSections]);

  const isOpen = (section: ExtraSection) => openSections.has(section);

  return (
    <StepFrame
      title={t('setup_extras_title', 'Extras (optional)')}
      subtitle={t(
        'setup_extras_subtitle',
        'Add only the optional media, content, storage, short-link, and network tools you need.',
      )}
    >
      <div className="max-w-[960px] flex flex-col gap-[12px]">
        <CollapsibleSection
          id="ai-media"
          title={t('setup_extra_ai_media', 'AI images & video')}
          description={t('setup_extra_ai_media_description', 'Connect providers that generate media for your posts.')}
          open={isOpen('ai-media')}
          onToggle={() => toggle('ai-media')}
        >
          <MediaProvidersTab />
        </CollapsibleSection>

        <CollapsibleSection
          id="content-packs"
          title={t('setup_step_content_packs', 'Content packs')}
          description={t('setup_extra_content_packs_description', 'Choose premium stock media or keep the free defaults.')}
          open={isOpen('content-packs')}
          onToggle={() => toggle('content-packs')}
        >
          {allowed ? (
            <ContentPacksTab />
          ) : (
            <div className="flex flex-col items-center justify-center gap-[12px] py-[40px] text-center">
              <div className="text-[16px] font-[500] text-textColor">
                {t('content_packs_permission_title', 'Permission required')}
              </div>
              <p className="text-[13px] text-newTableText max-w-[440px]">
                {t(
                  'content_packs_permission_body',
                  'You do not have permission to manage content packs. Ask an organization admin to configure this, or skip this step.',
                )}
              </p>
            </div>
          )}
        </CollapsibleSection>

        <CollapsibleSection
          id="advanced"
          title={t('setup_extras_advanced', 'Advanced (optional)')}
          description={t('setup_extras_advanced_description', 'Storage, short links, and network routing for specialized setups.')}
          open={isOpen('advanced')}
          onToggle={() => toggle('advanced')}
          nested
        >
          <CollapsibleSection
            id="storage"
            title={t('setup_step_storage', 'Storage')}
            description={t('setup_extra_storage_description', 'Add cloud storage alongside the included local storage.')}
            open={isOpen('storage')}
            onToggle={() => toggle('storage')}
            nested
          >
            <StorageTab activeSubTab="providers" />
          </CollapsibleSection>
          <CollapsibleSection
            id="shortlinks"
            title={t('setup_step_shortlinks', 'Short links')}
            description={t('setup_extra_shortlinks_description', 'Choose a provider to shorten links in your posts.')}
            open={isOpen('shortlinks')}
            onToggle={() => toggle('shortlinks')}
            nested
          >
            <ShortlinksTab />
          </CollapsibleSection>
          <CollapsibleSection
            id="vpn"
            title={t('setup_step_vpn', 'VPN')}
            description={t('setup_extra_vpn_description', 'Route outbound channel requests through a proxy.')}
            open={isOpen('vpn')}
            onToggle={() => toggle('vpn')}
            nested
          >
            <VpnTab />
          </CollapsibleSection>
        </CollapsibleSection>
      </div>
    </StepFrame>
  );
}
