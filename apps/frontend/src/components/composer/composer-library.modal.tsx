'use client';

import React, {
  FC,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useExistingData } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import useSWR from 'swr';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useShallow } from 'zustand/react/shallow';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { Button } from '@postmill-ai/react/form/button';
import { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import clsx from 'clsx';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { expandPostsList } from '@postmill-ai/helpers/utils/posts.list.minify';
import { applyTemplateContent } from '@postmill-ai/frontend/components/composer/template.content';
import { toPositiveRepeatInterval } from '@postmill-ai/frontend/components/composer/repeat-interval';

type Tab = 'drafts' | 'templates' | 'signatures';

interface DraftItem {
  id: string;
  group: string;
  content: string;
  state: string;
  publishDate: string | null;
  integration?: {
    id: string;
    name: string;
    picture?: string;
    providerIdentifier?: string;
  };
}

interface TemplateItem {
  id: string;
  name: string;
  content: string;
  createdAt: string;
}

interface SignatureItem {
  id: string;
  name?: string | null;
  content: string;
  picture?: { id: string; path: string } | null;
  autoAdd: boolean;
  channels: string[];
}

interface ComposerLibraryModalProps {
  onLoadDraft: (group: string) => void;
  onClose: () => void;
}

const TAB_ORDER: Tab[] = ['drafts', 'templates', 'signatures'];

const parseTemplateContent = (raw?: string) => {
  try {
    const parsed = JSON.parse(raw || '{}');
    const posts = Array.isArray(parsed) ? parsed : parsed?.posts || [];
    const integrationIds = posts
      .map((p: any) => p?.integration?.id)
      .filter(Boolean);
    const mediaCount = posts.reduce(
      (acc: number, p: any) =>
        acc +
        (p?.value || []).reduce(
          (macc: number, v: any) => macc + (v?.image?.length || 0),
          0
        ),
      0
    );
    return { postCount: posts.length, integrationIds, mediaCount };
  } catch {
    return { postCount: 0, integrationIds: [], mediaCount: 0 };
  }
};

const stripHtml = (html: string) =>
  (html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

export const ComposerLibraryModal: FC<ComposerLibraryModalProps> = ({
  onLoadDraft,
  onClose,
}) => {
  const t = useT();
  const fetch = useFetch();
  const existingData = useExistingData();
  const [tab, setTab] = useState<Tab>('drafts');
  const [search, setSearch] = useState('');

  const {
    integrations,
    brandId,
    campaignId,
    date,
    tags,
    reset,
    setAllIntegrations,
    setBrandId,
    setCampaignId,
    setDate,
    setTags,
    setGlobalValue,
    setGlobalValueText,
    addGlobalValueMedia,
    addOrRemoveSelectedIntegration,
    addRemoveInternal,
    setInternalValue,
    setCurrent,
    repeater,
    setRepeater,
  } = useLaunchStore(
    useShallow((state) => ({
      integrations: state.integrations,
      brandId: state.brandId,
      campaignId: state.campaignId,
      date: state.date,
      tags: state.tags,
      reset: state.reset,
      setAllIntegrations: state.setAllIntegrations,
      setBrandId: state.setBrandId,
      setCampaignId: state.setCampaignId,
      setDate: state.setDate,
      setTags: state.setTags,
      setGlobalValue: state.setGlobalValue,
      setGlobalValueText: state.setGlobalValueText,
      addGlobalValueMedia: state.addGlobalValueMedia,
      addOrRemoveSelectedIntegration: state.addOrRemoveSelectedIntegration,
      addRemoveInternal: state.addRemoveInternal,
      setInternalValue: state.setInternalValue,
      setCurrent: state.setCurrent,
      repeater: state.repeater,
      setRepeater: state.setRepeater,
    }))
  );

  const loadDrafts = useCallback(async () => {
    const res = await fetch('/posts/list?page=0&limit=100&state=draft');
    if (!res.ok) throw new Error('failed_to_load_drafts');
    // The list endpoint minifies keys (group→g, content→c, …); expand first.
    const json = expandPostsList(await res.json());
    const posts = (json.posts || []) as DraftItem[];
    // Multi-channel drafts are one row per integration sharing a `group`;
    // collapse to one card per group (keeps keys unique + avoids duplicates).
    const byGroup = new Map<string, DraftItem>();
    for (const p of posts) {
      const key = p.group || p.id;
      if (key && !byGroup.has(key)) byGroup.set(key, p);
    }
    return Array.from(byGroup.values());
  }, [fetch]);

  const loadTemplates = useCallback(async () => {
    const res = await fetch('/sets');
    if (!res.ok) throw new Error('failed_to_load_templates');
    return (await res.json()) as TemplateItem[];
  }, [fetch]);

  const loadSignatures = useCallback(async () => {
    const res = await fetch('/signatures');
    if (!res.ok) throw new Error('failed_to_load_signatures');
    return (await res.json()) as SignatureItem[];
  }, [fetch]);

  const {
    data: drafts,
    isLoading: draftsLoading,
    error: draftsError,
    mutate: mutateDrafts,
  } = useSWR('composer-library-drafts', loadDrafts, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  });

  const {
    data: templates,
    isLoading: templatesLoading,
    error: templatesError,
  } = useSWR('composer-library-templates', loadTemplates, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  });

  const {
    data: signatures,
    isLoading: signaturesLoading,
    error: signaturesError,
  } = useSWR('composer-library-signatures', loadSignatures, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  });

  useEffect(() => {
    // Refresh drafts when the modal opens in case a draft was just saved.
    mutateDrafts();
  }, [mutateDrafts]);

  const filteredDrafts = useMemo(() => {
    if (!drafts || !search.trim()) return drafts || [];
    const q = search.toLowerCase();
    return drafts.filter(
      (d) =>
        stripHtml(d.content).toLowerCase().includes(q) ||
        d.integration?.name?.toLowerCase().includes(q)
    );
  }, [drafts, search]);

  const filteredTemplates = useMemo(() => {
    if (!templates || !search.trim()) return templates || [];
    const q = search.toLowerCase();
    return templates.filter((s) => s.name?.toLowerCase().includes(q));
  }, [templates, search]);

  const filteredSignatures = useMemo(() => {
    if (!signatures || !search.trim()) return signatures || [];
    const q = search.toLowerCase();
    return signatures.filter(
      (s) =>
        (s.name || '').toLowerCase().includes(q) ||
        s.content.toLowerCase().includes(q)
    );
  }, [signatures, search]);

  const applyTemplate = useCallback(
    (template: TemplateItem) => {
      let templateRepeater: number | undefined;
      try {
        const parsed = JSON.parse(template.content || '{}');
        if (!Array.isArray(parsed)) {
          templateRepeater = toPositiveRepeatInterval(parsed?.inter);
        }
      } catch {
        // applyTemplateContent handles malformed template content.
      }
      const fallbackPosts =
        existingData.group && existingData.integration
          ? (existingData.posts || [])
              .filter((post: any) => !post.parentPostId)
              .map((post: any) => ({
                ...post,
                integration: {
                  id: post.integration?.id || post.integrationId,
                },
                settings: (() => {
                  if (post.settings && typeof post.settings === 'object') {
                    return post.settings;
                  }
                  try {
                    const parsed = JSON.parse(post.settings || '{}');
                    return parsed && typeof parsed === 'object'
                      ? parsed
                      : existingData.settings;
                  } catch {
                    return existingData.settings;
                  }
                })(),
              }))
          : [];
      applyTemplateContent(template.content, integrations, {
        reset,
        addOrRemoveSelectedIntegration,
        addRemoveInternal,
        setGlobalValue,
        setInternalValue,
        setCurrent,
      }, fallbackPosts);
      // applyTemplateContent resets the store first; restore the composer
      // session context afterwards. A template's own valid interval wins over
      // the interval that happened to be open in the composer.
      if (templateRepeater) setRepeater(templateRepeater);
      else if (repeater) setRepeater(repeater);
      setAllIntegrations(integrations);
      setBrandId(brandId);
      setCampaignId(campaignId);
      setDate(date);
      setTags(tags);
      onClose();
    },
    [
      integrations,
      existingData,
      brandId,
      campaignId,
      date,
      tags,
      reset,
      setAllIntegrations,
      setBrandId,
      setCampaignId,
      setDate,
      setTags,
      addOrRemoveSelectedIntegration,
      addRemoveInternal,
      setGlobalValue,
      setInternalValue,
      setCurrent,
      onClose,
      repeater,
      setRepeater,
    ]
  );

  const insertSignature = useCallback(
    (sig: SignatureItem) => {
      if (!useLaunchStore.getState().global.length) {
        setGlobalValue([
          { content: '', id: makeId(10), key: makeId(10), delay: 0, media: [] },
        ]);
      }
      const current = useLaunchStore.getState().global[0];
      const prefix = current?.content ? '\n\n' : '';
      const nextContent =
        (current?.content || '') +
        prefix +
        (sig.content || '')
          .split('\n')
          .map((line: string) => `<p>${line}</p>`)
          .join('');
      setGlobalValueText(0, nextContent);
      if (sig.picture?.id) {
        addGlobalValueMedia(0, [
          { id: sig.picture.id, path: sig.picture.path },
        ]);
      }
      fetch(`/signatures/${sig.id}/track-usage`, { method: 'POST' }).catch(
        () => undefined
      );
      onClose();
    },
    [setGlobalValue, setGlobalValueText, addGlobalValueMedia, fetch, onClose]
  );

  const loadDraft = useCallback(
    (draft: DraftItem) => {
      onLoadDraft(draft.group);
      onClose();
    },
    [onLoadDraft, onClose]
  );

  const isLoading =
    (tab === 'drafts' && draftsLoading) ||
    (tab === 'templates' && templatesLoading) ||
    (tab === 'signatures' && signaturesLoading);

  const error =
    (tab === 'drafts' && draftsError) ||
    (tab === 'templates' && templatesError) ||
    (tab === 'signatures' && signaturesError);

  const items =
    tab === 'drafts'
      ? filteredDrafts
      : tab === 'templates'
      ? filteredTemplates
      : filteredSignatures;

  const integrationById = useMemo(() => {
    const map = new Map<string, Integrations>();
    for (const i of integrations) map.set(i.id, i);
    return map;
  }, [integrations]);

  return (
    <div className="flex flex-col w-full max-w-[560px] max-h-[80vh]">
      <OverflowTabs
        items={TAB_ORDER.map((tKey) => ({
          key: tKey,
          label:
            tKey === 'drafts'
              ? t('drafts', 'Drafts')
              : tKey === 'templates'
                ? t('post_templates', 'Post Templates')
                : t('signatures', 'Signatures'),
        }))}
        activeKey={tab}
        onSelect={(key) => setTab(key as typeof tab)}
        ariaLabel={t('more_tabs', 'More tabs')}
        listAriaLabel={t('templates_and_drafts', 'Templates & drafts')}
        className="mb-[16px]"
      />

      <div className="mb-[12px]">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('search_library', 'Search...')}
          className="w-full px-[12px] py-[8px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[14px] text-textColor outline-hidden focus:border-btnPrimary"
        />
      </div>

      <div className="flex-1 overflow-y-auto min-h-[200px] max-h-[50vh] scrollbar scrollbar-thumb-newColColor scrollbar-track-newBgColorInner">
        {isLoading && (
          <div className="flex flex-col gap-[8px]">
            {Array.from({ length: 4 }).map((_, i) => (
              <div
                key={i}
                className="h-[72px] bg-newBgColorInner border border-newTableBorder rounded-[12px] animate-pulse"
              />
            ))}
          </div>
        )}

        {!isLoading && error && (
          <div className="flex flex-col items-center justify-center h-[160px] gap-[12px] text-center">
            <span className="text-[14px] text-dangerText">
              {t('library_load_failed', 'Failed to load library items')}
            </span>
            <Button onClick={() => window.location.reload()} secondary>
              {t('try_again', 'Try again')}
            </Button>
          </div>
        )}

        {!isLoading && !error && items.length === 0 && (
          <div className="flex flex-col items-center justify-center h-[160px] text-center gap-[8px]">
            <span className="text-[14px] text-newTableText">
              {tab === 'drafts' && t('no_drafts', 'No drafts yet')}
              {tab === 'templates' &&
                t('no_templates', 'No post templates created yet')}
              {tab === 'signatures' && t('no_signatures', 'No signatures yet')}
            </span>
            <span className="text-[12px] text-newTableText max-w-[320px]">
              {tab === 'drafts' &&
                t(
                  'no_drafts_hint',
                  'Save posts as drafts to resume them here.'
                )}
              {tab === 'templates' &&
                t(
                  'no_templates_hint',
                  'Save reusable channel + content bundles as post templates.'
                )}
              {tab === 'signatures' &&
                t(
                  'no_signatures_hint',
                  'Create signatures in Settings → Post Templates & Signatures.'
                )}
            </span>
          </div>
        )}

        {!isLoading && !error && items.length > 0 && (
          <div className="flex flex-col gap-[8px] pr-[4px]">
            {tab === 'drafts' &&
              (items as DraftItem[]).map((draft) => (
                <div
                  key={draft.group || draft.id}
                  className="flex items-center gap-[12px] bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[12px]"
                >
                  <div className="flex-1 min-w-0">
                    <div className="text-[14px] text-textColor truncate">
                      {stripHtml(draft.content) || t('empty_draft', 'Empty draft')}
                    </div>
                    <div className="flex items-center gap-[8px] mt-[4px]">
                      {draft.integration?.picture ? (
                        <SafeImage
                          src={draft.integration.picture}
                          alt={draft.integration.name}
                          className="w-[16px] h-[16px] rounded-full object-cover"
                        />
                      ) : (
                        <div className="w-[16px] h-[16px] rounded-full bg-newTableHeader" />
                      )}
                      <span className="text-[12px] text-newTableText">
                        {draft.integration?.name || t('no_channel', 'No channel')}
                      </span>
                      <span className="text-[12px] text-newTableText">
                        · {draft.publishDate
                          ? formatDateForLanguage(draft.publishDate, 'MMM D, YYYY')
                          : t('no_date', 'No date')}
                      </span>
                    </div>
                  </div>
                  <Button onClick={() => loadDraft(draft)}>
                    {t('load', 'Load')}
                  </Button>
                </div>
              ))}

            {tab === 'templates' &&
              (items as TemplateItem[]).map((template) => {
                const { postCount, integrationIds, mediaCount } =
                  parseTemplateContent(template.content);
                const channels = integrationIds
                  .map((id: string) => integrationById.get(id))
                  .filter(Boolean) as Integrations[];
                return (
                  <div
                    key={template.id}
                    className="flex items-center gap-[12px] bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[12px]"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="text-[14px] text-textColor truncate">
                        {template.name}
                      </div>
                      <div className="flex items-center gap-[8px] mt-[4px]">
                        {channels.length > 0 ? (
                          <div className="flex items-center space-x-[-4px]">
                            {channels.slice(0, 4).map((c: Integrations, i: number) =>
                              c?.picture ? (
                                <SafeImage
                                  key={c.id || i}
                                  src={c.picture}
                                  alt={c.name}
                                  className="w-[16px] h-[16px] rounded-full border border-newTableBorder object-cover"
                                />
                              ) : (
                                <div
                                  key={c?.id || i}
                                  className="w-[16px] h-[16px] rounded-full border border-newTableBorder bg-newTableHeader"
                                />
                              )
                            )}
                            {channels.length > 4 && (
                              <span className="text-[11px] text-newTableText ps-[8px]">
                                +{channels.length - 4}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-[12px] text-newTableText">
                            {t('no_channels', 'No channels yet')}
                          </span>
                        )}
                        <span className="text-[12px] text-newTableText">
                          · {postCount} {postCount === 1 ? t('post', 'Post') : t('posts_lower', 'posts')}
                        </span>
                        {mediaCount > 0 && (
                          <span className="text-[12px] text-newTableText">
                            · {mediaCount}{' '}
                            {mediaCount === 1
                              ? t('image', 'Image')
                              : t('images', 'Images')}
                          </span>
                        )}
                      </div>
                    </div>
                    <Button onClick={() => applyTemplate(template)}>
                      {t('apply', 'Apply')}
                    </Button>
                  </div>
                );
              })}

            {tab === 'signatures' &&
              (items as SignatureItem[]).map((sig) => (
                <div
                  key={sig.id}
                  className="flex items-center gap-[12px] bg-newBgColorInner border border-newTableBorder rounded-[12px] p-[12px]"
                >
                  <div className="flex-1 min-w-0">
                    <div className="text-[14px] text-textColor truncate">
                      {sig.name || t('untitled_signature', 'Untitled signature')}
                    </div>
                    <div className="text-[12px] text-newTableText truncate mt-[4px]">
                      {stripHtml(sig.content)}
                    </div>
                  </div>
                  {sig.picture?.path && (
                    <SafeImage
                      src={sig.picture.path}
                      alt=""
                      className="w-[36px] h-[36px] rounded-[8px] object-cover border border-newTableBorder"
                    />
                  )}
                  <Button onClick={() => insertSignature(sig)}>
                    {t('insert', 'Insert')}
                  </Button>
                </div>
              ))}
          </div>
        )}
      </div>

      <div className="flex justify-end pt-[16px] border-t border-newTableBorder mt-[12px]">
        <Button onClick={onClose} secondary>
          {t('close', 'Close')}
        </Button>
      </div>
    </div>
  );
};
