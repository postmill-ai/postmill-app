'use client';

import {
  FC,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import useCookie from 'react-use-cookie';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import { Select } from '@postmill-ai/react/form/select';
import { Textarea } from '@postmill-ai/react/form/textarea';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { AiErrorDisplay } from '@postmill-ai/frontend/components/ai/ai-error-display';
import {
  AI_SETUP_HREF,
  useAiUtilityActive,
} from '@postmill-ai/frontend/components/layout/use-ai-active';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useDecisionModal } from '@postmill-ai/frontend/components/layout/new-modal';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import {
  hashtagsToText,
  MAX_HASHTAG_SETS_PER_BRAND,
  normalizeHashtags,
  parseHashtags,
} from '@postmill-ai/frontend/components/composer/social-text/social-text';
import {
  BrandHashtagSet,
  useBrandHashtagSets,
} from './use-brand-hashtag-sets';

const platforms = [
  ['Instagram', 'instagram'],
  ['Twitter/X', 'twitter'],
  ['LinkedIn', 'linkedin'],
  ['Facebook', 'facebook'],
  ['TikTok', 'tiktok'],
  ['YouTube', 'youtube'],
  ['Threads', 'threads'],
  ['Pinterest', 'pinterest'],
] as const;

const initialPlatform = (identifier?: string) => {
  if (!identifier || identifier === 'global') return 'instagram';
  if (identifier === 'x') return 'twitter';
  if (identifier === 'linkedin-page') return 'linkedin';
  return identifier;
};

const platformLabel = (identifier: string) =>
  platforms.find(([, value]) => value === identifier)?.[0] ||
  identifier
    .split('-')
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(' ');

interface FirstCommentMoveResult {
  channels: string[];
}

interface HashtagsProps {
  content?: string;
  platform?: string;
  onSelect: (hashtags: string[]) => void;
  onMoveToFirstComment?: () => FirstCommentMoveResult | false;
  moveDisabledReason?: string;
}

const HashtagsPopover: FC<HashtagsProps & { close: () => void }> = ({
  content: initialContent = '',
  platform,
  onSelect,
  onMoveToFirstComment,
  moveDisabledReason,
  close,
}) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const decision = useDecisionModal();
  const permissions = usePermissions();
  const aiActive = useAiUtilityActive();
  const brandId = useLaunchStore((state) => state.brandId);
  const {
    data: savedSets,
    error: savedSetsError,
    isLoading: savedSetsLoading,
    mutate: refreshSavedSets,
  } = useBrandHashtagSets(brandId);

  const [content, setContent] = useState(initialContent);
  const [selectedPlatform, setSelectedPlatform] = useState(
    initialPlatform(platform)
  );
  const [manualValue, setManualValue] = useState('');
  const [setName, setSetName] = useState('');
  const [editingSetId, setEditingSetId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [hashtags, setHashtags] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState<any>(null);
  const [movedChannels, setMovedChannels] = useState<string[]>([]);
  const autoGenerateStarted = useRef(false);

  const manualHashtags = useMemo(
    () => parseHashtags(manualValue),
    [manualValue]
  );
  const canUpdate =
    !permissions.isResolved || permissions.hasPermission('brands', 'update');
  const canDelete =
    !permissions.isResolved || permissions.hasPermission('brands', 'delete');

  const addToPost = useCallback(
    (values: string[]) => {
      const normalized = normalizeHashtags(values);
      if (!normalized.length) {
        toaster.show(
          t('add_at_least_one_hashtag', 'Add at least one valid hashtag'),
          'warning'
        );
        return;
      }
      onSelect(normalized);
      close();
    },
    [close, onSelect, t, toaster]
  );

  const toggleTag = (tag: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  };

  const generateHashtags = useCallback(async () => {
    if (!content.trim()) {
      toaster.show(t('please_enter_content', 'Please enter some content'), 'warning');
      return;
    }

    setLoading(true);
    setError(null);
    setHashtags([]);
    setSelected(new Set());
    try {
      const res = await fetch('/ai/hashtags', {
        method: 'POST',
        body: JSON.stringify({ content, platform: selectedPlatform }),
      });
      if (!res.ok) {
        setError(
          await res.json().catch(() => ({
            message: t('request_failed', 'Request failed'),
          }))
        );
        return;
      }
      const data = await res.json();
      const suggestions = normalizeHashtags(data.hashtags || []);
      setHashtags(suggestions);
      setSelected(new Set(suggestions));
    } catch {
      setError(t('network_error_please_try_again', 'Network error — please try again'));
    } finally {
      setLoading(false);
    }
  }, [content, fetch, selectedPlatform, t, toaster]);

  useEffect(() => {
    if (
      autoGenerateStarted.current ||
      aiActive !== true ||
      !initialContent.trim()
    ) {
      return;
    }
    autoGenerateStarted.current = true;
    void generateHashtags();
  }, [aiActive, generateHashtags, initialContent]);

  const saveSet = async () => {
    if (!brandId || !setName.trim() || !manualHashtags.length) {
      toaster.show(
        t('saved_set_requires_name_and_tags', 'Enter a set name and at least one valid hashtag'),
        'warning'
      );
      return;
    }

    const normalizedSetName = setName.trim();
    if (
      savedSets?.some(
        (set) => set.name === normalizedSetName && set.id !== editingSetId
      )
    ) {
      toaster.show(
        t('hashtag_set_name_exists', 'A saved set with this name already exists'),
        'warning'
      );
      return;
    }
    if (
      !editingSetId &&
      (savedSets?.length || 0) >= MAX_HASHTAG_SETS_PER_BRAND
    ) {
      toaster.show(
        t(
          'hashtag_set_limit_reached',
          `A brand can have at most ${MAX_HASHTAG_SETS_PER_BRAND} saved sets`
        ),
        'warning'
      );
      return;
    }

    setSaving(true);
    try {
      const url = editingSetId
        ? `/brands/${brandId}/hashtag-sets/${editingSetId}`
        : `/brands/${brandId}/hashtag-sets`;
      const res = await fetch(url, {
        method: editingSetId ? 'PUT' : 'POST',
        body: JSON.stringify({
          name: normalizedSetName,
          hashtags: manualHashtags,
        }),
      });
      if (!res.ok) {
        const result = await res.json().catch(() => null);
        if (res.status === 409) {
          throw new Error(
            t('hashtag_set_name_exists', 'A saved set with this name already exists')
          );
        }
        throw new Error(
          result?.message || t('failed_to_save_hashtag_set', 'Failed to save hashtag set')
        );
      }
      await refreshSavedSets();
      setEditingSetId(null);
      setSetName('');
      toaster.show(t('hashtag_set_saved', 'Hashtag set saved'), 'success');
    } catch (err) {
      toaster.show(
        err instanceof Error
          ? err.message
          : t('failed_to_save_hashtag_set', 'Failed to save hashtag set'),
        'warning'
      );
    } finally {
      setSaving(false);
    }
  };

  const editSet = (set: BrandHashtagSet) => {
    setEditingSetId(set.id);
    setSetName(set.name);
    setManualValue(hashtagsToText(set.hashtags));
  };

  const deleteSet = async (set: BrandHashtagSet) => {
    close();
    if (
      !(await decision.open({
        title: t('delete_hashtag_set', 'Delete hashtag set?'),
        description: t('delete_hashtag_set_description', 'Delete “{{name}}”? This cannot be undone.', {
          name: set.name,
          interpolation: { escapeValue: false },
        }),
        approveLabel: t('delete', 'Delete'),
      }))
    ) {
      return;
    }

    const res = await fetch(`/brands/${brandId}/hashtag-sets/${set.id}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      await refreshSavedSets();
      toaster.show(t('hashtag_set_deleted', 'Hashtag set deleted'), 'success');
    } else {
      toaster.show(t('failed_to_delete_hashtag_set', 'Failed to delete hashtag set'), 'warning');
    }
  };

  return (
    <div className="flex flex-col gap-[16px]">
      <section className="flex flex-col gap-[10px]" aria-label={t('manual_hashtags', 'Manual hashtags')}>
        <Textarea
          disableForm
          name="manual-hashtags"
          label={t('hashtags', 'Hashtags')}
          value={manualValue}
          onChange={(event) => setManualValue(event.target.value)}
          placeholder={t('hashtags_placeholder', '#launch #product #socialmedia')}
          className="min-h-[72px] text-[13px]"
        />
        <div className="flex gap-[8px]">
          <Button className="flex-1" onClick={() => addToPost(manualHashtags)}>
            {t('add_to_post', 'Add to post')}
          </Button>
          {onMoveToFirstComment && (
            <Button
              secondary
              className="flex-1"
              disabled={!!moveDisabledReason}
              data-tooltip-id="tooltip"
              data-tooltip-content={moveDisabledReason}
              onClick={() => {
                const result = onMoveToFirstComment();
                if (result) setMovedChannels(result.channels);
              }}
            >
              {t('move_to_first_comment', 'Move to first comment')}
            </Button>
          )}
        </div>
        {moveDisabledReason && (
          <div className="text-[12px] text-newTableText">{moveDisabledReason}</div>
        )}
        {!!movedChannels.length && (
          <div role="status" className="text-[12px] text-newTableText">
            {t(
              'hashtags_moved_destination',
              'Added to First comment settings for: {{channels}}',
              {
                channels: movedChannels.join(', '),
                interpolation: { escapeValue: false },
              }
            )}
          </div>
        )}
      </section>

      <section className="border-t border-newTableBorder pt-[12px] flex flex-col gap-[10px]" aria-label={t('saved_sets', 'Saved sets')}>
        <div className="text-[14px] font-[600]">{t('saved_sets', 'Saved sets')}</div>
        {!brandId ? (
          <div className="text-[12px] text-newTableText">
            {t('choose_brand_for_saved_sets', 'Choose a Brand above to use and save hashtag sets.')}
          </div>
        ) : (
          <>
            {savedSetsLoading && <div className="text-[12px] text-newTableText">{t('loading', 'Loading...')}</div>}
            {savedSetsError && <div className="text-[12px] text-dangerText">{t('failed_to_load_saved_sets', 'Failed to load saved sets')}</div>}
            {!!savedSets?.length && (
              <div className="flex flex-col gap-[8px] max-h-[150px] overflow-y-auto">
                {savedSets.map((set) => (
                  <div key={set.id} className="rounded-[8px] border border-newTableBorder p-[8px] flex flex-col gap-[6px]">
                    <div className="font-[600] text-[13px]">{set.name}</div>
                    <div className="text-[12px] text-btnPrimaryAccent break-words">{hashtagsToText(set.hashtags)}</div>
                    <div className="flex gap-[10px] text-[12px]">
                      <button className="text-btnPrimaryAccent hover:underline" onClick={() => addToPost(set.hashtags)}>
                        {t('add_to_post', 'Add to post')}
                      </button>
                      {canUpdate && <button className="text-btnPrimaryAccent hover:underline" onClick={() => editSet(set)}>{t('edit', 'Edit')}</button>}
                      {canDelete && <button className="text-dangerText hover:underline" onClick={() => deleteSet(set)}>{t('delete', 'Delete')}</button>}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {canUpdate && (
              <div className="flex flex-col gap-[8px]">
                <Input
                  disableForm
                  removeError
                  name="hashtag-set-name"
                  label={t('set_name', 'Set name')}
                  value={setName}
                  onChange={(event) => setSetName(event.target.value)}
                  placeholder={t('set_name_placeholder', 'Launch hashtags')}
                />
                <div className="flex gap-[8px]">
                  <Button secondary loading={saving} onClick={saveSet} className="flex-1">
                    {editingSetId ? t('update_set', 'Update set') : t('save_manual_as_set', 'Save manual tags as set')}
                  </Button>
                  {editingSetId && (
                    <Button secondary onClick={() => { setEditingSetId(null); setSetName(''); }}>
                      {t('cancel', 'Cancel')}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </section>

      <section className="border-t border-newTableBorder pt-[12px] flex flex-col gap-[10px]" aria-label={t('ai_suggestions', 'AI suggestions')}>
        <div className="text-[14px] font-[600]">{t('ai_suggestions', 'AI suggestions')}</div>
        {aiActive === false ? (
          <div className="text-[12px] text-newTableText">
            {t('no_ai_provider_for_hashtags', 'No AI provider is connected. Manual tags and saved sets are still available.')}{' '}
            <a
              href={AI_SETUP_HREF}
              target="_blank"
              rel="noreferrer"
              className="text-btnPrimaryAccent hover:underline"
            >
              {t('connect_ai_provider', 'Connect an AI provider')}
            </a>
          </div>
        ) : (
          <>
            <Textarea
              disableForm
              name="hashtag-content"
              label={t('content', 'Content')}
              value={content}
              onChange={(event) => setContent(event.target.value)}
              className="min-h-[80px] text-[13px]"
            />
            <Select
              disableForm
              hideErrors
              name="hashtag-platform"
              label={t('platform', 'Platform')}
              value={selectedPlatform}
              onChange={(event) => setSelectedPlatform(event.target.value)}
            >
              {(platforms.some(([, value]) => value === selectedPlatform)
                ? platforms
                : [...platforms, [platformLabel(selectedPlatform), selectedPlatform] as const]
              ).map(([label, value]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </Select>
            <Button loading={loading} disabled={aiActive !== true} onClick={generateHashtags}>
              {t('generate_hashtags', 'Generate Hashtags')}
            </Button>
          </>
        )}
        {error && <AiErrorDisplay error={error} onDismiss={() => setError(null)} />}
        {!!hashtags.length && (
          <div className="flex flex-col gap-[8px]">
            <div className="flex flex-wrap gap-[6px]">
              {hashtags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => toggleTag(tag)}
                  className={clsx(
                    'cursor-pointer rounded-[4px] px-[8px] h-[28px] flex items-center text-[12px] border',
                    selected.has(tag)
                      ? 'bg-btnPrimary border-btnPrimary text-white'
                      : 'bg-newBgColorInner border-newTableBorder hover:border-btnPrimary'
                  )}
                >
                  #{tag}
                </button>
              ))}
            </div>
            <div className="flex gap-[12px]">
              <button
                className="text-[12px] text-btnPrimaryAccent hover:underline disabled:opacity-50"
                disabled={!selected.size}
                onClick={() => addToPost([...selected])}
              >
                {t('add_to_post', 'Add to post')}
              </button>
              <button
                className="text-[12px] text-btnPrimaryAccent hover:underline disabled:opacity-50"
                disabled={!selected.size}
                onClick={() => {
                  navigator.clipboard.writeText(hashtagsToText([...selected]));
                  toaster.show(t('copied_to_clipboard', 'Copied to clipboard'), 'success');
                }}
              >
                {t('copy_selected', 'Copy Selected')}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};

export const AiHashtags: FC<HashtagsProps> = (props) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [mode] = useCookie('mode', 'dark');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; bottom: number; width: number } | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  const toggle = () => {
    if (!open && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      const width = Math.min(400, window.innerWidth - 16);
      setPosition({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        bottom: window.innerHeight - rect.top + 8,
        width,
      });
    }
    setOpen((value) => !value);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    const onReflow = (event: Event) => {
      if (
        event.target instanceof Node &&
        popoverRef.current?.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
    };
  }, [close, open]);

  return (
    <div className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        aria-label={t('hashtags', 'Hashtags')}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={clsx(
          'cursor-pointer h-[30px] rounded-[6px] justify-center items-center flex px-[8px]',
          open ? 'bg-newBgColor' : 'bg-newColColor'
        )}
      >
        <div className="flex gap-[5px] items-center">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 9h16" /><path d="M4 15h16" /><path d="M10 3L8 21" /><path d="M16 3l-2 18" />
          </svg>
          <div className="text-[10px] font-[600] whitespace-nowrap"># {t('hashtags', 'Hashtags')}</div>
        </div>
      </button>
      {open && position && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-modal="false"
          aria-label={t('hashtags', 'Hashtags')}
          style={{ position: 'fixed', left: position.left, bottom: position.bottom, width: position.width }}
          className={clsx(mode, 'z-400 max-h-[75vh] overflow-y-auto bg-newBgColorInner text-textColor menu-shadow rounded-[12px] border border-newTableBorder p-[16px]')}
        >
          <HashtagsPopover {...props} close={close} />
        </div>,
        document.body
      )}
    </div>
  );
};
