'use client';

import { FC, useCallback, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';

export interface SavedReply {
  id: string;
  name: string;
  content: string;
  brandId?: string | null;
  usageCount?: number;
}

/**
 * Saved replies for the composer. Fetching is lazy: pass `enabled` false while
 * the picker is closed so the composer mounted elsewhere (e.g. the post-detail
 * thread) does not issue an inbox request until the menu is actually opened.
 */
export const useSavedReplies = (brandId?: string | null, enabled = true) => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const query = brandId ? `?brandId=${encodeURIComponent(brandId)}` : '';
    const res = await fetch(`/posts/inbox/saved-replies${query}`);
    if (!res.ok) return [];
    return (await res.json()) as SavedReply[];
  }, [fetch, brandId]);

  const key = enabled
    ? brandId
      ? `saved-replies-${brandId}`
      : 'saved-replies-all'
    : null;

  return useSWR<SavedReply[]>(key, load, { revalidateOnFocus: false });
};

interface SavedReplyEditorProps {
  reply?: SavedReply;
  brandId?: string | null;
  canDelete?: boolean;
  onDone: () => void;
}

const SavedReplyEditor: FC<SavedReplyEditorProps> = ({
  reply,
  brandId,
  canDelete = true,
  onDone,
}) => {
  const t = useT();
  const fetch = useFetch();
  const [name, setName] = useState(reply?.name ?? '');
  const [content, setContent] = useState(reply?.content ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const save = useCallback(async () => {
    if (!name.trim() || !content.trim() || saving) return;
    setSaving(true);
    setError('');
    try {
      const res = await fetch(
        reply ? `/posts/inbox/saved-replies/${reply.id}` : '/posts/inbox/saved-replies',
        {
          method: reply ? 'PUT' : 'POST',
          body: JSON.stringify({
            name: name.trim(),
            content: content.trim(),
            ...(reply ? {} : brandId ? { brandId } : {}),
          }),
        }
      );
      if (!res.ok) throw new Error('save failed');
      onDone();
    } catch {
      setError(t('saved_replies.save_failed', 'Could not save this reply. Try again.'));
    } finally {
      setSaving(false);
    }
  }, [brandId, content, fetch, name, onDone, reply, saving, t]);

  const remove = useCallback(async () => {
    if (!reply || saving || !canDelete) return;
    setSaving(true);
    setError('');
    try {
      const res = await fetch(`/posts/inbox/saved-replies/${reply.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('delete failed');
      onDone();
    } catch {
      setError(t('saved_replies.delete_failed', 'Could not delete this reply. Try again.'));
    } finally {
      setSaving(false);
    }
  }, [canDelete, fetch, onDone, reply, saving, t]);

  return (
    <div className="flex flex-col gap-[12px] text-textColor">
      <label className="flex flex-col gap-[6px] text-[13px]">
        <span className="text-newTableText">{t('saved_replies.name', 'Name')}</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={120}
          placeholder={t('saved_replies.name_placeholder', 'e.g. Shipping times')}
          className="h-[38px] px-[10px] rounded-[8px] bg-newBgColorInner border border-newTableBorder text-[13px] text-textColor outline-hidden focus:border-btnPrimary"
        />
      </label>
      <label className="flex flex-col gap-[6px] text-[13px]">
        <span className="text-newTableText">{t('saved_replies.content', 'Reply')}</span>
        <textarea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          rows={5}
          maxLength={10000}
          placeholder={t('saved_replies.content_placeholder', 'The reply the team can send')}
          className="px-[10px] py-[8px] rounded-[8px] bg-newBgColorInner border border-newTableBorder text-[13px] text-textColor outline-hidden resize-y focus:border-btnPrimary"
        />
      </label>
      {error && (
        <div role="alert" className="text-[12px] text-dangerText">
          {error}
        </div>
      )}
      <div className="flex items-center justify-between gap-[8px]">
        <div>
          {reply && canDelete && (
            <button
              type="button"
              onClick={remove}
              disabled={saving}
              className="text-[12px] text-dangerText hover:underline disabled:opacity-50"
            >
              {t('delete', 'Delete')}
            </button>
          )}
        </div>
        <div className="flex items-center gap-[8px]">
          <button
            type="button"
            onClick={onDone}
            disabled={saving}
            className="h-[36px] px-[12px] rounded-[8px] text-[13px] text-newTableText hover:text-textColor disabled:opacity-50"
          >
            {t('cancel', 'Cancel')}
          </button>
          <button
            type="button"
            onClick={save}
            disabled={saving || !name.trim() || !content.trim()}
            className="h-[36px] px-[14px] rounded-[8px] bg-btnPrimary text-white text-[13px] font-medium disabled:opacity-50"
          >
            {saving ? t('saving', 'Saving...') : t('save', 'Save')}
          </button>
        </div>
      </div>
    </div>
  );
};

interface SavedRepliesMenuProps {
  brandId?: string | null;
  onInsert: (content: string) => void;
}

export const SavedRepliesMenu: FC<SavedRepliesMenuProps> = ({
  brandId,
  onInsert,
}) => {
  const t = useT();
  const fetch = useFetch();
  const modal = useModals();
  const permissions = usePermissions();
  const canCreate = !permissions.isResolved || permissions.hasPermission('comments', 'create');
  const canUpdate = !permissions.isResolved || permissions.hasPermission('comments', 'update');
  const canDelete = !permissions.isResolved || permissions.hasPermission('comments', 'delete');
  const [open, setOpen] = useState(false);
  const { data, mutate } = useSavedReplies(brandId, open);

  const openEditor = useCallback(
    (reply?: SavedReply) => {
      if (reply ? !canUpdate : !canCreate) return;
      setOpen(false);
      modal.openModal({
        title: reply
          ? t('saved_replies.edit_title', 'Edit saved reply')
          : t('saved_replies.new_title', 'New saved reply'),
        size: 520,
        children: (close) => (
          <SavedReplyEditor
            reply={reply}
            brandId={brandId}
            canDelete={canDelete}
            onDone={() => {
              mutate();
              close();
            }}
          />
        ),
      });
    },
    [brandId, canCreate, canDelete, canUpdate, modal, mutate, t]
  );

  const insert = useCallback(
    (reply: SavedReply) => {
      onInsert(reply.content);
      setOpen(false);
      // Usage only orders the list; a failure must not block insertion.
      if (canUpdate) {
        fetch(`/posts/inbox/saved-replies/${reply.id}/use`, { method: 'POST' }).catch(
          () => undefined
        );
      }
    },
    [canUpdate, fetch, onInsert]
  );

  const replies = data || [];

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="text-[12px] text-btnPrimaryAccent hover:underline"
      >
        {t('saved_replies.title', 'Saved replies')}
      </button>
      {open && (
        <div
          role="menu"
          className="absolute z-50 inset-s-0 bottom-[26px] w-[280px] max-h-[260px] overflow-auto rounded-[10px] border border-newTableBorder bg-newBgColorInner shadow-menu p-[6px]"
        >
          {replies.length === 0 ? (
            <div className="p-[10px] text-[12px] text-newTableText">
              {t('saved_replies.empty', 'No saved replies yet.')}
            </div>
          ) : (
            replies.map((reply) => (
              <div
                key={reply.id}
                className="group flex items-start gap-[6px] rounded-[6px] p-[8px] hover:bg-boxHover"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => insert(reply)}
                  className="flex-1 min-w-0 text-start"
                >
                  <div className="text-[12px] font-medium text-textColor truncate">
                    {reply.name}
                  </div>
                  <div className="text-[11px] text-newTableText line-clamp-2">
                    {reply.content}
                  </div>
                </button>
                {canUpdate && (
                  <button
                    type="button"
                    aria-label={t('saved_replies.edit', 'Edit saved reply')}
                    onClick={() => openEditor(reply)}
                    className="shrink-0 w-[22px] h-[22px] flex items-center justify-center rounded-[6px] text-newTableText hover:text-textColor hover:bg-boxFocused"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
                    </svg>
                  </button>
                )}
              </div>
            ))
          )}
          {canCreate && (
            <div className="border-t border-newTableBorder mt-[4px] pt-[4px]">
              <button
                type="button"
                role="menuitem"
                onClick={() => openEditor()}
                className="w-full text-start px-[8px] py-[6px] rounded-[6px] text-[12px] text-btnPrimaryAccent hover:bg-boxHover"
              >
                {t('saved_replies.new', '+ New saved reply')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export { SavedReplyEditor };
