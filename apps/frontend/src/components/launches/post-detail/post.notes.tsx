'use client';

import React, { FC, FormEvent, useCallback, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { Button } from '@postmill-ai/react/form/button';
import { Textarea } from '@postmill-ai/react/form/textarea';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';

interface InternalNote {
  id: string;
  content: string;
}

export const PostNotes: FC<{ postId: string }> = ({ postId }) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const permissions = usePermissions();
  const canCreateComments =
    !permissions.isResolved || permissions.hasPermission('comments', 'create');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const loadNotes = useCallback(async () => {
    const res = await fetch(`/posts/${postId}/comments`);
    if (!res.ok) throw new Error('failed_to_load_notes');
    return res.json();
  }, [fetch, postId]);
  const { data, mutate, isLoading } = useSWR(`/posts/${postId}/comments`, loadNotes);
  const notes: InternalNote[] = data?.comments || [];

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!note.trim() || saving) return;
    setSaving(true);
    try {
      const res = await fetch(`/posts/${postId}/comments`, {
        method: 'POST',
        body: JSON.stringify({ comment: note.trim() }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message || t('note_save_failed', 'Failed to save note'));
      }
      setNote('');
      await mutate();
      toaster.show(t('note_saved', 'Note saved'), 'success');
    } catch (error) {
      toaster.show(
        error instanceof Error && error.message
          ? error.message
          : t('note_save_failed', 'Failed to save note'),
        'warning'
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-[8px] rounded-[8px] border border-newTableBorder bg-newTableHeader p-[14px]">
      <div className="text-[14px] font-[500]">{t('notes', 'Notes')}</div>
      {!isLoading && notes.length > 0 && (
        <div className="flex flex-col gap-[6px]">
          {notes.map((item) => (
            <p
              key={item.id}
              className="text-[13px] text-newTableText whitespace-pre-wrap wrap-break-word border-b border-newTableBorder pb-[6px] last:border-b-0"
            >
              {item.content}
            </p>
          ))}
        </div>
      )}
      {canCreateComments && (
        <form onSubmit={save} className="flex flex-col gap-[8px]">
          <Textarea
            label={t('add_note', 'Add a note')}
            name="note"
            disableForm
            value={note}
            onChange={(event) => setNote(event.target.value)}
            className="min-h-[80px] text-[13px]"
          />
          <Button type="submit" loading={saving} secondary className="self-start">
            {t('save_note', 'Save note')}
          </Button>
        </form>
      )}
    </div>
  );
};
